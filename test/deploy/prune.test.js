// deploy/prune.sh (the retention step of every deploy) run against a FAKE `docker` on PATH: the
// selection (what is kept and why), and the promises it makes: no volume, nothing forced, exit 0 whatever fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');
const PRUNE = join(ROOT, 'deploy/prune.sh');
const ECR = '111122223333.dkr.ecr.us-west-2.amazonaws.com';
const id = (n) => 'sha256:' + String(n).padStart(64, '0');

const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$FAKE/calls"
case "$1 \${2:-}" in
	"info ") [ ! -f "$FAKE/down" ] ;;
	"ps -aq") cat "$FAKE/ps" ;;
	"inspect --type") cat "$FAKE/inspect" ;;
	"image ls") cat "$FAKE/images" ;;
	"rmi --") if grep -qxF -- "$3" "$FAKE/refuse" 2>/dev/null; then echo "Error response from daemon: conflict: unable to remove (must be forced)" >&2; exit 1; fi; echo "Untagged: $3" ;;
	"builder prune") case "$*" in *--help*) cat "$FAKE/builderhelp" ;; *) echo "Total reclaimed space: 1GB" ;; esac ;;
	*) echo "fake docker: unexpected: $*" >&2; exit 64 ;;
esac
`;

// One host: a build host with a live stack and a staging stack, other projects' images, and a pulled ECR repository.
function host() {
	const dir = mkdtempSync(join(tmpdir(), 'prune-'));
	const fake = join(dir, 'fake'); const bin = join(dir, 'bin'); const live = join(dir, 'live'); const stage = join(dir, 'stage');
	for (const d of [fake, bin, live, stage]) mkdirSync(d);
	writeFileSync(join(bin, 'docker'), FAKE_DOCKER); chmodSync(join(bin, 'docker'), 0o755);
	const rows = []; let n = 0;
	const img = (repo, tag, created = '2026-12-01 00:00:00 +0000 UTC', forceId = null) => { const i = forceId ?? id(++n); rows.push(['I', i, repo, tag, created].join('\t')); return i; };
	const mk = (len, hhmm) => Array.from({ length: len }, (_, k) => `202612${String(k + 1).padStart(2, '0')}-${hhmm}-abc${String(k).padStart(4, '0')}`); // [0] oldest
	const stamps = mk(14, '1200'); const sb = mk(5, '1300'); const st = mk(4, '1400'); // app, sandbox and stage builds
	const app = {};
	for (const s of stamps) { app[s] = img('mam-app', s); img(`${ECR}/mam-app`, s, undefined, app[s]); }
	img('mam-app', 'latest', undefined, app[stamps[13]]);
	img('mam-app', '20261106-lab-51037ba');
	for (const s of sb) { img('mam-sandbox', s); img('mam-sandbox-browser', s); }
	img('mam-sandbox', 'staging'); img('mam-sandbox-browser', 'staging');
	for (const s of st) img('mam-stage', s);
	img('mam-dev-app', 'latest'); img('registry.rocket.chat/rocketchat/rocket.chat', '7.7.0'); img('other/mam-application', stamps[0]);
	const untagged = [1, 2, 3, 4].map((k) => img(`${ECR}/mam-sandbox`, '<none>', `2026-12-0${k} 00:00:00 +0000 UTC`));
	const dangling = [img('<none>', '<none>'), img('<none>', '<none>')];
	writeFileSync(join(fake, 'images'), rows.join('\n') + '\n');
	// containers: one runs an old app image (by id), one a named old stage tag, one the oldest untagged sandbox image, one a dangling image
	writeFileSync(join(fake, 'ps'), 'c1\nc2\nc3\nc4\n');
	writeFileSync(join(fake, 'inspect'), [`U\t${app[stamps[1]]}`, `N\tmam-app:${stamps[1]}`, `U\t${id(9999)}`, `N\tmam-stage:${st[0]}`,
		`U\t${untagged[0]}`, `N\t${ECR}/mam-sandbox:latest`, `U\t${dangling[0]}`, `N\t${dangling[0]}`].join('\n') + '\n');
	writeFileSync(join(fake, 'builderhelp'), '      --keep-storage bytes   Amount of disk space to keep for cache\n');
	// live pins the newest app and an OLD sandbox stamp (no container has it); staging pins an old stage stamp
	writeFileSync(join(live, '.env'), `COMPOSE_PROFILES=caddy\nMAM_APP_IMAGE=mam-app:${stamps[13]}\nMAM_SANDBOX_IMAGE=mam-sandbox:${sb[1]}\n`);
	writeFileSync(join(stage, '.env'), `MAM_STAGE_IMAGE="mam-stage:${st[1]}"\nMAM_SANDBOX_IMAGE=mam-sandbox:staging\n`);
	// what was live before the last rolls: the newest three are read as pins; [2] pinned an app stamp older than the newest ten
	for (const s of stamps) writeFileSync(join(live, `.env.bak-${s}`), `MAM_APP_IMAGE=mam-app:${stamps[Math.max(0, stamps.indexOf(s) - 1)]}\n`);
	writeFileSync(join(live, `.env.bak-${stamps[11]}`), `MAM_APP_IMAGE=mam-app:${stamps[2]}\n`);
	writeFileSync(join(live, '.env.bak-before-the-move'), 'MAM_APP_IMAGE=mam-app:x\n');
	const run = (args = [], env = {}) => {
		const r = spawnSync('bash', [PRUNE, ...args], { cwd: live, encoding: 'utf8',
			env: { PATH: `${bin}:${process.env.PATH}`, FAKE: fake, TMPDIR: dir, MAM_PRUNE_ENVS: `${join(live, '.env')} ${join(stage, '.env')}`, ...env } });
		const plan = { keep: new Map(), delete: new Map(), files: [], cache: null };
		for (const l of r.stdout.split('\n')) {
			const [k, ref, , reason] = l.split('\t');
			if (k === 'keep' || k === 'delete') plan[k].set(ref, reason);
			else if (k === 'delete-file') plan.files.push(ref);
			else if (k === 'build-cache') plan.cache = ref;
		}
		const calls = existsSync(join(fake, 'calls')) ? readFileSync(join(fake, 'calls'), 'utf8').trim().split('\n') : [];
		return { ...r, plan, calls };
	};
	return { dir, fake, live, stage, stamps, sb, st, app, untagged, dangling, run };
}

test('dry run: the keep and delete lists follow the retention rule, each with its reason; nothing is changed', () => {
	const h = host();
	const r = h.run(['--dry-run']);
	assert.equal(r.status, 0, r.stderr);
	const { keep, delete: del } = r.plan;
	const s = h.stamps;
	// mam-app: the newest 10 (s[4]..s[13]), under both repository names; older ones go unless something holds them
	for (const k of s.slice(4)) { assert.ok(keep.has(`mam-app:${k}`), k); assert.ok(keep.has(`${ECR}/mam-app:${k}`), k); }
	assert.match(keep.get(`mam-app:${s[13]}`), /pinned by .*live\/\.env$/);
	assert.match(keep.get(`mam-app:${s[4]}`), /newest 10 of mam-app/);
	assert.match(keep.get(`mam-app:${s[1]}`), /used by a container/);                 // by image id
	assert.match(keep.get(`${ECR}/mam-app:${s[1]}`), /used by a container/);          // the same image under its other name
	assert.match(keep.get(`mam-app:${s[2]}`), /pinned by .*\.env\.bak-.*\(rollback\)/); // what was live before one of the last three rolls
	assert.match(del.get(`mam-app:${s[0]}`), /older than the newest 10/);
	assert.ok(del.has(`mam-app:${s[3]}`) && del.has(`${ECR}/mam-app:${s[3]}`));
	assert.match(keep.get('mam-app:latest'), /not a build stamp/);
	assert.match(keep.get('mam-app:20261106-lab-51037ba'), /not a build stamp/);
	// sandbox families: the newest 2 each, and the PINNED old stamp of the base and of its variant although no container has it
	for (const fam of ['mam-sandbox', 'mam-sandbox-browser']) {
		assert.match(keep.get(`${fam}:${h.sb[1]}`), /pinned by .*live\/\.env$/, fam);
		assert.ok(keep.has(`${fam}:${h.sb[4]}`) && keep.has(`${fam}:${h.sb[3]}`) && keep.has(`${fam}:staging`), fam);
		assert.ok(del.has(`${fam}:${h.sb[0]}`) && del.has(`${fam}:${h.sb[2]}`), fam);
	}
	// staging: the newest 2, what the staging .env pins (quoted there), and what a container names
	assert.match(keep.get(`mam-stage:${h.st[1]}`), /pinned by .*stage\/\.env$/);
	assert.match(keep.get(`mam-stage:${h.st[0]}`), /used by a container/);               // by name: its container is stopped, the id differs
	assert.ok(keep.has(`mam-stage:${h.st[3]}`) && keep.has(`mam-stage:${h.st[2]}`));
	// untagged images of a product repository: the one a container runs, plus the newest one
	assert.match(keep.get(h.untagged[0]), /used by a container/);
	assert.match(keep.get(h.untagged[3]), /the previous one/);
	assert.ok(del.has(h.untagged[1]) && del.has(h.untagged[2]));
	// other projects and images of no repository: not in either list
	for (const ref of [...keep.keys(), ...del.keys()]) assert.match(ref, /(^|\/)mam-(app|stage|sandbox|sandbox-browser):|^sha256:/, ref);
	for (const d of h.dangling) assert.ok(!keep.has(d) && !del.has(d));
	assert.ok(![...del.keys(), ...keep.keys()].some((x) => /mam-dev-app|rocket|mam-application/.test(x)));
	assert.equal(del.size, 4 + 4 + 0 + 2); // app: 2 stamps under 2 names; sandbox + variant: 2 stamps each; stage: none; untagged: 2
	// .env.bak files: the newest three stay; of the others, those whose stamp has no image left would go; a hand-made one is never listed
	assert.deepEqual(r.plan.files.map((f) => f.split('.bak-')[1]).sort(), [s[0], s[3]].sort());
	assert.equal(r.plan.cache, null);
	assert.ok(!r.calls.some((c) => /^rmi|prune -f|volume|system/.test(c)), r.calls.join('; '));
	assert.ok(existsSync(join(h.live, `.env.bak-${s[0]}`)));
});

test('a real run removes exactly the delete list, one rmi each, never forced, never a volume; a refusal is a warning and exit 0', () => {
	const h = host();
	const want = [...h.run(['--dry-run']).plan.delete.keys()].sort();
	writeFileSync(join(h.fake, 'calls'), '');
	writeFileSync(join(h.fake, 'refuse'), `mam-app:${h.stamps[0]}\n`);
	const r = h.run([], { MAM_BUILD_CACHE_KEEP: '20GB' });
	assert.equal(r.status, 0, r.stderr);
	const rmi = r.calls.filter((c) => c.startsWith('rmi '));
	assert.deepEqual(rmi.map((c) => c.replace(/^rmi -- /, '')).sort(), want);
	for (const c of r.calls) assert.doesNotMatch(c, /volume|system prune|container prune|image prune|(^| )(-f|--force)( |$).*rmi|rmi.*(^| )(-f|--force)( |$)|--all| -a( |$)| rm /, c);
	assert.match(r.stderr, new RegExp(`WARNING not removed: mam-app:${h.stamps[0]} `));
	assert.match(r.stdout, new RegExp(`prune: ${want.length - 1} image\\(s\\) removed, 1 refused`));
	assert.ok(r.calls.includes('builder prune -f --keep-storage 20GB'));
	assert.ok(!existsSync(join(h.live, `.env.bak-${h.stamps[3]}`)) && !existsSync(join(h.live, `.env.bak-${h.stamps[0]}`)));
	for (const k of [1, 2, 4, 11, 12, 13]) assert.ok(existsSync(join(h.live, `.env.bak-${h.stamps[k]}`)), String(k));
	assert.ok(existsSync(join(h.live, '.env.bak-before-the-move')));
});

test('settings: the counts, images of no repository, the renamed build cache flag, no cache setting = no cache call', () => {
	const h = host();
	let r = h.run(['--dry-run'], { MAM_KEEP_APP: '1', MAM_KEEP_SANDBOX: '0', MAM_KEEP_STAGE: '0', MAM_KEEP_ROLLBACKS: '0', MAM_KEEP_UNTAGGED: '0', MAM_PRUNE_DANGLING: '1', MAM_BUILD_CACHE_KEEP: '10GB' });
	const { keep, delete: del } = r.plan;
	assert.deepEqual([...keep.keys()].filter((k) => /mam-app:202612/.test(k)).sort(),
		[`${ECR}/mam-app:${h.stamps[1]}`, `${ECR}/mam-app:${h.stamps[13]}`, `mam-app:${h.stamps[1]}`, `mam-app:${h.stamps[13]}`].sort());
	assert.ok(keep.has(`mam-sandbox:${h.sb[1]}`) && keep.has(`mam-sandbox-browser:${h.sb[1]}`) && del.has(`mam-sandbox:${h.sb[4]}`)); // the pin outlives N = 0
	assert.ok(keep.has(`mam-stage:${h.st[1]}`) && keep.has(`mam-stage:${h.st[0]}`) && del.has(`mam-stage:${h.st[3]}`));
	assert.ok(keep.has(h.untagged[0]) && del.has(h.untagged[3]));
	assert.match(keep.get(h.dangling[0]), /used by a container/);
	assert.match(del.get(h.dangling[1]), /no repository/);
	assert.equal(r.plan.cache, 'docker builder prune -f --keep-storage 10GB');
	writeFileSync(join(h.fake, 'builderhelp'), '      --max-used-space bytes\n      --reserved-space bytes   Amount of disk space always allowed to keep for cache\n');
	r = h.run(['--dry-run'], { MAM_BUILD_CACHE_KEEP: '10GB' });
	assert.equal(r.plan.cache, 'docker builder prune -f --reserved-space 10GB');
	r = h.run(['--dry-run'], { MAM_BUILD_CACHE_KEEP: '10GB; rm -rf /' });
	assert.equal(r.plan.cache, null); assert.match(r.stderr, /is not a size/);
	writeFileSync(join(h.fake, 'calls'), '');
	r = h.run([]);
	assert.ok(!r.calls.some((c) => c.startsWith('builder')), r.calls.join('; '));
});

test('fails safe: a missing env file, a Docker that does not answer, a high load = nothing removed, exit 0; a bad argument = exit 2', () => {
	const h = host();
	let r = h.run([], { MAM_PRUNE_ENVS: `${join(h.live, '.env')} ${join(h.dir, 'nowhere/.env')}` });
	assert.equal(r.status, 0); assert.match(r.stderr, /pins are unknown: nothing removed/);
	assert.ok(!r.calls.some((c) => c.startsWith('rmi')));
	writeFileSync(join(h.fake, 'down'), '');
	r = h.run([]);
	assert.equal(r.status, 0); assert.match(r.stderr, /Docker does not answer/);
	assert.ok(!r.calls.some((c) => c.startsWith('rmi')));
	r = h.run([], { MAM_PRUNE_MAX_LOAD: '-1' });
	assert.equal(r.status, 0); assert.match(r.stderr, /load .* is above -1: nothing done/);
	assert.equal(h.run(['--force']).status, 2);
	assert.ok(existsSync(join(h.live, `.env.bak-${h.stamps[0]}`)));
});

// sandbox/Dockerfile: the browser layer (Chromium, 646 MB) must sit BELOW the product files, or every product commit reinstalls it
//. The price is that the product steps are written twice: they must stay the same text.
test('sandbox/Dockerfile: Chromium is installed below the product files, and both final stages carry the same product steps', () => {
	const text = readFileSync(join(ROOT, 'sandbox/Dockerfile'), 'utf8');
	const stages = text.split(/^(?=FROM )/m).filter((s) => s.startsWith('FROM '));
	const head = (s) => s.split('\n')[0];
	assert.deepEqual(stages.map(head), ['FROM debian:bookworm-slim AS os', 'FROM os AS os-browser', 'FROM os AS base', 'FROM os-browser AS browser']);
	const [os, osBrowser, base, browser] = stages;
	assert.match(osBrowser, /apt-get install -y --no-install-recommends chromium /);
	assert.ok(!/COPY (--chmod=\d+ )?(bin|product|managed)\//.test(os + osBrowser), 'no product file below the browser layer');
	const product = (s) => { const m = s.match(/# >>> product steps[^\n]*\n([\s\S]*?)# <<< product steps/); assert.ok(m, head(s)); return m[1]; };
	assert.equal(product(browser), product(base));
	assert.match(product(base), /COPY product\/ \/opt\/mam\/image\//);
	assert.match(product(base), /ENTRYPOINT \["\/usr\/local\/bin\/sandbox-entry"\]/);
	assert.match(product(base), /\nUSER mam\n/);
});
