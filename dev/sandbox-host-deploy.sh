#!/usr/bin/env bash
# dev/sandbox-host-deploy.sh: ship and start the SANDBOX HOST stack (deploy/compose/sandboxhost.yml: dockerproxy over mutual TLS +
# netguard + the two sandbox bridges) on the AWS sandbox host, over SSM Run Command. docs/design/sandbox-host.md step 2.
# The app host and the public site are NOT touched by this script.
#
#   dev/sandbox-host-deploy.sh              # instance, address and image from terraform outputs
#   MAM_APP_IMAGE=<repo>:<tag> dev/sandbox-host-deploy.sh
#
# Certificates: $MAM_SANDBOXHOST_CERTS (default ~/.config/my-ai-mind/sandbox-host-certs), made by dev/sandbox-host-certs.sh for the
# host's private address; made here on first use. Only ca.crt + server.crt + server.key go to the host (it has no role to fetch a
# secret, so they travel in the command). The CLIENT pair is the app's: kept in SSM as <MAM_SSM_PREFIX>certs/dockerhost-{ca.crt,client.crt,client.key}.
# Step 8 (user-namespace remapping, terraform sandbox_userns_remap): the script switches the daemon's "userns-remap" only while no workspace runs
# (old images are pruned, the remapped daemon pulls again), shifts the ownership of the member homes to 1000+shift (marker
# /srv/mam-homes/.mam-id-shift) and tells both sides the shift: MAM_SANDBOX_ID_SHIFT (dev/app-deploy.sh reads the ID_SHIFT line).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/dev/aws-site.sh"   # PROFILE, REGION, AWS: the site's own values
SSM="$(mam_ssm_prefix)" || exit 2
TF="terraform -chdir=$ROOT/deploy/aws"
export AWS_PROFILE="$PROFILE"
INSTANCE="${MAM_SANDBOXHOST_INSTANCE:-$(timeout 30s $TF output -raw sandbox_host_instance_id)}"
ADDR="${MAM_SANDBOXHOST_ADDR:-$(timeout 30s $TF output -raw sandbox_host_private_ip)}"
IMAGE="${MAM_APP_IMAGE:-$(timeout 30s $TF output -raw app_image)}"
NET="${MAM_SANDBOXHOST_NET:-$(timeout 30s $TF output -raw sandbox_host_net)}"          # this host's sandbox range (NOT the app host's 172.29)
APP_ADDR="${MAM_APP_ADDR:-$(timeout 30s $TF output -raw app_private_ip)}"           # the only address let through to ttyd / chatd
SANDBOX_IMAGE="${MAM_SANDBOX_IMAGE:-${IMAGE%/*}/mam-sandbox:latest}"
VARIANTS="$(node -e 'import(process.argv[1]).then((m) => console.log(m.variants().join(" ")))' "$ROOT/server/lib/toolsRegistry.js")"
SANDBOX_IMAGES="$SANDBOX_IMAGE"; for v in $VARIANTS; do SANDBOX_IMAGES="$SANDBOX_IMAGES ${SANDBOX_IMAGE%:*}-$v:${SANDBOX_IMAGE##*:}"; done
# step 7: the gVisor release this host carries WHILE the switch is on (off = the deploy removes it), and whether sandboxes are created on it (the terraform switch
# sandbox_runtime: `runsc` or empty; dev/app-deploy.sh gives the app the same value, the proxy refuses any other).
GVISOR_RELEASE="${MAM_GVISOR_RELEASE-20261116}"
GVISOR_SHA512="${MAM_GVISOR_SHA512-c87d792d5842efb70c38ee822124cfe0821a547715e7abcf3f2b14997cd02784edaa0b91e238ec5c27a25a1b9e00bf98113398eb62a0778d8d20d4e222f8b0e0}"
RUNTIME="${MAM_SANDBOX_RUNTIME-$(timeout 30s $TF output -raw sandbox_runtime 2>/dev/null || true)}"
REMAP="${MAM_SANDBOX_USERNS_REMAP-$(timeout 30s $TF output -raw sandbox_userns_remap 2>/dev/null || echo false)}"   # step 8: the daemon remaps user namespaces (terraform sandbox_userns_remap)
STOP_WS="${MAM_SANDBOXHOST_STOP_WORKSPACES:-}"
CERTS="${MAM_SANDBOXHOST_CERTS:-$HOME/.config/my-ai-mind/sandbox-host-certs}"
case "$INSTANCE" in i-*) ;; *) echo "no sandbox host ('$INSTANCE'): is sandbox_host_enabled on and applied?" >&2; exit 1;; esac
[ -n "$ADDR" ] || { echo "no private address for the sandbox host" >&2; exit 1; }

# step 6: the app stops this host when no workspace runs. A deploy needs it up: start it and wait for its agent; the app notices
# (its proxy answers) and stops it again after its idle window.
st="$(timeout 20s $AWS ec2 describe-instances --instance-ids "$INSTANCE" --query 'Reservations[0].Instances[0].State.Name' --output text)"
if [ "$st" != running ]; then
	echo "sandbox host is $st: starting it"
	for i in $(seq 1 30); do timeout 20s $AWS ec2 start-instances --instance-ids "$INSTANCE" >/dev/null 2>&1 && break; sleep 5; done   # refused while still stopping
	timeout 200s $AWS ec2 wait instance-running --instance-ids "$INSTANCE"
fi
for i in $(seq 1 60); do
	[ "$(timeout 20s $AWS ssm describe-instance-information --filters "Key=InstanceIds,Values=$INSTANCE" --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null)" = Online ] && break
	sleep 3
done

# ONE server certificate for every workspace host (docs/design/autoscale.md "The certificate"): it names this host's address and, with
# a pool, every slot's (terraform output sandbox_cert_addresses, or MAM_SANDBOXHOST_CERT_ADDRS). A certificate that misses one of them
# is made again with all of them; the CA stays, so the certificates the other hosts and the app hold stay valid until their own deploy.
CERT_ADDRS="${MAM_SANDBOXHOST_CERT_ADDRS:-$(timeout 30s $TF output -raw sandbox_cert_addresses 2>/dev/null || true)}"
case " $CERT_ADDRS " in *" $ADDR "*) ;; *) CERT_ADDRS="$ADDR $CERT_ADDRS" ;; esac
case "$CERT_ADDRS" in *[!0-9.\ ]*) echo "bad certificate addresses: $CERT_ADDRS" >&2; exit 1 ;; esac
cert_ok=1
[ -s "$CERTS/server.key" ] || cert_ok=0
for a in $CERT_ADDRS; do openssl x509 -in "$CERTS/server.crt" -noout -checkip "$a" 2>/dev/null | grep -q 'does match' || cert_ok=0; done
if [ "$cert_ok" = 0 ]; then
	# shellcheck disable=SC2086
	bash "$ROOT/dev/sandbox-host-certs.sh" "$CERTS" $CERT_ADDRS
	for f in ca.crt client.crt client.key; do
		timeout 20s $AWS ssm put-parameter --name "${SSM}certs/dockerhost-$f" --type SecureString --overwrite --value "file://$CERTS/$f" --query Version --output text >/dev/null
	done
	echo "new certificates; the app's client pair is in SSM ${SSM}certs/dockerhost-*"
fi

b64() { base64 -w0 "$1"; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/remote.sh" <<REMOTE
set -euo pipefail
# A host on its first boot is still installing docker and formatting its homes disk: wait for that (a host that booted long ago answers at once).
if command -v cloud-init >/dev/null 2>&1; then timeout 300 cloud-init status --wait >/dev/null 2>&1 || true; fi
command -v docker >/dev/null 2>&1 || { echo "this host has no docker (its first boot did not finish: /var/log/cloud-init-output.log)"; exit 1; }
export AWS_DEFAULT_REGION=$REGION
mkdir -p /opt/mam/certs
cd /opt/mam
echo $(b64 "$ROOT/deploy/compose/sandboxhost.yml") | base64 -d > compose.yml
umask 077
echo $(b64 "$CERTS/ca.crt") | base64 -d > certs/ca.crt
echo $(b64 "$CERTS/server.crt") | base64 -d > certs/server.crt
echo $(b64 "$CERTS/server.key") | base64 -d > certs/server.key
chown -R 1000:1000 certs; chmod 700 certs; chmod 600 certs/server.key
umask 022
# Member homes (step 4): a volume labelled mam-homes attached to this host (the real one after the cut-over, or the rehearsal copy)
# is mounted with project quotas, and the proxy then runs in homes mode. No such volume = named volumes, as before.
hd="\$(blkid -L mam-homes 2>/dev/null || true)"
if [ -n "\$hd" ] && ! mountpoint -q /srv/mam-homes; then
  mkdir -p /srv/mam-homes
  grep -q ' /srv/mam-homes ' /etc/fstab || echo 'LABEL=mam-homes /srv/mam-homes xfs defaults,nofail,prjquota 0 2' >> /etc/fstab
  mount /srv/mam-homes
fi
if mountpoint -q /srv/mam-homes; then echo "homes: /srv/mam-homes on \$(findmnt -no SOURCE /srv/mam-homes) (\$(ls /srv/mam-homes | wc -l) entries)"; else echo "homes: none attached (named volumes)"; fi
mountpoint -q /srv/mam-homes && echo "HOMES_DEVICE=\$(findmnt -no SOURCE /srv/mam-homes)"   # read by dev/app-deploy.sh
# Step 8: user-namespace remapping (terraform sandbox_userns_remap). The daemon is switched only while no workspace runs: the old data
# root's images and containers are dropped (the remapped daemon keeps its own and pulls again), and the member homes are re-owned
# to 1000+shift (marker /srv/mam-homes/.mam-id-shift = the shift the tree has now; absent = 0).
if [ '$REMAP' = true ]; then want=true; else want=false; fi
case " \$(docker info -f '{{range .SecurityOptions}}{{.}} {{end}}') " in *name=userns*) have=true;; *) have=false;; esac
if [ "\$want" != "\$have" ]; then
  # MAM_SANDBOXHOST_STOP_WORKSPACES=1 (the operator's word that this is a maintenance moment): the proxy goes first, so the app cannot
  # start a workspace in between, then every workspace is stopped; members get theirs back at their next page load
  if [ -n "\$(docker ps -q --filter label=mam.stack)" ] && [ '$STOP_WS' != 1 ]; then echo "user-namespace remapping changes but workspaces are running: stop them first (or MAM_SANDBOXHOST_STOP_WORKSPACES=1)" >&2; exit 1; fi
  [ ! -f compose.yml ] || docker compose down 2>&1 | tail -1 || true
  docker ps -q --filter label=mam.stack | xargs -r docker stop -t 20 >/dev/null
  docker ps -aq | xargs -r docker rm -f >/dev/null
  docker system prune -af >/dev/null
  python3 - "\$want" <<'PY'
import json, os, sys
p = '/etc/docker/daemon.json'
c = json.load(open(p)) if os.path.exists(p) else {}
if sys.argv[1] == 'true': c['userns-remap'] = 'default'
else: c.pop('userns-remap', None)
text = json.dumps(c, indent=2) + '\n'
open(p, 'w').write(text)
PY
  systemctl restart docker
  for i in \$(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 1; done
  case " \$(docker info -f '{{range .SecurityOptions}}{{.}} {{end}}') " in *name=userns*) have=true;; *) have=false;; esac
  [ "\$want" = "\$have" ] || { echo "user-namespace remapping did not switch to \$want" >&2; exit 1; }
  echo "userns: docker restarted, remapping is now \$have (old images pruned)"
fi
shift=0
if [ "\$want" = true ]; then
  shift="\$(awk -F: '\$1=="dockremap"{print \$2; exit}' /etc/subuid)"
  case "\$shift" in ''|*[!0-9]*|0) echo "user-namespace remapping: no usable dockremap range in /etc/subuid ('\$shift')" >&2; exit 1;; esac
  [ "\$(awk -F: '\$1=="dockremap"{print \$2; exit}' /etc/subgid)" = "\$shift" ] || { echo "user-namespace remapping: dockremap starts differently in /etc/subuid and /etc/subgid" >&2; exit 1; }
fi
if mountpoint -q /srv/mam-homes; then
  marker="\$(cat /srv/mam-homes/.mam-id-shift 2>/dev/null || echo 0)"
  if [ "\$marker" != "\$shift" ]; then
    [ -z "\$(docker ps -q --filter label=mam.stack)" ] || { echo "homes change owner but workspaces are running: stop them first" >&2; exit 1; }
    python3 - "\$marker" "\$shift" <<'PY'
import os, stat, sys
marker, shift = int(sys.argv[1]), int(sys.argv[2])
delta = shift - marker
root = '/srv/mam-homes'
moved = skipped = 0
def move(path):
    global moved, skipped
    st = os.lstat(path)
    uid, gid = st.st_uid, st.st_gid
    if 0 <= uid - marker < 65536: uid += delta
    else: skipped += 1
    if 0 <= gid - marker < 65536: gid += delta
    else: skipped += 1
    os.lchown(path, uid, gid)
    if (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode)) and st.st_mode & 0o7000:
        os.chmod(path, stat.S_IMODE(st.st_mode))   # chown clears setuid / setgid
    moved += 1
for top in sorted(os.listdir(root)):
    t = os.path.join(root, top)
    if top == '.mam-id-shift' or os.path.islink(t) or not os.path.isdir(t): continue
    move(t)
    for d, dirs, files in os.walk(t, followlinks=False):
        for n in dirs + files: move(os.path.join(d, n))
tmp = root + '/.mam-id-shift.new'
open(tmp, 'w').write(str(shift) + '\n')
os.chmod(tmp, 0o644)
os.replace(tmp, root + '/.mam-id-shift')
print('homes: ownership shifted by %d (%d entries, %d skipped)' % (delta, moved, skipped))
PY
  fi
fi
echo "ID_SHIFT=\$shift"   # read by dev/app-deploy.sh
{
  echo 'MAM_APP_IMAGE=$IMAGE'
  echo 'MAM_SANDBOX_IMAGE=$SANDBOX_IMAGE'
  echo 'MAM_SANDBOXHOST_ADDR=$ADDR'
  echo 'MAM_SANDBOX_NET=$NET'
  echo 'MAM_NETGUARD_APP_HOSTS=$APP_ADDR'
  echo 'MAM_SANDBOX_RUNTIME=$RUNTIME'
  [ '$RUNTIME' != runsc ] || echo MAM_SANDBOX_RESOLV=/opt/mam/sandbox-resolv.conf
  [ "\$shift" = 0 ] || echo "MAM_SANDBOX_ID_SHIFT=\$shift"
  echo "MAM_DOCKER_GID=\$(getent group docker | cut -d: -f3)"
  if mountpoint -q /srv/mam-homes; then
    echo MAM_SANDBOX_HOMES=/srv/mam-homes
    echo MAM_SANDBOX_HOMES_DEVICE=LABEL=mam-homes   # by label: the proxy resolves the name per call (step 6: this host is stopped and started)
  fi
} > .env
# step 6: this host boots unattended. Docker must not start before the homes are mounted (a sandbox would get an empty
# directory on the root disk as its home): the fstab line is nofail, so the order is stated here.
if mountpoint -q /srv/mam-homes && [ ! -f /etc/systemd/system/docker.service.d/mam-homes.conf ]; then
  mkdir -p /etc/systemd/system/docker.service.d
  printf '[Unit]\nRequiresMountsFor=/srv/mam-homes\n' > /etc/systemd/system/docker.service.d/mam-homes.conf
  systemctl daemon-reload
fi
# step 7: gVisor. The pinned release is unpacked to /opt/gvisor/<release> (runsc finds its sentry in gvisor-bin beside itself) and
# registered as the docker runtime "runsc". NOT the default runtime: the proxy, netguard and the quota / store helpers stay on runc.
# A different release is only put in while no sandbox runs on the old one.
if [ '$RUNTIME' = runsc ] && [ -n '$GVISOR_RELEASE' ]; then
  gv=/opt/gvisor/$GVISOR_RELEASE
  if [ ! -x "\$gv/runsc" ]; then
    rm -rf "\$gv.tmp"; mkdir -p "\$gv.tmp"
    curl -fsS -m 300 -o "\$gv.tmp/gvisor.tar.bz2" 'https://storage.googleapis.com/gvisor/releases/release/$GVISOR_RELEASE/x86_64/gvisor.tar.bz2'
    echo '$GVISOR_SHA512  '"\$gv.tmp/gvisor.tar.bz2" | sha512sum -c --quiet
    python3 -c 'import sys, tarfile; tarfile.open(sys.argv[1]).extractall(sys.argv[2])' "\$gv.tmp/gvisor.tar.bz2" "\$gv.tmp"
    rm -f "\$gv.tmp/gvisor.tar.bz2"; chown -R root:root "\$gv.tmp"; mv "\$gv.tmp" "\$gv"
  fi
  if [ "\$(docker info -f '{{with index .Runtimes "runsc"}}{{.Path}}{{end}}' 2>/dev/null)" != "\$gv/runsc" ]; then
    [ -z "\$(docker ps -q --filter label=mam.stack | xargs -r docker inspect -f '{{.HostConfig.Runtime}}' | grep -x runsc)" ] || { echo "gVisor release changes to $GVISOR_RELEASE but sandboxes run on the old one: stop them first" >&2; exit 1; }
    python3 - "\$gv/runsc" <<'PY'
import json, os, sys
p = '/etc/docker/daemon.json'
c = json.load(open(p)) if os.path.exists(p) else {}
c.setdefault('runtimes', {})['runsc'] = {'path': sys.argv[1]}
text = json.dumps(c, indent=2) + '\n'
open(p, 'w').write(text)
PY
    systemctl reload docker   # runtimes are re-read without a restart: running sandboxes are not touched
    for i in \$(seq 1 20); do docker info -f '{{range \$k, \$v := .Runtimes}}{{\$k}} {{end}}' | grep -qw runsc && break; sleep 0.5; done
  fi
  # a gVisor sandbox cannot reach Docker's embedded DNS (it sits in the container's kernel network namespace): sandboxes get this
  # file over /etc/resolv.conf instead, naming the resolvers this host itself uses (the ones netguard lets them reach)
  { grep -hE '^nameserver +[0-9.]+ *\$' /etc/resolv.conf /run/systemd/resolve/resolv.conf 2>/dev/null | grep -v ' 127\.' | sort -u; echo 'options edns0'; } > /opt/mam/sandbox-resolv.conf.new
  grep -q '^nameserver' /opt/mam/sandbox-resolv.conf.new || { echo "no resolver found on this host for the sandboxes" >&2; exit 1; }
  chmod 644 /opt/mam/sandbox-resolv.conf.new
  # rewritten in place only when it differs: a running sandbox has this very file mounted
  cmp -s /opt/mam/sandbox-resolv.conf.new /opt/mam/sandbox-resolv.conf 2>/dev/null || cat /opt/mam/sandbox-resolv.conf.new > /opt/mam/sandbox-resolv.conf
  rm -f /opt/mam/sandbox-resolv.conf.new
  echo "gvisor: \$("\$gv/runsc" --version | head -1) at \$(docker info -f '{{with index .Runtimes "runsc"}}{{.Path}}{{end}}'); sandboxes on '${RUNTIME:-runc}'; resolver file: \$(grep -c '^nameserver' /opt/mam/sandbox-resolv.conf) nameserver(s)"
elif [ -d /opt/gvisor ] || docker info -f '{{range \$k, \$v := .Runtimes}}{{\$k}} {{end}}' | grep -qw runsc; then
  # the switch is off: gVisor leaves this host, once no sandbox runs on it any more (such a sandbox goes at its next start)
  if [ -n "\$(docker ps -aq --filter label=mam.stack | xargs -r docker inspect -f '{{.HostConfig.Runtime}}' | grep -x runsc)" ]; then
    echo "gvisor: switched off, but a sandbox still exists on it: left installed until the next deploy after its restart"
  else
    python3 - <<'PY'
import json, os
p = '/etc/docker/daemon.json'
c = json.load(open(p)) if os.path.exists(p) else {}
c.get('runtimes', {}).pop('runsc', None)
if not c.get('runtimes'): c.pop('runtimes', None)
text = json.dumps(c, indent=2) + '\n'
open(p, 'w').write(text)
PY
    systemctl reload docker
    rm -rf /opt/gvisor /opt/mam/sandbox-resolv.conf
    # a reload adds runtimes but does not drop one: docker forgets the name (its binary is gone) at this host's next start
    echo "gvisor: removed from this host (binaries and docker config; docker lists the name until its next start)"
  fi
fi
# automatic security updates + docker keeping containers through its own restart (deploy/aws/host-updates.sh; never stops a deploy)
echo $(b64 "$ROOT/deploy/aws/host-updates.sh") | base64 -d | bash || echo "security updates: the setup FAILED on this machine" >&2
MAM_APP_IMAGE='$IMAGE'
aws ecr get-login-password | docker login --username AWS --password-stdin "\${MAM_APP_IMAGE%%/*}" 2>&1 | tail -1
docker compose pull -q
for img in $SANDBOX_IMAGES; do docker pull -q "\$img"; done
# a changed sandbox range means new bridges: only possible while no sandbox uses them (never done under a running member)
have="\$(docker network inspect -f '{{(index .IPAM.Config 0).Subnet}}' mam-sandbox 2>/dev/null || true)"
if [ -n "\$have" ] && [ "\$have" != "$NET.0.0/20" ]; then
  [ -z "\$(docker ps -q --filter label=mam.stack)" ] || { echo "the sandbox range changes (\$have -> $NET.0.0/20) but sandboxes are running: stop them first" >&2; exit 1; }
  docker ps -aq --filter label=mam.stack | xargs -r docker rm >/dev/null
  docker compose down 2>&1 | tail -1
fi
docker compose up -d --remove-orphans 2>&1 | tail -4
for i in \$(seq 1 60); do [ "\$(docker inspect -f '{{.State.Health.Status}}' mam-sandboxhost-netguard-1 2>/dev/null)" = healthy ] && break; sleep 0.5; done
docker compose ps -a --format 'table {{.Service}}\t{{.Status}}\t{{.Ports}}'
docker network ls --format '{{.Name}}' | grep -c -x -e mam-sandbox -e mam-sandbox-lan | sed 's/^/sandbox bridges: /'
docker compose logs --tail 3 dockerproxy 2>&1 | tail -1
docker compose logs --tail 2 netguard 2>&1 | tail -1
iptables -S MAM-MAM | grep -c -- '-j ACCEPT' | sed 's/^/guard: rules letting the app host in: /'
[ "\$(docker inspect -f '{{.State.Running}}' mam-sandboxhost-dockerproxy-1)" = true ]
[ "\$(docker inspect -f '{{.State.Health.Status}}' mam-sandboxhost-netguard-1)" = healthy ]
# LAST, after the health checks (set -e: a failed check never gets here): the retention step (deploy/prune.sh).
# This host pulls the moving tag (latest), so every deploy leaves the previous app and workspace images untagged; without this step nothing
# removes them. Kept: the tagged (pinned) ones, whatever a running workspace still uses, and the previous one
# of each repository. Detached, always exit 0; what it did is in /opt/mam/prune.log.
echo $(sed '/^[[:space:]]*#/d' "$ROOT/deploy/prune.sh" | gzip -9c | base64 -w0) | base64 -d | gunzip > prune.sh
MAM_PRUNE_DANGLING=1 MAM_KEEP_UNTAGGED=1 setsid nohup bash prune.sh </dev/null >prune.log 2>&1 &
REMOTE
python3 -c 'import json,sys; print(json.dumps({"commands": [open(sys.argv[1]).read()], "executionTimeout": ["900"]}))' "$tmp/remote.sh" > "$tmp/params.json"
cid="$(timeout 30s $AWS ssm send-command --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
	--comment "mam sandbox-host-deploy $(git -C "$ROOT" rev-parse --short HEAD)" --parameters "file://$tmp/params.json" \
	--query 'Command.CommandId' --output text)"
# the first host's proxy port is fixed at 2376 (deploy/aws/sandbox_host.tf); the pool hosts' port is the variable sandbox_pool_proxy_port
echo "command: $cid on $INSTANCE ($IMAGE, proxy on $ADDR:2376)"
status=InProgress; t=0
while { [ "$status" = InProgress ] || [ "$status" = Pending ]; } && [ $t -lt 900 ]; do
	sleep 5; t=$((t+5))
	status="$(timeout 20s $AWS ssm get-command-invocation --command-id "$cid" --instance-id "$INSTANCE" --query Status --output text 2>/dev/null || echo Pending)"
done
echo "result: $status"
timeout 20s $AWS ssm get-command-invocation --command-id "$cid" --instance-id "$INSTANCE" \
	--query '[StandardOutputContent,StandardErrorContent]' --output text | tail -60
[ "$status" = Success ]
