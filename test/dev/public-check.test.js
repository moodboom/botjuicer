// dev/public-check.sh: the allowlist is exact. A listed finding is not counted; a stale entry and a changed count fail the check;
// a denylist-class entry is reported as pending; without a denylist such entries are not compared. Runs on a temp directory
// with a denylist and an allowlist of its own (never the checkout's).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SH = fileURLToPath(new URL('../../dev/public-check.sh', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'mam-pubcheck-'));
const tree = join(root, 'tree'); mkdirSync(join(tree, 'a b'), { recursive: true }); mkdirSync(join(tree, 'node_modules/x'), { recursive: true });
const KEY = ['fc', '0123456789abcdef0123'].join('-'); // a secret shape, put together here so that this file has none
writeFileSync(join(tree, 'a b', 'one.js'), `const k = '${KEY}';\nconst host = 'zanzibar';\n`);
writeFileSync(join(tree, 'two.js'), 'nothing here\n');
writeFileSync(join(tree, 'node_modules/x/i.js'), `'${KEY}' zanzibar\n`); // never scanned
const deny = join(root, 'deny.txt'); writeFileSync(deny, '# a comment\nlan-host \\bzanzibar\\b\n');
const allow = (text) => { const f = join(root, 'allow.txt'); writeFileSync(f, text); return f; };
const run = (...args) => { const r = spawnSync('bash', [SH, ...args, tree], { encoding: 'utf8' }); return { rc: r.status, out: r.stdout + r.stderr }; };

test('no allowlist: both findings count, by class and file, and no match is printed', () => {
  const r = run('--denylist', deny, '--allow', '/dev/null');
  assert.equal(r.rc, 1);
  assert.match(r.out, /a b\/one\.js: lan-host=1 firecrawl-key=1/); assert.match(r.out, /\n1 files with findings/);
  assert.ok(!r.out.includes(KEY) && !/zanzibar/.test(r.out.replace(/denylist: \S+/, '')));
});

test('exact entries: the secret shape is allowed, the denylist entry is counted as pending, the tree is clean', () => {
  const r = run('--denylist', deny, '--allow', allow('# why\na b/one.js:firecrawl-key=1 invented for this test\na b/one.js:lan-host=1 PENDING: a comment\n'));
  assert.equal(r.rc, 0, r.out);
  assert.match(r.out, /allowlist: 1 secret-shape entries used; PENDING: 1 denylist entries in 1 files wait for their scrub; 0 stale, 0 with another count\nclean: no findings/);
});

test('a stale entry fails, and so does another count (that finding is counted again)', () => {
  let r = run('--denylist', deny, '--allow', allow('a b/one.js:firecrawl-key=1 invented\na b/one.js:lan-host=1 pending\ntwo.js:firecrawl-key=1 gone\n'));
  assert.equal(r.rc, 1); assert.match(r.out, /STALE allowlist entry \(no such finding any more\): two\.js:firecrawl-key/); assert.match(r.out, /1 stale, 0 with another count\nno findings, but the allowlist is not exact/);
  r = run('--denylist', deny, '--allow', allow('a b/one.js:firecrawl-key=2 invented\na b/one.js:lan-host=1 pending\n'));
  assert.equal(r.rc, 1); assert.match(r.out, /allowlist count differs \(listed 2, found 1\): a b\/one\.js:firecrawl-key/); assert.match(r.out, /firecrawl-key +secret +1 +1/);
  assert.equal(run('--report', '--denylist', deny, '--allow', allow('two.js:firecrawl-key=1 gone\n')).rc, 0, '--report never fails');
});

test('no denylist (a public checkout): denylist entries are not compared, secret entries are', () => {
  const r = run('--denylist', join(root, 'none'), '--allow', allow('a b/one.js:firecrawl-key=1 invented\na b/one.js:lan-host=1 pending\n'));
  assert.equal(r.rc, 0, r.out); assert.match(r.out, /1 secret-shape entries used; 1 denylist entries not compared \(no denylist here\); 0 stale/);
});

test('a line without a reason or a count is refused', () => {
  assert.equal(run('--allow', allow('a b/one.js:firecrawl-key=1\n')).rc, 2);
  assert.equal(run('--allow', allow('a b/one.js:firecrawl-key because\n')).rc, 2);
});
