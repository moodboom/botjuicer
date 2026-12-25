# The minimal VPC the app/sandbox host runs in. Two public subnets: the host gets a public IP (Elastic IP) and reaches
# the internet (npm, GitHub, Anthropic) without a NAT gateway, which alone would cost more than the host at this scale.
# Member sandboxes are Docker containers ON the host (docs/design/portable-runtime.md), so they need no security group here.

resource "aws_vpc" "mam" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = "mam" }
}

resource "aws_internet_gateway" "mam" {
  vpc_id = aws_vpc.mam.id
  tags   = { Name = "mam" }
}

locals {
  subnet_azs = ["${var.region}a", "${var.region}b"]
}

resource "aws_subnet" "public" {
  for_each                = toset(local.subnet_azs)
  vpc_id                  = aws_vpc.mam.id
  cidr_block              = cidrsubnet(aws_vpc.mam.cidr_block, 8, index(local.subnet_azs, each.value))
  availability_zone       = each.value
  map_public_ip_on_launch = true
  tags                    = { Name = "mam-public-${each.value}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.mam.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.mam.id
  }
  dynamic "route" { # the sandbox host's sandbox range -> its interface (sandbox_host.tf, docs/design/sandbox-host.md step 3)
    for_each = var.sandbox_host_enabled ? [1] : []
    content {
      cidr_block           = "${var.sandbox_host_net}.0.0/19"
      network_interface_id = aws_instance.sandbox_host[0].primary_network_interface_id
    }
  }
  dynamic "route" { # each further workspace host's slice -> its slot's interface (sandbox_pool.tf, docs/design/autoscale.md)
    for_each = var.sandbox_host_enabled ? var.sandbox_pool_slots : {}
    content {
      cidr_block           = "${route.value.net}.0.0/19"
      network_interface_id = aws_network_interface.sandbox_pool[route.key].id
    }
  }
  tags = { Name = "mam-public" }
}

resource "aws_route_table_association" "public" {
  for_each       = aws_subnet.public
  subnet_id      = each.value.id
  route_table_id = aws_route_table.public.id
}

output "public_subnets" {
  value = join(",", [for s in aws_subnet.public : s.id])
}
