#!/usr/bin/env bash
# dev/aws-site.sh - sourced by the dev/ scripts that talk to an AWS deploy (deploy/aws): sets PROFILE, REGION and AWS (the CLI with
# both). The two values are the install's own, none is built in: AWS_PROFILE / AWS_REGION, else MAM_AWS_PROFILE / MAM_AWS_REGION from
# the environment, else from the site file (MAM_SITE_FILE; without it, the site that the overlay's one-line file site/aws-site
# names, when the checkout has one; format: deploy/site-values.sh). The caller sets ROOT (the checkout) first. Every other KEY of the site file that is not already
# set becomes a shell variable too (mam_site_load), so a script can read its own site values after sourcing this.
if [ -z "${MAM_SITE_FILE:-}" ] && [ -r "$ROOT/site/aws-site" ]; then
	_s="$(head -1 "$ROOT/site/aws-site" | tr -cd 'A-Za-z0-9_-')"
	[ -z "$_s" ] || MAM_SITE_FILE="$ROOT/site/sites/$_s/site.env"
fi
. "$ROOT/deploy/site-values.sh"; mam_site_load || exit 2
PROFILE="${AWS_PROFILE:-${MAM_AWS_PROFILE:-}}"; REGION="${AWS_REGION:-${MAM_AWS_REGION:-}}"
if [ -z "$PROFILE" ] || [ -z "$REGION" ]; then
	echo "$(basename "$0"): no AWS profile or region: set AWS_PROFILE and AWS_REGION, or MAM_AWS_PROFILE and MAM_AWS_REGION (environment or the site file, MAM_SITE_FILE)" >&2; exit 2
fi
AWS="aws --profile $PROFILE --region $REGION"
# The site's SSM subtree, for the scripts that read or write a parameter: MAM_SSM_PREFIX (environment or the site file), with both slashes.
mam_ssm_prefix() {
	case "${MAM_SSM_PREFIX:-}" in /*/) ;; *) echo "$(basename "$0"): MAM_SSM_PREFIX is not set or has no slash at both ends (environment or the site file, e.g. /myapp/)" >&2; return 2 ;; esac
	case "$MAM_SSM_PREFIX" in *[!A-Za-z0-9_/-]*) echo "$(basename "$0"): bad MAM_SSM_PREFIX" >&2; return 2 ;; esac
	printf '%s' "$MAM_SSM_PREFIX"
}
