// The scheduled todo turn (chat/ws.js scheduledTurn, docs/design/schedule.md) against the FAKE bridge (never a real Claude), and the
// schedule_list / schedule_add / schedule_remove chat tools (chat/tools.js, via the loopback route with a real spawn token).
import { addUser, freshDb, makeApp } from '../helpers.js';
import { fakeBridge, spawns, until } from './fake.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const db = await freshDb();
const P = await import('../../server/lib/posts.js');
const store = await import('../../server/chat/store.js');
const W = await import('../../server/chat/warm.js');
const { scheduledTurn } = await import('../../server/chat/ws.js');
const { recordUsage } = await import('../../server/chat/turn.js');
const S = await import('../../server/lib/schedule.js');
const { setTier } = await import('../../server/lib/tiers.js');
let app, alice, bob, todo, marker;
const mk = (t, f = {}) => P.createPost(alice.id, 'todo', { title: t, status: 'publish', ...f });
before(async () => {
  app = await makeApp();
  alice = await addUser(); bob = await addUser();
  setTier(alice.id, 'unlimited'); setTier(bob.id, 'unlimited');
  todo = mk('Water the plants');
});
after(async () => { W.stopAll(); await app.close(); });
beforeEach(() => { marker = fakeBridge('normal'); delete process.env.MAM_CHAT_TURN_S; });
const chatOf = () => store.findChat(alice.id, todo.id);
const tr = (id) => store.getTranscript(id);
const run = (o = {}, id = todo.id) => scheduledTurn(alice.id, id, { name: 'monday', prompt: 'Check the soil.', ms: 20000, ...o });

test('a scheduled turn is ONE ordinary turn in the todo\'s first chat: question marked scheduled, answer + session persisted, usage recorded, no socket, unlocked after', async () => {
  const r = await run();
  assert.deepEqual(r, { status: 'ok', note: '' });
  const chat = chatOf();
  assert.ok(chat > 0);
  const t = tr(chat);
  assert.deepEqual(t.map((x) => `${x.role}:${x.content}`), ['user:Check the soil.', 'assistant:Hello there']);
  assert.equal(t[0].scheduled, 'monday');
  assert.equal(t[1].scheduled, undefined);
  assert.ok(store.getSession(chat));
  assert.equal(store.isScheduledTurn(chat), false);
  assert.equal(store.tryLock(chat), true); store.unlock(chat);
  const spawn = spawns(marker).at(-1);
  assert.equal(spawn.BP_CHAT_UID, String(alice.id)); assert.equal(spawn.BP_CHAT_TODO_ID, String(todo.id));
  assert.ok(db.getUserKv(alice.id, '_bp_chat_usage', null)?.lifetime?.turns >= 1); // local mode: it is metered like any turn
  // a second one reuses the same chat (session resumed)
  assert.equal((await run({ name: 'again', prompt: 'And now?' })).status, 'ok');
  assert.equal(chatOf(), chat);
  assert.deepEqual(tr(chat).map((x) => x.scheduled || ''), ['monday', '', 'again', '']);
  W.stopWarm(chat);
});

test('the scheduled mark is set while the turn runs (the chat tools read it) and cleared after', async () => {
  const t2 = mk('Slow one');
  marker = fakeBridge('normal', { FAKE_BRIDGE_DELAY: '0.3' });
  const p = scheduledTurn(alice.id, t2.id, { name: 'slow', prompt: 'Go.', ms: 20000 });
  const chat = await until(() => store.findChat(alice.id, t2.id) || null);
  await until(() => store.isScheduledTurn(chat));
  assert.equal(store.isLocked(chat), true);
  assert.equal((await p).status, 'ok');
  assert.equal(store.isScheduledTurn(chat), false);
  assert.equal(store.isLocked(chat), false);
  W.stopWarm(chat);
});

test('outcomes: busy chat = skipped (nothing asked); a model/login failure = fail with the reason and the sign-in hint; timeout; closed todo; unknown todo', async () => {
  const t = mk('Outcomes');
  const chat = store.resolveOrCreate(alice.id, t.id, 0);
  assert.equal(store.tryLock(chat), true);
  assert.deepEqual(await run({}, t.id), { status: 'skipped', note: "the task's chat was busy with another turn" });
  assert.deepEqual(tr(chat), []);
  store.unlock(chat);

  marker = fakeBridge('autherr');
  let r = await run({}, t.id);
  assert.equal(r.status, 'fail');
  assert.match(r.note, /^sign in to Claude again \(.*Invalid API key/);
  assert.deepEqual(tr(chat), []); // a failed scheduled question is not left trailing (the todo pane would re-ask it as the member's own)
  W.stopWarm(chat);

  marker = fakeBridge('hang');
  r = await run({ ms: 1000 }, t.id);
  assert.equal(r.status, 'timeout');
  assert.match(r.note, /no reply within/);
  assert.equal(W.isWarm(chat), false);

  marker = fakeBridge('exit');
  r = await run({}, t.id);
  assert.equal(r.status, 'fail');

  P.updatePost(alice.id, P.ownedPost(alice.id, t.id), { status: 'bp_archived' });
  assert.deepEqual(await run({}, t.id), { status: 'error', note: 'the task is closed' });
  assert.equal((await scheduledTurn(alice.id, 999999, { name: 'x', prompt: 'p', ms: 1000 })).status, 'error');
  assert.equal((await scheduledTurn(bob.id, todo.id, { name: 'x', prompt: 'p', ms: 1000 })).status, 'error'); // never another member's todo
  assert.equal(store.tryLock(chat), true); store.unlock(chat); // every path released the lock
});

test('a scheduled turn counts against the monthly chat cap like any other (local mode)', async () => {
  const t = mk('Capped');
  process.env.MAM_CHAT_MONTHLY_USD = '0.01';
  recordUsage(alice.id, { usage: { input_tokens: 1 }, total_cost_usd: 5 });
  try {
    const r = await run({}, t.id);
    assert.equal(r.status, 'fail');
    assert.match(r.note, /Monthly chat budget reached/);
    assert.equal(store.findChat(alice.id, t.id), 0); // nothing was created or asked
  } finally { delete process.env.MAM_CHAT_MONTHLY_USD; }
});

/* ---- the three tools ---- */
const call = (tool, body, tok) => app.inject({ method: 'POST', url: `/internal/chat/${tool}`, payload: JSON.stringify(body || {}), headers: { 'content-type': 'application/json', 'x-mam-chat-token': tok } })
  .then((r) => ({ status: r.statusCode, json: r.json() }));
async function tokenFor(uid, todoId, chatId) {
  const m = fakeBridge('normal');
  W.spawnWarm(uid, chatId, 'haiku', '', todoId);
  return (await until(() => { const s = spawns(m); return s.length && s; }))[0].BP_CHAT_TOKEN;
}

test('schedule_add / schedule_list / schedule_remove act on THIS todo only; limits and validation are the scheduler\'s', async () => {
  const t = mk('Tools todo'), other = mk('Another todo');
  const chat = store.resolveOrCreate(alice.id, t.id, 0);
  const tok = await tokenFor(alice.id, t.id, chat);
  assert.equal((await call('schedule_list', {}, tok)).json.text, 'No scheduled prompts on this task.');
  let r = await call('schedule_add', { name: 'monday', cron: '0 9 * * 1', prompt: 'Check the soil and add a note.', tz: 'America/New_York' }, tok);
  assert.equal(r.status, 200);
  assert.match(r.json.text, /^Scheduled "monday": Mondays at 09:00 \(America\/New_York\), next run .*asked in this task's chat/);
  const j = S.listJobs(alice.id, { todo: t.id });
  assert.deepEqual(j.map((x) => [x.name, x.kind, x.target, x.prompt]), [['monday', 'prompt', 'todo', 'Check the soil and add a note.']]);
  assert.deepEqual(S.listJobs(alice.id, { todo: other.id }), []);
  assert.match((await call('schedule_list', {}, tok)).json.text, /^monday: Mondays at 09:00 .*\n  prompt: Check the soil/);
  // validation and duplicates come back as plain refusals
  r = await call('schedule_add', { name: 'bad name', cron: '0 9 * * 1', prompt: 'x' }, tok);
  assert.equal(r.status, 422); assert.match(r.json.message, /name is 1 to 40/);
  r = await call('schedule_add', { name: 'x', cron: 'nonsense', prompt: 'x' }, tok);
  assert.match(r.json.message, /not a valid cron/);
  r = await call('schedule_add', { name: 'monday', cron: '0 9 * * 1', prompt: 'x' }, tok);
  assert.match(r.json.message, /already has a job named monday/);
  // the plan's limits apply
  setTier(alice.id, 'low');
  r = await call('schedule_add', { name: 'fast', cron: '*/5 * * * *', prompt: 'x' }, tok);
  assert.match(r.json.message, /at most every 60 minutes/);
  setTier(alice.id, 'unlimited');
  // remove: by name, this todo only
  assert.equal((await call('schedule_remove', { name: 'nope' }, tok)).status, 422);
  const foreign = S.addJob(alice.id, { todo: other.id, name: 'foreign', cron: '@daily', prompt: 'p' });
  assert.equal((await call('schedule_remove', { name: 'foreign' }, tok)).status, 422); // a job of another todo is not reachable
  assert.ok(S.getJob(alice.id, foreign.id));
  assert.match((await call('schedule_remove', { name: 'monday' }, tok)).json.text, /Removed/);
  assert.deepEqual(S.listJobs(alice.id, { todo: t.id }), []);
  W.stopAll();
});

test('schedule_add is refused inside a scheduled turn (list and remove still work); the tool switch turns all three off', async () => {
  const t = mk('Inside');
  const chat = store.resolveOrCreate(alice.id, t.id, 0);
  const tok = await tokenFor(alice.id, t.id, chat);
  store.markScheduled(chat);
  let r = await call('schedule_add', { name: 'again', cron: '@daily', prompt: 'x' }, tok);
  assert.equal(r.status, 422); assert.match(r.json.message, /started by a schedule/);
  assert.deepEqual(S.listJobs(alice.id, { todo: t.id }), []);
  assert.equal((await call('schedule_list', {}, tok)).status, 200);
  store.unmarkScheduled(chat);
  assert.equal((await call('schedule_add', { name: 'ok', cron: '@daily', prompt: 'x' }, tok)).status, 200);
  process.env.MAM_TOOLS_DISABLED = 'schedule';
  try { for (const k of ['schedule_list', 'schedule_add', 'schedule_remove']) assert.match((await call(k, { name: 'ok', cron: '@daily', prompt: 'x' }, tok)).json.message, /not enabled/); }
  finally { delete process.env.MAM_TOOLS_DISABLED; }
  W.stopAll();
});
