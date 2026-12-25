// productBundle.js + productStore.js: the bundle's shape, and publish into a store dir (versioned, atomic `current`, idempotent, pruned).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const B = await import('../../server/lib/productBundle.js');
const S = await import('../../server/lib/productStore.js');

test('bundle: every tool the image shims, the skel, the chat bridge and the packs, with a stable version', () => {
  const d = mkdtempSync(join(tmpdir(), 'bundle-'));
  try {
    const v = B.buildBundle(join(d, 'b'));
    assert.match(v, /^[0-9a-f]{16}$/);
    assert.equal(v, B.bundleHash());
    assert.equal(readFileSync(join(d, 'b/VERSION'), 'utf8').trim(), v);
    for (const n of ['claw-attach', 'claw-attention', 'mam-chatd.mjs', 'mam-sync', 'mam-tools', 'mam-browser', 'mam-mail', 'mam-transcribe', 'mam-inbox', 'mam-schedule', 'mam-connect', 'mam-refresh-home', 'sandbox-entry']) {
      assert.equal(statSync(join(d, 'b/bin', n)).mode & 0o777, 0o755, n);
    }
    assert.ok(!existsSync(join(d, 'b/bin/claude')) && !existsSync(join(d, 'b/bin/mam-shim')), 'image-only files stay out');
    for (const f of ['skel/.claude/CLAUDE.md', 'skel/.claude/settings.json', 'skel/.config/claw/claw.tmux.conf', 'chat/bin/bp-claude-bridge', 'chat/mcp.js', 'chat/chat/CLAUDE.md', 'chat/package.json', 'tools.json']) assert.ok(existsSync(join(d, 'b', f)), f);
    assert.ok(readdirSync(join(d, 'b/skel/.claude/skills')).length > 0);
    assert.ok(!existsSync(join(d, 'b/skel/.claude/README.md')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('store: publish builds the version, flips current atomically, is idempotent; disable flag; no store = no-op', () => {
  const keep = process.env.MAM_CLAUDE_STORE;
  const store = mkdtempSync(join(tmpdir(), 'pstore-'));
  try {
    delete process.env.MAM_CLAUDE_STORE;
    assert.equal(S.publish(), null);
    assert.equal(S.status().enabled, false);
    process.env.MAM_CLAUDE_STORE = store;
    mkdirSync(join(store, 'product/versions/0000000000000000'), { recursive: true }); // an older version stays for running processes
    const logs = [];
    const v = S.publish({ log: (m) => logs.push(m) });
    assert.equal(v, B.bundleHash());
    assert.equal(readlinkSync(join(store, 'product/current')), `versions/${v}`);
    assert.ok(existsSync(join(store, 'product/current/bin/claw-attach')));
    assert.match(logs[0], /none -> /);
    assert.equal(S.publish({ log: (m) => logs.push(m) }), v);
    assert.equal(logs.length, 1, 'a second publish of the same bundle changes nothing');
    assert.deepEqual(S.status().versions.sort(), ['0000000000000000', v].sort());
    assert.equal(S.status().current, v);
    S.setDisabled(true); assert.equal(S.status().disabled, true);
    S.setDisabled(false); assert.equal(S.status().disabled, false);
    assert.equal(readdirSync(join(store, 'product')).filter((n) => n.startsWith('.')).length, 0, 'no temp files left');
  } finally {
    if (keep === undefined) delete process.env.MAM_CLAUDE_STORE; else process.env.MAM_CLAUDE_STORE = keep;
    rmSync(store, { recursive: true, force: true });
  }
});
