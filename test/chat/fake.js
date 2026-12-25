// fake.js: wires the chat code to dev/stubs/fake-claude-bridge.sh. Import test/helpers.js FIRST in the test file.
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dir } from '../helpers.js';

export const FAKE = resolve(import.meta.dirname, '..', '..', 'dev', 'stubs', 'fake-claude-bridge.sh');
let n = 0;

// Point the chat at the fake bridge; returns the marker file path that records every spawn's env.
export function fakeBridge(mode = 'normal', env = {}) {
  const marker = join(dir, `marker${++n}`);
  Object.assign(process.env, {
    MAM_CLAUDE_BRIDGE: FAKE, MAM_CHAT_ENV_PASS: 'FAKE_BRIDGE_MODE,FAKE_BRIDGE_MARKER,FAKE_BRIDGE_DELAY',
    MAM_CHAT_ROOT: join(dir, 'chat'), FAKE_BRIDGE_MODE: mode, FAKE_BRIDGE_MARKER: marker, FAKE_BRIDGE_DELAY: '0.02',
  }, env);
  return marker;
}

// The marker's COMPLETE SPAWN blocks as objects ({stream, BP_CHAT_UID, ...}). The stub writes a block one echo (one write) per
// line, so a poll can catch a block half written: under a loaded full run, until(() => spawns(m).length) returned a block
// without BP_CHAT_TOKEN yet and test/chat/internal.test.js failed from its first test. A block counts once its last line
// (LEAK_SEAL=) is in.
export function spawns(marker) {
  if (!existsSync(marker)) return [];
  return readFileSync(marker, 'utf8').split('SPAWN ').filter((blk) => /\nLEAK_SEAL=[^\n]*\n/.test(blk)).map((blk) => {
    const [head, ...rest] = blk.trim().split('\n');
    return { stream: head.replace('stream=', ''), ...Object.fromEntries(rest.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) };
  });
}
export const payload = (marker) => JSON.parse(readFileSync(marker + '.payload', 'utf8'));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll until fn() is truthy (or throw after ms).
export async function until(fn, ms = 5000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('until(): timed out');
    await sleep(15);
  }
}
