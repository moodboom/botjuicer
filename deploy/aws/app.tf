# The app host (docs/design/portable-runtime.md, docs/design/sandbox-host.md): one x86_64 instance running
# deploy/compose (app + nginx + Litestream; with the sandbox host off also the docker proxy and the member sandboxes), behind
# Cloudflare's proxy. x86, so deploy/build.sh builds the same images for every deploy. Everything
# that bills by the hour (the instance, its Elastic IP, the homes volume) is gated by var.app_enabled. The site's own secrets are SSM SecureString parameters under its
# prefix, set with the CLI. NOT everything stays out of the Terraform state: the IAM access keys and the SMTP password that ses.tf,
# transcribe.tf and sandbox_host.tf create are in it. Keep the state private and encrypted (an S3 backend with encryption and no
# public access, deploy/aws/README.md), and treat a copy of the state as a secret.

# ---- the AWS registry for the app image (deploy/build.sh --registry <account>.dkr.ecr.<region>.amazonaws.com --push) ----
resource "aws_ecr_repository" "app" {
  name                 = "mam-app"
  force_delete         = true # images are rebuildable
  image_tag_mutability = "MUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "app" {
  repository = aws_ecr_repository.app.name
  policy     = aws_ecr_lifecycle_policy.sandbox.policy
}

# ---- Litestream: the SQLite database replicated to S3 (also the staging -> prod migration path) ----
resource "aws_s3_bucket" "db" {
  bucket = "mam-db-${var.account_id}"
}

resource "aws_s3_bucket_public_access_block" "db" {
  bucket                  = aws_s3_bucket.db.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# ---- the instance's identity: replaces the static mam-app + mam-ses-smtp keys on the box ----
data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "app_host" {
  name               = "mam-app-host"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

data "aws_iam_policy_document" "app_host" {
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid       = "EcrPull"
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
    resources = concat([aws_ecr_repository.app.arn, aws_ecr_repository.sandbox.arn], [for r in aws_ecr_repository.sandbox_variant : r.arn])
  }
  statement {
    sid       = "Secrets"
    actions   = ["ssm:GetParametersByPath", "ssm:GetParameters", "ssm:GetParameter"]
    resources = ["arn:aws:ssm:${var.region}:${var.account_id}:parameter${var.ssm_prefix}*"]
  }
  statement {
    sid       = "LitestreamBucket"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.db.arn]
  }
  statement {
    sid       = "LitestreamObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.db.arn}/*"]
  }
}

resource "aws_iam_role_policy" "app_host" {
  name   = "mam-app-host"
  role   = aws_iam_role.app_host.id
  policy = data.aws_iam_policy_document.app_host.json
}

resource "aws_iam_role_policy" "app_host_ses" {
  name   = "mam-app-host-ses"
  role   = aws_iam_role.app_host.id
  policy = data.aws_iam_policy_document.ses_send.json
}

resource "aws_iam_role_policy_attachment" "app_host_ssm" {
  role       = aws_iam_role.app_host.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore" # Session Manager instead of SSH
}

resource "aws_iam_instance_profile" "app_host" {
  name = "mam-app-host"
  role = aws_iam_role.app_host.name
}

# ---- network: HTTPS only from Cloudflare; member sandboxes are containers on this host ----
resource "aws_security_group" "app" {
  name        = "mam-app"
  description = "app host: 443 from Cloudflare only, all out"
  vpc_id      = aws_vpc.mam.id
  tags        = { Name = "mam-app" }
}

resource "aws_vpc_security_group_ingress_rule" "app_https" {
  for_each          = toset(var.cloudflare_ipv4)
  security_group_id = aws_security_group.app.id
  description       = "Cloudflare proxy"
  cidr_ipv4         = each.value
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "app_all" {
  security_group_id = aws_security_group.app.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

# ---- the instance (billed: gated) ----
data "aws_ssm_parameter" "al2023" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

resource "aws_instance" "app" {
  count                  = var.app_enabled ? 1 : 0
  ami                    = data.aws_ssm_parameter.al2023.value
  instance_type          = var.app_instance_type
  subnet_id              = aws_subnet.public[local.subnet_azs[0]].id
  vpc_security_group_ids = [aws_security_group.app.id]
  iam_instance_profile   = aws_iam_instance_profile.app_host.name

  metadata_options {
    http_tokens                 = "required" # IMDSv2 only
    http_put_response_hop_limit = 1          # only the machine itself reaches the role: no container on a docker bridge can (the app uses no role; litestream runs on the host network)
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 20
    encrypted   = true
    tags        = { Name = "mam-app", Snapshot = "mam-app" }
  }

  # Docker + compose + the XFS member-homes volume; the app itself is deployed by dev/app-deploy.sh. The box is also the sandbox host
  # (docs/design/portable-runtime.md): homes are bind-mounted directories on an XFS filesystem mounted prjquota (per-member disk quotas).
  user_data = <<-EOT
    #!/bin/bash
    set -euxo pipefail
    dnf install -y docker xfsprogs
    systemctl enable --now docker
    # Member homes: wait for the attached EBS volume, format XFS only if blank, mount with project quotas.
    DEV=/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${replace(aws_ebs_volume.homes[0].id, "-", "")}
    for i in $(seq 60); do [ -e "$DEV" ] && break; sleep 2; done
    DEV=$(readlink -f "$DEV")
    blkid "$DEV" || mkfs.xfs -L mam-homes "$DEV"
    mkdir -p /srv/mam-homes
    grep -q ' /srv/mam-homes ' /etc/fstab || echo 'LABEL=mam-homes /srv/mam-homes xfs defaults,nofail,prjquota 0 2' >> /etc/fstab
    mount /srv/mam-homes
    mkdir -p /usr/local/lib/docker/cli-plugins
    curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose \
      https://github.com/docker/compose/releases/download/v2.29.7/docker-compose-linux-x86_64
    chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
  EOT

  lifecycle {
    ignore_changes = [ami, user_data] # a newer AMI must not replace the box (and its SQLite) on apply
  }

  tags = { Name = "mam-app" }
}

# Member homes (MAM_SANDBOX_HOMES=/srv/mam-homes; MAM_SANDBOX_HOMES_DEVICE = the device the instance sees, which dev/app-deploy.sh
# reads from the mount). Snapshotted daily with the root volume (same Snapshot tag).
resource "aws_ebs_volume" "homes" {
  count             = var.app_enabled ? 1 : 0
  availability_zone = aws_subnet.public[local.subnet_azs[0]].availability_zone
  type              = "gp3"
  size              = var.homes_volume_gb
  encrypted         = true
  tags              = { Name = "mam-homes", Snapshot = "mam-app" }
}

resource "aws_volume_attachment" "homes" {
  count       = var.app_enabled ? 1 : 0
  device_name = "/dev/sdf"
  volume_id   = aws_ebs_volume.homes[0].id
  # THE SWITCH (docs/design/sandbox-host.md): true moves the members' homes to the sandbox host. Terraform replaces the
  # attachment (detach, attach), so before applying: every sandbox stopped and /srv/mam-homes unmounted on the app host. Afterwards
  # dev/sandbox-host-deploy.sh mounts it there (by its label) and switches that host's proxy to homes mode.
  instance_id = var.homes_on_sandbox_host ? aws_instance.sandbox_host[0].id : aws_instance.app[0].id
}

resource "aws_eip" "app" {
  count    = var.app_enabled ? 1 : 0
  instance = aws_instance.app[0].id
  domain   = "vpc"
  tags     = { Name = "mam-app" }
}

# Daily snapshots of the root volume, 7 kept (Litestream is the fine-grained backup).
data "aws_iam_policy_document" "dlm_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["dlm.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "dlm" {
  name               = "mam-dlm"
  assume_role_policy = data.aws_iam_policy_document.dlm_assume.json
}

resource "aws_iam_role_policy_attachment" "dlm" {
  role       = aws_iam_role.dlm.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole"
}

resource "aws_dlm_lifecycle_policy" "app" {
  description        = "mam-app daily root snapshots"
  execution_role_arn = aws_iam_role.dlm.arn
  state              = "ENABLED"

  policy_details {
    resource_types = ["VOLUME"]
    target_tags    = { Snapshot = "mam-app" }

    schedule {
      name      = "daily"
      copy_tags = true
      create_rule {
        interval      = 24
        interval_unit = "HOURS"
        times         = ["07:00"]
      }
      retain_rule {
        count = 7
      }
    }
  }
}

output "app_image" {
  value = "${aws_ecr_repository.app.repository_url}:latest"
}

output "app_public_ip" {
  value = var.app_enabled ? aws_eip.app[0].public_ip : null
}

output "app_instance_id" {
  value = var.app_enabled ? aws_instance.app[0].id : null
}

output "homes_mount" {
  description = "MAM_SANDBOX_HOMES (XFS, prjquota); MAM_SANDBOX_HOMES_DEVICE is findmnt -no SOURCE of it on the box (app-deploy.sh writes both)."
  value       = var.app_enabled ? "/srv/mam-homes" : null
}

output "homes_device" {
  description = "Stable by-id path of the homes EBS volume on the instance."
  value       = var.app_enabled ? "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${replace(aws_ebs_volume.homes[0].id, "-", "")}" : null
}

# The Elastic IP's public DNS name: the Cloudflare record for the app is a proxied CNAME to this, never an A record.
output "app_public_dns" {
  value = var.app_enabled ? aws_eip.app[0].public_dns : null
}
