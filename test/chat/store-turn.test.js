import { addUser, freshDb } from '../helpers.js';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const db = await freshDb();
const P = await import('../../server/lib/posts.js');
const store = await import('../../server/chat/store.js');
const turn = await import('../../server/chat/turn.js');
let a, b, todo, chat;
before(async () => {
  a = await addUser(); b = await addUser();
  todo = P.createPost(a.id, 'todo', { title: 'Plan trip', content: '<p>Fly <b>out</b></p><script>x()</script><style>p{}</style>', status: 'publish' });
  chat = store.resolveOrCreate(a.id, todo.id, 0);
});

test('sanitizeModel: the four aliases pass, anything else is empty', () => {
  for (const m of ['haiku', 'sonnet', 'opus', 'fable']) assert.equal(store.sanitizeModel(m), m);
  assert.equal(store.sanitizeModel(' opus '), 'opus');
  assert.deepEqual(['', 'gpt', 'claude-opus-5-5', null, undefined, 7].map(store.sanitizeModel), ['', '', '', '', '', '']);
});

test('resolveOrCreate: creates a private chat child owned by the member; reuses it; refuses strangers and wrong parents', () => {
  const row = P.ownedPost(a.id, chat, 'chat');
  assert.deepEqual([row.parent_id, row.status, row.user_id, row.title], [todo.id, 'private', a.id, 'Chat \u2014 Plan trip']);
  assert.equal(store.resolveOrCreate(a.id, todo.id, chat), chat);
  const other = P.createPost(a.id, 'todo', { title: 'Other', status: 'publish' });
  assert.throws(() => store.resolveOrCreate(a.id, other.id, chat), { code: 'bp_bad_chat', statusCode: 400 });
  assert.throws(() => store.resolveOrCreate(b.id, todo.id, 0), { statusCode: 404 });          // not b's todo
  assert.throws(() => store.resolveOrCreate(b.id, todo.id, chat), { statusCode: 404 });
  const bt = P.createPost(b.id, 'todo', { title: 'B', status: 'publish' });
  assert.throws(() => store.resolveOrCreate(b.id, bt.id, chat), { code: 'bp_bad_chat' });       // a's chat under b's todo
  assert.throws(() => store.resolveOrCreate(a.id, todo.id, 999999), { code: 'bp_bad_chat' });
});

test('preamble: byte-for-byte PHP text with title and tag-stripped body; (untitled) and no body', () => {
  const p = store.preamble(todo.id);
  const lines = p.split('\n');
  assert.equal(lines[0], 'You are a journaling and task assistant inside a personal dashboard. Keep replies focused and concise.');
  assert.match(lines[1], /^This is a personal TASK \(a note\/reminder\), NOT a project\. To add to or update this task's NOTES, call the todo_note_append tool/);
  assert.match(lines[2], /todo_set_parent -- exact title or id, 'none' clears/);
  assert.match(lines[3], /^Answer at once: treat every message as a question or request to you.*Never ask the user to rephrase.*FIRST call todo_set_title/);
  assert.deepEqual(lines.slice(4), ['We are discussing this task:', 'Title: Plan trip', 'Body:', 'Fly out']);
  const empty = P.createPost(a.id, 'todo', { title: '', content: '<p> </p>', status: 'publish' });
  assert.deepEqual(store.preamble(empty.id).split('\n').slice(-2), ['We are discussing this task:', 'Title: (untitled)']);
  assert.match(store.preamble(987654), /Title: \(untitled\)/); // unknown id degrades
});

test('prompt: raw message on a resumed session; preamble (+ summary seed) on a fresh one', () => {
  assert.equal(store.prompt(todo.id, chat, 'sess', 'hi'), 'hi');
  assert.equal(store.prompt(todo.id, chat, '', 'hi'), store.preamble(todo.id) + '\n\nhi');
  // a session-less chat with stored turns (imported, or its session died) gets them as context, minus the question being asked
  store.setTranscript(chat, [{ role: 'user', content: 'old q' }, { role: 'assistant', content: 'old a' }, { role: 'user', content: 'hi' }]);
  assert.equal(store.prompt(todo.id, chat, '', 'hi'), store.preamble(todo.id) + '\n\nThe conversation so far ("You" = the person you are talking to):\nYou: old q\nAssistant: old a\n\nhi');
  assert.equal(store.prompt(todo.id, chat, 'sess', 'hi'), 'hi');
  store.setTranscript(chat, [{ role: 'user', content: 'x'.repeat(5000) }, ...Array.from({ length: 8 }, () => ({ role: 'assistant', content: 'y'.repeat(3990) }))]);
  const big = store.carried(chat, 'hi', false);
  assert.ok(big.startsWith('(older turns left out)\nAssistant: y') && big.length < 24100); // newest turns win, bounded
  store.setTranscript(chat, []);
  P.setMeta(chat, store.KV_SUMMARY, 'we decided X');
  assert.equal(store.prompt(todo.id, chat, '', 'hi'), store.preamble(todo.id) + '\n\nSummary of the earlier conversation (compacted to keep this session fast):\nwe decided X\n\nhi');
  db.run("DELETE FROM post_kv WHERE post_id = :id AND key = '_bp_chat_summary'", { id: chat });
});

test('lock: one holder per chat', () => {
  assert.equal(store.tryLock(chat), true);
  assert.equal(store.tryLock(chat), false);
  store.unlock(chat);
  assert.equal(store.tryLock(chat), true);
  store.unlock(chat);
});

test('transcript accessors tolerate junk', () => {
  assert.deepEqual(store.getTranscript(chat), []);
  P.setMeta(chat, store.KV_TRANSCRIPT, 'junk');
  assert.deepEqual(store.getTranscript(chat), []);
  store.setTranscript(chat, []);
});

// ---- begin ----
test('begin: preamble only without a session; fresh drops a dead session id', () => {
  let r = turn.begin(a.id, todo.id, 0);
  assert.equal(r.session_id, '');
  assert.equal(r.preamble, store.preamble(todo.id));
  assert.notEqual(r.chat_id, chat); // chat 0 = a new chat
  P.setMeta(chat, store.KV_SESSION, 'sess-1');
  r = turn.begin(a.id, todo.id, chat);
  assert.deepEqual([r.chat_id, r.session_id, r.preamble], [chat, 'sess-1', '']);
  r = turn.begin(a.id, todo.id, chat, { fresh: true });
  assert.deepEqual([r.session_id, r.preamble], ['', store.preamble(todo.id)]);
  assert.equal(store.getSession(chat), '');
  assert.throws(() => turn.begin(b.id, todo.id, chat), { statusCode: 404 });
});

// ---- ask arbitration matrix ----
const turns = (id) => store.getTranscript(id).map((t) => `${t.role}:${t.content}`);
test('ask: fresh question appends a trailing user turn and runs', () => {
  const c = turn.begin(a.id, todo.id, 0).chat_id;
  assert.deepEqual(turn.ask(a.id, c, 'q1'), { run: true });
  assert.deepEqual(turns(c), ['user:q1']);
  assert.match(store.getTranscript(c)[0].ts, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
});
test('ask: the same question already trailing is pending (no duplicate), with or without resume', () => {
  const c = turn.begin(a.id, todo.id, 0).chat_id;
  turn.ask(a.id, c, 'q1');
  assert.deepEqual(turn.ask(a.id, c, 'q1'), { run: true, pending: true });
  assert.deepEqual(turn.ask(a.id, c, 'q1', { resume: true }), { run: true, pending: true });
  assert.deepEqual(turns(c), ['user:q1']);
});
test('ask: resume of an already answered question hands the stored answer back; without resume it asks again', () => {
  const c = turn.begin(a.id, todo.id, 0).chat_id;
  turn.ask(a.id, c, 'q1');
  turn.persist(a.id, c, { answer: 'a1', session_id: 's' });
  assert.deepEqual(turn.ask(a.id, c, 'q1', { resume: true }), { run: false, answer: 'a1' });
  assert.deepEqual(turns(c), ['user:q1', 'assistant:a1']);
  assert.deepEqual(turn.ask(a.id, c, 'q1'), { run: true }); // a deliberate re-ask is a new question
  assert.deepEqual(turns(c), ['user:q1', 'assistant:a1', 'user:q1']);
});
test('ask: resume of a different question runs; a lone assistant turn is not a match; empty message does not run; strangers are 400', () => {
  const c = turn.begin(a.id, todo.id, 0).chat_id;
  store.setTranscript(c, [{ role: 'assistant', content: 'q', ts: '' }]);
  assert.deepEqual(turn.ask(a.id, c, 'q', { resume: true }), { run: true });
  assert.deepEqual(turn.ask(a.id, c, '   '), { run: false });
  assert.deepEqual(turn.ask(a.id, c, null), { run: false });
  assert.throws(() => turn.ask(b.id, c, 'x'), { code: 'bp_bad_chat', statusCode: 400 });
});

// ---- persist ----
test('persist: appends the assistant turn, adopts the session, self-heals a missing user turn, never duplicates it', () => {
  const c = turn.begin(a.id, todo.id, 0).chat_id;
  turn.ask(a.id, c, 'q');
  assert.deepEqual(turn.persist(a.id, c, { answer: 'ans', session_id: ' sid-1 ', message: 'q' }), { ok: true, persisted: true });
  assert.deepEqual(turns(c), ['user:q', 'assistant:ans']);
  assert.equal(store.getSession(c), 'sid-1');
  const d = turn.begin(a.id, todo.id, 0).chat_id; // ask() never landed
  turn.persist(a.id, d, { answer: 'x', message: 'lost q' });
  assert.deepEqual(turns(d), ['user:lost q', 'assistant:x']);
  assert.equal(store.getSession(d), ''); // no session id given: none adopted
  turn.persist(a.id, d, { answer: 'bare' }); // no message: just the answer
  assert.deepEqual(turns(d).slice(-1), ['assistant:bare']);
  assert.throws(() => turn.persist(b.id, c, { answer: 'x' }), { code: 'bp_bad_chat' });
});
test('persist: is_error never adopts a session id nor writes an answer (empty or not) but still bills usage', () => {
  const c = turn.begin(a.id, todo.id, 0).chat_id;
  P.setMeta(c, store.KV_SESSION, 'good');
  turn.ask(a.id, c, 'q');
  const r = turn.persist(a.id, c, { answer: '', session_id: 'bad', is_error: true, usage: { usage: { input_tokens: 3 }, total_cost_usd: 0.5 }, message: 'q' });
  assert.deepEqual(r, { ok: true, persisted: false });
  assert.deepEqual(turns(c), ['user:q']);
  assert.equal(store.getSession(c), 'good');
  assert.equal(db.get("SELECT value FROM user_kv WHERE user_id = :u AND key = '_bp_chat_usage'", { u: a.id }) !== undefined, true);
  turn.persist(a.id, c, { answer: 'with error text', is_error: true });
  assert.deepEqual(turns(c), ['user:q']);
});

// ---- usage + cap ----
test('recordUsage: lifetime + month buckets accumulate; flat and nested shapes; junk ignored; old months trimmed', () => {
  const c = db.run("INSERT INTO users (login,email,pass_hash,created_at) VALUES ('u','u@x.test','x',1)").id;
  assert.equal(turn.recordUsage(0, { usage: {} }), null);
  assert.equal(turn.recordUsage(c, null), null);
  assert.equal(turn.recordUsage(c, 'str'), null);
  turn.recordUsage(c, { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 }, total_cost_usd: 0.25 });
  const r = turn.recordUsage(c, { input_tokens: 4, output_tokens: 'x', total_cost_usd: 0.5 }); // flat
  const month = new Date().toISOString().slice(0, 4); // year prefix check below
  const key = Object.keys(r.months)[0];
  assert.ok(key.startsWith(month));
  assert.deepEqual(r.lifetime, { turns: 2, input_tokens: 14, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1, cost_usd: 0.75 });
  assert.deepEqual(r.months[key], r.lifetime);
  assert.match(r.last_ts, /^\d{4}-/);
  // 14 old buckets + the current one -> only the newest 13 remain
  const rec = JSON.parse(db.get("SELECT value FROM user_kv WHERE user_id = :u AND key = '_bp_chat_usage'", { u: c }).value);
  for (let i = 1; i <= 14; i++) rec.months[`2020-${String(i % 12 + 1).padStart(2, '0')}-x${i}`] = { turns: 1 };
  db.run("UPDATE user_kv SET value = :v WHERE user_id = :u AND key = '_bp_chat_usage'", { u: c, v: JSON.stringify(rec) });
  const r2 = turn.recordUsage(c, { total_cost_usd: 'nan' });
  assert.equal(Object.keys(r2.months).length, 13);
  assert.ok(r2.months[key]);
  assert.equal(r2.lifetime.cost_usd, 0.75); // an unparseable cost counts 0
  // a corrupt stored record is replaced, not crashed on
  db.run("UPDATE user_kv SET value = '[1]' WHERE user_id = :u AND key = '_bp_chat_usage'", { u: c });
  assert.equal(turn.recordUsage(c, { total_cost_usd: 1 }).lifetime.cost_usd, 1);
});

test('capExceeded: MAM_CHAT_MONTHLY_USD (default 5, 0 = unlimited) against this month\'s cost', () => {
  const u = db.run("INSERT INTO users (login,email,pass_hash,created_at) VALUES ('cap','cap@x.test','x',1)").id;
  assert.equal(turn.capExceeded(u), false);
  turn.recordUsage(u, { total_cost_usd: 4.99 });
  assert.equal(turn.capExceeded(u), false);
  turn.recordUsage(u, { total_cost_usd: 0.01 });
  assert.equal(turn.capExceeded(u), true);          // 5.00 >= default cap 5
  process.env.MAM_CHAT_MONTHLY_USD = '0';
  assert.equal(turn.capExceeded(u), false);         // unlimited
  process.env.MAM_CHAT_MONTHLY_USD = '10';
  assert.equal(turn.capExceeded(u), false);
  process.env.MAM_CHAT_MONTHLY_USD = 'abc';
  assert.equal(turn.monthlyCap(), 5);               // junk = default
  process.env.MAM_CHAT_MONTHLY_USD = '';
  assert.equal(turn.monthlyCap(), 5);
  delete process.env.MAM_CHAT_MONTHLY_USD;
});
