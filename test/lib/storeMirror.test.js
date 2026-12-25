// storeMirror.js: the wanted state read from the app's own store, the bundle as arguments, one helper run per change, the record,
// retry after a failure - and the helper's script itself, run for real against a scratch store (sh, tar, base64; npm faked).
import { freshDb } from '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

await freshDb();
const db = await import('../../server/lib/db.js');
const M = await import('../../server/lib/storeMirror.js');
const P = await import('../../server/lib/productStore.js');

const scratch = () => mkdtempSync(join(tmpdir(), 'mirror-'));
function withStore(fn) {
  const keep = { ...process.env }, store = scratch(), run = M._deps.run;
  Object.assign(process.env, { MAM_CLAUDE_STORE: store, MAM_STORE_MIRROR: '1', MAM_RUNTIME: 'docker' });
  db.setSiteKv('store_mirror', null);
  return Promise.resolve(fn(store)).finally(() => {
    for (const k of ['MAM_CLAUDE_STORE', 'MAM_STORE_MIRROR', 'MAM_RUNTIME']) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
    M._deps.run = run; rmSync(store, { recursive: true, force: true });
  });
}
const claude = (store, v) => { mkdirSync(join(store, 'versions', v, 'bin'), { recursive: true }); rmSync(join(store, 'current'), { force: true }); symlinkSync(join('versions', v), join(store, 'current')); };

test('off unless MAM_STORE_MIRROR=1 with a store and the docker runtime; sync is then a no-op', async () => {
  assert.equal(M.enabled(), false);
  assert.equal(await M.sync({ force: true }), null);
  assert.deepEqual(M.status(), { enabled: false });
});

test('sync: one helper run with the wanted state and the bundle; nothing moved = no run; a failure is recorded and retried', () => withStore(async (store) => {
  const calls = [];
  M._deps.run = async (script, args) => { calls.push(args); return `MIRROR claude=${args[0]} product=${args[1]} disabled=${args[2]}\n`; };
  const log = [];
  claude(store, '2.1.3');
  const v = P.publish({ log: () => {} }); // kicks a sync itself
  await M.idle();
  await M.sync({ log: (m) => log.push(m) });
  assert.equal(calls.length, 1, 'publish kicked one run; the next sync had nothing to do');
  assert.deepEqual(calls[0].slice(0, 3), ['2.1.3', v, '0']);
  assert.ok(calls[0].length > 3 && calls[0].slice(3).every((c) => c.length <= 100000), 'the bundle travels in pieces below the argument limit');
  assert.deepEqual(M.status().have, { claude: '2.1.3', product: v });
  // the pieces are the product version, as a tar.gz
  const out = scratch();
  execFileSync('tar', ['-xz', '-C', out], { input: Buffer.from(calls[0].slice(3).join(''), 'base64') });
  assert.equal(readFileSync(join(out, 'VERSION'), 'utf8').trim(), v);
  rmSync(out, { recursive: true, force: true });
  // a local change -> the next run; disable travels too
  P.setDisabled(true); await M.idle();
  assert.equal(calls.length, 2); assert.equal(calls[1][2], '1');
  // failure: recorded, logged, and the next plain sync runs again
  M._deps.run = async () => { throw new Error('Docker store: ECONNREFUSED'); };
  const r = await M.sync({ force: true, log: (m) => log.push(m) });
  assert.match(r.error, /ECONNREFUSED/); assert.match(log.at(-1), /failed/);
  M._deps.run = async (script, args) => { calls.push(args); return 'MIRROR claude=2.1.3 product=x disabled=1 \n'; };
  await M.sync({ log: () => {} });
  assert.equal(calls.length, 3, 'retried after the failure');
  assert.equal(M.status().error, undefined);
  // a helper that reports nothing is a failure
  M._deps.run = async () => 'npm ERR!';
  assert.match((await M.sync({ force: true, log: () => {} })).error, /reported nothing/);
}));

test('the script: installs a Claude Code version, unpacks the bundle, flips, disables, prunes; idempotent', () => withStore(async (store) => {
  const remote = scratch(), bin = scratch();
  // a fake npm on PATH: makes <prefix>/bin/claude print the version asked for
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in --prefix) p="$2"; shift;; @anthropic-ai/claude-code@*) v="${1##*@}";; esac; shift; done\n'
    + 'mkdir -p "$p/bin"; printf \'#!/bin/sh\\necho "%s (Claude Code)"\\n\' "${FAKE_V:-$v}" > "$p/bin/claude"; chmod 755 "$p/bin/claude"\n');
  chmodSync(join(bin, 'npm'), 0o755);
  const script = M.SCRIPT.replaceAll('/opt/mam/claude', remote);
  const run = (args, env = {}) => execFileSync('sh', ['-c', script, 'store', ...args], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  M._deps.run = async () => 'MIRROR claude=- product=- disabled=0 \n';
  const v = P.publish({ log: () => {} }); await M.idle();
  const pieces = M.bundleArgs(store, v);
  assert.match(run(['2.1.3', v, '0', ...pieces]), new RegExp(`MIRROR claude=2.1.3 product=${v} disabled=0`));
  assert.equal(readlinkSync(join(remote, 'current')), 'versions/2.1.3');
  assert.equal(readlinkSync(join(remote, 'product/current')), `versions/${v}`);
  assert.equal(readFileSync(join(remote, 'product/versions', v, 'VERSION'), 'utf8').trim(), v);
  assert.ok(existsSync(join(remote, 'product/versions', v, 'bin/claw-attach')));
  // again, without the bundle and with npm gone: nothing to do
  assert.match(run(['2.1.3', v, '1'], { PATH: '/usr/bin:/bin' }), /disabled=1/);
  assert.ok(existsSync(join(remote, 'product/disabled')));
  run(['2.1.3', v, '0'], { PATH: '/usr/bin:/bin' });
  assert.ok(!existsSync(join(remote, 'product/disabled')));
  // a CLI that reports another version is refused and leaves nothing behind
  assert.throws(() => run(['2.2.0', '-', '0'], { FAKE_V: '9.9.9' }), (e) => e.status === 4);
  assert.ok(!existsSync(join(remote, 'versions/2.2.0')) && !existsSync(join(remote, 'versions/2.2.0.tmp')));
  assert.equal(readlinkSync(join(remote, 'current')), 'versions/2.1.3');
  // a bundle that is not the named version is refused
  assert.throws(() => run(['-', 'aaaaaaaaaaaaaaaa', '0', ...pieces]), (e) => e.status === 5);
  assert.equal(readlinkSync(join(remote, 'product/current')), `versions/${v}`);
  // prune: old versions beyond the 3 newest go, the current one never
  const old = new Date(Date.now() - 9 * 86400 * 1000);
  for (const o of ['1.0.0', '1.0.1']) { mkdirSync(join(remote, 'versions', o)); utimesSync(join(remote, 'versions', o), old, old); }
  for (const n of ['2.2.0', '2.3.0', '2.10.0']) run([n, '-', '0']);
  utimesSync(join(remote, 'versions/2.1.3'), old, old);
  run(['2.1.3', '-', '0']);
  assert.ok(!existsSync(join(remote, 'versions/1.0.0')) && !existsSync(join(remote, 'versions/1.0.1')), 'old and outside the newest 3');
  assert.ok(existsSync(join(remote, 'versions/2.1.3')), 'current stays though old');
  assert.ok(existsSync(join(remote, 'versions/2.10.0')) && existsSync(join(remote, 'versions/2.2.0')));
  rmSync(remote, { recursive: true, force: true }); rmSync(bin, { recursive: true, force: true });
}));
