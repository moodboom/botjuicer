// The amazon_cart_link chat tool (chat/tools.js, via the loopback route with a real spawn token): the member's marketplace and tag, validation, the tool switch.
import { addUser, freshDb, makeApp } from '../../helpers.js';
import { fakeBridge, spawns, until } from '../../chat/fake.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.MAM_AMAZON_TAG = 'site-20'; // the site's own Associate tag (unset = no tag: lib.test.js)
await freshDb();
const P = await import('../../../server/lib/posts.js');
const store = await import('../../../server/chat/store.js');
const W = await import('../../../server/chat/warm.js');
const A = await import('../../../server/modules/amazon/amazon.js');
const DB = await import('../../../server/lib/db.js');
let app, alice, bob, todo;
before(async () => { app = await makeApp(); alice = await addUser(); bob = await addUser(); todo = P.createPost(alice.id, 'todo', { title: 'Groceries', status: 'publish' }); });
after(async () => { W.stopAll(); await app.close(); delete process.env.MAM_TOOLS_DISABLED; });
beforeEach(() => { fakeBridge('normal'); });
const call = (tool, body, tok) => app.inject({ method: 'POST', url: `/internal/chat/${tool}`, payload: JSON.stringify(body || {}), headers: { 'content-type': 'application/json', 'x-mam-chat-token': tok } })
  .then((r) => ({ status: r.statusCode, json: r.json() }));
async function tokenFor(uid, todoId, chatId) {
  const m = fakeBridge('normal');
  W.spawnWarm(uid, chatId, 'haiku', '', todoId);
  return (await until(() => { const s = spawns(m); return s.length && s; }))[0].BP_CHAT_TOKEN;
}

test('amazon_cart_link: the link uses the token member\'s marketplace and tag; bad input is a 422 with a plain message; off = refused', async () => {
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  const tok = await tokenFor(alice.id, todo.id, chat);
  let r = await call('amazon_cart_link', { items: [{ asin: 'b08n5wrwnw', quantity: 2 }] }, tok);
  assert.equal(r.status, 200);
  assert.match(r.json.text, /^https:\/\/www\.amazon\.com\/gp\/aws\/cart\/add\.html\?ASIN\.1=B08N5WRWNW&Quantity\.1=2&AssociateTag=site-20\n/);
  assert.match(r.json.text, /check the cart/);
  DB.setUserKv(alice.id, '_mam_tier', 'med');
  A.setConfig(alice.id, { domain: 'www.amazon.ca', tag: 'al-20' });
  A.setConfig(bob.id, { domain: 'www.amazon.de', tag: '' });
  r = await call('amazon_cart_link', { items: [{ asin: 'B08N5WRWNW' }] }, tok);
  assert.match(r.json.text, /^https:\/\/www\.amazon\.ca\/gp\/aws\/cart\/add\.html\?ASIN\.1=B08N5WRWNW&Quantity\.1=1&AssociateTag=al-20\n/);
  r = await call('amazon_cart_link', { items: [{ asin: 'x' }] }, tok);
  assert.equal(r.status, 422); assert.match(r.json.message, /not an ASIN/);
  r = await call('amazon_cart_link', {}, tok);
  assert.equal(r.status, 422);
  process.env.MAM_TOOLS_DISABLED = 'amazon';
  try { r = await call('amazon_cart_link', { items: [{ asin: 'B08N5WRWNW' }] }, tok); assert.equal(r.status, 422); assert.match(r.json.message, /not enabled/); }
  finally { delete process.env.MAM_TOOLS_DISABLED; }
  W.stopAll();
});
