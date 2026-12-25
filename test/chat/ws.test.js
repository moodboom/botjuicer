import { addUser, freshDb, makeApp, sessionFor } from '../helpers.js';
import { fakeBridge, spawns, until } from './fake.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const db = await freshDb();
const P = await import('../../server/lib/posts.js');
const store = await import('../../server/chat/store.js');
const W = await import('../../server/chat/warm.js');
const turn = await import('../../server/chat/turn.js');
let app, port, alice, bob, sa, sb, todo, marker;
const ORIGIN = 'http://localhost:3000';
before(async () => {
  app = await makeApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = app.server.address().port;
  alice = await addUser(); bob = await addUser();
  sa = await sessionFor(alice); sb = await sessionFor(bob);
  todo = P.createPost(alice.id, 'todo', { title: 'WS todo', status: 'publish' });
});
after(async () => { await app.close(); });
beforeEach(() => { marker = fakeBridge('normal'); process.env.MAM_CHAT_PING_S = '25'; });

// A WebSocket with a frame log: next(type) resolves the next unseen frame of that type.
function connect(session = sa, { origin = ORIGIN, path = '/blog/chat-ws', noCookie = false } = {}) {
  const headers = { ...(origin ? { Origin: origin } : {}), ...(session && !noCookie ? { Cookie: session.cookie } : {}) };
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  const c = { ws, frames: [], closed: null, seen: 0 };
  ws.onmessage = (ev) => c.frames.push(JSON.parse(ev.data));
  ws.onclose = (ev) => { c.closed = ev.code; };
  c.open = new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('ws error')); });
  c.send = async (o) => { await c.open; ws.send(JSON.stringify(o)); };
  c.until = (pred, ms = 8000) => until(() => c.frames.find(pred), ms);
  c.type = (t, ms) => c.until((f) => f.type === t, ms);
  c.types = () => c.frames.map((f) => f.type);
  return c;
}
const send = (todoId, chatId, message, extra = {}) => ({ type: 'send', todo_id: todoId, chat_id: chatId, message, model: 'haiku', resume: false, ...extra });
const transcript = (id) => store.getTranscript(id).map((t) => `${t.role}:${t.content}`);

test('upgrade auth: no session cookie closes 4401, a foreign or missing Origin 4403 (both after accept, never a turn)', async () => {
  const a = connect(null);
  await a.open;
  await until(() => a.closed !== null);
  assert.equal(a.closed, 4401);
  const b = connect(sa, { origin: 'http://evil.example' });
  await b.open; await until(() => b.closed !== null);
  assert.equal(b.closed, 4403);
  const c = connect(sa, { origin: null });
  await c.open; await until(() => c.closed !== null);
  assert.equal(c.closed, 4403);
  const d = connect(sa, { path: '/chat-ws' }); // the alias path works
  await d.send({ type: 'nonsense' });
  assert.equal((await d.type('error')).error, 'bad request');
  d.ws.close();
});

test('send: start -> delta... -> done; the turn is persisted (question, answer, session) and billed', async () => {
  const c = connect();
  await c.send(send(todo.id, 0, 'hello?'));
  const start = await c.type('start');
  const done = await c.type('done');
  assert.equal(done.text, 'Hello there');
  assert.equal(done.chat_id, start.chat_id);
  assert.deepEqual(c.frames.filter((f) => f.type === 'delta').map((f) => f.text), ['Hel', 'lo ', 'there']);
  assert.deepEqual(transcript(start.chat_id), ['user:hello?', 'assistant:Hello there']);
  assert.match(store.getSession(start.chat_id), /^[0-9a-f-]{36}$/);
  const usage = (await import('../../server/lib/db.js')).getUserKv(alice.id, '_bp_chat_usage');
  assert.equal(usage.lifetime.turns, 1);
  assert.equal(usage.lifetime.cost_usd, 0.01);
  // first turn carried the preamble; the second turn on the resident process is the raw message
  const first = spawns(marker);
  assert.equal(first.length, 1);
  assert.deepEqual([first[0].BP_CHAT_UID, first[0].BP_CHAT_TODO_ID], [String(alice.id), String(todo.id)]);
  assert.match(first[0].BP_CHAT_API, new RegExp(`^http://127.0.0.1:${port}$`));
  const c2 = connect();
  await c2.send(send(todo.id, start.chat_id, 'second', { resume: false }));
  await c2.type('done');
  assert.equal(spawns(marker).length, 1, 'the process stayed warm');
  assert.deepEqual(transcript(start.chat_id).slice(-2), ['user:second', 'assistant:Hello there']);
  W.stopWarm(start.chat_id);
});

test('send validation: bad frames, unknown todo, someone else\'s todo or chat', async () => {
  const c = connect();
  await c.send(send(todo.id, 0, '   '));
  assert.equal((await c.type('error')).text, 'bad request');
  c.frames.length = 0;
  await c.send(send(0, 0, 'x'));
  assert.equal((await c.type('error')).error, 'bad request');
  c.frames.length = 0;
  await c.open; c.ws.send('not json');
  assert.equal((await c.type('error')).error, 'bad request');
  c.frames.length = 0;
  await c.send(send(99999, 0, 'x'));
  assert.equal((await c.type('error')).text, 'Not found.');
  const cb = connect(sb);
  await cb.send(send(todo.id, 0, 'x'));
  assert.equal((await cb.type('error')).text, 'Not found.');
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  const bt = P.createPost(bob.id, 'todo', { title: 'bobs', status: 'publish' });
  await cb.send(send(bt.id, chat, 'x'));
  assert.match((await cb.until((f) => f.type === 'error' && /chat_id/.test(f.text))).text, /not a chat child/);
  await cb.send({ type: 'stop', chat_id: chat });
  assert.ok(await cb.until((f) => f.type === 'error' && f.text === 'bad request'));
  await cb.send({ type: 'warm', todo_id: bt.id, chat_id: chat });
  assert.equal(cb.frames.filter((f) => f.type === 'warmed').length, 0);
  assert.equal(spawns(marker).length, 0);
});

test('resume of a finished question hands back the stored answer without running anything', async () => {
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  turn.ask(alice.id, chat, 'was asked');
  turn.persist(alice.id, chat, { answer: 'was answered' });
  const c = connect();
  await c.send(send(todo.id, chat, 'was asked', { resume: true }));
  const done = await c.type('done');
  assert.equal(done.text, 'was answered');
  assert.deepEqual(c.types(), ['start', 'done']);
  assert.equal(spawns(marker).length, 0);
  assert.equal(store.tryLock(chat), true, 'the lock was released'); store.unlock(chat);
});

test('reconnect mid-turn: the same trailing question attaches, replays the text so far and gets done; a different question is busy', async () => {
  marker = fakeBridge('normal', { FAKE_BRIDGE_DELAY: '0.4' });
  const c1 = connect();
  await c1.send(send(todo.id, 0, 'slow one'));
  const { chat_id } = await c1.type('start');
  await c1.until((f) => f.type === 'delta');
  c1.ws.close(); // the browser leaves; the turn must keep running
  await until(() => c1.closed !== null);
  const c2 = connect();
  await c2.send(send(todo.id, chat_id, 'slow one', { resume: true }));
  await c2.type('start');
  const replay = await c2.type('delta');
  assert.match(replay.text, /^Hel/); // the accumulated text so far, in one frame
  const c3 = connect();
  await c3.send(send(todo.id, chat_id, 'something else'));
  await c3.type('busy');
  const done = await c2.type('done');
  assert.equal(done.text, 'Hello there');
  assert.deepEqual(transcript(chat_id), ['user:slow one', 'assistant:Hello there']);
  assert.equal(spawns(marker).length, 1, 'one turn, one process: no re-run');
  W.stopWarm(chat_id);
});

test('persist survives a disconnect: the browser never comes back and the answer is still stored', async () => {
  marker = fakeBridge('normal', { FAKE_BRIDGE_DELAY: '0.2' });
  const c = connect();
  await c.send(send(todo.id, 0, 'abandoned'));
  const { chat_id } = await c.type('start');
  c.ws.close();
  await until(() => transcript(chat_id).length === 2);
  assert.deepEqual(transcript(chat_id), ['user:abandoned', 'assistant:Hello there']);
  W.stopWarm(chat_id);
});

test('dead session: ONE automatic fresh restart re-sends the same turn, no re-ask, no duplicate question', async () => {
  marker = fakeBridge('dead');
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  P.setMeta(chat, store.KV_SESSION, '22222222-2222-4222-8222-222222222222');
  const c = connect();
  await c.send(send(todo.id, chat, 'still there?'));
  const done = await c.type('done');
  assert.equal(done.text, 'Hello there');
  assert.equal(c.frames.filter((f) => f.type === 'error').length, 0);
  assert.deepEqual(transcript(chat), ['user:still there?', 'assistant:Hello there']);
  const s = spawns(marker);
  assert.equal(s.length, 2);
  assert.equal(s[0].BP_CHAT_SESSION, '22222222-2222-4222-8222-222222222222');
  assert.equal(s[1].BP_CHAT_SESSION, '', 'respawned fresh');
  assert.notEqual(store.getSession(chat), '22222222-2222-4222-8222-222222222222');
  W.stopWarm(chat);
});

test('dead session twice is NOT retried again: the error frame flows through and the question stays trailing', async () => {
  marker = fakeBridge('deadforever');
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  P.setMeta(chat, store.KV_SESSION, '33333333-3333-4333-8333-333333333333');
  const c = connect();
  await c.send(send(todo.id, chat, 'q'));
  const e = await c.type('error');
  assert.match(e.text, /No conversation found/);
  assert.equal(spawns(marker).length, 2, 'exactly one automatic restart');
  assert.deepEqual(transcript(chat), ['user:q']);
  assert.equal(store.getSession(chat), '', 'the dead id was dropped by begin {fresh}');
  assert.equal(store.tryLock(chat), true); store.unlock(chat);
});

test('auth error: the error frame carries the API text (app.js AUTH_ERR hint), nothing persisted, question stays trailing', async () => {
  marker = fakeBridge('autherr');
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  P.setMeta(chat, store.KV_SESSION, 'keep-me');
  const c = connect();
  await c.send(send(todo.id, chat, 'q?'));
  const e = await c.type('error');
  assert.equal(e.text, 'Invalid API key');
  assert.equal(e.error, 'Invalid API key');
  assert.match(e.error, /invalid api key/i);
  assert.deepEqual(transcript(chat), ['user:q?']);
  assert.equal(store.getSession(chat), 'keep-me');
  await until(() => !W.isWarm(chat));
  assert.equal(store.tryLock(chat), true); store.unlock(chat);
  // reopening: the very same question re-runs without duplicating it
  marker = fakeBridge('normal');
  const c2 = connect();
  await c2.send(send(todo.id, chat, 'q?', { resume: true }));
  await c2.type('done');
  assert.deepEqual(transcript(chat), ['user:q?', 'assistant:Hello there']);
  W.stopWarm(chat);
});

test('hung turn (MAM_CHAT_TURN_S=1): error frame, process killed, question stays trailing, chat unlocked', async () => {
  marker = fakeBridge('hang');
  process.env.MAM_CHAT_TURN_S = '1';
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  const c = connect();
  await c.send(send(todo.id, chat, 'will hang'));
  const e = await c.type('error');
  assert.match(e.text, /timed out after 1s/);
  assert.deepEqual(transcript(chat), ['user:will hang']);
  assert.equal(W.isWarm(chat), false);
  delete process.env.MAM_CHAT_TURN_S;
  assert.equal(store.tryLock(chat), true); store.unlock(chat);
});

test('a bridge that cannot start: error frame with the reason', async () => {
  process.env.MAM_CLAUDE_BRIDGE = '/nonexistent/bridge';
  const c = connect();
  await c.send(send(todo.id, 0, 'x'));
  assert.match((await c.type('error')).text, /could not start the chat bridge/);
});

test('warm: pre-warms an EXISTING chat only; a model change respawns on the next send; send reuses the warm process', async () => {
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  const c = connect();
  await c.send({ type: 'warm', todo_id: todo.id, chat_id: chat, model: 'sonnet' });
  assert.equal((await c.type('warmed')).chat_id, chat);
  assert.equal(W.warmInfo(chat).model, 'sonnet');
  await until(() => spawns(marker).length === 1);
  await c.send({ type: 'warm', todo_id: todo.id, chat_id: chat, model: 'sonnet' }); // idempotent: no second process
  await c.until((f) => f.type === 'warmed' && c.frames.filter((x) => x.type === 'warmed').length === 2);
  assert.equal(spawns(marker).length, 1);
  await c.send(send(todo.id, chat, 'warm turn', { model: 'sonnet' }));
  await c.type('done');
  assert.equal(spawns(marker).length, 1, 'the send used the warmed process');
  const c2 = connect();
  await c2.send(send(todo.id, chat, 'other model', { model: 'opus' }));
  await c2.type('done');
  assert.equal(spawns(marker).length, 2);
  assert.equal(spawns(marker)[1].BP_CHAT_MODEL, 'opus');
  await c2.send({ type: 'warm', todo_id: todo.id, chat_id: 0, model: 'opus' }); // never creates a chat on a glance
  assert.equal((await c2.until((f) => f.type === 'error')).text, 'bad request');
  assert.equal(spawns(marker)[1].BP_CHAT_SESSION, store.getSession(chat), 'a respawn resumes the stored session');
  assert.match(spawns(marker)[1].BP_CHAT_SESSION, /^[0-9a-f-]{36}$/);
  W.stopWarm(chat);
});

test('stop: stopped {chat_id, was_warm}; busy (nothing killed) while a turn streams', async () => {
  marker = fakeBridge('normal', { FAKE_BRIDGE_DELAY: '0.3' });
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  const c = connect();
  await c.send({ type: 'stop', todo_id: todo.id, chat_id: chat });
  assert.deepEqual(await c.type('stopped'), { type: 'stopped', chat_id: chat, was_warm: false });
  await c.send(send(todo.id, chat, 'stream a bit'));
  await c.type('start');
  const op = connect();
  await op.send({ type: 'stop', todo_id: todo.id, chat_id: chat });
  await op.type('busy');
  assert.equal(W.isWarm(chat), true);
  await c.type('done');
  const op2 = connect();
  await op2.send({ type: 'stop', todo_id: todo.id, chat_id: chat });
  assert.deepEqual(await op2.type('stopped'), { type: 'stopped', chat_id: chat, was_warm: true });
  assert.equal(W.isWarm(chat), false);
});

test('a compact in progress (lock held) makes send busy', async () => {
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  assert.equal(store.tryLock(chat), true);
  const c = connect();
  await c.send(send(todo.id, chat, 'x'));
  await c.type('busy');
  store.unlock(chat);
  assert.equal(spawns(marker).length, 0);
});

test('monthly cap: the error frame (code bp_chat_cap) arrives before anything is asked or spawned', async () => {
  turn.recordUsage(alice.id, { total_cost_usd: 6 });
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  const c = connect();
  await c.send(send(todo.id, chat, 'over budget'));
  const e = await c.type('error');
  assert.deepEqual([e.text, e.error, e.code], ['Monthly chat budget reached — resets next month.', 'Monthly chat budget reached — resets next month.', 'bp_chat_cap']);
  assert.deepEqual(transcript(chat), []);
  assert.equal(spawns(marker).length, 0);
  process.env.MAM_CHAT_MONTHLY_USD = '0';
  await c.send(send(todo.id, chat, 'unlimited now'));
  await c.type('done');
  delete process.env.MAM_CHAT_MONTHLY_USD;
  W.stopWarm(chat);
  db.run("DELETE FROM user_kv WHERE key = '_bp_chat_usage'");
});

test('ping heartbeat every MAM_CHAT_PING_S', async () => {
  process.env.MAM_CHAT_PING_S = '0.1';
  const c = connect();
  await c.open;
  await c.type('ping', 2000);
  c.ws.close();
});

test('closing the app stops every resident process', async () => {
  const chat = store.resolveOrCreate(alice.id, todo.id, 0);
  W.spawnWarm(alice.id, chat, 'haiku', '', todo.id);
  assert.equal(W.isWarm(chat), true);
  const app2 = await makeApp();
  await app2.close();
  assert.equal(W.isWarm(chat), false);
});

test('an unexpected failure mid-turn (the chat vanishes before persist) becomes a generic error frame and frees the lock', async () => {
  marker = fakeBridge('normal', { FAKE_BRIDGE_DELAY: '0.2' });
  const c = connect();
  await c.send(send(todo.id, 0, 'doomed'));
  const { chat_id } = await c.type('start');
  P.deletePost(alice.id, P.ownedPost(alice.id, chat_id), true);
  assert.equal((await c.type('error')).text, 'chat error');
  assert.equal(store.tryLock(chat_id), true); store.unlock(chat_id);
  W.stopWarm(chat_id);
});
