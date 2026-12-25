# Outgoing mail (SES, sender noreply@<var.mail_domain>): signup confirmations and password resets.
# The app sends over SES SMTP (nodemailer, MAM_SMTP_URL = smtps://<user>:<pass>@email-smtp.<region>.amazonaws.com:465).
# DNS lives in Cloudflare, not here: publish the records in `ses_dns_records` (DKIM CNAMEs, MAIL FROM MX + SPF, DMARC)
# with DNS-only (unproxied) entries. Production access (leaving the SES sandbox) is an account setting requested once
# with `aws sesv2 put-account-details` (see node-app skill "Mail").

locals {
  mail_domain      = var.mail_domain
  mail_from_domain = "mail.${var.mail_domain}"
  mail_sender      = "noreply@${var.mail_domain}"
}

resource "aws_sesv2_email_identity" "mail" {
  email_identity         = local.mail_domain
  configuration_set_name = aws_sesv2_configuration_set.mail.configuration_set_name # every send from this identity uses it
  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

resource "aws_sesv2_email_identity_mail_from_attributes" "mail" {
  email_identity         = aws_sesv2_email_identity.mail.email_identity
  mail_from_domain       = local.mail_from_domain
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
}

# Bounce/complaint handling: hard bounces and complaints go on the
# account suppression list (SES never mails that address again) and the default configuration set tracks reputation
# metrics (bounce/complaint rates in CloudWatch). No SNS alert email: the metrics are the record.
resource "aws_sesv2_account_suppression_attributes" "mail" {
  suppressed_reasons = ["BOUNCE", "COMPLAINT"]
}

resource "aws_sesv2_configuration_set" "mail" {
  configuration_set_name = "mam-mail"
  reputation_options {
    reputation_metrics_enabled = true
  }
  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }
  sending_options {
    sending_enabled = true
  }
  # AWS reports a default delivery_options block (max_delivery_seconds 0) that we never set: without this every plan shows the
  # set as changed, and the two send policies that reference its ARN as "known after apply" (seen 2026-11-29, provider 6.70).
  lifecycle {
    ignore_changes = [delivery_options]
  }
}

# SMTP credentials: an IAM user that can only send as the sender address, from this identity.
data "aws_iam_policy_document" "ses_send" {
  statement {
    sid       = "SendAsNoreply"
    actions   = ["ses:SendRawEmail", "ses:SendEmail"]
    resources = [aws_sesv2_email_identity.mail.arn, aws_sesv2_configuration_set.mail.arn] # SES checks both on every send
    condition {
      test     = "StringEquals"
      variable = "ses:FromAddress"
      values   = [local.mail_sender]
    }
  }
  # Members' mail (T5): the same SMTP user may also send as members@<members_mail_domain> through ITS identity and configuration set only.
  dynamic "statement" {
    for_each = local.members_on ? [1] : []
    content {
      sid       = "SendAsMembers"
      actions   = ["ses:SendRawEmail", "ses:SendEmail"]
      resources = [aws_sesv2_email_identity.members[0].arn, aws_sesv2_configuration_set.members[0].arn]
      condition {
        test     = "StringEquals"
        variable = "ses:FromAddress"
        values   = [local.members_sender]
      }
    }
  }
}

resource "aws_iam_user" "ses_smtp" {
  name = "mam-ses-smtp"
}

resource "aws_iam_user_policy" "ses_smtp" {
  name   = "mam-ses-send"
  user   = aws_iam_user.ses_smtp.name
  policy = data.aws_iam_policy_document.ses_send.json
}

# ROTATE (dev/rotate-keys.sh): terraform apply -replace=aws_iam_access_key.ses_smtp makes the new key, rewrites the parameter below
# and deletes the old key; the app has the new one after dev/app-deploy.sh. A second deploy whose app.env carries the same URL is updated by the script.
resource "aws_iam_access_key" "ses_smtp" {
  user = aws_iam_user.ses_smtp.name
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_ssm_parameter" "smtp_url" {
  name  = "${var.ssm_prefix}MAM_SMTP_URL"
  type  = "SecureString"
  value = "smtps://${aws_iam_access_key.ses_smtp.id}:${urlencode(aws_iam_access_key.ses_smtp.ses_smtp_password_v4)}@email-smtp.${var.region}.amazonaws.com:465"
}

output "ses_dns_records" {
  value = concat(
    [for t in aws_sesv2_email_identity.mail.dkim_signing_attributes[0].tokens :
    { type = "CNAME", name = "${t}._domainkey.${local.mail_domain}", content = "${t}.dkim.amazonses.com" }],
    [
      { type = "MX", name = local.mail_from_domain, content = "feedback-smtp.${var.region}.amazonses.com", priority = 10 },
      { type = "TXT", name = local.mail_from_domain, content = "v=spf1 include:amazonses.com ~all" },
      { type = "TXT", name = "_dmarc.${local.mail_domain}", content = "v=DMARC1; p=quarantine; adkim=r; aspf=r" },
    ]
  )
}

output "ses_smtp_username" {
  value = aws_iam_access_key.ses_smtp.id
}

output "ses_smtp_password" {
  value     = aws_iam_access_key.ses_smtp.ses_smtp_password_v4
  sensitive = true
}
