import { freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const db = await freshDb();
const S = await import('../../server/lib/claudeStore.js');
let dir, latestV, fetched;
const mk = (v, ageDays = 0) => {
  const d = join(dir, 'versions', v);
  mkdirSync(join(d, 'bin'), { recursive: true }); writeFileSync(join(d, 'bin/claude'), '');
  const t = new Date(Date.now() - ageDays * 86400000); utimesSync(d, t, t);
};
beforeEach(async () => {
  await freshDb();
  dir = mkdtempSync(join(tmpdir(), 'cstore-')); process.env.MAM_CLAUDE_STORE = dir;
  latestV = '1.0.1'; fetched = 0;
  S._deps.now = () => Date.now();
  S._deps.fetch = async () => { fetched++; if (!latestV) throw new Error('down'); return { ok: true, json: async () => ({ 'dist-tags': { latest: latestV } }) }; };
  S._deps.npmInstall = async (prefix, v) => { mkdirSync(join(prefix, 'bin'), { recursive: true }); writeFileSync(join(prefix, 'bin/claude'), ''); S._deps._got = v; };
  S._deps.cliVersion = async () => S._deps._got;
});

test('disabled without a store dir', async () => {
  process.env.MAM_CLAUDE_STORE = join(dir, 'nope');
  assert.equal(S.enabled(), false);
  assert.equal((await S.check()).enabled, false);
  assert.equal(fetched, 0);
});

test('first check seeds current; a second check at the same version is a no-op', async () => {
  let s = await S.check();
  assert.deepEqual([s.installed, s.latest, s.versions], ['1.0.1', '1.0.1', ['1.0.1']]);
  assert.equal(readlinkSync(join(dir, 'current')), 'versions/1.0.1');
  let n = 0; S._deps.npmInstall = async () => { n++; };
  s = await S.check();
  assert.equal(n, 0); assert.equal(s.lastCheck.installed, '1.0.1'); assert.equal(s.lastCheck.error, undefined);
});

test('flip keeps the old version dir; a failed version check leaves current alone and records the error', async () => {
  await S.check();
  latestV = '1.0.2';
  await S.check();
  assert.equal(S.installed(), '1.0.2');
  assert.ok(existsSync(join(dir, 'versions/1.0.1/bin/claude')));
  assert.ok(!existsSync(join(dir, 'current.tmp')));
  latestV = '1.0.3'; S._deps.cliVersion = async () => '9.9.9';
  const s = await S.check();
  assert.equal(s.installed, '1.0.2'); assert.match(s.lastCheck.error, /reports 9\.9\.9/);
  assert.deepEqual(S.versions(), ['1.0.1', '1.0.2']); // tmp dir cleaned
});

test('prune keeps current, the 3 newest, and anything younger than 7 days', async () => {
  for (const v of ['0.1.0', '0.2.0', '0.3.0', '0.4.0', '0.5.0']) mk(v, 30);
  mk('0.0.9', 30); mk('0.0.8', 1);
  await S.install('0.5.0'); // current = newest
  assert.deepEqual(S.versions(), ['0.0.8', '0.3.0', '0.4.0', '0.5.0']);
  await S.install('0.1.0'); // current = an old one: it survives even though it is not among the 3 newest
  assert.ok(S.versions().includes('0.1.0')); assert.equal(S.installed(), '0.1.0');
});

test('auto off installs nothing unless forced', async () => {
  db.setSiteKv('claude_auto_upgrade', false);
  let s = await S.check();
  assert.equal(s.installed, null); assert.equal(s.latest, '1.0.1'); assert.equal(s.auto, false);
  s = await S.check({ force: true });
  assert.equal(s.installed, '1.0.1');
});

test('registry failure keeps the last known latest and does not throw', async () => {
  await S.check();
  latestV = '';
  const s = await S.check();
  assert.equal(s.latest, '1.0.1'); assert.equal(s.lastCheck.error, 'registry unreachable');
});

test('installs are serialized', async () => {
  let live = 0, max = 0;
  S._deps.npmInstall = async (prefix, v) => { live++; max = Math.max(max, live); await new Promise((r) => setTimeout(r, 20)); mkdirSync(join(prefix, 'bin'), { recursive: true }); writeFileSync(join(prefix, 'bin/claude'), ''); S._deps._got = v; live--; };
  await Promise.all([S.install('2.0.0'), S.install('2.0.1')]);
  assert.equal(max, 1);
});
