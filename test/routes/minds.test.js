import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const P = await import('../../server/lib/posts.js');
const store = await import('../../server/chat/store.js');
const { asksForInput } = await import('../../server/routes/minds.js');

let app, alice, bob, ca, cb;
const url = '/api/bp/v1/minds';
before(async () => { app = await makeApp(); alice = await addUser(); bob = await addUser(); ca = client(app, await sessionFor(alice)); cb = client(app, await sessionFor(bob)); });
after(async () => { await app.close(); });
const todo = (title, o = {}) => P.createPost(alice.id, 'todo', { title, status: 'publish', ...o });
const NOW = Math.floor(Date.now() / 1000);
const say = (chat, ...turns) => store.setTranscript(chat, turns.map(([role, content], i) => ({ role, content, ts: NOW - 100 + i })));
const { todoMind, ASK_MAX_AGE_S } = await import('../../server/routes/minds.js');

test('asksForInput: last non-empty line ends in ? (trailing markdown/emoji ignored)', () => {
  assert.equal(asksForInput('Done.\nShall I push it?'), true);
  assert.equal(asksForInput('Push it? **'), true);
  assert.equal(asksForInput('Is it? Yes.'), false);
  assert.equal(asksForInput(''), false);
});

test('GET minds: resting without a chat, asking from a fresh transcript tail, working while a turn holds the lock; answered stays for 30 min; resting + idle are left out', async () => {
  const rest = todo('Resting'), idle = todo('Idle'), oldAns = todo('OldAnswer'), ask = todo('Asking'), work = todo('Working');
  todo('Archived', { status: 'bp_archived' });
  store.setTranscript(store.resolveOrCreate(alice.id, idle.id, 0), [{ role: 'user', content: 'hi', ts: NOW - 4000 }, { role: 'assistant', content: 'Hello.', ts: NOW - 3000 }]);
  store.setTranscript(store.resolveOrCreate(alice.id, oldAns.id, 0), [{ role: 'user', content: 'hi', ts: NOW - 9000 }, { role: 'assistant', content: 'Hello.', ts: NOW - 8000 }]);
  const done = todo('Answered');
  say(store.resolveOrCreate(alice.id, done.id, 0), ['user', 'hi'], ['assistant', 'All done.']);
  say(store.resolveOrCreate(alice.id, ask.id, 0), ['user', 'hi'], ['assistant', 'Which file?']);
  const wc = store.resolveOrCreate(alice.id, work.id, 0); say(wc, ['user', 'go']);
  assert.ok(store.tryLock(wc));
  try {
    const r = await ca('GET', url);
    assert.equal(r.status, 200);
    const by = Object.fromEntries(r.body.todos.map((m) => [m.title, m]));
    assert.deepEqual(Object.keys(by).sort(), ['Answered', 'Asking', 'Working']);
    assert.deepEqual(['Answered', 'Asking', 'Working'].map((k) => by[k].state), ['answered', 'asking', 'working']);
    assert.equal(by.Answered.since, new Date((NOW - 99) * 1000).toISOString());
    assert.equal(by.Working.since, new Date((NOW - 100) * 1000).toISOString()); // the newest user turn's ts
    assert.equal(todoMind(alice.id, oldAns).state, 'idle'); // older than MAM_MINDS_ANSWERED_MIN
    assert.equal(by.Asking.at, NOW - 99);
    assert.deepEqual([todoMind(alice.id, rest).state, todoMind(alice.id, rest).chat_id], ['resting', 0]);
    assert.equal(todoMind(alice.id, idle).state, 'idle');
    assert.deepEqual([r.body.sessions, r.body.running], [[], false]); // not member mode: no sandbox sessions
  } finally { store.unlock(wc); }
});

test('GET minds: the newest chat speaks for the todo; another user sees none of it; anonymous is 401', async () => {
  const t = todo('Two chats');
  const old = store.resolveOrCreate(alice.id, t.id, 0); say(old, ['assistant', 'Old question?']);
  const neu = store.resolveOrCreate(alice.id, t.id, 0);
  store.setTranscript(neu, [{ role: 'assistant', content: 'New answer.', ts: NOW }]);
  const m = todoMind(alice.id, t);
  assert.deepEqual([m.chat_id, m.state], [neu, 'answered']);
  assert.equal((await ca('GET', url)).body.todos.find((x) => x.id === t.id).state, 'answered');
  assert.deepEqual((await cb('GET', url)).body.todos, []);
  assert.equal((await client(app)('GET', url)).status, 401);
});

test('GET minds: the Connect Claude sign-in terminal (claude-login) and the chat\'s own claude are not minds; terminals are named by project', async () => {
  const http = await import('node:http');
  const { sessionFor: sf } = await import('../../server/lib/sandbox.js');
  const login = sf('claude-login').name;
  const sessions = [{ key: login, state: 'idle', reason: '', at: 1 }, { key: 'claude-p-1', state: 'working', reason: 'x', at: 2, cwd: '/home/mam/projects/grp/sub/p1', agents: 3, models: ['haiku', '', 'opus'], shells: 2, doing: 'checkpoint' },
    { key: 'claude-p-2', state: 'idle', reason: 'turn ended', at: NOW - 60 }, { key: 'claude-p-3', state: 'idle', reason: 'turn ended', at: NOW - 7200 },
    { key: '0d02ad86-b1c3-4632-89ca-09af2de4abc2', state: 'asking', reason: 'question', at: NOW - 10, cwd: '/home/mam/.local/state/my-ai-mind/chat/u1/work' }]; // the chat's own claude: not a terminal
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ ok: true, sessions })); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const keep = { a: process.env.MAM_CHAT_AUTH, u: process.env.MAM_CHATD_URL, s: process.env.MAM_CHATD_SECRET };
  try {
    Object.assign(process.env, { MAM_CHAT_AUTH: 'member', MAM_CHATD_SECRET: 'sek', MAM_CHATD_URL: `http://127.0.0.1:${srv.address().port}` });
    const ss = (await ca('GET', url)).body.sessions;
    assert.deepEqual(ss.map((s) => [s.key, s.state]), [['claude-p-1', 'working'], ['claude-p-2', 'answered'], ['claude-p-3', 'idle']]);
    assert.deepEqual([ss[0].since, ss[1].since], [null, new Date((NOW - 60) * 1000).toISOString()]);
    assert.deepEqual([ss[0].project, ss[0].name, ss[1].name], ['grp/sub/p1', 'p1', 'claude-p-2']); // named by the project's last folder; no cwd anywhere = the key
    assert.deepEqual([ss[0].agents, ss[1].agents], [3, 0]); // running subagents pass through (the mascot's gems)
    assert.deepEqual([ss[0].models, ss[1].models], [['haiku', '', 'opus'], []]);
    assert.deepEqual([ss[0].doing, ss[1].doing], ['checkpoint', '']); // a working session running /checkpoint (the mascot's plunger loop)
    assert.deepEqual([ss[0].shells, ss[1].shells], [2, 0]); // running shell commands pass through too (the shell gems)
  } finally {
    for (const [k, v] of [['MAM_CHAT_AUTH', keep.a], ['MAM_CHATD_URL', keep.u], ['MAM_CHATD_SECRET', keep.s]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    srv.close();
  }
});

test('todoMind: a stale question or one without its own ts (imported chats) is idle, not asking; at falls back to the chat', () => {
  const stale = todo('Stale'), bare = todo('Imported');
  store.setTranscript(store.resolveOrCreate(alice.id, stale.id, 0), [{ role: 'assistant', content: 'Want me to add it?', ts: NOW - ASK_MAX_AGE_S - 60 }]);
  const ic = store.resolveOrCreate(alice.id, bare.id, 0);
  store.setTranscript(ic, [{ role: 'assistant', content: 'Want me to add it?' }]);
  assert.equal(todoMind(alice.id, stale, NOW).state, 'idle');
  const m = todoMind(alice.id, bare, NOW);
  assert.equal(m.state, 'idle');
  assert.ok(m.at > 0); // the chat's updated_at, not 1970
});

test('GET minds: a session in a second-seat clone is its own card for the same project: seat 2, named "<project> · 2" (seat 1 keeps the old shape)', async () => {
  const http = await import('node:http');
  const Rg = await import('../../server/lib/registry.js');
  Rg.upsertEntry(alice.id, 'grp/two', { seat2: true });
  const sessions = [{ key: 'claude-two-1', state: 'working', reason: 'x', at: 2, cwd: '/home/mam/projects/grp/two' },
    { key: 'claude-two-2', state: 'asking', reason: 'question', at: NOW - 5, cwd: '/home/mam/.local/share/mam/seats/2/grp/two/src' }];
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ ok: true, sessions })); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const keep = { a: process.env.MAM_CHAT_AUTH, u: process.env.MAM_CHATD_URL, s: process.env.MAM_CHATD_SECRET };
  try {
    Object.assign(process.env, { MAM_CHAT_AUTH: 'member', MAM_CHATD_SECRET: 'sek', MAM_CHATD_URL: `http://127.0.0.1:${srv.address().port}` });
    const ss = (await ca('GET', url)).body.sessions;
    const one = ss.find((s) => s.key === 'claude-two-1'), two = ss.find((s) => s.key === 'claude-two-2');
    assert.deepEqual([one.project, one.name, 'seat' in one], ['grp/two', 'Two', false]);
    assert.deepEqual([two.project, two.name, two.seat, two.state], ['grp/two', 'Two · 2', 2, 'asking']);
  } finally {
    for (const [k, v] of [['MAM_CHAT_AUTH', keep.a], ['MAM_CHATD_URL', keep.u], ['MAM_CHATD_SECRET', keep.s]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    srv.close();
  }
});
