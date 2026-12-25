// seal.js with a MAM_SEAL_KEY of the wrong shape.
import '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.MAM_SEAL_KEY = 'tooshort';
const { seal, unseal } = await import('../../server/lib/seal.js');

test('seal throws a clear error naming the 64-hex requirement', () => {
  assert.throws(() => seal('x'), /MAM_SEAL_KEY must be 64 hex characters/);
});

test('unseal swallows the key error and returns ""', () => {
  assert.equal(unseal('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), '');
});

test('a non-hex key of the right length is rejected too', () => {
  process.env.MAM_SEAL_KEY = 'zz'.repeat(32);
  assert.throws(() => seal('x'), /64 hex/);
});
