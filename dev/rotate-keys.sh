#!/usr/bin/env bash
# dev/rotate-keys.sh: replace the three narrow service keys of the AWS deploy - mail (SES SMTP, user mam-ses-smtp), voice (mam-transcribe)
# and the workspace host's power switch (mam-sandbox-power). Terraform makes each new key, rewrites its SSM parameters (under MAM_SSM_PREFIX) and deletes
# the old key (deploy/aws/{ses,transcribe,sandbox_host}.tf); the running app still holds the OLD, now dead, keys until dev/app-deploy.sh
# has run, so this script runs it right away (about 2 minutes in which mail, voice and waking a stopped workspace host fail on the AWS site).
# A second site of the install whose compose app.env carries the same mail URL (MAM_ROTATE_MIRROR_SITE=<name>, environment or the site
# file: its site/sites/<name>/site.env gives the host and directory, MAM_ROLL_HOST and MAM_ROLL_DIR) gets its line rewritten in place,
# the value travelling on stdin; it is picked up by that site's next roll. Not set = there is no such site, the step is skipped.
# The AWS profile and region are the site's own (dev/aws-site.sh).
#
#   dev/rotate-keys.sh                 # all three, then the deploy
#   dev/rotate-keys.sh mail voice      # only those (names: mail voice power)
#   MAM_ROTATE_NO_DEPLOY=1 ...         # leave the deploy to the caller (run it at once)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/dev/aws-site.sh"; export AWS_PROFILE="$PROFILE"
TF="terraform -chdir=$ROOT/deploy/aws"
# the site values of deploy/aws (its README): every plan / apply needs them. MAM_TFVARS, else terraform.tfvars beside the site file, else terraform.tfvars in deploy/aws
TFVARS="${MAM_TFVARS:-}"; [ -n "$TFVARS" ] || { if [ -n "${MAM_SITE_FILE:-}" ]; then TFVARS="$(dirname "$MAM_SITE_FILE")/terraform.tfvars"; else TFVARS="$ROOT/deploy/aws/terraform.tfvars"; fi; }
[ -f "$TFVARS" ] || { echo "rotate-keys: no terraform variables file at $TFVARS: set MAM_TFVARS to the file your deploy/aws plans use" >&2; exit 2; }
SSM="$(mam_ssm_prefix)" || exit 2
HOST=""; DIR=""; MIRROR="${MAM_ROTATE_MIRROR_SITE:-}"
if [ -n "$MIRROR" ]; then
	case "$MIRROR" in *[!A-Za-z0-9_-]*) echo "rotate-keys: bad MAM_ROTATE_MIRROR_SITE" >&2; exit 2 ;; esac
	HOST="$(mam_site_get "$ROOT/site/sites/$MIRROR/site.env" MAM_ROLL_HOST)"; DIR="$(mam_site_get "$ROOT/site/sites/$MIRROR/site.env" MAM_ROLL_DIR)"
	[ -n "$HOST" ] && [ -n "$DIR" ] || { echo "rotate-keys: site/sites/$MIRROR/site.env names no MAM_ROLL_HOST / MAM_ROLL_DIR" >&2; exit 2; }
fi
[ $# -gt 0 ] || set -- mail voice power
args=(); mail=0
for k in "$@"; do
	case "$k" in
		mail) args+=("-replace=aws_iam_access_key.ses_smtp"); mail=1 ;;
		voice) args+=("-replace=aws_iam_access_key.transcribe") ;;
		power) args+=("-replace=aws_iam_access_key.sandbox_power[0]") ;;
		*) echo "unknown key '$k' (mail, voice, power)" >&2; exit 2 ;;
	esac
done
keys() { for u in mam-ses-smtp mam-transcribe mam-sandbox-power; do timeout 20s aws iam list-access-keys --user-name "$u" --query 'AccessKeyMetadata[].[UserName,CreateDate,Status]' --output text; done; }
echo "== before"; keys
timeout 300s $TF apply -input=false -no-color -auto-approve -var-file="$TFVARS" "${args[@]}" 2>&1 | grep -E '^Apply complete|Error|must be replaced|: Creation complete|: Destruction complete' | cut -c1-160
echo "== after"; keys
if [ "$mail" = 1 ] && [ -n "$MIRROR" ]; then
	timeout 20s aws --region "$REGION" ssm get-parameter --name "${SSM}MAM_SMTP_URL" --with-decryption --query Parameter.Value --output text \
		| timeout 20s ssh -o BatchMode=yes "$HOST" "cd '$DIR/deploy/compose' && python3 -c '
import sys
v = sys.stdin.read().strip()
assert v.startswith(\"smtps://\") and \"\\n\" not in v
p = \"app.env\"; lines = open(p).read().split(\"\\n\")
n = [i for i, l in enumerate(lines) if l.startswith(\"MAM_SMTP_URL=\")]
if len(n) != 1: sys.exit(\"$HOST app.env: %d MAM_SMTP_URL lines, left alone\" % len(n))
q = lines[n[0]][len(\"MAM_SMTP_URL=\"):][:1]; q = q if q in (chr(39), chr(34)) else \"\"
lines[n[0]] = \"MAM_SMTP_URL=\" + q + v + q
text = \"\\n\".join(lines)
open(p, \"w\").write(text)
print(\"$HOST app.env: MAM_SMTP_URL rewritten (live at the next roll there)\")
'"
fi
[ -z "${MAM_ROTATE_NO_DEPLOY:-}" ] || { echo "NOT deployed: run dev/app-deploy.sh now"; exit 0; }
bash "$ROOT/dev/app-deploy.sh" 2>&1 | grep -E '^== |^result:' | cut -c1-200
