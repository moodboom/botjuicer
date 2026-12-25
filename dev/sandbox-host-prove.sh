#!/usr/bin/env bash
# dev/sandbox-host-prove.sh: prove that the app's runtime can drive the SANDBOX HOST's Docker from the APP HOST (docs/design/sandbox-host.md
# step 2), without touching the app stack: a throwaway container of the app image on the app host, with an empty database and the
# client certificate from SSM, runs the real runtime (lib/runtime/docker.js) against https://<sandbox host>:2376 for a test member id.
#
#   dev/sandbox-host-prove.sh                 # after dev/sandbox-host-deploy.sh; MAM_APP_IMAGE = the image the sandbox host runs
#
# Phase 1 (app host): preflight, provision, start, describe, stop (= remove the container), start again; refused calls; no / wrong certificate.
# Phase 2 (sandbox host): the sandbox really runs there, on the restricted bridge, with the internet but without the proxy port or the
#   metadata service; the proxy listens on the private address only. Then the test sandbox and its home volume are removed.
# Phase 3 (here): the proxy port does not answer from the internet.
# With the homes volume mounted on the sandbox host (step 4) it runs in homes mode: quota directory, bind mount, removal through the helper.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/dev/aws-site.sh"   # PROFILE, REGION, AWS: the site's own values
SSM="$(mam_ssm_prefix)" || exit 2
TF="terraform -chdir=$ROOT/deploy/aws"
export AWS_PROFILE="$PROFILE"
A="${MAM_APP_INSTANCE:-$(timeout 30s $TF output -raw app_instance_id)}"
B="${MAM_SANDBOXHOST_INSTANCE:-$(timeout 30s $TF output -raw sandbox_host_instance_id)}"
ADDR="${MAM_SANDBOXHOST_ADDR:-$(timeout 30s $TF output -raw sandbox_host_private_ip)}"
IMAGE="${MAM_APP_IMAGE:-$(timeout 30s $TF output -raw app_image)}"
NET="${MAM_SANDBOXHOST_NET:-$(timeout 30s $TF output -raw sandbox_host_net)}"
APP_ADDR="${MAM_APP_ADDR:-$(timeout 30s $TF output -raw app_private_ip)}"
SANDBOX_IMAGE="${MAM_SANDBOX_IMAGE:-${IMAGE%/*}/mam-sandbox:latest}"
TEST_UID="${MAM_PROVE_UID:-990001}"
# step 7: the runtime sandboxes are created on (the terraform switch; `runsc` = gVisor, with the host's resolver file mounted)
RT="${MAM_SANDBOX_RUNTIME-$(timeout 30s $TF output -raw sandbox_runtime 2>/dev/null || true)}"
RT_ENV=''; [ "$RT" != runsc ] || RT_ENV='-e MAM_SANDBOX_RUNTIME=runsc -e MAM_SANDBOX_RESOLV=/opt/mam/sandbox-resolv.conf'
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
HOMES=''; HOMES_DEV=''; HOMES_ENV=''   # filled below when the sandbox host has the homes volume mounted (step 4)

run() { # instance, script file, label -> prints the output, returns the command's success
	python3 -c 'import json,sys; print(json.dumps({"commands": [open(sys.argv[1]).read()], "executionTimeout": ["600"]}))' "$2" > "$tmp/params.json"
	local cid status=InProgress t=0
	cid="$(timeout 30s $AWS ssm send-command --instance-ids "$1" --document-name AWS-RunShellScript --comment "mam sandbox-host-prove $3" \
		--parameters "file://$tmp/params.json" --query 'Command.CommandId' --output text)"
	while { [ "$status" = InProgress ] || [ "$status" = Pending ]; } && [ $t -lt 600 ]; do
		sleep 3; t=$((t+3))
		status="$(timeout 20s $AWS ssm get-command-invocation --command-id "$cid" --instance-id "$1" --query Status --output text 2>/dev/null || echo Pending)"
	done
	timeout 20s $AWS ssm get-command-invocation --command-id "$cid" --instance-id "$1" --query '[StandardOutputContent,StandardErrorContent]' --output text | grep -v '^\s*$' | tail -40
	[ "$status" = Success ]
}

echo 'mountpoint -q /srv/mam-homes && echo "HOMES /srv/mam-homes $(findmnt -no SOURCE /srv/mam-homes)" || echo "HOMES none"; echo "IDSHIFT $(cat /srv/mam-homes/.mam-id-shift 2>/dev/null || echo 0)"' > "$tmp/b0.sh"
b0="$(run "$B" "$tmp/b0.sh" b0)"
h="$(echo "$b0" | grep '^HOMES ' || true)"
# user-namespace remapping on the sandbox host (the homes' marker file): the proxy there demands the same shift from the app side
ID_SHIFT="$(echo "$b0" | sed -n 's/^IDSHIFT \([0-9]*\)$/\1/p' | tail -1)"; [ "${ID_SHIFT:-0}" = 0 ] || RT_ENV="$RT_ENV -e MAM_SANDBOX_ID_SHIFT=$ID_SHIFT"
case "$h" in "HOMES /"*) HOMES="$(echo "$h" | cut -d' ' -f2)"; HOMES_DEV="$(echo "$h" | cut -d' ' -f3)"; HOMES_ENV="-e MAM_SANDBOX_HOMES=$HOMES -e MAM_SANDBOX_HOMES_DEVICE=$HOMES_DEV";; esac

cat > "$tmp/prove.mjs" <<'JS'
// runs in the app image (cwd /app): the real runtime against the remote proxy
const uid = Number(process.env.PROVE_UID);
const R = await import(process.cwd() + '/server/lib/runtime/docker.js');
const { engine } = await import(process.cwd() + '/server/lib/runtime/engine.js');
const db = await import(process.cwd() + '/server/lib/db.js');
db.openDb(process.env.MAM_DB); // a throwaway database with one test member (default plan and limits)
db.run(`INSERT INTO users (id, login, email, pass_hash, display_name, role, verified_at, created_at)
  VALUES (:id, 'prove', 'prove@example.test', 'x', 'prove', 'member', 1, 1)`, { id: uid });
let bad = 0;
const homes = process.env.MAM_SANDBOX_HOMES || '';
const check = (what, ok, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${extra ? ` (${extra})` : ''}`); if (!ok) bad++; };
const st = async (m, p, b) => (await engine(m, p, b)).status;
if (process.env.PROVE_PHASE === 'cleanup') { // homes mode only: the app deletes the test member's home through the helper
  const r = await R.destroyHome(uid).catch((e) => ({ err: e.message }));
  check('the app removes the test home through the helper', r?.home === 'removed', JSON.stringify(r));
  process.exit(bad ? 1 : 0);
}
check('ping through mutual TLS', await st('GET', '/_ping') === 200);
check('refused: unfiltered container list', await st('GET', '/containers/json') === 403);
check('refused: the images API', await st('GET', '/images/json') === 403);
check('refused: a privileged container', await st('POST', `/containers/create?name=${R.containerName(uid)}`, { Image: R.image(), HostConfig: { Privileged: true } }) === 403);
const pf = await R.preflight(uid);
check('preflight: the sandbox can start there', pf === '', pf);
// step 5: both stores mirrored onto the sandbox host BEFORE the sandbox starts (it mounts that volume read-only)
const { mkdirSync, symlinkSync } = await import('node:fs');
const store = process.env.MAM_CLAUDE_STORE;
const M = await import(process.cwd() + '/server/lib/storeMirror.js');
const cv = await (await import(process.cwd() + '/server/lib/claudeStore.js')).latest();
mkdirSync(`${store}/versions/${cv}/bin`, { recursive: true }); symlinkSync(`versions/${cv}`, `${store}/current`); // the mirror reads only the link
const bv = (await import(process.cwd() + '/server/lib/productStore.js')).publish({ log: () => {} }); // kicks the mirror itself
await M.idle();
const t0 = Date.now();
const mr = await M.sync({ force: true, log: () => {} });
check(`store mirror: the helper installed Claude Code ${cv} and unpacked the product bundle ${bv} there`, !mr?.error && mr?.have?.claude === cv && mr?.have?.product === bv, mr?.error || `${Math.round((Date.now() - t0) / 1000)} s for the second run`);
const pv = await R.provision(uid).catch((e) => ({ err: e.message }));
if (homes) check('provision: the home is a quota directory on the homes volume (helper ran there)', pv?.home === `${homes}/mam-u${uid}`, JSON.stringify(pv));
else check('provision: a named volume', !!pv?.volume, JSON.stringify(pv));
await R.ensure(uid);
const up = async () => { for (let i = 0; i < 40; i++) { const x = await R.describe(uid, true); if (x?.status === 'RUNNING') return x; await new Promise((r) => setTimeout(r, 250)); } return R.describe(uid, true); };
let d = await up();
check('ensure: created and running', d?.status === 'RUNNING', `address ${d?.address}`);
await R.stop(uid);
d = await R.describe(uid, true);
check('stop: the container is gone (the home stays)', d == null, JSON.stringify(d));
await R.ensure(uid);
d = await up();
check('ensure again: running', d?.status === 'RUNNING', `address ${d?.address}`);
// step 3: the app's own clients reach the sandbox at its bridge address on the other host
const { ttydCredential } = await import(process.cwd() + '/server/lib/chatd.js');
const { exec } = await import(process.cwd() + '/server/lib/exec.js');
const net = process.env.PROVE_NET;
check(`the address is in the sandbox host's range (${net})`, String(d?.address).startsWith(net + '.'), d?.address);
const http = async (auth) => { try { return (await fetch(`http://${d.address}:7681/`, { headers: auth ? { authorization: 'Basic ' + Buffer.from(auth).toString('base64') } : {}, signal: AbortSignal.timeout(5000) })).status; } catch (e) { return e.cause?.code || e.name; } };
let t = 0; for (let i = 0; i < 40 && (t = await http(ttydCredential(uid))) !== 200; i++) await new Promise((r) => setTimeout(r, 250));
check('terminal port (ttyd) answers the member credential', t === 200, String(t));
check('terminal port refuses without the credential', await http('') === 401);
let ex; for (let i = 0; i < 60; i++) { try { ex = await exec('echo proved-$(id -un)', uid); break; } catch (e) { ex = { err: e.message }; await new Promise((r) => setTimeout(r, 500)); } } // chatd comes up a few seconds after ttyd
check('the app runs a command in the sandbox (chatd /exec)', JSON.stringify(ex).includes('proved-mam'), JSON.stringify(ex).slice(0, 140));
const sx = async (cmd) => { try { return String((await exec(cmd, uid)).out ?? '').trim(); } catch (e) { return 'ERR ' + e.message; } };
const got = await sx('readlink /opt/mam/claude/current; cat /opt/mam/claude/product/current/VERSION; claude --version; touch /opt/mam/claude/x 2>&1 || echo READONLY');
check('in the sandbox: the store says that Claude Code version and that product bundle', got.includes(`versions/${cv}`) && got.includes(bv), got.replace(/\s+/g, ' ').slice(0, 160));
check('in the sandbox: `claude` IS the store version, and the store is read-only', got.includes(`${cv} (Claude Code)`) && got.includes('READONLY'), got.replace(/\s+/g, ' ').slice(-120));
console.log(`ADDRESS=${d.address}`);
const run = await R.running();
check('running() lists it', JSON.stringify(run).includes(String(uid)), JSON.stringify(run).slice(0, 120));
process.exit(bad ? 1 : 0);
JS

cat > "$tmp/a.sh" <<REMOTE
set -uo pipefail
export AWS_DEFAULT_REGION=$REGION
d=\$(mktemp -d); trap 'rm -rf "\$d"' EXIT
for f in ca.crt client.crt client.key; do aws ssm get-parameter --name ${SSM}certs/dockerhost-\$f --with-decryption --query Parameter.Value --output text > "\$d/\$f"; done
echo $(base64 -w0 "$tmp/prove.mjs") | base64 -d > "\$d/prove.mjs"
chown -R 1000:1000 "\$d"; chmod 755 "\$d"; chmod 600 "\$d/client.key"
aws ecr get-login-password | docker login --username AWS --password-stdin "${IMAGE%%/*}" >/dev/null 2>&1
docker pull -q "$IMAGE" >/dev/null
docker run --rm --name mam-prove -v "\$d:/prove:ro" -e PROVE_UID=$TEST_UID -e PROVE_NET=$NET -e PROVE_PHASE=\${PROVE_PHASE:-} -e MAM_CHAT_AUTH=member $HOMES_ENV $RT_ENV -e MAM_SECRETS=/dev/null -e MAM_DB=/tmp/prove.sqlite -e MAM_CLAUDE_STORE=/tmp/store -e MAM_STORE_MIRROR=1 \
  -e MAM_RUNTIME=docker -e MAM_SANDBOX_IMAGE="$SANDBOX_IMAGE" -e MAM_DOCKER_HOST=https://$ADDR:2376 \
  -e MAM_DOCKER_TLS_CA=/prove/ca.crt -e MAM_DOCKER_TLS_CERT=/prove/client.crt -e MAM_DOCKER_TLS_KEY=/prove/client.key \
  "$IMAGE" sh -c 'mkdir -p /tmp/store && exec node /prove/prove.mjs' | tee "\$d/out.log"
rc=\${PIPESTATUS[0]}
# step 5: the LIVE edge (nginx, which proxies every terminal) reaches the sandbox's terminal port on the other host
sa="\$(sed -n 's/^ADDRESS=//p' "\$d/out.log")"
if [ -n "\$sa" ]; then
  (cd /opt/mam && docker compose exec -T nginx nc -z -w 5 "\$sa" 7681) && echo "ok   the edge (nginx container) reaches the sandbox's terminal port" || { echo "FAIL the edge cannot reach \$sa:7681"; rc=1; }
fi
c() { curl -s -o /dev/null -m 5 -w '%{http_code}' "\$@" https://$ADDR:2376/v1.43/_ping; }
[ "\$(c --cacert "\$d/ca.crt")" = 000 ] && echo "ok   no client certificate: no answer" || { echo "FAIL no client certificate got an answer"; rc=1; }
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj /CN=stranger -days 1 -keyout "\$d/x.key" -out "\$d/x.crt" 2>/dev/null
[ "\$(c --cacert "\$d/ca.crt" --cert "\$d/x.crt" --key "\$d/x.key")" = 000 ] && echo "ok   a stranger's certificate: no answer" || { echo "FAIL a stranger's certificate got an answer"; rc=1; }
[ "\$(c --cacert "\$d/ca.crt" --cert "\$d/client.crt" --key "\$d/client.key")" = 200 ] && echo "ok   curl with the client certificate: 200" || { echo "FAIL curl with the client certificate"; rc=1; }
exit \$rc
REMOTE

cat > "$tmp/b.sh" <<REMOTE
set -uo pipefail
rc=0; n=mam-sandbox-u$TEST_UID
check() { if [ "\$2" = 0 ]; then echo "ok   \$1"; else echo "FAIL \$1"; rc=1; fi; }
[ "\$(docker inspect -f '{{.State.Running}}' \$n 2>/dev/null)" = true ]; check "the test sandbox runs on THIS host" \$?
[ \$rc = 0 ] || { echo "     (nothing to test from inside: stopping here)"; exit 1; }
[ "\$(docker inspect -f '{{.HostConfig.NetworkMode}}' \$n)" = mam-sandbox ]; check "on the restricted bridge" \$?
[ "\$(docker inspect -f '{{.HostConfig.Runtime}}' \$n)" = "${RT:-runc}" ]; check "its runtime is ${RT:-runc}" \$?
if [ "$RT" = runsc ]; then
  docker exec \$n uname -r | grep -q gvisor; check "inside, the kernel is gVisor's (\$(docker exec \$n uname -r)), not this host's (\$(uname -r))" \$?
  [ "\$(docker inspect -f '{{.HostConfig.Runtime}}' mam-sandboxhost-dockerproxy-1)" != runsc ]; check "the proxy itself is not on gVisor (only sandboxes are)" \$?
fi
tcp() { docker exec \$n timeout 4 bash -c "exec 3<>/dev/tcp/\$1/\$2" 2>/dev/null; }
docker exec \$n timeout 8 curl -s -o /dev/null -m 6 https://api.github.com; check "the sandbox has the internet" \$?
! tcp $ADDR 2376; check "the sandbox cannot reach the proxy port" \$?
! tcp 169.254.169.254 80; check "the sandbox cannot reach the metadata service" \$?
! tcp $APP_ADDR 443; check "the sandbox cannot reach the app host's private address" \$?
l="\$(ss -Hltn 'sport = :2376' | awk '{print \$4}' | tr '\n' ' ')"
[ "\$l" = "$ADDR:2376 " ]; check "the proxy listens on the private address only (\$l)" \$?
if [ -n "$HOMES" ]; then
  [ "\$(docker inspect -f '{{(index .Mounts 0).Source}}' \$n)" = "$HOMES/mam-u$TEST_UID" ]; check "its home is the directory on the homes volume" \$?
  q="\$(xfs_quota -x -c 'quota -p -N $((100000 + TEST_UID))' $HOMES 2>/dev/null | awk '{print \$4}')"
  [ "\${q:-0}" -gt 0 ]; check "a disk quota is set for it (\${q:-none} KiB hard limit)" \$?
  docker exec \$n sh -c 'echo hi > /home/mam/proof.txt' && [ -s "$HOMES/mam-u$TEST_UID/proof.txt" ]; check "a file written in the sandbox lands on the volume" \$?
  ! docker exec \$n fallocate -l 3G /home/mam/too-big 2>/dev/null; check "a file larger than the quota is refused" \$?
  docker exec \$n rm -f /home/mam/too-big
  echo "     (the copy holds \$(ls -d $HOMES/mam-u* | grep -v -x "$HOMES/mam-u$TEST_UID" | wc -l) existing member home(s))"
fi
docker rm -f \$n >/dev/null 2>&1; docker volume rm mam-home-u$TEST_UID >/dev/null 2>&1
[ -z "\$(docker ps -aq --filter name=\$n)" ]; check "test sandbox and volume removed" \$?
exit \$rc
REMOTE

fail=0
echo "== phase 1: from the app host ($A) to https://$ADDR:2376${HOMES:+ (homes mode: $HOMES on $HOMES_DEV)}"; run "$A" "$tmp/a.sh" a || fail=1
echo "== phase 2: on the sandbox host ($B)"; run "$B" "$tmp/b.sh" b || fail=1
if [ -n "$HOMES" ]; then
	echo "== phase 2b: the test home is removed again (app host, then checked on the sandbox host)"
	{ echo "export PROVE_PHASE=cleanup"; grep -v '^c() \|^\[ "\$(c \|^openssl req' "$tmp/a.sh"; } > "$tmp/a2.sh"
	run "$A" "$tmp/a2.sh" a2 || fail=1
	echo "[ ! -e $HOMES/mam-u$TEST_UID ] && echo 'ok   the test home is gone from the volume' || { echo 'FAIL the test home is still there'; exit 1; }" > "$tmp/b2.sh"
	run "$B" "$tmp/b2.sh" b2 || fail=1
fi
PUB="$(timeout 20s $AWS ec2 describe-instances --instance-ids "$B" --query 'Reservations[0].Instances[0].PublicIpAddress' --output text)"
echo "== phase 3: from the internet to $PUB:2376"
if timeout 6 bash -c "exec 3<>/dev/tcp/$PUB/2376" 2>/dev/null; then echo "FAIL the proxy port answers from the internet"; fail=1; else echo "ok   the proxy port does not answer from the internet"; fi
[ $fail = 0 ] && echo "PROVED" || { echo "NOT PROVED"; exit 1; }
