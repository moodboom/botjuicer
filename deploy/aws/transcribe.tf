# Voice input on the AWS deploy (2026-11-13): the app streams the mic WAV to Amazon Transcribe over a presigned WebSocket
# (server/modules/voice-aws/awsTranscribe.js). An IAM user that can do exactly that and nothing else; its key goes into the app env as
# MAM_TRANSCRIBE_KEY_ID / MAM_TRANSCRIBE_SECRET (SSM /mam/* on the AWS host), with MAM_TRANSCRIBE_REGION = var.region.
# Streaming has no resource ARNs, hence "*". Cost: $0.024 per audio minute (first 60 min/month free for the first year).
data "aws_iam_policy_document" "transcribe_stream" {
  statement {
    sid       = "StreamVoice"
    actions   = ["transcribe:StartStreamTranscriptionWebSocket"]
    resources = ["*"]
  }
}

resource "aws_iam_user" "transcribe" {
  name = "mam-transcribe"
}

resource "aws_iam_user_policy" "transcribe" {
  name   = "mam-transcribe-stream"
  user   = aws_iam_user.transcribe.name
  policy = data.aws_iam_policy_document.transcribe_stream.json
}

resource "aws_iam_access_key" "transcribe" {
  user = aws_iam_user.transcribe.name
  lifecycle {
    create_before_destroy = true
  }
}

# The key goes straight into SSM /mam/* (dev/app-deploy.sh renders it into the app's env): a rotation is one apply -replace + one deploy.
resource "aws_ssm_parameter" "transcribe" {
  for_each = toset(["MAM_TRANSCRIBE_KEY_ID", "MAM_TRANSCRIBE_SECRET"])
  name     = "${var.ssm_prefix}${each.key}"
  type     = "SecureString"
  value = {
    MAM_TRANSCRIBE_KEY_ID = aws_iam_access_key.transcribe.id
    MAM_TRANSCRIBE_SECRET = aws_iam_access_key.transcribe.secret
  }[each.key]
}

output "transcribe_key_id" {
  value = aws_iam_access_key.transcribe.id
}

output "transcribe_secret" {
  value     = aws_iam_access_key.transcribe.secret
  sensitive = true
}
