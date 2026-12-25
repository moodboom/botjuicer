# The sandbox host (docs/design/sandbox-host.md): member workspaces on their OWN machine, so a container escape lands on a box that
# holds nothing of the deployment's. Its role can pull our images and be managed through Session Manager - no parameter, no bucket, no secret.
# Billed: gated by sandbox_host_enabled.

variable "sandbox_host_enabled" {
  description = "Create the sandbox host (EC2, billed). docs/design/sandbox-host.md."
  type        = bool
  default     = true
}

variable "sandbox_host_instance_type" {
  description = "Sandbox host size: sized to the members, workspaces are what use memory."
  type        = string
  default     = "t3a.large"
}

resource "aws_iam_role" "sandbox_host" {
  name               = "mam-sandbox-host"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

data "aws_iam_policy_document" "sandbox_host" {
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid       = "EcrPull" # the sandbox images, and the app image only for dockerproxy + netguard (open item: a slim host image)
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
    resources = concat([aws_ecr_repository.app.arn, aws_ecr_repository.sandbox.arn], [for r in aws_ecr_repository.sandbox_variant : r.arn])
  }
  # Session Manager, the minimum the agent needs. NOT AmazonSSMManagedInstanceCore: that policy carries ssm:GetParameter(s) - our secrets.
  statement {
    sid = "SsmAgent"
    actions = [
      "ssm:UpdateInstanceInformation",
      "ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel", "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel",
      "ec2messages:AcknowledgeMessage", "ec2messages:DeleteMessage", "ec2messages:FailMessage", "ec2messages:GetEndpoint",
      "ec2messages:GetMessages", "ec2messages:SendReply",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "sandbox_host" {
  name   = "mam-sandbox-host"
  role   = aws_iam_role.sandbox_host.id
  policy = data.aws_iam_policy_document.sandbox_host.json
}

resource "aws_iam_instance_profile" "sandbox_host" {
  name = "mam-sandbox-host"
  role = aws_iam_role.sandbox_host.name
}

# Nothing from the internet. The app host's rules (docker proxy, ttyd, chatd) are added by steps 2 and 3.
resource "aws_security_group" "sandbox_host" {
  name        = "mam-sandbox-host"
  description = "sandbox host: no ingress from the internet, all out"
  vpc_id      = aws_vpc.mam.id
  tags        = { Name = "mam-sandbox-host" }
}

resource "aws_vpc_security_group_egress_rule" "sandbox_host_all" {
  security_group_id = aws_security_group.sandbox_host.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

# Step 2: the app host (and nothing else) reaches the docker proxy, which speaks mutual TLS (deploy/compose/sandboxhost.yml).
# The FIRST host's proxy port is fixed at 2376 (here and in dev/sandbox-host-deploy.sh); sandbox_pool_proxy_port is the pool hosts' port.
resource "aws_vpc_security_group_ingress_rule" "sandbox_host_dockerproxy" {
  security_group_id            = aws_security_group.sandbox_host.id
  description                  = "docker proxy (mutual TLS), from the app host only"
  referenced_security_group_id = aws_security_group.app.id
  from_port                    = 2376
  to_port                      = 2376
  ip_protocol                  = "tcp"
}

# Step 3: the app host reaches the sandboxes on this host at their bridge addresses (ttyd 7681, chatd 7682). The sandbox range
# of THIS host (sandboxhost.yml MAM_SANDBOX_NET, both bridges = a /19) is routed to its interface, which therefore must accept and
# send packets that are not its own address (source_dest_check off). The guard on the host lets only the app host through.
variable "sandbox_host_net" {
  description = "First two octets of the sandbox host's sandbox range (MAM_SANDBOX_NET there). Not the app host's 172.29."
  type        = string
  default     = "172.30"
}
resource "aws_vpc_security_group_ingress_rule" "sandbox_host_sandboxes" {
  security_group_id            = aws_security_group.sandbox_host.id
  description                  = "sandbox ttyd + chatd, from the app host only"
  referenced_security_group_id = aws_security_group.app.id
  from_port                    = 7681
  to_port                      = 7682
  ip_protocol                  = "tcp"
}
# (the route itself is an inline block of aws_route_table.public in network.tf: inline routes are authoritative there)

# The members' homes (aws_ebs_volume.homes in app.tf) are attached here, by this switch. It needs sandbox_host_enabled: with the
# sandbox host off, set it to false as well (the attachment would name an instance that does not exist and the plan fails).
variable "homes_on_sandbox_host" {
  description = "Attach the member-homes volume to the sandbox host instead of the app host. Set false when sandbox_host_enabled is false. See aws_volume_attachment.homes."
  type        = bool
  default     = true
}
# The runtime member sandboxes are created on. `runsc` = gVisor (installed on the sandbox host by dev/sandbox-host-deploy.sh):
# a member's code then talks to gVisor's kernel, not the host's. Empty = runc (the shared host kernel). A sandbox takes the new value
# at its next start; the quota and store helpers stay on runc either way.
variable "sandbox_runtime" {
  description = "Docker runtime for member sandboxes on the sandbox host: runsc (gVisor) or empty (runc)."
  type        = string
  default     = "" # off: a large slowdown of file-heavy work was measured under gVisor; docs/design/sandbox-host.md
  validation {
    condition     = contains(["", "runsc"], var.sandbox_runtime)
    error_message = "sandbox_runtime is runsc or empty."
  }
}
# Step 8: user-namespace remapping. On, the Docker daemon on the sandbox host remaps container ids (uid N inside = SHIFT+N on the
# host), so a workspace that escapes its container is an unprivileged user there. The switch needs every workspace stopped.
variable "sandbox_userns_remap" {
  description = "Workspace containers run in a remapped user namespace on the sandbox host; changing it needs every workspace stopped, dev/sandbox-host-deploy.sh does the switch."
  type        = bool
  default     = true
}
# The REHEARSAL copy: a volume made from a snapshot of the homes, attached to the sandbox host, to prove homes mode there on
# real data without taking anything from a live member. Billed while it exists: set the snapshot id, prove, set it back to "".
variable "homes_rehearsal_snapshot" {
  description = "Snapshot id of the homes volume to rehearse with on the sandbox host; empty = no rehearsal volume."
  type        = string
  default     = ""
}
resource "aws_ebs_volume" "homes_rehearsal" {
  count             = var.sandbox_host_enabled && var.homes_rehearsal_snapshot != "" ? 1 : 0
  availability_zone = aws_subnet.public[local.subnet_azs[0]].availability_zone
  snapshot_id       = var.homes_rehearsal_snapshot
  type              = "gp3"
  encrypted         = true
  tags              = { Name = "mam-homes-rehearsal" } # no Snapshot tag: a throwaway copy is never backed up
}
resource "aws_volume_attachment" "homes_rehearsal" {
  count       = var.sandbox_host_enabled && var.homes_rehearsal_snapshot != "" ? 1 : 0
  device_name = "/dev/sdf"
  volume_id   = aws_ebs_volume.homes_rehearsal[0].id
  instance_id = aws_instance.sandbox_host[0].id
}

resource "aws_instance" "sandbox_host" {
  count                  = var.sandbox_host_enabled ? 1 : 0
  ami                    = data.aws_ssm_parameter.al2023.value
  instance_type          = var.sandbox_host_instance_type
  subnet_id              = aws_subnet.public[local.subnet_azs[0]].id # the app host's AZ: the homes volume moves here in step 4
  vpc_security_group_ids = [aws_security_group.sandbox_host.id]
  iam_instance_profile   = aws_iam_instance_profile.sandbox_host.name
  source_dest_check      = false # it forwards for its sandbox range (the route above)

  metadata_options {
    http_tokens                 = "required" # IMDSv2 only
    http_put_response_hop_limit = 1          # a container on this box cannot reach even this role
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = 30 # the sandbox images (base + browser variant) and docker's layers
    encrypted   = true
    tags        = { Name = "mam-sandbox-host" }
  }

  user_data = <<-EOT
    #!/bin/bash
    set -euxo pipefail
    dnf install -y docker xfsprogs
    systemctl enable --now docker
    mkdir -p /usr/local/lib/docker/cli-plugins /srv/mam-homes /opt/mam
    curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose \
      https://github.com/docker/compose/releases/download/v2.29.7/docker-compose-linux-x86_64
    chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
  EOT

  lifecycle {
    ignore_changes = [ami, user_data]
  }

  tags = { Name = "mam-sandbox-host" }
}

# Step 6 (docs/design/sandbox-host.md): the app stops this host while no workspace runs and starts it for the first one
# (server/lib/runtime/host.js + server/modules/host-aws/awsEc2.js). An IAM user that can start and stop THIS instance and nothing else (no Describe: the
# app learns "up" from the docker proxy's ping), like mam-transcribe. Its key and the instance id go straight into SSM /mam/*,
# which dev/app-deploy.sh renders into the app's env: MAM_SANDBOX_HOST_INSTANCE set = the app manages the power.
variable "sandbox_host_power_managed" {
  description = "The app stops the sandbox host when idle and starts it on demand."
  type        = bool
  default     = true
}

locals {
  sandbox_power = var.sandbox_host_enabled && var.sandbox_host_power_managed
}

data "aws_iam_policy_document" "sandbox_power" {
  count = local.sandbox_power ? 1 : 0
  statement {
    sid       = "StartStopSandboxHost"
    actions   = ["ec2:StartInstances", "ec2:StopInstances"]
    resources = [aws_instance.sandbox_host[0].arn]
  }
}

resource "aws_iam_user" "sandbox_power" {
  count = local.sandbox_power ? 1 : 0
  name  = "mam-sandbox-power"
}

resource "aws_iam_user_policy" "sandbox_power" {
  count  = local.sandbox_power ? 1 : 0
  name   = "mam-sandbox-power"
  user   = aws_iam_user.sandbox_power[0].name
  policy = data.aws_iam_policy_document.sandbox_power[0].json
}

resource "aws_iam_access_key" "sandbox_power" {
  count = local.sandbox_power ? 1 : 0
  user  = aws_iam_user.sandbox_power[0].name
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_ssm_parameter" "sandbox_power" {
  for_each = local.sandbox_power ? toset(["MAM_SANDBOX_HOST_INSTANCE", "MAM_SANDBOX_HOST_REGION", "MAM_SANDBOX_HOST_KEY_ID", "MAM_SANDBOX_HOST_SECRET"]) : toset([])
  name     = "${var.ssm_prefix}${each.key}"
  type     = "SecureString"
  value = {
    MAM_SANDBOX_HOST_INSTANCE = aws_instance.sandbox_host[0].id
    MAM_SANDBOX_HOST_REGION   = var.region
    MAM_SANDBOX_HOST_KEY_ID   = aws_iam_access_key.sandbox_power[0].id
    MAM_SANDBOX_HOST_SECRET   = aws_iam_access_key.sandbox_power[0].secret
  }[each.key]
}

output "sandbox_host_instance_id" {
  value = var.sandbox_host_enabled ? aws_instance.sandbox_host[0].id : ""
}

output "sandbox_host_private_ip" {
  value = var.sandbox_host_enabled ? aws_instance.sandbox_host[0].private_ip : ""
}
output "homes_on_sandbox_host" { # dev/app-deploy.sh: on = the app drives the sandbox host (deploy/compose/remote-sandboxes.yml)
  value = var.homes_on_sandbox_host
}
output "sandbox_runtime" { # dev/app-deploy.sh + dev/sandbox-host-deploy.sh: MAM_SANDBOX_RUNTIME on both sides
  value = var.sandbox_runtime
}
output "sandbox_userns_remap" { # dev/sandbox-host-deploy.sh: switch the daemon's user-namespace remapping
  value = var.sandbox_userns_remap
}
output "sandbox_host_net" {
  value = var.sandbox_host_net
}
output "app_private_ip" {
  value = var.app_enabled ? aws_instance.app[0].private_ip : ""
}
