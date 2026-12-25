import { addUser, freshDb, makeApp } from '../helpers.js';
import { fakeBridge, spawns, until } from './fake.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, symlinkSync, mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const db = await freshDb();
const P = await import('../../server/lib/posts.js');
const W = await import('../../server/chat/warm.js');
let app, port, alice, todo, token;
before(async () => {
  app = await makeApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = app.server.address().port;
  alice = await addUser();
  todo = P.createPost(alice.id, 'todo', { title: 'MCP todo', content: '', status: 'publish' });
  const marker = fakeBridge('normal');
  W.spawnWarm(alice.id, 777, 'haiku', '', todo.id);
  token = (await until(() => { const s = spawns(marker); return s.length && s; }))[0].BP_CHAT_TOKEN;
});
after(async () => { W.stopAll(); await app.close(); });

// Run server/chat/mcp.js as a real stdio server; rpc(msg) -> the reply with that id. Notifications get no reply.
function mcp(env = {}) {
  const p = spawn(W.mcpPath(), [], { env: { PATH: process.env.PATH, BP_CHAT_API: `http://127.0.0.1:${port}`, BP_CHAT_TOKEN: token, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiting = new Map();
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); }
  });
  let n = 0;
  return {
    p,
    raw: (line) => p.stdin.write(line + '\n'),
    rpc: (method, params) => new Promise((ok) => { const id = ++n; waiting.set(id, ok); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }),
    notify: (method) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'),
    end: () => new Promise((ok) => { p.on('exit', (c) => ok(c)); p.stdin.end(); }),
  };
}

test('stdio protocol: initialize, initialized (no reply), ping, tools/list = exactly the 20 tools, unknown method', async () => {
  const m = mcp();
  const init = await m.rpc('initialize', { protocolVersion: '2025-03-26' });
  assert.deepEqual(init.result, { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'bp-journal', version: '1.0.0' } });
  assert.equal((await m.rpc('initialize')).result.protocolVersion, '2024-11-05');
  m.notify('notifications/initialized'); m.notify('initialized'); m.notify('ping');
  m.raw(''); m.raw('{broken');
  assert.deepEqual((await m.rpc('ping')).result, {});
  const list = (await m.rpc('tools/list')).result.tools;
  assert.deepEqual(list.map((t) => t.name), ['todo_note_append', 'todo_set_title', 'todo_set_parent', 'todo_links', 'todo_find', 'project_list', 'project_step_add', 'project_step_done', 'schedule_list', 'schedule_add', 'schedule_remove', 'amazon_cart_link', 'media_transcribe', 'calendar_list', 'task_add', 'event_add', 'todo_set_task', 'todo_set_event', 'todo_clear_when', 'lookup']);
  assert.deepEqual(list[0].inputSchema.required, ['text']);
  assert.match(list[0].description, /^Append text to THE CURRENT TASK's notes/);
  assert.equal((await m.rpc('resources/list')).error.code, -32601);
  assert.equal(await m.end(), 0);
});

test('tools/call round-trips through the listening app: note_append writes this todo, find/links/set_parent answer', async () => {
  const m = mcp();
  let r = await m.rpc('tools/call', { name: 'todo_note_append', arguments: { text: 'from claude' } });
  assert.deepEqual(r.result, { content: [{ type: 'text', text: 'Added to this task’s notes.' }] });
  assert.equal(P.ownedPost(alice.id, todo.id).content, '<p>from claude</p>');
  r = await m.rpc('tools/call', { name: 'todo_find', arguments: { query: 'mcp' } });
  assert.equal(r.result.content[0].text, `#${todo.id} MCP todo`);
  r = await m.rpc('tools/call', { name: 'todo_links' });
  assert.match(r.result.content[0].text, /^Task: MCP todo/);
  r = await m.rpc('tools/call', { name: 'todo_set_parent', arguments: { parent: 'nothing like it' } });
  assert.deepEqual([r.result.isError, r.result.content[0].text], [true, 'Error: No task titled exactly "nothing like it".']);
  // the step tools: listed under the new names only; the old names (and the old `task` field) still answer through the same route
  for (const [name, arguments_] of [['project_step_add', { fullPath: 'o/r', step: '  ' }], ['project_task_add', { fullPath: 'o/r', task: '  ' }], ['project_step_add', { fullPath: 'o/r', task: '  ' }]]) {
    r = await m.rpc('tools/call', { name, arguments: arguments_ });
    assert.deepEqual([r.result.isError, r.result.content[0].text], [true, 'Error: step is required'], name);
  }
  await m.end();
});

test('media_transcribe: the server reads the file itself (absolute path, regular file, media extension, size) and the app answers with the header line + text', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { dir } = await import('../helpers.js');
  const { createServer } = await import('node:http');
  const ws = createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ detected_language: 'german', duration: 5, segments: [{ start: 0, text: 'Hallo' }] })); }); });
  await new Promise((r) => ws.listen(0, '127.0.0.1', r));
  process.env.MAM_WHISPER_URL = `http://127.0.0.1:${ws.address().port}`;
  const f = `${dir}/talk.m4a`; writeFileSync(f, 'fakeaudio'); writeFileSync(`${dir}/talk.pdf`, 'x'); writeFileSync(`${dir}/empty.mp3`, ''); mkdirSync(`${dir}/d.mp3`, { recursive: true });
  const m = mcp();
  const text = async (args) => (await m.rpc('tools/call', { name: 'media_transcribe', arguments: args })).result.content[0].text;
  try {
    assert.equal(await text({ path: f }), 'language: german, duration: 00:05\n[00:00] Hallo');
    assert.match(await text({ path: 'talk.m4a' }), /absolute path/);
    assert.match(await text({ path: `${dir}/missing.mp3` }), /no such file/);
    assert.match(await text({ path: `${dir}/talk.pdf` }), /not an audio or video file/);
    assert.match(await text({ path: `${dir}/empty.mp3` }), /between 1 byte and 100 MB/);
    assert.match(await text({ path: `${dir}/d.mp3` }), /not a regular file/);
  } finally { delete process.env.MAM_WHISPER_URL; ws.closeAllConnections(); ws.close(); await m.end(); }
});

test('tool errors: unknown tool, missing params, unbound server, bad token, app unreachable', async () => {
  const m = mcp();
  assert.match((await m.rpc('tools/call', { name: 'todo_read', arguments: {} })).result.content[0].text, /unknown tool: todo_read/);
  assert.equal((await m.rpc('tools/call')).result.isError, true);
  await m.end();
  const unbound = mcp({ BP_CHAT_API: '', BP_CHAT_TOKEN: '' });
  assert.match((await unbound.rpc('tools/call', { name: 'todo_links' })).result.content[0].text, /not bound to the app/);
  await unbound.end();
  const wrong = mcp({ BP_CHAT_TOKEN: 'wrong' });
  assert.equal((await wrong.rpc('tools/call', { name: 'todo_links' })).result.content[0].text, 'Error: forbidden');
  await wrong.end();
  const down = mcp({ BP_CHAT_API: 'http://127.0.0.1:1' });
  assert.equal((await down.rpc('tools/call', { name: 'todo_links' })).result.isError, true);
  await down.end();
});

test('the module imports without starting the stdio loop; SIGTERM exits cleanly', async () => {
  const M = await import('../../server/chat/mcp.js');
  assert.equal(M.TOOLS.length, 20);
  assert.rejects(M.callTool('todo_read', {}), /unknown tool/);
  const m = mcp();
  await m.rpc('ping');
  const code = new Promise((ok) => m.p.on('exit', (c, s) => ok(c ?? s)));
  m.p.kill('SIGTERM');
  assert.equal(await code, 0);
});

test('handle(): an unexpected failure is -32603 for a request and silent for a notification', async (t) => {
  const M = await import('../../server/chat/mcp.js');
  const out = [];
  t.mock.method(process.stdout, 'write', (x) => { out.push(JSON.parse(x)); return true; });
  const params = { get protocolVersion() { throw new Error('boom'); } };
  await M.handle({ id: 9, method: 'initialize', params });
  await M.handle({ method: 'initialize', params });
  assert.deepEqual(out, [{ jsonrpc: '2.0', id: 9, error: { code: -32603, message: 'Internal error: boom' } }]);
});

test('lookup: schema, exact argv through a fake mam-lookup, one-argument queries, exit mappings, validation, toolLabel', async () => {
  const dir = mkdtempSync(`${tmpdir()}/mcp-lookup-`);
  const log = `${dir}/argv.log`;
  writeFileSync(`${dir}/mam-lookup`, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const a = process.argv.slice(2);
if (a.includes('refuse')) { console.error('mam-lookup: source refused (429): try again later or use another source'); process.exit(4); }
if (a.includes('down')) process.exit(5);
if (a.includes('big')) { process.stdout.write('x'.repeat(20000)); process.exit(0); }
process.stdout.write('RESULT ' + a.length);
`);
  chmodSync(`${dir}/mam-lookup`, 0o755);
  const calls = () => { try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const m = mcp({ PATH: `${dir}:${process.env.PATH}` });
  const call = async (args) => (await m.rpc('tools/call', { name: 'lookup', arguments: args })).result;
  try {
    const tool = (await m.rpc('tools/list')).result.tools.find((t) => t.name === 'lookup');
    assert.deepEqual(tool.inputSchema.properties.source.enum, ['wiki', 'papers', 'arxiv', 'pubmed', 'news', 'hn', 'stack', 'github', 'books', 'place', 'archive', 'feed', 'sitemap']);
    assert.deepEqual(tool.inputSchema.required, ['source', 'query']);
    let r = await call({ source: 'news', query: 'port strike', n: 5, since: '2026-11-01', until: '2026-12-01', lang: 'de' });
    assert.equal(r.isError, undefined);
    assert.match(r.content[0].text, /^RESULT /);
    assert.deepEqual(calls().at(-1), ['news', '-n', '5', '--since', '2026-11-01', '--until', '2026-12-01', '--lang', 'de', '--', 'port strike']);
    await call({ source: 'wiki', query: 'Krebs cycle', page: true });
    assert.deepEqual(calls().at(-1), ['wiki', '--page=Krebs cycle']);
    await call({ source: 'papers', query: '--json; rm -rf / $(id)' });
    assert.deepEqual(calls().at(-1), ['papers', '--', '--json; rm -rf / $(id)']);
    const n = calls().length;
    for (const bad of [{ source: 'news', query: 'x', since: '2026-1-1' }, { source: 'news', query: 'x', until: 'tomorrow; id' }, { source: 'papers', query: 'x', page: true },
      { source: 'bogus', query: 'x' }, { source: 'wiki', query: '' }, { source: 'wiki', query: 'x'.repeat(501) }, { source: 'wiki', query: 'x', n: 26 }, { source: 'wiki', query: 'x', lang: 'de;id' }]) {
      assert.equal((await call(bad)).isError, true, JSON.stringify(bad));
    }
    assert.equal(calls().length, n, 'rejected input never runs the helper');
    r = await call({ source: 'news', query: 'refuse' });
    assert.equal(r.isError, undefined);
    assert.match(r.content[0].text, /use another source/);
    assert.equal((await call({ source: 'news', query: 'down' })).content[0].text, 'The source did not answer. Try another source or the web search.');
    const big = (await call({ source: 'news', query: 'big' })).content[0].text;
    assert.ok(big.endsWith('\n(truncated)') && big.length < 12100);
  } finally { await m.end(); }
  mkdirSync(`${dir}/nobin`); symlinkSync(process.execPath, `${dir}/nobin/node`);
  const none = mcp({ PATH: `${dir}/nobin` });
  try {
    const r = await (async () => (await none.rpc('tools/call', { name: 'lookup', arguments: { source: 'wiki', query: 'x' } })).result)();
    assert.deepEqual([r.isError, r.content[0].text], [true, 'Error: Lookup is not available here.']);
  } finally { await none.end(); }
  const { toolLabel } = await import('../../server/chat/ws.js');
  assert.equal(toolLabel('mcp__bp_journal__lookup'), 'Looking it up\u2026');
  assert.equal(toolLabel('mcp__bp_journal__todo_find'), 'Working on your task\u2026');
});

/* ---- the calendar tools (docs/design/calendar.md "Claude"): member-scoped by the spawn token; the own-todo tools act only on the chat's todo ---- */
const CAL = ['calendar_list', 'task_add', 'event_add', 'todo_set_task', 'todo_set_event', 'todo_clear_when'];
const whenRow = (id) => db.get('SELECT * FROM todo_when WHERE todo = :id', { id });
const say = async (m, name, args) => { const r = (await m.rpc('tools/call', { name, arguments: args || {} })).result; return { err: r.isError === true, text: r.content[0].text }; };
const itemOf = (text) => JSON.parse(text.split('\n').pop());

test('calendar tools: declared in all places (list, route table, internal table) with the vocabulary in each description', async () => {
  const M = await import('../../server/chat/mcp.js');
  const I = await import('../../server/routes/internal.js');
  for (const n of CAL) {
    const t = M.TOOLS.find((x) => x.name === n);
    assert.ok(t, n);
    assert.equal(typeof I.TOOLS[n], 'function', `internal.js TOOLS.${n}`);
    assert.match(t.description, /task may have a date/, n);
    assert.match(t.description, /ONE event shown on every day/, n);
    assert.match(t.description, /YYYY-MM-DD/, n);
  }
  assert.deepEqual(M.TOOLS.find((x) => x.name === 'task_add').inputSchema.required, ['date', 'title']);
  assert.deepEqual(M.TOOLS.find((x) => x.name === 'event_add').inputSchema.properties.every.enum, ['day', 'weekday', 'week', 'month', 'year']);
  assert.match(M.TOOLS.find((x) => x.name === 'calendar_list').description, /`today`/);
  const md = readFileSync(new URL('../../journal-app/chat/CLAUDE.md', import.meta.url), 'utf8');
  for (const n of CAL) assert.ok(md.includes('`' + n), `journal-app/chat/CLAUDE.md names ${n}`);
});

test('calendar tools: task_add / event_add / calendar_list round-trip, read-back shape, day words, repeat is one event', async () => {
  const m = mcp();
  try {
    let r = await say(m, 'task_add', { date: '2026-12-18', title: 'Call the bank' });
    assert.equal(r.err, false);
    assert.match(r.text, /^Added #\d+ "Call the bank": task/);
    const t = itemOf(r.text);
    assert.deepEqual([t.title, t.when.kind, t.when.date], ['Call the bank', 'task', '2026-12-18']);
    assert.equal(P.ownedPost(alice.id, t.id).type, 'todo');
    r = await say(m, 'event_add', { date: '2026-12-14', title: 'Standup', start: '09:00', end: '09:30', every: 'weekday' });
    const e = itemOf(r.text);
    assert.deepEqual([e.when.kind, e.when.start, e.when.end, e.when.every, e.when.date], ['event', '09:00', '09:30', 'weekday', '2026-12-14']);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM todo_when WHERE todo = :id', { id: e.id }).n, 1, 'one row, one todo');
    r = await say(m, 'event_add', { date: 'tomorrow', title: 'All day thing' });
    assert.equal(itemOf(r.text).when.start, null);
    assert.match(itemOf(r.text).when.date, /^\d{4}-\d{2}-\d{2}$/);
    r = await say(m, 'calendar_list', { from: '2026-12-14', to: '2026-12-18' });
    assert.match(r.text, /^today: \d{4}-\d{2}-\d{2}/);
    assert.match(r.text, new RegExp(`event 09:00-09:30 \\(repeats\\)  #${e.id} Standup`));
    assert.match(r.text, new RegExp(`task  #${t.id} Call the bank`));
    assert.equal((r.text.match(/#\d+ Standup/g) || []).length, 5, 'the one event is listed on each weekday of its rule');
    // refusals are the app's own messages
    assert.match((await say(m, 'task_add', { date: '2026-02-30', title: 'x' })).text, /^Error: The day must be a real day/);
    assert.match((await say(m, 'event_add', { date: '2026-12-18', title: 'x', start: '25:00' })).text, /^Error: The start must be a time/);
    assert.match((await say(m, 'task_add', { date: '2026-12-18', title: '  ' })).text, /^Error: Write the one line first/);
    const before = db.get('SELECT COUNT(*) AS n FROM posts WHERE user_id = :u AND type = :t', { u: alice.id, t: 'todo' }).n;
    await say(m, 'event_add', { date: '2026-12-18', title: 'bad', every: 'fortnight' });
    assert.equal(db.get('SELECT COUNT(*) AS n FROM posts WHERE user_id = :u AND type = :t', { u: alice.id, t: 'todo' }).n, before, 'a refused event leaves no todo');
    r = await say(m, 'calendar_list', { from: '2026-01-01', to: '2027-12-31' });
    assert.match(r.text, /at most 400 days/);
  } finally { await m.end(); }
});

test('calendar_list: more than 30 entries on a day are cut with a count', async () => {
  const m = mcp();
  try {
    for (let i = 0; i < 32; i++) P.createPost(alice.id, 'todo', { title: `crowd ${i}`, status: 'publish' }) && db.run("INSERT INTO todo_when (todo, uid, kind, date, tz, every_n, created_at, updated_at) SELECT MAX(id), :u, 'task', '2031-01-05', 'UTC', 1, 1, 1 FROM posts WHERE user_id = :u", { u: alice.id });
    const r = await say(m, 'calendar_list', { from: '2031-01-05', to: '2031-01-05' });
    assert.match(r.text, /\.\.\.and 2 more this day \(32 in all\)/);
    assert.equal((r.text.match(/crowd/g) || []).length, 30);
  } finally { await m.end(); }
});

test('calendar tools: the own-todo tools act on the chat\'s todo only; set_event changes only the named fields; event to task is refused', async () => {
  const m = mcp();
  try {
    let r = await say(m, 'todo_set_event', { date: '2026-12-16', start: '09:00', end: '09:30', every: 'week', until: '2027-03-31' });
    assert.equal(r.err, false);
    let w = itemOf(r.text).when;
    assert.deepEqual([w.date, w.start, w.end, w.every, w.until], ['2026-12-16', '09:00', '09:30', 'week', '2027-03-31']);
    assert.equal(itemOf(r.text).id, todo.id);
    // a move keeps the times and the repeat
    w = itemOf((await say(m, 'todo_set_event', { date: '2026-12-17' })).text).when;
    assert.deepEqual([w.date, w.start, w.end, w.every, w.until], ['2026-12-17', '09:00', '09:30', 'week', '2027-03-31']);
    // a time change keeps the day, the length and the repeat
    w = itemOf((await say(m, 'todo_set_event', { start: '10:00' })).text).when;
    assert.deepEqual([w.date, w.start, w.end, w.every], ['2026-12-17', '10:00', '10:30', 'week']);
    w = itemOf((await say(m, 'todo_set_event', { until: '2027-02-28' })).text).when;
    assert.deepEqual([w.start, w.until, w.every], ['10:00', '2027-02-28', 'week']);
    // event -> task refused with the page's message; nothing changed
    r = await say(m, 'todo_set_task', { date: '2026-12-20' });
    assert.deepEqual([r.err, r.text], [true, 'Error: This is an event. Remove it as an event first.']);
    assert.equal(whenRow(todo.id).kind, 'event');
    r = await say(m, 'todo_clear_when');
    assert.match(r.text, /^Cleared #\d+ "MCP todo": a task with no date again/);
    assert.equal(itemOf(r.text).when, null);
    assert.equal(whenRow(todo.id), undefined);
    r = await say(m, 'todo_set_task', { date: '2026-12-20' });
    assert.equal(itemOf(r.text).when.kind, 'task');
    // a task becomes an event keeping its day when none is named
    w = itemOf((await say(m, 'todo_set_event', { start: '14:00' })).text).when;
    assert.deepEqual([w.kind, w.date, w.start, w.end], ['event', '2026-12-20', '14:00', '15:00']);
    await say(m, 'todo_clear_when');
    assert.match((await say(m, 'todo_set_event', { start: '14:00' })).text, /^Error: The day must be a real day/, 'a task with no date needs a day');
  } finally { await m.end(); }
});

test('calendar tools: scoped to the token\'s member (another member sees and touches nothing of the first)', async () => {
  const bob = await addUser();
  const bobTodo = P.createPost(bob.id, 'todo', { title: 'Bob todo', content: '', status: 'publish' });
  const marker = fakeBridge('normal');
  W.spawnWarm(bob.id, 778, 'haiku', '', bobTodo.id);
  const bobToken = (await until(() => { const s = spawns(marker); return s.length && s; }))[0].BP_CHAT_TOKEN;
  const a = mcp(), b = mcp({ BP_CHAT_TOKEN: bobToken });
  try {
    const mine = itemOf((await say(a, 'task_add', { date: '2031-03-03', title: 'Alice private' })).text);
    const rb = await say(b, 'calendar_list', { from: '2031-03-01', to: '2031-03-31' });
    assert.doesNotMatch(rb.text, /Alice private/);
    assert.match(rb.text, /nothing on the calendar/);
    assert.match((await say(b, 'calendar_list', { todo: mine.id, from: '2031-03-01', to: '2031-03-31' })).text, /Error: Not found/);
    const bt = itemOf((await say(b, 'todo_set_event', { date: '2031-03-04' })).text);
    assert.equal(bt.id, bobTodo.id);
    assert.equal(whenRow(todo.id)?.date === '2031-03-04', false, 'alice\'s todo was not touched');
    assert.equal(db.get('SELECT uid FROM todo_when WHERE todo = :id', { id: bobTodo.id }).uid, bob.id);
    assert.equal(db.get('SELECT user_id AS u FROM posts WHERE id = :id', { id: itemOf((await say(b, 'task_add', { date: '2031-03-05', title: 'Bob task' })).text).id }).u, bob.id);
  } finally { await a.end(); await b.end(); }
});
