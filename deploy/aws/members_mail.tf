# Members' mail identity + bounce/complaint feedback (docs/design/tooling.md T5, owner 2026-11-06). Everything here is count 0 until
# var.members_mail_domain is set, so the plan stays a no-op until a domain is set. Member mail never shares the product's
# reputation: its own identity, its OWN configuration set (reputation metrics + suppression list), its own SNS feedback topic.
# Sent through the mailgw SMTP backend with the existing SES SMTP user (ses.tf policy statement `SendAsMembers`), From = members@<domain>.
# DNS is not managed here (the recipe assumes Cloudflare): publish `members_mail_dns_records` (DKIM CNAMEs, MAIL FROM MX + SPF, DMARC) unproxied.

locals {
  members_on          = var.members_mail_domain != ""
  members_sender      = "members@${var.members_mail_domain}"
  members_from_domain = "mail.${var.members_mail_domain}"
}

resource "aws_sesv2_email_identity" "members" {
  count                  = local.members_on ? 1 : 0
  email_identity         = var.members_mail_domain
  configuration_set_name = aws_sesv2_configuration_set.members[0].configuration_set_name
  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

resource "aws_sesv2_email_identity_mail_from_attributes" "members" {
  count                  = local.members_on ? 1 : 0
  email_identity         = aws_sesv2_email_identity.members[0].email_identity
  mail_from_domain       = local.members_from_domain
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
}

resource "aws_sesv2_configuration_set" "members" {
  count                  = local.members_on ? 1 : 0
  configuration_set_name = "mam-members"
  reputation_options {
    reputation_metrics_enabled = true
  }
  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }
  sending_options {
    sending_enabled = true
  }
}

resource "aws_sns_topic" "members_feedback" {
  count = local.members_on ? 1 : 0
  name  = "mam-members-mail-feedback"
}

# SES may publish to the topic, only on behalf of this account's members configuration set.
data "aws_iam_policy_document" "members_feedback" {
  count = local.members_on ? 1 : 0
  statement {
    sid       = "SesPublishes"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.members_feedback[0].arn]
    principals {
      type        = "Service"
      identifiers = ["ses.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = [aws_sesv2_configuration_set.members[0].arn]
    }
  }
}

resource "aws_sns_topic_policy" "members_feedback" {
  count  = local.members_on ? 1 : 0
  arn    = aws_sns_topic.members_feedback[0].arn
  policy = data.aws_iam_policy_document.members_feedback[0].json
}

resource "aws_sesv2_configuration_set_event_destination" "members_feedback" {
  count                  = local.members_on ? 1 : 0
  configuration_set_name = aws_sesv2_configuration_set.members[0].configuration_set_name
  event_destination_name = "feedback"
  event_destination {
    enabled              = true
    matching_event_types = ["BOUNCE", "COMPLAINT", "REJECT"]
    sns_destination {
      topic_arn = aws_sns_topic.members_feedback[0].arn
    }
  }
  depends_on = [aws_sns_topic_policy.members_feedback]
}

# The app confirms this subscription itself (server/modules/mail-ses fetches SubscribeURL once TopicArn == MAM_MAIL_FEEDBACK_TOPIC).
resource "aws_sns_topic_subscription" "members_feedback" {
  count                  = local.members_on && var.members_feedback_url != "" ? 1 : 0
  topic_arn              = aws_sns_topic.members_feedback[0].arn
  protocol               = "https"
  endpoint               = var.members_feedback_url
  endpoint_auto_confirms = false
}

output "members_mail_dns_records" {
  description = "Cloudflare records for the members sending domain (DNS-only); empty until members_mail_domain is set."
  value = local.members_on ? concat(
    [for t in aws_sesv2_email_identity.members[0].dkim_signing_attributes[0].tokens :
    { type = "CNAME", name = "${t}._domainkey.${var.members_mail_domain}", content = "${t}.dkim.amazonses.com" }],
    [
      { type = "MX", name = local.members_from_domain, content = "feedback-smtp.${var.region}.amazonses.com", priority = 10 },
      { type = "TXT", name = local.members_from_domain, content = "v=spf1 include:amazonses.com ~all" },
    ]
  ) : []
}

output "members_feedback_topic_arn" {
  description = "Set as MAM_MAIL_FEEDBACK_TOPIC in the app env; empty until members_mail_domain is set."
  value       = local.members_on ? aws_sns_topic.members_feedback[0].arn : ""
}

output "members_mail_configuration_set" {
  description = "Set as MAM_MAIL_SES_CONFIGURATION_SET in the app env (and MAM_MAIL_GW_FROM to a members@ address of the domain)."
  value       = local.members_on ? aws_sesv2_configuration_set.members[0].configuration_set_name : ""
}
