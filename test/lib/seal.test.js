// seal.js with MAM_SEAL_KEY set (the helper's default). The dev-key-file and bad-key paths live in seal-devkey / seal-badkey
// because the key is cached per process.
import '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
const { seal, unseal } = await import('../../server/lib/seal.js');

test('round trip: unseal(seal(x)) is x, including unicode and long values', () => {
  for (const v of ['gho_token', 'päss wörd ✓', 'x'.repeat(5000)]) assert.equal(unseal(seal(v)), v);
});

test('every seal is different (random IV) but both unseal', () => {
  const a = seal('same'), b = seal('same');
  assert.notEqual(a, b);
  assert.equal(unseal(a), 'same');
  assert.equal(unseal(b), 'same');
});

test('the output is base64 of iv(12) + tag(16) + ciphertext and hides the plaintext', () => {
  const raw = Buffer.from(seal('hello'), 'base64');
  assert.equal(raw.length, 12 + 16 + 5);
  assert.ok(!raw.includes('hello'));
});

test('tampering with the iv, tag or ciphertext yields "" (GCM authentication fails)', () => {
  const raw = Buffer.from(seal('secret-token'), 'base64');
  for (const i of [0, 12, 28, raw.length - 1]) {
    const t = Buffer.from(raw);
    t[i] ^= 0x01;
    assert.equal(unseal(t.toString('base64')), '', `byte ${i}`);
  }
});

test('truncated or malformed input unseals to "" and never throws', () => {
  for (const v of ['', null, undefined, 'not base64 !!!', 'AAAA', Buffer.alloc(28).toString('base64'), Buffer.alloc(40).toString('base64')]) assert.equal(unseal(v), '');
  assert.equal(unseal(seal('x').slice(0, -6)), '');
});

test('a blob sealed under a different key unseals to ""', () => {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', Buffer.from('cd'.repeat(32), 'hex'), iv);
  const ct = Buffer.concat([c.update('hello', 'utf8'), c.final()]);
  const foreign = Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
  assert.equal(unseal(foreign), '');
});

test('a blob built by hand under the configured key does unseal (format is iv|tag|ct, aes-256-gcm)', () => {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', Buffer.from('ab'.repeat(32), 'hex'), iv);
  const ct = Buffer.concat([c.update('handmade', 'utf8'), c.final()]);
  assert.equal(unseal(Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64')), 'handmade');
});
