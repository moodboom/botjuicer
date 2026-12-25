// deploy/site-values.sh: the site file is read, never run; a value that is already set wins; the generic scripts hold no site of their own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const lib = join(root, 'deploy/site-values.sh');
const dir = mkdtempSync(join(tmpdir(), 'mam-site-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const file = (name, text) => { const f = join(dir, name); writeFileSync(f, text); return f; };
const sh = (script, env = {}) => spawnSync('bash', ['-c', `. "${lib}"; ${script}`], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

test('mam_site_load: sets what is not set, keeps what is, exports nothing, runs nothing', () => {
  const f = file('a.env', `# a comment\n\nMAM_ROLL_HOST=alpha\nMAM_ROLL_PORT=8180\nMAM_X=$(touch ${dir}/ran) \`touch ${dir}/ran\` ; touch ${dir}/ran\nMAM_URL=s3://b/p?region=r&x=1`);
  const r = sh('mam_site_load || exit 9; echo "$MAM_ROLL_HOST|$MAM_ROLL_PORT|$MAM_URL"; bash -c \'echo "child:${MAM_ROLL_HOST:-none}"\'', { MAM_SITE_FILE: f, MAM_ROLL_PORT: '9000' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'alpha|9000|s3://b/p?region=r&x=1\nchild:none\n'); // the last line of the file has no newline: still read
  assert.ok(!existsSync(join(dir, 'ran')), 'a value was run as code');
});

test('mam_site_load: no file named = nothing; a named file that is missing or has a bad line = error', () => {
  assert.equal(sh('mam_site_load && echo ok').stdout, 'ok\n');
  assert.equal(sh('mam_site_load', { MAM_SITE_FILE: join(dir, 'none.env') }).status, 1);
  for (const bad of ['just words', 'lower=1', '1X=2', 'export A=1', 'A B=1']) {
    assert.equal(sh('mam_site_load', { MAM_SITE_FILE: file('bad.env', bad + '\n') }).status, 1, bad);
  }
});

test('mam_site_get: one value of one file, empty when absent, no prefix match', () => {
  const f = file('b.env', 'MAM_SITE_URL=https://a.example.test\nMAM_SITE=x\n');
  assert.equal(sh(`mam_site_get "${f}" MAM_SITE_URL; mam_site_get "${f}" MAM_SITE; echo "[$(mam_site_get "${f}" MAM_NONE)]"`).stdout, 'https://a.example.test\nx\n[]\n');
});

test('roll.sh rolls nothing without a port or, for another host, without a directory; build scripts name no host', () => {
  const run = (args, env = {}) => spawnSync('bash', [join(root, 'deploy/roll.sh'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, ...env } });
  let r = run(['--stamp', 's1']);
  assert.equal(r.status, 2); assert.match(r.stderr, /no port/);
  r = run(['--stamp', 's1', '--host', 'alpha', '--port', '1']);
  assert.equal(r.status, 2); assert.match(r.stderr, /no directory/);
  r = run(['--stamp', 's1', '--site', 'no-such-site']);
  assert.equal(r.status, 2); assert.match(r.stderr, /site file not found/);
  for (const f of ['deploy/build.sh', 'deploy/roll.sh', 'dev/sandbox-build.sh']) {
    const code = readFileSync(join(root, f), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.doesNotMatch(code, /\d{12}\.dkr\.ecr|development\/|HOST:-(?!local\b)[a-z]/, f + ' holds a site value');
    assert.match(code, /mam_site_load/);
  }
});

test('dev/ship.sh is the stub of the overlay chain', () => {
  const stub = readFileSync(join(root, 'dev/ship.sh'), 'utf8');
  assert.match(stub, /site\/ops\/ship\.sh/); assert.match(stub, /no site overlay here/);
  assert.ok(stub.split('\n').length < 10);
});
