// What the in-tree module `mail-ses` registers when it loads (server/modules/mail-ses/index.js): its hooks.
// The loader itself is tested with fixture modules in test/lib/modules.test.js.
import { freshDb, load, withModules } from '../../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const M = await load('lib/modules.js');

test('mail-ses answers its hooks, and nothing of it is there without the module', async () => {
  const undo = await withModules(['mail-ses']);
  try {
    for (const h of ['mailHeaders', 'mailBlocked', 'adminMember', 'adminMemberSet']) assert.equal(M.hooks.has(h), true, h);
  } finally { undo(); }
  const none = await withModules('none');
  try {
    for (const h of ['mailHeaders', 'mailBlocked', 'adminMember', 'adminMemberSet']) assert.equal(M.hooks.has(h), false, h);
  } finally { none(); }
});
