// The sandbox side of hot product updates (node-app skill "Product store"): mam-shim's choice, mam-refresh-home, and mam-chatd leaving
// for the new version. The shim's two roots are fixed paths, so the test runs a copy with them rewritten into a temp dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const B = await import('../../server/lib/productBundle.js');
const tool = (dir, name, says) => { mkdirSync(join(dir, 'bin'), { recursive: true }); writeFileSync(join(dir, 'bin', name), `#!/bin/sh\necho "${says} $*"\n`); chmodSync(join(dir, 'bin', name), 0o755); };

test('mam-shim: the live store wins, the image copy is the fallback (no store, no such tool there, or disabled); args pass through', () => {
  const d = mkdtempSync(join(tmpdir(), 'shim-'));
  try {
    const shim = readFileSync(join(ROOT, 'sandbox/bin/mam-shim'), 'utf8');
    assert.match(shim, /S=\/opt\/mam\/claude\/product\n/);
    assert.match(shim, /p="\/opt\/mam\/image\/bin\/\$n"/);
    mkdirSync(join(d, 'ulb'));
    writeFileSync(join(d, 'ulb/mam-shim'), shim.replace('S=/opt/mam/claude/product', `S=${d}/store`).replace('/opt/mam/image/bin', `${d}/image/bin`));
    chmodSync(join(d, 'ulb/mam-shim'), 0o755);
    for (const n of ['claw-attach', 'mam-sync']) symlinkSync('mam-shim', join(d, 'ulb', n));
    tool(join(d, 'image'), 'claw-attach', 'image'); tool(join(d, 'image'), 'mam-sync', 'image');
    const run = (n, ...a) => spawnSync(join(d, 'ulb', n), a, { encoding: 'utf8' }).stdout.trim();
    assert.equal(run('claw-attach', 'a', 'b c'), 'image a b c'); // no store at all
    tool(join(d, 'store/versions/v1'), 'claw-attach', 'v1');
    symlinkSync('versions/v1', join(d, 'store/current'));
    assert.equal(run('claw-attach', 'x'), 'v1 x');
    assert.equal(run('mam-sync'), 'image'); // the store's version lacks this tool
    tool(join(d, 'store/versions/v2'), 'claw-attach', 'v2');
    symlinkSync('versions/v2', join(d, 'store/.c')); renameSync(join(d, 'store/.c'), join(d, 'store/current')); // the app's atomic flip
    assert.equal(run('claw-attach'), 'v2');
    writeFileSync(join(d, 'store/disabled'), 'x');
    assert.equal(run('claw-attach'), 'image');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('mam-refresh-home: product skills, CLAUDE.md and the tmux conf come from its own bundle; member files are kept', () => {
  const d = mkdtempSync(join(tmpdir(), 'refresh-'));
  try {
    B.buildBundle(join(d, 'bundle'));
    const home = join(d, 'home');
    mkdirSync(join(home, '.claude/skills/mine'), { recursive: true });
    writeFileSync(join(home, '.claude/skills/mine/SKILL.md'), 'member skill');
    writeFileSync(join(home, '.claude/settings.json'), '{"member":1}');
    writeFileSync(join(home, '.claude/member.md'), 'mine');
    writeFileSync(join(home, '.claude/CLAUDE.md'), 'stale product copy');
    const r = spawnSync('bash', [join(d, 'bundle/bin/mam-refresh-home')], { env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(home, '.claude/CLAUDE.md'), 'utf8'), readFileSync(join(ROOT, 'sandbox/claude/CLAUDE.md'), 'utf8'));
    assert.ok(existsSync(join(home, '.claude/skills/checkpoint/SKILL.md')));
    assert.ok(existsSync(join(home, '.config/claw/claw.tmux.conf')));
    assert.equal(readFileSync(join(home, '.claude/settings.json'), 'utf8'), '{"member":1}');
    assert.equal(readFileSync(join(home, '.claude/skills/mine/SKILL.md'), 'utf8'), 'member skill');
    assert.equal(readFileSync(join(home, '.claude/member.md'), 'utf8'), 'mine');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('mam-refresh-home: the Parallel search server is registered once; an existing one, or one the member removed, is left alone', () => {
  const d = mkdtempSync(join(tmpdir(), 'refresh-pl-'));
  try {
    B.buildBundle(join(d, 'bundle'));
    const bin = join(d, 'bin'); mkdirSync(bin); const log = join(d, 'calls.log');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho "claude $*" >> "${log}"\n`, { mode: 0o755 });
    const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
    const run = (home) => spawnSync('bash', [join(d, 'bundle/bin/mam-refresh-home')], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home }, encoding: 'utf8' });
    const h1 = join(d, 'h1'); mkdirSync(h1);
    assert.equal(run(h1).status, 0);
    assert.deepEqual(calls(), ['claude mcp add --scope user --transport http parallel https://search.parallel.ai/mcp']);
    assert.ok(existsSync(join(h1, '.config/mam/parallel-added')));
    assert.equal(run(h1).status, 0); assert.equal(calls().length, 1);   // once: a member who removes it keeps it removed
    const h2 = join(d, 'h2'); mkdirSync(h2);
    writeFileSync(join(h2, '.claude.json'), JSON.stringify({ mcpServers: { parallel: { type: 'http', url: 'https://example.invalid/mine' } } }));
    assert.equal(run(h2).status, 0); assert.equal(calls().length, 1);   // their own server of that name is kept
    assert.ok(existsSync(join(h2, '.config/mam/parallel-added')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('mam-refresh-home: the operator\'s MAM_PARALLEL_URL reaches it through the bundle\'s settings.env: off = no search server, a URL = that server', () => {
  const d = mkdtempSync(join(tmpdir(), 'refresh-ps-'));
  try {
    assert.equal(B.workspaceSettings({}), '');
    assert.equal(B.bundleHash(undefined, {}), B.bundleHash(undefined, { MAM_PARALLEL_URL: ' ', MAM_LOOKUP_CONTACT: 'a"b' })); // nothing usable set: the bundle of before
    assert.equal(B.workspaceSettings({ MAM_PARALLEL_URL: 'off', MAM_LOOKUP_CONTACT: 'ops@example.org', OTHER: 'x' }), 'MAM_PARALLEL_URL=off\nMAM_LOOKUP_CONTACT=ops@example.org\n');
    assert.equal(B.workspaceSettings({ MAM_CLAUDE_USAGE: '1' }), 'MAM_CLAUDE_USAGE=1\n'); // the usage meter's switch travels the same way (mam-ops claude_usage reads it)
    const vOff = B.buildBundle(join(d, 'off'), undefined, { MAM_PARALLEL_URL: 'off' });
    assert.notEqual(vOff, B.bundleHash(undefined, {}));
    assert.equal(readFileSync(join(d, 'off/settings.env'), 'utf8'), 'MAM_PARALLEL_URL=off\n');
    B.buildBundle(join(d, 'url'), undefined, { MAM_PARALLEL_URL: 'https://search.example.org/mcp' });
    B.buildBundle(join(d, 'none'), undefined, {});
    assert.ok(!existsSync(join(d, 'none/settings.env')));
    const bin = join(d, 'bin'); mkdirSync(bin); const log = join(d, 'calls.log');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho "claude $*" >> "${log}"\n`, { mode: 0o755 });
    const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
    const run = (bundle, home, env = {}) => { mkdirSync(home, { recursive: true }); return spawnSync('bash', [join(d, bundle, 'bin/mam-refresh-home')], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ...env }, encoding: 'utf8' }); };
    assert.equal(run('off', join(d, 'h1')).status, 0);
    assert.deepEqual(calls(), []); assert.ok(!existsSync(join(d, 'h1/.config/mam/parallel-added')));
    assert.equal(run('url', join(d, 'h2')).status, 0);
    assert.deepEqual(calls(), ['claude mcp add --scope user --transport http parallel https://search.example.org/mcp']);
    assert.equal(run('none', join(d, 'h3'), { MAM_PARALLEL_URL: 'off' }).status, 0); // the environment wins over the file
    assert.equal(calls().length, 1);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('mam-refresh-home: a product tool with no image shim is linked into ~/.local/bin; shimmed, internal and member-owned names are left alone; stale links go', () => {
  const d = mkdtempSync(join(tmpdir(), 'links-'));
  try {
    B.buildBundle(join(d, 'bundle'));
    const home = join(d, 'home'), shims = join(d, 'shims'), ub = join(home, '.local/bin');
    mkdirSync(shims, { recursive: true }); mkdirSync(ub, { recursive: true });
    writeFileSync(join(shims, 'mam-shim'), '#!/bin/sh\n', { mode: 0o755 });
    symlinkSync('mam-shim', join(shims, 'mam-sync'));                 // baked into the image: no home link
    writeFileSync(join(ub, 'mam-mail'), 'member file');               // a member's own file of that name is kept
    symlinkSync(join(shims, 'mam-shim'), join(ub, 'mam-gone'));       // our link to a tool the bundle no longer has
    const run = () => spawnSync('bash', [join(d, 'bundle/bin/mam-refresh-home')], { env: { PATH: process.env.PATH, HOME: home, MAM_SHIM_DIR: shims }, encoding: 'utf8' });
    for (let i = 0; i < 2; i++) { const r = run(); assert.equal(r.status, 0, r.stderr); } // idempotent
    assert.equal(readlinkSync(join(ub, 'mam-transcribe')), join(shims, 'mam-shim'));
    assert.ok(!existsSync(join(ub, 'mam-sync')));
    assert.ok(!existsSync(join(ub, 'mam-ops')));
    assert.equal(readFileSync(join(ub, 'mam-mail'), 'utf8'), 'member file');
    assert.throws(() => readlinkSync(join(ub, 'mam-gone')));
    symlinkSync('mam-shim', join(shims, 'mam-transcribe'));           // a rebuilt image now has the shim: the home link is pruned
    assert.equal(run().status, 0);
    assert.throws(() => readlinkSync(join(ub, 'mam-transcribe')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('mam-chatd: an installed daemon exits (0) once the store publishes another version; a repo checkout never follows the store', async () => {
  const d = mkdtempSync(join(tmpdir(), 'hot-'));
  const kids = [];
  // each daemon its own FREE port (0 would mean the default, which a real sandbox's chatd holds). A guessed one (20000 + pid % 20000)
  // was sometimes taken: the daemon died at once on EADDRINUSE and "stays" failed after 76 ms (2026-12-12, it stopped a ship).
  const free = () => new Promise((ok, no) => { const sv = createServer(); sv.once('error', no); sv.listen(0, '127.0.0.1', () => { const n = sv.address().port; sv.close(() => ok(n)); }); });
  // A free port is only free until it is closed: under load another process (a parallel test file) can take it between our probe and
  // the daemon's bind, and the daemon dies with EADDRINUSE (code 1).
  // That death says nothing about the daemon, so the start is retried on a new port; the returned promise
  // settles only on a real exit.
  const start = (file) => new Promise((ok) => {
    const attempt = async (left) => {
      const c = spawn(process.execPath, [file], { env: { ...process.env, MAM_PRODUCT_STORE: join(d, 'store'), MAM_PRODUCT_IMAGE: join(d, 'image'), MAM_CHATD_HOT_MS: '150', MAM_CHATD_PORT: String(await free()), MAM_CHATD_HOST: '127.0.0.1', MAM_CHATD_SECRET: 's', HOME: d }, stdio: ['ignore', 'ignore', 'pipe'] });
      kids.push(c);
      let err = '';
      c.stderr.on('data', (b) => { err += b; });
      c.once('close', (code) => { if (code === 1 && left > 0 && /EADDRINUSE/.test(err)) attempt(left - 1); else ok(code); });
    };
    attempt(5);
  });
  const within = (p, ms) => Promise.race([p, new Promise((ok) => setTimeout(() => ok('running'), ms))]);
  try {
    B.buildBundle(join(d, 'image'));
    mkdirSync(join(d, 'store'));
    const image = start(join(d, 'image/bin/mam-chatd.mjs'));
    const repo = start(join(ROOT, 'sandbox/bin/mam-chatd.mjs'));
    assert.equal(await within(image, 700), 'running', 'no store version: the image daemon stays');
    B.buildBundle(join(d, 'store/versions/v1'));
    symlinkSync('versions/v1', join(d, 'store/current'));
    assert.equal(await within(image, 5000), 0, 'the store published: the image daemon leaves for it');
    const live = start(join(d, 'store/current/bin/mam-chatd.mjs'));
    assert.equal(await within(live, 700), 'running', 'the current version stays');
    writeFileSync(join(d, 'store/disabled'), 'x');
    assert.equal(await within(live, 5000), 0, 'disabled: back to the image copy');
    assert.equal(await within(repo, 300), 'running');
  } finally {
    for (const c of kids) c.kill('SIGKILL');
    rmSync(d, { recursive: true, force: true });
  }
});
