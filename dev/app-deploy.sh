#!/usr/bin/env bash
# dev/app-deploy.sh — roll the prod stack on the AWS app box from here, over SSM Run Command (no SSH, no git on the box).
#
#   Ships deploy/compose/{compose.yml,nginx.conf,litestream.yml} (gzipped, base64-inlined) into /opt/mam, renders
#   app.env from the site's SSM subtree (MAM_SSM_PREFIX, e.g. /mam/: param name after the prefix = env var, e.g. /mam/MAM_SMTP_URL; the certs/ subtree is excluded),
#   writes certs/origin.pem + origin.key + origin-pull-ca.pem from <prefix>certs/<the same names> (the last one: dev/origin-pull.sh), ECR login, `compose pull && up -d`, `compose ps`.
#   .env gets MAM_APP_IMAGE, MAM_SANDBOX_IMAGE (default: the app image's repo with mam-sandbox), MAM_DOCKER_GID, COMPOSE_PROFILES=nginx,litestream,
#   MAM_LITESTREAM_URL and, when /srv/mam-homes is an XFS mount (deploy/aws/app.tf),
#   MAM_SANDBOX_HOMES + MAM_SANDBOX_HOMES_DEVICE. Run deploy/build.sh --registry <account>.dkr.ecr.<region>.amazonaws.com --push first so the registry has the image. Needs the site's AWS profile and the box up (infra app_enabled).
#
#   THE SITE'S VALUES (region, CLI profile, SSM prefix, litestream address, private modules, legal text, public address) come from the
#   environment, else from the site file: MAM_SITE_FILE, else the site the overlay names (dev/aws-site.sh; deploy/site-values.sh). None is built in.
#   A site file there must be: backend.hcl and pins.env are read from its directory; MAM_LEGAL_SRC names the directory of the legal text.
#
#   REMOTE SANDBOXES (docs/design/sandbox-host.md step 5): when the terraform switch homes_on_sandbox_host is on, this script first runs
#   dev/sandbox-host-deploy.sh (the sandbox host gets the same image: its proxy's policy must know what this app sends), ships
#   deploy/compose/remote-sandboxes.yml too, writes the app's client certificate from SSM <prefix>certs/dockerhost-* into
#   /opt/mam/docker-tls, and gives the app the sandbox host's address and ITS homes device. No sandbox image is pulled here then.
#
#   dev/app-deploy.sh
#   MAM_APP_INSTANCE=i-... dev/app-deploy.sh      # skip the terraform output lookup
#   MAM_DEPLOY_DRY=1 MAM_APP_INSTANCE=i-0 MAM_APP_IMAGE=<registry>/mam-app:x MAM_SANDBOXES_REMOTE=true dev/app-deploy.sh
#                                                 # build the command and print its size, send nothing, touch nothing (no aws, no terraform)
#
#   SIZE: everything is ONE Run Command whose script holds the shipped files gzipped and base64-inlined. SSM refuses a command whose parameters plus
#   document pass about 97 KB ("MaxDocumentSizeExceeded"). The script stops before sending when the command passes MAM_DEPLOY_MAX_BYTES
#   (default 90000) and names the biggest payloads; the way out then is to ship the files through S3 instead of inlining them
#   (the biggest one is edge/maintenance.html with its inlined picture).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# deploy/aws/HOLD: no deploy to AWS while this file exists (it holds the reason). Lift the hold by removing the file in a commit.
if [ -f "$ROOT/deploy/aws/HOLD" ]; then echo "AWS deploy is on hold: $(cat "$ROOT/deploy/aws/HOLD")" >&2; exit 3; fi
. "$ROOT/dev/aws-site.sh"   # the site file and its values (the environment wins over the file)
# This is the script of the AWS recipe (deploy/aws) and it needs a site DIRECTORY: the site file (MAM_SITE_FILE, format: deploy/site-values.sh),
# beside it `backend.hcl` (Terraform's backend, read on the first use of a clone) and, when the site pins settings, `pins.env`; and the
# site's terms.md + privacy.md in MAM_LEGAL_SRC (default: site/sites/$MAM_SITE_LEGAL/legal of this checkout).
[ -n "${MAM_SITE_FILE:-}" ] && [ -f "$MAM_SITE_FILE" ] || { echo "app-deploy: no site file. Set MAM_SITE_FILE to the site.env of your site's directory (deploy/aws/README.md; format: deploy/site-values.sh); backend.hcl and pins.env are read from beside it" >&2; exit 2; }
for k in MAM_AWS_PROFILE MAM_AWS_REGION MAM_SSM_PREFIX MAM_LITESTREAM_URL MAM_SITE_LEGAL MAM_SITE_URL; do
	[ -n "${!k:-}" ] || { echo "app-deploy: $k is not set (environment or the site file${MAM_SITE_FILE:+ $MAM_SITE_FILE})" >&2; exit 2; }
done
SSM="$MAM_SSM_PREFIX"; case "$SSM" in /*/) ;; *) echo "app-deploy: MAM_SSM_PREFIX must start and end with a slash" >&2; exit 2 ;; esac
case "$SSM" in *[!A-Za-z0-9_/-]*) echo "app-deploy: bad MAM_SSM_PREFIX" >&2; exit 2 ;; esac
PROFILE="${AWS_PROFILE:-$MAM_AWS_PROFILE}"; REGION="${AWS_REGION:-$MAM_AWS_REGION}"
AWS="aws --profile $PROFILE --region $REGION"
TF="terraform -chdir=$ROOT/deploy/aws"
export AWS_PROFILE="$PROFILE"   # terraform's s3/aws backend and provider
# A clone that never ran terraform (a second seat) has no .terraform: init reads the backend and fetches providers, it changes nothing in AWS.
DRY="${MAM_DEPLOY_DRY:-}"
[ -n "$DRY" ] || [ -d "$ROOT/deploy/aws/.terraform" ] || { echo "== terraform init (first use of this clone)"; $TF init -input=false -backend-config="$(cd "$(dirname "$MAM_SITE_FILE")" && pwd)/backend.hcl" >/dev/null; }
INSTANCE="${MAM_APP_INSTANCE:-$(timeout 30s $TF output -raw app_instance_id)}"
IMAGE="${MAM_APP_IMAGE:-$(timeout 30s $TF output -raw app_image)}"
SANDBOX_IMAGE="${MAM_SANDBOX_IMAGE:-${IMAGE%/*}/mam-sandbox:latest}"
# every image variant the tools registry names (server/lib/tools.json), same naming as deploy/build.sh: <repo>-<variant>:<tag>
VARIANTS="$(node -e 'import(process.argv[1]).then((m) => console.log(m.variants().join(" ")))' "$ROOT/server/lib/toolsRegistry.js")"
SANDBOX_IMAGES="$SANDBOX_IMAGE"; for v in $VARIANTS; do SANDBOX_IMAGES="$SANDBOX_IMAGES ${SANDBOX_IMAGE%:*}-$v:${SANDBOX_IMAGE##*:}"; done
LITESTREAM_URL="$MAM_LITESTREAM_URL"
C="$ROOT/deploy/compose"
# The site's private modules (site/ext/<name>/index.js; docs/modules.md): shipped into /opt/mam/site/ext, mounted at /app/site/ext, named by MAM_MODULE_DIRS.
SITE_MODULES=""; MODULE_DIRS=""
for m in ${MAM_SITE_MODULES-}; do if [ -f "$ROOT/site/ext/$m/index.js" ]; then SITE_MODULES="$SITE_MODULES $m"; MODULE_DIRS="${MODULE_DIRS:+$MODULE_DIRS:}/app/site/ext/$m"; fi; done
MODULES_SHIP=""; [ -z "$SITE_MODULES" ] || MODULES_SHIP="echo $(tar -C "$ROOT/site/ext" --exclude=test --exclude=tools --exclude=README.md --owner=0 --group=0 --mode=a+rX,go-w -czf - $SITE_MODULES | base64 -w0) | base64 -d | tar -xzf - -C site/ext"
L="${MAM_LEGAL_SRC:-$ROOT/site/sites/$MAM_SITE_LEGAL/legal}"   # this site's terms.md + privacy.md (server/pages/legal.js), shipped to /opt/mam/legal
# The site's pinned settings (pins.env next to its site file): shipped as site-pins.env, which compose.yml reads BEFORE app.env (SSM wins).
PINS="$(dirname "$MAM_SITE_FILE")/pins.env"; PINS_SHIP="rm -f site-pins.env"
if [ -f "$PINS" ]; then
	grep -vE '^(#.*|[A-Z][A-Z0-9_]*=[A-Za-z0-9._:/@,+-]*|)$' "$PINS" >/dev/null && { echo "$PINS: only KEY=value lines of plain characters (no quotes, no spaces) and # comments" >&2; exit 1; }
	PINS_SHIP="echo $(grep -v '^#' "$PINS" | gzip -9c | base64 -w0) | base64 -d | gunzip > site-pins.env.new && mv site-pins.env.new site-pins.env"
fi
[ -s "$L/terms.md" ] && [ -s "$L/privacy.md" ] || { echo "no terms.md + privacy.md in $L (MAM_LEGAL_SRC names another directory): the site would lose its /terms/ and /privacy/ pages" >&2; exit 1; }
case "$INSTANCE" in i-*) ;; *) echo "no app instance ('$INSTANCE'): is app_enabled on and applied?" >&2; exit 1;; esac

gz64() { gzip -9c "$1" | base64 -w0; }   # every shipped file travels gzipped (the SIZE note at the top)
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
REMOTE_SB="${MAM_SANDBOXES_REMOTE:-$(timeout 30s $TF output -raw homes_on_sandbox_host 2>/dev/null || echo false)}"
SBH_ADDR=""; HOMES_DEV=""; SB_RUNTIME=""; ID_SHIFT=0
if [ "$REMOTE_SB" = true ] && [ -n "$DRY" ]; then
	SBH_ADDR=10.0.0.000; HOMES_DEV=/dev/nvme1n1; ID_SHIFT=100000; SB_RUNTIME="${MAM_SANDBOX_RUNTIME-}"   # stand-ins of the real lengths
elif [ "$REMOTE_SB" = true ]; then
	SBH_ADDR="$(timeout 30s $TF output -raw sandbox_host_private_ip)"
	SB_RUNTIME="${MAM_SANDBOX_RUNTIME-$(timeout 30s $TF output -raw sandbox_runtime 2>/dev/null || true)}"   # step 7: runsc = gVisor there; both sides get the same value
	export MAM_SANDBOX_RUNTIME="$SB_RUNTIME"
	echo "== sandbox host first"
	MAM_APP_IMAGE="$IMAGE" MAM_SANDBOX_IMAGE="$SANDBOX_IMAGE" bash "$ROOT/dev/sandbox-host-deploy.sh" | tee "$tmp/sbh.log"
	HOMES_DEV="$(sed -n 's/^HOMES_DEVICE=\(\/dev\/[A-Za-z0-9]*\)$/\1/p' "$tmp/sbh.log" | tail -1)"
	ID_SHIFT="$(sed -n 's/^ID_SHIFT=\([0-9]*\)$/\1/p' "$tmp/sbh.log" | tail -1)"; ID_SHIFT="${ID_SHIFT:-0}"   # user-namespace remapping there (0 = none); both sides get the same value
	[ -n "$SBH_ADDR" ] && [ -n "$HOMES_DEV" ] || { echo "remote sandboxes: the sandbox host reports no mounted homes volume (or has no address)" >&2; exit 1; }
	# every further workspace host made by hand gets the same image before the app does (docs/design/autoscale.md); no pool = nothing
	MAM_APP_IMAGE="$IMAGE" MAM_SANDBOX_IMAGE="$SANDBOX_IMAGE" bash "$ROOT/dev/sandbox-pool-deploy.sh"
	echo "== app host (sandboxes on $SBH_ADDR, homes on its $HOMES_DEV)"
fi
cat > "$tmp/remote.sh" <<REMOTE
set -euo pipefail
export AWS_DEFAULT_REGION=$REGION
mkdir -p /opt/mam/certs
cd /opt/mam
rm -rf nginx compose.prod.yml
echo $(gz64 "$C/compose.yml") | base64 -d | gunzip > compose.yml
echo $(gz64 "$C/nginx.conf") | base64 -d | gunzip > nginx.conf
echo $(gz64 "$C/litestream.yml") | base64 -d | gunzip > litestream.yml
REMOTE_SB='$REMOTE_SB'
if [ "\$REMOTE_SB" = true ]; then
  echo $(gz64 "$C/remote-sandboxes.yml") | base64 -d | gunzip > remote-sandboxes.yml
  if mountpoint -q /srv/mam-homes; then echo "remote sandboxes, but /srv/mam-homes is still mounted HERE: the homes volume has not moved" >&2; exit 1; fi
else
  rm -f remote-sandboxes.yml
fi
mkdir -p edge legal
echo $(gzip -9c "$L/terms.md" | base64 -w0) | base64 -d | gunzip > legal/terms.md.new && mv legal/terms.md.new legal/terms.md
echo $(gzip -9c "$L/privacy.md" | base64 -w0) | base64 -d | gunzip > legal/privacy.md.new && mv legal/privacy.md.new legal/privacy.md
echo $(gz64 "$C/edge/maintenance.html") | base64 -d | gunzip > edge/maintenance.html
$PINS_SHIP
mkdir -p site/ext   # never removed: the running app has it mounted
$MODULES_SHIP
{
  echo 'COMPOSE_PROFILES=nginx,litestream'
  echo 'MAM_APP_IMAGE=$IMAGE'
  echo 'MAM_SANDBOX_IMAGE=$SANDBOX_IMAGE'
  echo "MAM_DOCKER_GID=\$(getent group docker | cut -d: -f3)"
  echo 'MAM_LITESTREAM_URL=$LITESTREAM_URL'
  [ -z '$MODULE_DIRS' ] || { echo MAM_SITE_EXT_HOST=/opt/mam/site/ext; echo 'MAM_MODULE_DIRS=$MODULE_DIRS'; }
  echo MAM_LEGAL_DIR_HOST=/opt/mam/legal
  if [ "\$REMOTE_SB" = true ]; then
    echo COMPOSE_FILE=compose.yml:remote-sandboxes.yml
    echo 'MAM_SANDBOXHOST_ADDR=$SBH_ADDR'
    echo 'MAM_SANDBOX_RUNTIME=$SB_RUNTIME'
    [ '$ID_SHIFT' = 0 ] || echo MAM_SANDBOX_ID_SHIFT=$ID_SHIFT
    [ '$SB_RUNTIME' != runsc ] || echo MAM_SANDBOX_RESOLV=/opt/mam/sandbox-resolv.conf   # the sandbox host's file (dev/sandbox-host-deploy.sh)
    echo MAM_SANDBOX_HOMES=/srv/mam-homes
    echo MAM_SANDBOX_HOMES_DEVICE=LABEL=mam-homes   # the sandbox host's proxy resolves it (the name there was $HOMES_DEV at this deploy)
  elif mountpoint -q /srv/mam-homes; then
    echo MAM_SANDBOX_HOMES=/srv/mam-homes
    echo "MAM_SANDBOX_HOMES_DEVICE=\$(findmnt -no SOURCE /srv/mam-homes)"
  fi
} > .env
umask 077
aws ssm get-parameters-by-path --path $SSM --recursive --with-decryption --output json > /tmp/mam-params.json
python3 - <<'PY'
import json, os
ps = json.load(open('/tmp/mam-params.json'))['Parameters']
lines = []
for p in ps:
    name = p['Name'][len('$SSM'):]
    if name.startswith('certs/'):
        continue
    v = p['Value']
    assert "'" not in v and '\n' not in v, name + ': value needs a quote or newline env_file cannot carry'
    lines.append("%s='%s'" % (name, v))   # single-quoted: no \$ interpolation, no " #" comment trap
open('app.env', 'w').write('\n'.join(lines) + '\n')
for n in ('origin.pem', 'origin.key', 'origin-pull-ca.pem'):   # the last: dev/origin-pull.sh setup
    m = [p for p in ps if p['Name'] == '${SSM}certs/' + n]
    assert m, 'missing SSM parameter ${SSM}certs/' + n
    open('certs/' + n, 'w').write(m[0]['Value'].rstrip('\n') + '\n')
if os.path.exists('remote-sandboxes.yml'):   # the app's client pair for the sandbox host's docker proxy
    os.makedirs('docker-tls', exist_ok=True)
    for n in ('ca.crt', 'client.crt', 'client.key'):
        m = [p for p in ps if p['Name'] == '${SSM}certs/dockerhost-' + n]
        assert m, 'missing SSM parameter ${SSM}certs/dockerhost-' + n + ' (dev/sandbox-host-deploy.sh writes them)'
        open('docker-tls/' + n, 'w').write(m[0]['Value'].rstrip('\n') + '\n')
PY
if [ -d docker-tls ]; then chown -R 1000:1000 docker-tls; chmod 700 docker-tls; chmod 600 docker-tls/client.key; fi
rm -f /tmp/mam-params.json
chmod 600 app.env certs/origin.key
# automatic security updates + docker keeping containers through its own restart (deploy/aws/host-updates.sh; never stops a deploy)
echo $(gz64 "$ROOT/deploy/aws/host-updates.sh") | base64 -d | gunzip | bash || echo "security updates: the setup FAILED on this machine" >&2
MAM_APP_IMAGE='$IMAGE'
aws ecr get-login-password | docker login --username AWS --password-stdin "\${MAM_APP_IMAGE%%/*}" 2>&1 | tail -1
docker compose pull -q
[ "\$REMOTE_SB" = true ] || for img in $SANDBOX_IMAGES; do docker pull -q "\$img"; done
# THE ROLL (2026-11-29, same shape as deploy/roll.sh): everything that can happen before the app stops answering happens before, the
# edge is never taken down, and only the app container is replaced. Outage = the app's own restart; nginx answers 503 maintenance.
if [ -z "\$(docker compose ps -q app 2>/dev/null)" ] || [ -z "\$(docker compose ps -q nginx 2>/dev/null)" ]; then
  docker compose up -d --remove-orphans   # first install (or a stack that is down): the plain bring-up, restore first
else
  side="\$(docker compose config --services | grep -v -x -e app -e nginx -e restore | tr '\n' ' ')"
  docker compose up -d --no-deps \$side 2>&1 | tail -2
  # nginx: recreated only when its own definition changed; its config and the origin certificate are read at start or RELOAD (a new
  # certificate in SSM was not served until this reload existed, 2026-11-27). A reload keeps open WebSockets on the old workers.
  docker compose up -d --no-deps nginx 2>&1 | tail -1
  if docker compose exec -T nginx nginx -t 2>/dev/null; then docker compose exec -T nginx nginx -s reload; else echo "nginx: the new config does not parse - NOT reloaded, the old one keeps serving" >&2; docker compose exec -T nginx nginx -t || true; fi
  t0=\$(date +%s.%N)
  docker compose up -d --no-deps ${MAM_DEPLOY_FORCE:+--force-recreate} app 2>&1 | tail -1   # MAM_DEPLOY_FORCE=1: replace the app even when nothing changed (to measure a roll)
fi
ok=0
for i in \$(seq 1 600); do
  [ "\$(curl -sk -o /dev/null -m 2 -w '%{http_code}' https://localhost/healthz || true)" = 200 ] && { ok=1; break; }
  sleep 0.2
done
[ -n "\${t0:-}" ] && echo "== app replaced: healthz \$([ \$ok = 1 ] && echo 200 || echo NOT-200) after \$(awk -v a="\$t0" -v b="\$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }') s (includes the image swap; nginx stayed up)"
docker compose up -d --remove-orphans 2>&1 | tail -1   # converge: a no-op after the targeted steps
if [ "\$REMOTE_SB" = true ]; then
  # sandboxes run on the sandbox host: this machine's docker proxy and egress guard go (the guard's rules, on bridges that hold no
  # sandbox, last until the next boot), and so does every image no container here uses (sandbox images, older app images; the
  # registry keeps them)
  gone="\$(for svc in dockerproxy netguard; do docker ps -aq --filter label=com.docker.compose.project=mam --filter label=com.docker.compose.service=\$svc; done)"
  [ -z "\$gone" ] || { docker rm -f \$gone >/dev/null && echo "removed here: docker proxy + egress guard"; }
  docker image prune -af 2>/dev/null | tail -1
fi
[ \$ok != 1 ] || { echo $(sed '/^[[:space:]]*#/d' "$ROOT/deploy/prune.sh" | gzip -9c | base64 -w0) | base64 -d | gunzip > prune.sh; MAM_PRUNE_DANGLING=1 setsid nohup bash prune.sh </dev/null >prune.log 2>&1 & }   # retention (deploy/prune.sh), detached: never slows or fails a deploy
docker compose ps
[ \$ok = 1 ]
REMOTE
python3 -c 'import json,sys; print(json.dumps({"commands": [open(sys.argv[1]).read()], "executionTimeout": ["900"]}))' "$tmp/remote.sh" > "$tmp/params.json"
# the size guard (see SIZE at the top): the JSON-encoded parameters are what SSM counts
SIZE=$(wc -c < "$tmp/params.json"); MAX="${MAM_DEPLOY_MAX_BYTES:-90000}"
echo "command size: $SIZE bytes as sent ($(wc -c < "$tmp/remote.sh") the script alone); SSM refuses above about 97000, this script above $MAX"
if [ -n "$DRY" ] || [ "$SIZE" -gt "$MAX" ]; then
	echo "the biggest lines of the script (bytes, how the line ends):"; awk '{ n = length($0); print n, substr($0, n > 70 ? n - 70 : 1) }' "$tmp/remote.sh" | sort -rn | awk 'NR <= 6' | sed 's/ [A-Za-z0-9+\/=]*| base64 -d/ ...| base64 -d/'
	[ -n "$DRY" ] && { echo "dry run: nothing sent"; exit 0; }
	echo "REFUSED: the command is too big for one SSM Run Command; nothing was sent" >&2; exit 1
fi

# What a visitor sees: poll the public /healthz every 0.5 s through the roll and report the longest run of non-200 answers.
PROBE_URL="${MAM_DEPLOY_PROBE_URL:-${MAM_SITE_URL%/}/healthz}"
( while :; do printf '%s %s\n' "$(date +%s.%N)" "$(curl -s -o /dev/null -m 3 -w '%{http_code}' "$PROBE_URL" || true)"; sleep 0.5; done ) > "$tmp/probe.log" 2>/dev/null &
probe_pid=$!
trap 'kill $probe_pid 2>/dev/null || true; rm -rf "$tmp"' EXIT
cid="$(timeout 30s $AWS ssm send-command --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
	--comment "mam app-deploy $(git -C "$ROOT" rev-parse --short HEAD)" --parameters "file://$tmp/params.json" \
	--query 'Command.CommandId' --output text)"
echo "command: $cid on $INSTANCE ($IMAGE)"

status=InProgress; t=0
while { [ "$status" = InProgress ] || [ "$status" = Pending ]; } && [ $t -lt 900 ]; do
	sleep 5; t=$((t+5))
	status="$(timeout 20s $AWS ssm get-command-invocation --command-id "$cid" --instance-id "$INSTANCE" --query Status --output text 2>/dev/null || echo Pending)"
done
echo "result: $status"
kill "$probe_pid" 2>/dev/null || true
awk '{ if ($2 != "200") { if (!s) s = $1; e = $1; bad[$2]++ } else if (s) { d = e - s + 0.5; if (d > max) max = d; s = 0 } }
  END { if (s) { d = e - s + 0.5; if (d > max) max = d } printf "== seen from outside (%s): longest outage %.1f s", url, max + 0; for (c in bad) printf ", %d x HTTP %s", bad[c], c; print "" }' url="$PROBE_URL" "$tmp/probe.log"
timeout 20s $AWS ssm get-command-invocation --command-id "$cid" --instance-id "$INSTANCE" \
	--query '[StandardOutputContent,StandardErrorContent]' --output text | tail -60
[ "$status" = Success ]
