// seal.js without MAM_SEAL_KEY: the generated dev key file.
import { dir } from '../helpers.js';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
delete process.env.MAM_SEAL_KEY;
const KEYFILE = join(dir, 'data', 'seal.key');
const warn = mock.method(console, 'warn', () => {});
const { seal, unseal } = await import('../../server/lib/seal.js');

test('no key file exists until the first seal; then a 0600 file with 32 hex bytes is created beside the database', () => {
  assert.equal(existsSync(KEYFILE), false);
  const blob = seal('a');
  assert.ok(existsSync(KEYFILE));
  assert.equal(statSync(KEYFILE).mode & 0o777, 0o600);
  assert.match(readFileSync(KEYFILE, 'utf8'), /^[0-9a-f]{64}\n$/);
  assert.equal(unseal(blob), 'a');
});

test('the warning about the dev key prints exactly once', () => {
  seal('b'); unseal(seal('c'));
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /MAM_SEAL_KEY not set: using the dev key .*seal\.key/);
});

test('the key is stable across calls (round trip keeps working)', () => {
  assert.equal(unseal(seal('stable')), 'stable');
});
