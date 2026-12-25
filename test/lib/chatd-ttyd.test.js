import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const { ttydCredential } = await import('../../server/lib/chatd.js');
let a, b;
beforeEach(async () => { delete process.env.MAM_CHATD_SECRET; a = await addUser(); b = await addUser(); });

test('ttydCredential: mam:<32 hex>, stable per uid, differs between uids', () => {
  assert.match(ttydCredential(a.id), /^mam:[0-9a-f]{32}$/);
  assert.equal(ttydCredential(a.id), ttydCredential(a.id));
  assert.notEqual(ttydCredential(a.id), ttydCredential(b.id));
});

test('ttydCredential changes with MAM_CHATD_SECRET', () => {
  const before = ttydCredential(a.id);
  process.env.MAM_CHATD_SECRET = 'other-secret';
  try {
    assert.notEqual(ttydCredential(a.id), before);
    assert.equal(ttydCredential(a.id), ttydCredential(b.id)); // one env secret -> same derivation
  } finally { delete process.env.MAM_CHATD_SECRET; }
});
