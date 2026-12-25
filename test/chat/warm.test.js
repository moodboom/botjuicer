import { addUser, dir, freshDb } from '../helpers.js';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeBridge, spawns, sleep, until } from './fake.js';
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';

await freshDb();
const W = await import('../../server/chat/warm.js');
const O = await import('../../server/chat/oneshot.js');
const u = await addUser();
afterEach(() => { W.stopAll(); delete process.env.MAM_CHAT_TURN_S; delete process.env.MAM_CHAT_IDLE_S; });
after(() => W.stopAll());
let nid = 100;
const chatId = () => ++nid;

test('spawn env: identity, model, session, root, key file, MCP server, API base and a per-spawn token - and no control-plane secrets', async () => {
  const marker = fakeBridge('normal');
  process.env.MAM_ANTHROPIC_KEY_FILE = '/k/anthropic.key';
  process.env.MAM_CHAT_MAX_USD = '0.25';
  W.setApiBase('http://127.0.0.1:4555');
  const c = chatId();
  W.spawnWarm(u.id, c, 'opus', '11111111-1111-4111-8111-111111111111', 77);
  const [s] = await until(() => { const x = spawns(marker); return x.length && x; });
  assert.equal(s.stream, '1');
  assert.deepEqual([s.BP_CHAT_UID, s.BP_CHAT_TODO_ID, s.BP_CHAT_MODEL, s.BP_CHAT_SESSION], [String(u.id), '77', 'opus', '11111111-1111-4111-8111-111111111111']);
  assert.equal(s.BP_CHAT_ROOT, W.chatRoot());
  assert.equal(s.BP_ANTHROPIC_KEY_FILE, '/k/anthropic.key');
  assert.equal(s.BP_CHAT_MAX_USD, '0.25');
  assert.equal(s.BP_MCP_SERVER, W.mcpPath());
  assert.match(s.BP_MCP_SERVER, /server\/chat\/mcp\.js$/);
  assert.equal(s.BP_CHAT_API, 'http://127.0.0.1:4555');
  assert.match(s.BP_CHAT_TOKEN, /^[0-9a-f]{48}$/);
  assert.equal(s.LEAK_SEAL, '', 'MAM_SEAL_KEY must not reach the bridge');
  assert.deepEqual(W.tokenInfo(s.BP_CHAT_TOKEN), { uid: u.id, todoId: 77, chatId: c });
  assert.equal(W.tokenInfo('nope'), null);
  assert.equal(W.tokenInfo(undefined), null);
  assert.ok(W.isWarm(c));
  assert.deepEqual([W.warmInfo(c).model, W.warmInfo(c).session], ['opus', '11111111-1111-4111-8111-111111111111']);
  assert.equal(W.stopWarm(c), true);
  assert.equal(W.tokenInfo(s.BP_CHAT_TOKEN), null, 'token revoked with the process');
  delete process.env.MAM_ANTHROPIC_KEY_FILE; delete process.env.MAM_CHAT_MAX_USD;
});

test('defaults: model haiku, no session, API base from config, chat root beside the database', async () => {
  const marker = fakeBridge('normal');
  W.setApiBase('');
  W.spawnWarm(u.id, chatId(), '', '', 5);
  const [s] = await until(() => { const x = spawns(marker); return x.length && x; });
  assert.deepEqual([s.BP_CHAT_MODEL, s.BP_CHAT_SESSION, s.BP_CHAT_API], ['haiku', '', 'http://127.0.0.1:3000']);
  assert.equal(W.getApiBase(), 'http://127.0.0.1:3000');
  assert.match(W.chatRoot(), /\/data\/chat$|chat$/);
  delete process.env.MAM_CHAT_ROOT;
  assert.match(W.chatRoot(), /\/data\/chat$/);
  process.env.MAM_CHAT_ROOT = s.BP_CHAT_ROOT;
});

test('a turn streams deltas and ends with the result (text, session, usage, cost)', async () => {
  fakeBridge('normal');
  const c = chatId();
  const sys = [];
  W.events.on('system', (x) => sys.push(x));
  W.spawnWarm(u.id, c, 'haiku', '', 1);
  const deltas = [];
  const r = await W.runTurn(c, 'hi', (t) => deltas.push(t));
  W.events.removeAllListeners('system');
  assert.deepEqual(deltas, ['Hel', 'lo ', 'there']);
  assert.equal(r.result, 'Hello there');
  assert.equal(r.is_error, false);
  assert.match(r.session_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual([r.usage.input_tokens, r.total_cost_usd], [10, 0.01]);
  assert.equal(sys[0].event.mcp_servers[0].name, 'bp_journal');
  const r2 = await W.runTurn(c, 'again'); // the process stays resident, and onDelta is optional
  assert.equal(r2.result, 'Hello there');
  assert.equal(W.isBusy(c), false);
});

test('one turn at a time; a missing process is an error result, not a throw', async () => {
  fakeBridge('normal', { FAKE_BRIDGE_DELAY: '0.2' });
  const c = chatId();
  assert.equal((await W.runTurn(c, 'x')).is_error, true);
  W.spawnWarm(u.id, c, 'haiku', '', 1);
  const first = W.runTurn(c, 'one');
  assert.equal(W.isBusy(c), true);
  const second = await W.runTurn(c, 'two');
  assert.match(second.result, /not available/);
  assert.equal((await first).result, 'Hello there');
});

test('stop mid-turn settles the turn as stopped; stop when cold is false', async () => {
  fakeBridge('normal', { FAKE_BRIDGE_DELAY: '0.3' });
  const c = chatId();
  assert.equal(W.stopWarm(c), false);
  W.spawnWarm(u.id, c, 'haiku', '', 1);
  const p = W.runTurn(c, 'x');
  await sleep(50);
  assert.equal(W.stopWarm(c), true);
  const r = await p;
  assert.deepEqual([r.is_error, r.stopped], [true, true]);
  assert.equal(W.isWarm(c), false);
});

test('turn timeout (MAM_CHAT_TURN_S=1): the hung process is killed and the turn fails with timedOut', async () => {
  fakeBridge('hang');
  process.env.MAM_CHAT_TURN_S = '1';
  const c = chatId();
  W.spawnWarm(u.id, c, 'haiku', '', 1);
  const t0 = Date.now();
  const r = await W.runTurn(c, 'x');
  assert.deepEqual([r.is_error, r.timedOut], [true, true]);
  assert.match(r.result, /timed out after 1s/);
  assert.ok(Date.now() - t0 < 4000);
  assert.equal(W.isWarm(c), false);
});

test('idle reap (MAM_CHAT_IDLE_S=1): a resident process with no turn is killed, and the timer re-arms after a turn', async () => {
  fakeBridge('normal');
  process.env.MAM_CHAT_IDLE_S = '1';
  const c = chatId();
  W.spawnWarm(u.id, c, 'haiku', '', 1);
  assert.equal(W.isWarm(c), true);
  await until(() => !W.isWarm(c), 4000);
  // the reap timer re-arms after a turn
  const d = chatId();
  W.spawnWarm(u.id, d, 'haiku', '', 1);
  await W.runTurn(d, 'x');
  assert.equal(W.isWarm(d), true);
  await until(() => !W.isWarm(d), 4000);
});

test('a bridge that dies mid-turn fails the turn with its stderr reason; a missing bridge fails it too', async () => {
  fakeBridge('exit');
  const c = chatId();
  W.spawnWarm(u.id, c, 'haiku', '', 1);
  const r = await W.runTurn(c, 'x');
  assert.deepEqual([r.is_error, r.exited], [true, true]);
  assert.match(r.result, /fake bridge exploded/);
  assert.equal(W.isWarm(c), false);
  process.env.MAM_CLAUDE_BRIDGE = '/nonexistent/bridge';
  const d = chatId();
  W.spawnWarm(u.id, d, 'haiku', '', 1);
  const r2 = await W.runTurn(d, 'x');
  assert.match(r2.result, /could not start the chat bridge/);
  assert.equal(W.isWarm(d), false);
});

test('a bridge that exits silently reports its exit code; idle exit just drops the entry', async () => {
  fakeBridge('normal');
  process.env.MAM_CLAUDE_BRIDGE = '/bin/true';
  const c = chatId();
  W.spawnWarm(u.id, c, 'haiku', '', 1);
  const r = await W.runTurn(c, 'x');
  assert.match(r.result, /exited \(code (0|null)\)/);
  const d = chatId();
  W.spawnWarm(u.id, d, 'haiku', '', 1);
  await until(() => !W.isWarm(d)); // exits on its own with no turn
});

test('respawning a chat replaces its process; garbage stdout lines are ignored', async () => {
  const marker = fakeBridge('normal');
  const c = chatId();
  W.spawnWarm(u.id, c, 'haiku', '', 1);
  await until(() => spawns(marker).length === 1);
  const first = W.warmInfo(c).pid;
  W.spawnWarm(u.id, c, 'sonnet', '', 1);
  assert.notEqual(W.warmInfo(c).pid, first);
  assert.equal(W.warmInfo(99999), null);
  await until(() => spawns(marker).length === 2);
  assert.equal((await W.runTurn(c, 'x')).result, 'Hello there'); // the non-JSON banner line was skipped
});

// ---- the one-shot call ----
test('claudeSend: payload in, reply/session/cost out, usage recorded; array output tolerated', async () => {
  const marker = fakeBridge('normal');
  const { getUserKv } = await import('../../server/lib/db.js');
  const r = await O.claudeSend(u.id, 'Summarize', 'sess-x', 'haiku');
  assert.equal(r.reply, 'SUMMARY: the earlier chat in brief');
  assert.match(r.session_id, /^[0-9a-f-]{36}$/);
  assert.equal(r.cost_usd, 0.002);
  const { payload } = await import('./fake.js');
  assert.deepEqual(payload(marker), { message: 'Summarize', session_id: 'sess-x', model: 'haiku', user_id: u.id });
  assert.equal(spawns(marker)[0].stream, '0');
  assert.equal(getUserKv(u.id, '_bp_chat_usage').lifetime.turns >= 1, true);
  fakeBridge('array');
  assert.equal((await O.claudeSend(u.id, 'p')).reply, 'SUMMARY array');
  assert.deepEqual(payload(process.env.FAKE_BRIDGE_MARKER), { message: 'p', session_id: null, model: null, user_id: u.id });
});

test('claudeSend failures: is_error -> 502 bp_claude_error (usage still billed), exit code, garbage, missing binary, timeout', async () => {
  const { getUserKv } = await import('../../server/lib/db.js');
  const before = getUserKv(u.id, '_bp_chat_usage').lifetime.turns;
  fakeBridge('autherr');
  await assert.rejects(O.claudeSend(u.id, 'p'), { statusCode: 502, code: 'bp_claude_error', message: 'Claude error: Invalid API key' });
  assert.equal(getUserKv(u.id, '_bp_chat_usage').lifetime.turns, before + 1);
  fakeBridge('exit');
  await assert.rejects(O.claudeSend(u.id, 'p'), { statusCode: 502, code: 'bp_bridge_failed', message: /exited 3: fake bridge exploded/ });
  fakeBridge('garbage');
  await assert.rejects(O.claudeSend(u.id, 'p'), { code: 'bp_bad_output' });
  process.env.MAM_CLAUDE_BRIDGE = '/nonexistent/bridge';
  await assert.rejects(O.claudeSend(u.id, 'p'), { statusCode: 500, code: 'bp_exec' });
  const sleeper = join(dir, 'sleeper.sh');
  writeFileSync(sleeper, '#!/bin/sh\nexec sleep 30\n');
  chmodSync(sleeper, 0o755);
  process.env.MAM_CLAUDE_BRIDGE = sleeper;
  process.env.MAM_CHAT_ONESHOT_S = '1';
  await assert.rejects(O.claudeSend(u.id, 'p'), { statusCode: 502, message: 'Claude bridge timed out.' });
  delete process.env.MAM_CHAT_ONESHOT_S;
});

test('a busy turn outlives MAM_CHAT_TURN_S: the limit counts silence, each stream line re-arms it; onTool names the tool call', async () => {
  fakeBridge('tools', { FAKE_BRIDGE_DELAY: '0.5' }); // 4 gaps of 0.5 s = a 2 s turn against a 1 s limit
  process.env.MAM_CHAT_TURN_S = '1';
  const c = chatId(), tools = [];
  W.spawnWarm(u.id, c, 'haiku', '', 1);
  const r = await W.runTurn(c, 'x', null, 0, (n) => tools.push(n));
  assert.deepEqual([r.is_error, r.result, tools], [false, 'Hello there', ['WebSearch']]);
});

test('MAM_CHAT_TURN_MAX_S ends even a busy turn; a caller-given ms stays one fixed limit', async () => {
  fakeBridge('tools', { FAKE_BRIDGE_DELAY: '0.5' });
  process.env.MAM_CHAT_TURN_S = '1'; process.env.MAM_CHAT_TURN_MAX_S = '1';
  const c = chatId();
  W.spawnWarm(u.id, c, 'haiku', '', 1);
  const r = await W.runTurn(c, 'x');
  delete process.env.MAM_CHAT_TURN_MAX_S;
  assert.deepEqual([r.is_error, r.timedOut], [true, true]);
  const d = chatId();
  W.spawnWarm(u.id, d, 'haiku', '', 1);
  const r2 = await W.runTurn(d, 'x', null, 1000); // a scheduled job's own timeout: not re-armed by output
  assert.deepEqual([r2.is_error, r2.timedOut], [true, true]);
});
