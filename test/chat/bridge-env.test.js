// bp-claude-bridge and the workspace's session environment (~/.config/mam/env.d/*.sh, docs/modules.md "The session environment"):
// member mode sources it before claude starts, as a terminal's shell does; the mode on the server's key does not; a
// CLAUDE_CODE_OAUTH_TOKEN or (member mode) an ANTHROPIC_API_KEY of the caller never reaches claude. A stand-in `claude` writes its
// environment to a file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BRIDGE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'journal-app', 'bin', 'bp-claude-bridge');

function run(extra) {
  const d = mkdtempSync(join(tmpdir(), 'mam-bridge-env-'));
  try {
    mkdirSync(join(d, 'bin')); mkdirSync(join(d, 'home', '.config', 'mam', 'env.d'), { recursive: true });
    writeFileSync(join(d, 'bin', 'claude'), '#!/bin/sh\nenv > "$FAKE_OUT"\ncat >/dev/null\necho \'{"type":"result","result":"ok","is_error":false}\'\n');
    chmodSync(join(d, 'bin', 'claude'), 0o755);
    writeFileSync(join(d, 'home', '.config', 'mam', 'env.d', '10-site.sh'), "export HTTPS_PROXY='http://proxy.example:3128'\n");
    writeFileSync(join(d, 'home', '.config', 'mam', 'env.d', '20-broken.sh'), 'false\necho "$NOT_SET_ANYWHERE" >/dev/null\nexport AFTER_BROKEN=1\n'); // must not stop the chat
    writeFileSync(join(d, 'home', '.config', 'mam', 'env.d', '30-syntax.sh'), 'export BEFORE_SYNTAX=1\nif then\n'); // does not parse: left out whole
    writeFileSync(join(d, 'home', '.config', 'mam', 'env.d', '40-exit.sh'), 'export BEFORE_EXIT=1\nexit 3\n'); // would end the shell: left out whole
    writeFileSync(join(d, 'home', '.config', 'mam', 'env.d', 'notes.txt'), 'export NOT_A_SCRIPT=1\n'); // only *.sh
    const out = execFileSync(BRIDGE, [], {
      input: '{"message":"hi"}', timeout: 20000,
      env: { PATH: `${join(d, 'bin')}:/usr/bin:/bin`, HOME: join(d, 'home'), FAKE_OUT: join(d, 'out'), BP_CHAT_ROOT: join(d, 'chat'), BP_CHAT_UID: '1', CLAUDE_CODE_OAUTH_TOKEN: 'from-the-caller', ...extra },
    }).toString();
    assert.match(out, /"result":"ok"/);
    return Object.fromEntries(readFileSync(join(d, 'out'), 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  } finally { rmSync(d, { recursive: true, force: true }); }
}

test('member mode: every env.d/*.sh of the workspace is in claude\'s environment, a file that fails does not stop the chat, the caller\'s credentials are not', () => {
  const e = run({ BP_CHAT_AUTH: 'member', ANTHROPIC_API_KEY: 'key-of-the-caller' });
  assert.equal(e.HTTPS_PROXY, 'http://proxy.example:3128');
  assert.equal(e.AFTER_BROKEN, '1');
  assert.equal('NOT_A_SCRIPT' in e, false);
  assert.equal('BEFORE_SYNTAX' in e, false); assert.equal('BEFORE_EXIT' in e, false);
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in e, false);
  assert.equal('ANTHROPIC_API_KEY' in e, false);
});

test('the server\'s key mode: the session environment is not read, and the caller\'s subscription token is dropped', () => {
  const e = run({ ANTHROPIC_API_KEY: 'key-of-the-server' });
  assert.equal('HTTPS_PROXY' in e, false);
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in e, false);
  assert.equal(e.ANTHROPIC_API_KEY, 'key-of-the-server');
});
