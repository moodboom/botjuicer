# The POOL of workspace hosts (docs/design/autoscale.md): further hosts next to the sandbox host of sandbox_host.tf, each one that host
# again - the same role that holds no secret, the same security group, its own homes disk, its own slice of the workspace address range.
#
# A SLOT is the prepared place of one further host: a network interface with a fixed private address, a public address for its
# workspaces' own traffic, and a route that sends the slot's slice to that interface. So the app and the edge keep dialling
# `workspace-address:port` whatever host a workspace is on. A host is made in a slot from ONE launch template:
#   - by hand: `host = true` on the slot (Terraform makes the instance; dev/sandbox-pool-deploy.sh then puts the proxy stack on it and
#     `node server/cli.js hosts add ...` tells the app). The app starts and stops it by demand like the first host.
#   - by the app itself (server/modules/host-aws, RunInstances from the template): only with sandbox_pool_app_creates, which is OFF.
#     A machine made that way boots with Docker and an empty homes disk but WITHOUT the proxy stack and its certificate: until a host
#     can set itself up, leave it off and make hosts by hand.
# No slot = nothing here is created (every resource is per slot or gated on one).
# Billed per slot while it exists: the public address (an Elastic IP that is not on a running instance is billed by the hour). Billed
# per host: the instance while it runs, its two disks always.

variable "sandbox_pool_slots" {
  description = "The places for further workspace hosts, by slot name: net = the first two octets of that host's workspace range (its MAM_SANDBOX_NET; a /19 of it is routed), private_ip = a free address in the first public subnet, host = true makes the host in the slot now (by hand). Empty = no pool."
  type = map(object({
    net        = string
    private_ip = string
    host       = optional(bool, false)
  }))
  default = {}
  validation {
    condition     = alltrue([for k, s in var.sandbox_pool_slots : can(regex("^[A-Za-z0-9_-]{1,32}$", k)) && can(regex("^[0-9]{1,3}\\.[0-9]{1,3}$", s.net)) && can(cidrhost("${s.private_ip}/32", 0))])
    error_message = "A slot name is 1 to 32 letters, digits, _ or -; net is two octets (e.g. 10.200); private_ip is an IPv4 address."
  }
  validation {
    condition     = length(distinct([for s in var.sandbox_pool_slots : s.net])) == length(var.sandbox_pool_slots) && length(distinct([for s in var.sandbox_pool_slots : s.private_ip])) == length(var.sandbox_pool_slots)
    error_message = "Every slot needs a net and a private_ip of its own."
  }
}

variable "sandbox_pool_homes_gb" {
  description = "Size (GiB) of the member-homes disk of each further workspace host (XFS with project quotas, like the first host's)."
  type        = number
  default     = 50
}

variable "sandbox_pool_app_creates" {
  description = "Let the app make and end further workspace hosts itself (RunInstances from the launch template in a free slot, TerminateInstances on an empty host). Off: hosts are made by hand (host = true on a slot) and the app only starts and stops them."
  type        = bool
  default     = false
}

variable "sandbox_pool_proxy_port" {
  description = "The docker proxy's port on a workspace host (mutual TLS, from the app host only)."
  type        = number
  default     = 2376
}

locals {
  sandbox_pool       = var.sandbox_host_enabled && length(var.sandbox_pool_slots) > 0
  sandbox_pool_slots = var.sandbox_host_enabled ? var.sandbox_pool_slots : {}
  sandbox_pool_tag   = "mam-pool" # on every pool instance and its disks: the power key's policy admits instances that carry it, nothing else
}

# A slice must be nobody else's range: not the first host's, not the VPC's.
check "sandbox_pool_nets" {
  assert {
    condition     = alltrue([for s in var.sandbox_pool_slots : s.net != var.sandbox_host_net && !startswith(aws_vpc.mam.cidr_block, "${s.net}.")])
    error_message = "A slot's net is the first host's sandbox_host_net or the VPC's own range: give every host a slice of its own."
  }
}

resource "aws_network_interface" "sandbox_pool" {
  for_each          = local.sandbox_pool_slots
  subnet_id         = aws_subnet.public[local.subnet_azs[0]].id # the app host's AZ, like the first host
  private_ips       = [each.value.private_ip]
  security_groups   = [aws_security_group.sandbox_host.id]
  source_dest_check = false # it forwards for its slice (the route in network.tf)
  tags              = { Name = "mam-sandbox-pool-${each.key}" }
}

# The workspaces' own traffic leaves through this address (a public subnet, no NAT gateway). An instance launched on a prepared
# interface gets no public address by itself.
resource "aws_eip" "sandbox_pool" {
  for_each          = local.sandbox_pool_slots
  domain            = "vpc"
  network_interface = aws_network_interface.sandbox_pool[each.key].id
  tags              = { Name = "mam-sandbox-pool-${each.key}" }
}

# ONE template for every further host: what sandbox_host.tf gives the first one, plus a homes disk of its own that is formatted at the
# first boot. The network interface is NOT in the template: the launch names the slot's.
resource "aws_launch_template" "sandbox_pool" {
  count                  = local.sandbox_pool ? 1 : 0
  name                   = "mam-sandbox-pool"
  image_id               = data.aws_ssm_parameter.al2023.value
  instance_type          = var.sandbox_host_instance_type
  update_default_version = true

  iam_instance_profile {
    name = aws_iam_instance_profile.sandbox_host.name
  }

  metadata_options {
    http_tokens                 = "required" # IMDSv2 only
    http_put_response_hop_limit = 1          # a container on this box cannot reach even this role
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_type           = "gp3"
      volume_size           = 30
      encrypted             = true
      delete_on_termination = true
    }
  }
  block_device_mappings { # the members' homes of THIS host. It ends with the host: a host is only ended when no member lives on it.
    device_name = "/dev/sdf"
    ebs {
      volume_type           = "gp3"
      volume_size           = var.sandbox_pool_homes_gb
      encrypted             = true
      delete_on_termination = true
    }
  }

  tag_specifications {
    resource_type = "instance"
    tags          = { Name = "mam-sandbox-pool", (local.sandbox_pool_tag) = "1", Project = var.project_tag }
  }
  tag_specifications {
    resource_type = "volume"
    tags          = { Name = "mam-sandbox-pool", (local.sandbox_pool_tag) = "1", Project = var.project_tag, Snapshot = "mam-app" } # members' homes live here: the daily snapshot policy of app.tf takes both disks (7 kept)
  }

  # As the first host's, plus: the second disk becomes the homes file system (label mam-homes: dev/sandbox-host-deploy.sh mounts a
  # disk of that label with project quotas and switches the proxy to homes mode). Only a blank disk is ever formatted.
  user_data = base64encode(<<-EOT
    #!/bin/bash
    set -euxo pipefail
    dnf install -y docker xfsprogs
    systemctl enable --now docker
    mkdir -p /usr/local/lib/docker/cli-plugins /srv/mam-homes /opt/mam
    curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose \
      https://github.com/docker/compose/releases/download/v2.29.7/docker-compose-linux-x86_64
    chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
    rootdisk="$(lsblk -no PKNAME "$(findmnt -no SOURCE /)" | head -1)"
    for d in $(lsblk -dno NAME,TYPE | awk '$2 == "disk" { print $1 }'); do
      [ "$d" = "$rootdisk" ] && continue
      blkid "/dev/$d" > /dev/null 2>&1 || mkfs.xfs -L mam-homes "/dev/$d"
    done
  EOT
  )

  lifecycle {
    ignore_changes = [image_id] # a newer AMI is a decision, not a side effect of an unrelated apply
  }

  tags = { Name = "mam-sandbox-pool" }
}

# A host made BY HAND in its slot (host = true). Removing the flag ends the machine and both its disks: only for a host no member lives on.
resource "aws_instance" "sandbox_pool" {
  for_each = { for k, s in local.sandbox_pool_slots : k => s if s.host }

  launch_template {
    id      = aws_launch_template.sandbox_pool[0].id
    version = aws_launch_template.sandbox_pool[0].latest_version
  }
  network_interface {
    network_interface_id = aws_network_interface.sandbox_pool[each.key].id
    device_index         = 0
  }

  lifecycle {
    ignore_changes = [launch_template, ami, user_data] # a host that exists is never rebuilt because the template moved on
  }

  tags = { Name = "mam-sandbox-pool-${each.key}", (local.sandbox_pool_tag) = "1" }
}

# The power key of sandbox_host.tf (mam-sandbox-power) may also start and stop the pool's hosts: any instance that carries the pool's
# tag, nothing else. With sandbox_pool_app_creates it may also make one from THE template on a slot's interface, and end one.
data "aws_iam_policy_document" "sandbox_pool_power" {
  count = local.sandbox_pool && local.sandbox_power ? 1 : 0
  statement {
    sid       = "StartStopPoolHosts"
    actions   = var.sandbox_pool_app_creates ? ["ec2:StartInstances", "ec2:StopInstances", "ec2:TerminateInstances"] : ["ec2:StartInstances", "ec2:StopInstances"]
    resources = ["arn:aws:ec2:${var.region}:${var.account_id}:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "ec2:ResourceTag/${local.sandbox_pool_tag}"
      values   = ["1"]
    }
  }
  dynamic "statement" { # what the template itself names (the instance, its disks, the image): only through THIS template
    for_each = var.sandbox_pool_app_creates ? [1] : []
    content {
      sid       = "MakePoolHostFromTemplate"
      actions   = ["ec2:RunInstances"]
      resources = ["*"]
      condition {
        test     = "ArnEquals"
        variable = "ec2:LaunchTemplate"
        values   = [aws_launch_template.sandbox_pool[0].arn]
      }
      condition {
        test     = "Bool"
        variable = "ec2:IsLaunchTemplateResource"
        values   = ["true"]
      }
    }
  }
  dynamic "statement" { # what the launch names besides: a slot's interface (with its subnet and security group), still only with THIS template
    for_each = var.sandbox_pool_app_creates ? [1] : []
    content {
      sid     = "MakePoolHostInASlot"
      actions = ["ec2:RunInstances"]
      resources = concat(
        [for n in aws_network_interface.sandbox_pool : n.arn],
        [aws_subnet.public[local.subnet_azs[0]].arn, aws_security_group.sandbox_host.arn],
      )
      condition {
        test     = "ArnEquals"
        variable = "ec2:LaunchTemplate"
        values   = [aws_launch_template.sandbox_pool[0].arn]
      }
    }
  }
  dynamic "statement" { # the template's tags, at the launch only
    for_each = var.sandbox_pool_app_creates ? [1] : []
    content {
      sid       = "TagAtLaunch"
      actions   = ["ec2:CreateTags"]
      resources = ["arn:aws:ec2:${var.region}:${var.account_id}:instance/*", "arn:aws:ec2:${var.region}:${var.account_id}:volume/*"]
      condition {
        test     = "StringEquals"
        variable = "ec2:CreateAction"
        values   = ["RunInstances"]
      }
    }
  }
  dynamic "statement" { # the new host gets the sandbox host's role (the one that holds no secret), and no other
    for_each = var.sandbox_pool_app_creates ? [1] : []
    content {
      sid       = "PassTheSandboxHostRole"
      actions   = ["iam:PassRole"]
      resources = [aws_iam_role.sandbox_host.arn]
      condition {
        test     = "StringEquals"
        variable = "iam:PassedToService"
        values   = ["ec2.amazonaws.com"]
      }
    }
  }
}

resource "aws_iam_user_policy" "sandbox_pool_power" {
  count  = local.sandbox_pool && local.sandbox_power ? 1 : 0
  name   = "mam-sandbox-pool-power"
  user   = aws_iam_user.sandbox_power[0].name
  policy = data.aws_iam_policy_document.sandbox_pool_power[0].json
}

# Only with sandbox_pool_app_creates: the app's settings for making hosts (server/modules/host-aws), written where dev/app-deploy.sh
# reads the app's env. The slots that hold a hand-made host are left out: they are taken.
resource "aws_ssm_parameter" "sandbox_pool" {
  for_each = local.sandbox_pool && var.sandbox_pool_app_creates ? toset(["MAM_SANDBOX_HOST_TEMPLATE", "MAM_SANDBOX_HOST_SLOTS", "MAM_SANDBOX_HOST_PROXY_PORT"]) : toset([])
  name     = "${var.ssm_prefix}${each.key}"
  type     = "SecureString"
  value = {
    MAM_SANDBOX_HOST_TEMPLATE   = aws_launch_template.sandbox_pool[0].id
    MAM_SANDBOX_HOST_SLOTS      = join(",", [for k, s in local.sandbox_pool_slots : "${k}=${aws_network_interface.sandbox_pool[k].id}=${s.private_ip}=${s.net}" if !s.host])
    MAM_SANDBOX_HOST_PROXY_PORT = tostring(var.sandbox_pool_proxy_port)
  }[each.key]
}

output "sandbox_host_instance_type" { # the size of every workspace host: the `size` the app prices a host by
  value = var.sandbox_host_instance_type
}
output "sandbox_pool_template" {
  value = local.sandbox_pool ? aws_launch_template.sandbox_pool[0].id : ""
}
# Every slot: its interface, addresses and range, and the instance of a host made by hand ("" = none). dev/sandbox-pool-deploy.sh
# reads it; the `hosts add` line of a new host is made from it.
output "sandbox_pool" {
  value = { for k, s in local.sandbox_pool_slots : k => {
    eni        = aws_network_interface.sandbox_pool[k].id
    private_ip = s.private_ip
    public_ip  = aws_eip.sandbox_pool[k].public_ip
    net        = s.net
    instance   = s.host ? aws_instance.sandbox_pool[k].id : ""
    docker     = "https://${s.private_ip}:${var.sandbox_pool_proxy_port}"
  } }
}
# Every address the docker proxies' ONE server certificate must name: the first host's and each slot's (dev/sandbox-host-deploy.sh).
output "sandbox_cert_addresses" {
  value = join(" ", concat(var.sandbox_host_enabled ? [aws_instance.sandbox_host[0].private_ip] : [], [for s in local.sandbox_pool_slots : s.private_ip]))
}
