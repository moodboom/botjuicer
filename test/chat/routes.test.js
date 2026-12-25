import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { fakeBridge, payload, spawns } from './fake.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const db = await freshDb();
const P = await import('../../server/lib/posts.js');
const store = await import('../../server/chat/store.js');
const turn = await import('../../server/chat/turn.js');
const W = await import('../../server/chat/warm.js');
let app, alice, bob, ca, cb, todo, marker;
const base = '/api/bp/v1';
before(async () => {
  app = await makeApp();
  alice = await addUser(); bob = await addUser();
  ca = client(app, await sessionFor(alice)); cb = client(app, await sessionFor(bob));
  todo = P.createPost(alice.id, 'todo', { title: 'Routes todo', content: '<p>notes</p>', status: 'publish' });
});
after(async () => { W.stopAll(); await app.close(); });
const newChat = () => store.resolveOrCreate(alice.id, todo.id, 0);
const tr = (id) => store.getTranscript(id).map((t) => `${t.role}:${t.content}`);

test('GET chat/<id>: the WP-shaped chat post (adminPostLink needs .parent); strangers and todos are 404', async () => {
  const chat = newChat();
  const r = await ca('GET', `${base}/chat/${chat}?context=edit`);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.id, r.body.parent, r.body.type, r.body.status, r.body.title.raw], [chat, todo.id, 'chat', 'private', 'Chat — Routes todo']);
  assert.equal((await cb('GET', `${base}/chat/${chat}`)).status, 404);
  assert.equal((await ca('GET', `${base}/chat/${todo.id}`)).status, 404);
  assert.equal((await ca('GET', `${base}/chat/abc`)).status, 404);
  assert.equal((await client(app)('GET', `${base}/chat/${chat}`)).status, 401);
});

test('well lists the chat with the transcript and session the websocket stored', async () => {
  const chat = newChat();
  turn.ask(alice.id, chat, 'hi');
  turn.persist(alice.id, chat, { answer: 'yo', session_id: 'sess-9' });
  const w = (await ca('GET', `${base}/todo/${todo.id}/well`)).body.chats.find((c) => c.id === chat);
  assert.deepEqual([w.session, w.transcript.map((t) => t.role)], ['sess-9', ['user', 'assistant']]);
});

test('compact: 400 for a foreign/wrong chat and for nothing to compact; 409 while a turn holds the lock', async () => {
  marker = fakeBridge('normal');
  const chat = newChat();
  assert.deepEqual((({ status, body }) => [status, body.code])(await ca('POST', `${base}/todo/${todo.id}/chat/compact`, {})), [400, 'bp_bad_chat']);
  assert.equal((await cb('POST', `${base}/todo/${todo.id}/chat/compact`, { chat_id: chat })).body.code, 'bp_bad_chat');
  const other = P.createPost(alice.id, 'todo', { title: 'other', status: 'publish' });
  assert.equal((await ca('POST', `${base}/todo/${other.id}/chat/compact`, { chat_id: chat })).body.code, 'bp_bad_chat');
  let r = await ca('POST', `${base}/todo/${todo.id}/chat/compact`, { chat_id: chat });
  assert.deepEqual([r.status, r.body.code, r.body.message], [400, 'bp_nothing', 'Nothing to compact yet.']);
  turn.ask(alice.id, chat, 'a'); turn.persist(alice.id, chat, { answer: 'b' });
  assert.equal(store.tryLock(chat), true);
  r = await ca('POST', `${base}/todo/${todo.id}/chat/compact`, { chat_id: chat });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_chat_busy']);
  store.unlock(chat);
  assert.equal(spawns(marker).length, 0, 'no bridge call happened for any refusal');
});

test('compact: haiku summary stored, session cleared, history kept, warm process dropped, usage billed, lock released', async () => {
  marker = fakeBridge('normal');
  const chat = newChat();
  turn.ask(alice.id, chat, 'what is X?'); turn.persist(alice.id, chat, { answer: 'X is Y', session_id: 'old-sess' });
  P.setMeta(chat, store.KV_SUMMARY, 'earlier facts');
  W.spawnWarm(alice.id, chat, 'haiku', 'old-sess', todo.id);
  const r = await ca('POST', `${base}/todo/${todo.id}/chat/compact`, { chat_id: chat });
  assert.deepEqual([r.status, r.body], [200, { ok: true, summary: 'SUMMARY: the earlier chat in brief' }]);
  assert.equal(store.getSummary(chat), 'SUMMARY: the earlier chat in brief');
  assert.equal(store.getSession(chat), '');
  assert.deepEqual(tr(chat), ['user:what is X?', 'assistant:X is Y']);
  assert.equal(W.isWarm(chat), false);
  const p = payload(marker);
  assert.equal(p.model, 'haiku');
  assert.equal(p.session_id, null);
  assert.equal(p.user_id, alice.id);
  assert.match(p.message, /^Summarize the conversation below so it can be continued later with full continuity\. /);
  assert.ok(p.message.includes('Earlier summary to fold in:\nearlier facts\n\nConversation:\nYou: what is X?\nAssistant: X is Y'));
  assert.ok((await import('../../server/lib/db.js')).getUserKv(alice.id, '_bp_chat_usage').lifetime.turns >= 1);
  assert.equal(store.tryLock(chat), true); store.unlock(chat);
  // the next turn is seeded from the summary
  assert.match(store.prompt(todo.id, chat, store.getSession(chat), 'next'), /Summary of the earlier conversation \(compacted to keep this session fast\):\nSUMMARY: the earlier chat in brief\n\nnext$/);
});

test('compact: an empty summary is 502 bp_compact_failed (nothing stored, session kept); a Claude error passes through as 502; lock released', async () => {
  const chat = newChat();
  turn.ask(alice.id, chat, 'a'); turn.persist(alice.id, chat, { answer: 'b', session_id: 'keep' });
  fakeBridge('empty');
  let r = await ca('POST', `${base}/todo/${todo.id}/chat/compact`, { chat_id: chat });
  assert.deepEqual([r.status, r.body.code], [502, 'bp_compact_failed']);
  assert.deepEqual([store.getSummary(chat), store.getSession(chat)], ['', 'keep']);
  fakeBridge('autherr');
  r = await ca('POST', `${base}/todo/${todo.id}/chat/compact`, { chat_id: chat });
  assert.deepEqual([r.status, r.body.message], [502, 'Claude error: Invalid API key']);
  assert.equal(store.tryLock(chat), true); store.unlock(chat);
});

test('POST todo/<id>/chat (blocking): creates a chat, stores both turns and the session, returns the reply + transcript', async () => {
  marker = fakeBridge('normal');
  const r = await ca('POST', `${base}/todo/${todo.id}/chat`, { message: '  hello blocking ', model: 'opus' });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.ok, r.body.todo_id, r.body.reply, r.body.cost_usd], [true, todo.id, 'SUMMARY: the earlier chat in brief', 0.002]);
  assert.deepEqual(r.body.transcript.map((t) => t.role + ':' + t.content), ['user:hello blocking', 'assistant:SUMMARY: the earlier chat in brief']);
  const p = payload(marker);
  assert.equal(p.model, 'opus');
  assert.ok(p.message.startsWith('You are a journaling and task assistant') && p.message.endsWith('\n\nhello blocking'));
  const chat = r.body.chat_id;
  assert.match(store.getSession(chat), /^[0-9a-f-]{36}$/);
  const sess1 = store.getSession(chat);
  const r2 = await ca('POST', `${base}/todo/${todo.id}/chat`, { message: 'again', chat_id: chat }); // resumed: raw message
  assert.equal(payload(marker).message, 'again');
  assert.equal(payload(marker).session_id, sess1);
  assert.equal(r2.body.transcript.length, 4);
});

test('POST todo/<id>/chat errors: 404 todo, 400 empty message / foreign chat, 409 busy, 429 over the monthly cap, 502 Claude error', async () => {
  const chat = newChat();
  assert.equal((await cb('POST', `${base}/todo/${todo.id}/chat`, { message: 'x' })).body.code, 'bp_not_todo');
  assert.deepEqual((({ status, body }) => [status, body.code])(await ca('POST', `${base}/todo/${todo.id}/chat`, { message: ' ' })), [400, 'bp_empty_message']);
  assert.equal((await ca('POST', `${base}/todo/${todo.id}/chat`, {})).status, 400);
  assert.equal((await ca('POST', `${base}/todo/${todo.id}/chat`, { message: 'x', chat_id: 99999 })).body.code, 'bp_bad_chat');
  assert.equal(store.tryLock(chat), true);
  assert.deepEqual((({ status, body }) => [status, body.code])(await ca('POST', `${base}/todo/${todo.id}/chat`, { message: 'x', chat_id: chat })), [409, 'bp_chat_busy']);
  store.unlock(chat);
  fakeBridge('autherr');
  const r = await ca('POST', `${base}/todo/${todo.id}/chat`, { message: 'x', chat_id: chat });
  assert.deepEqual([r.status, r.body.message], [502, 'Claude error: Invalid API key']);
  assert.deepEqual(tr(chat), [], 'a failed turn stores nothing');
  assert.equal(store.tryLock(chat), true); store.unlock(chat);
  turn.recordUsage(alice.id, { total_cost_usd: 50 });
  const capped = await ca('POST', `${base}/todo/${todo.id}/chat`, { message: 'x', chat_id: chat });
  assert.deepEqual([capped.status, capped.body.code], [429, 'bp_chat_cap']);
  db.run("DELETE FROM user_kv WHERE key = '_bp_chat_usage'");
});
