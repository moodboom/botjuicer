# The variables WITHOUT a default name one deployment: set them in a tfvars file of your own (README.md) and pass it with
# -var-file. The ones with a default are generic sizes and switches.

variable "region" {
  description = "The AWS region everything is created in, e.g. eu-west-1."
  type        = string
}

variable "profile" {
  description = "AWS CLI profile that holds the key Terraform runs with."
  type        = string
}

variable "account_id" {
  description = "The 12-digit id of the AWS account this deployment lives in (the provider refuses any other account; bucket names end in it)."
  type        = string
}

variable "project_tag" {
  description = "Value of the Project tag put on every resource."
  type        = string
}

variable "mail_domain" {
  description = "The domain the app's account mail (sign-up confirmation, password reset) is sent from: SES identity = this domain, sender = noreply@<it>, MAIL FROM = mail.<it>."
  type        = string
}

variable "budget_monthly_usd" {
  description = "Monthly spend ceiling in USD that triggers the budget alerts. No default: it is the operator's own number (for scale: the two small instances of this recipe cost a few tens of USD a month)."
  type        = number
}

variable "alert_email" {
  description = "E-mail address the budget alerts go to."
  type        = string
}

variable "ssm_prefix" {
  description = "The SSM Parameter Store subtree the site's settings and service keys live in, with a slash at both ends. The same value as MAM_SSM_PREFIX of the deploy scripts (dev/aws-site.sh): Terraform writes the keys it makes there, the app host's role may read only that subtree."
  type        = string
  default     = "/mam/"
  validation {
    condition     = can(regex("^/[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*/$", var.ssm_prefix))
    error_message = "ssm_prefix starts and ends with a slash, e.g. /myapp/."
  }
}

variable "vpc_cidr" {
  description = "The private address range of the VPC (a /16; the two public subnets are /24 slices of it, and a pool slot's private_ip must lie inside it). Changing it on a live site replaces the VPC."
  type        = string
  default     = "10.0.0.0/16"
  validation {
    condition     = can(cidrhost(var.vpc_cidr, 0)) && endswith(var.vpc_cidr, "/16")
    error_message = "vpc_cidr is a /16 range, e.g. 10.0.0.0/16."
  }
}

variable "app_enabled" {
  description = "Create the billed app host (EC2 + Elastic IP); false destroys the host, its Elastic IP and the homes volume."
  type        = bool
  default     = true
}

variable "homes_volume_gb" {
  description = "EBS gp3 size (GiB) of the XFS member-homes volume on the app host."
  type        = number
  default     = 50
}

variable "app_instance_type" {
  description = "App host size (x86). It holds the app, the edge and the database only: the workspaces run on the sandbox host (sandbox_host.tf). A change stops and starts the instance (about 1-2 minutes with the site down; address and disks stay)."
  type        = string
  default     = "t3a.small"
}

variable "cloudflare_ipv4" {
  description = "Cloudflare's proxy ranges (https://www.cloudflare.com/ips-v4, fetched 2026-11-04): the only sources the app host admits on 443."
  type        = list(string)
  default = [
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
    "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
    "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  ]
}

variable "members_mail_domain" {
  description = "Sending domain of the managed mail tool for members (docs/design/tooling.md T5), e.g. members.example.com. \"\" = none: every members-mail resource has count 0 until a domain is set."
  type        = string
  default     = ""
}

variable "members_feedback_url" {
  description = "HTTPS URL of the app's SNS feedback route (https://<app host>/api/bp/v1/ses/feedback). \"\" = no subscription yet (apply once without it to learn the topic ARN, set MAM_MAIL_FEEDBACK_TOPIC in the app, deploy, then set this and apply again: the app confirms the subscription itself)."
  type        = string
  default     = ""
}

variable "budget_daily_usd" {
  description = "Spend ceiling in USD for ONE day that triggers the daily budget alert (raise it as members arrive). No default: the operator's own number, a little above a normal day."
  type        = number
}
