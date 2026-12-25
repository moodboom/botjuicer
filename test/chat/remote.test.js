import { addUser, freshDb, makeApp } from '../helpers.js';
import { createServer } from 'node:http';
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';

await freshDb();
const W = await import('../../server/chat/warm.js');
const P = await import('../../server/lib/posts.js');
const T = await import('../../server/chat/turn.js');
const { getUserKv } = await import('../../server/lib/db.js');
let app, u, todo, srv, reqs, mode;
const SECRET = 'test-secret';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A fake mam-chatd speaking the pinned protocol; `mode` picks the behaviour of POST /turn.
before(async () => {
  app = await makeApp();
  u = await addUser();
  todo = P.createPost(u.id, 'todo', { title: 'T', status: 'publish' });
  srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('close', () => { if (!res.writableEnded) reqs.push({ aborted: req.url }); });
    req.on('end', () => {
      const j = body ? JSON.parse(body) : {};
      reqs.push({ url: req.url, auth: req.headers.authorization, body: j });
      if (req.url !== '/turn') return res.end('{"ok":true}');
      if (mode === 'busy') { res.writeHead(409); return res.end('{"error":"busy"}'); }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      const d = (t) => JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } }) + '\n';
      if (mode === 'exit') return res.end(JSON.stringify({ type: 'exit', code: 1, stderr: 'No conversation found' }) + '\n');
      if (mode === 'hang') return res.write(d('x'));
      res.write(d('Hel')); res.write(d('lo'));
      res.end(JSON.stringify({ type: 'result', is_error: false, result: 'Hello', session_id: 's-1', usage: { input_tokens: 3 }, total_cost_usd: 0.01 }) + '\n');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { MAM_CHAT_AUTH: 'member', MAM_CHATD_URL: `http://127.0.0.1:${srv.address().port}`, MAM_CHATD_SECRET: SECRET });
});
after(async () => {
  for (const k of ['MAM_CHAT_AUTH', 'MAM_CHATD_URL', 'MAM_CHATD_SECRET']) delete process.env[k];
  W.stopAll(); srv.close(); await app.close();
});
afterEach(() => { W.stopAll(); delete process.env.MAM_CHAT_TURN_S; });
const fresh = (m) => { mode = m; reqs = []; };
let nid = 500;

test('a turn streams deltas and resolves with result + session; bearer and spawn body are sent; token live then revoked', async () => {
  fresh('ok');
  const c = ++nid, got = [];
  W.spawnWarm(u.id, c, 'opus', 'old-sess', todo.id);
  const r = await W.runTurn(c, 'hi', (t) => got.push(t));
  assert.deepEqual(got, ['Hel', 'lo']);
  assert.deepEqual([r.is_error, r.result, r.session_id, r.usage, r.total_cost_usd], [false, 'Hello', 's-1', { input_tokens: 3 }, 0.01]);
  const t = reqs.find((x) => x.url === '/turn');
  assert.equal(t.auth, 'Bearer ' + SECRET);
  assert.deepEqual([t.body.chat_id, t.body.text], [c, 'hi']);
  const sp = t.body.spawn;
  assert.deepEqual([sp.uid, sp.todo_id, sp.model, sp.session_id], [u.id, todo.id, 'opus', 'old-sess']);
  assert.match(sp.token, /^[0-9a-f]{48}$/);
  assert.equal(sp.tools_url, 'http://localhost:3000/api/bp/v1/chat-tools');
  assert.deepEqual(W.tokenInfo(sp.token), { uid: u.id, todoId: todo.id, chatId: c });
  assert.deepEqual([W.isWarm(c), W.isBusy(c), W.warmInfo(c).model, W.warmInfo(c).pid], [true, false, 'opus', 0]);
  assert.equal(W.stopWarm(c), true);
  assert.equal(W.tokenInfo(sp.token), null);
  await sleep(50);
  const s = reqs.find((x) => x.url === '/stop');
  assert.deepEqual([s.auth, s.body], ['Bearer ' + SECRET, { chat_id: c }]);
});

test('an exit line is an is_error exited result carrying the stderr tail; the entry is dropped', async () => {
  fresh('exit');
  const c = ++nid;
  const e = W.spawnWarm(u.id, c, 'haiku', '', todo.id);
  const r = await W.runTurn(c, 'hi');
  assert.deepEqual([r.is_error, r.exited, r.result], [true, true, 'No conversation found']);
  assert.equal(W.isWarm(c), false);
  assert.equal(W.tokenInfo(e.token), null);
});

test('a turn over MAM_CHAT_TURN_S aborts the request and settles timedOut', async () => {
  fresh('hang');
  process.env.MAM_CHAT_TURN_S = '0.2';
  const c = ++nid;
  W.spawnWarm(u.id, c, 'haiku', '', todo.id);
  const r = await W.runTurn(c, 'hi');
  assert.deepEqual([r.is_error, r.timedOut], [true, true]);
  await sleep(100);
  assert.ok(reqs.some((x) => x.aborted === '/turn'), 'chatd saw the abort');
  assert.equal(W.isWarm(c), false);
});

test('409 busy and an unreachable chatd are is_error results, never rejections', async () => {
  fresh('busy');
  const c = ++nid;
  W.spawnWarm(u.id, c, 'haiku', '', todo.id);
  const r = await W.runTurn(c, 'hi');
  assert.equal(r.is_error, true);
  assert.match(r.result, /already in progress/);
  const keep = process.env.MAM_CHATD_URL;
  process.env.MAM_CHATD_URL = 'http://127.0.0.1:1';
  const r2 = await W.runTurn(c, 'again');
  assert.equal(r2.is_error, true);
  assert.match(r2.result, /Could not reach your workspace/);
  process.env.MAM_CHATD_URL = keep;
});

test('stopWarm mid-turn aborts the fetch and settles stopped', async () => {
  fresh('hang');
  const c = ++nid;
  W.spawnWarm(u.id, c, 'haiku', '', todo.id);
  const p = W.runTurn(c, 'hi');
  await sleep(100);
  assert.equal(W.isBusy(c), true);
  W.stopWarm(c);
  assert.equal((await p).stopped, true);
});

test('chat-tools route: a live token works with no cookie or CSRF; no/bad token 403; unknown tool 404; off outside member mode', async () => {
  fresh('ok');
  const c = ++nid;
  const e = W.spawnWarm(u.id, c, 'haiku', '', todo.id);
  const call = (tool, tok, body = {}) => app.inject({ method: 'POST', url: `/api/bp/v1/chat-tools/${tool}`, payload: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(tok ? { 'x-mam-chat-token': tok } : {}) } });
  const ok = await call('note_append', e.token, { text: 'from the sandbox' });
  assert.equal(ok.statusCode, 200);
  assert.match(P.ownedPost(u.id, todo.id).content, /from the sandbox/);
  assert.equal((await call('links', e.token)).statusCode, 200);
  assert.equal((await call('links', '')).statusCode, 403);
  assert.equal((await call('links', 'f'.repeat(48))).statusCode, 403);
  assert.equal((await call('nope', e.token)).statusCode, 404);
  assert.equal((await call('constructor', e.token)).statusCode, 404);
  process.env.MAM_CHAT_AUTH = 'other';
  assert.equal((await call('links', e.token)).statusCode, 404);
  process.env.MAM_CHAT_AUTH = 'member';
});

test('chat-tools media_transcribe: the token member transcribes (header line + text); the large body limit needs a live token; bad input is 400', async () => {
  fresh('ok');
  const c = ++nid;
  const e = W.spawnWarm(u.id, c, 'haiku', '', todo.id);
  const ws = createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ detected_language: 'french', duration: 61, segments: [{ start: 0, text: 'Bonjour' }] })); }); });
  await new Promise((r) => ws.listen(0, '127.0.0.1', r));
  process.env.MAM_WHISPER_URL = `http://127.0.0.1:${ws.address().port}`;
  const call = (tok, body, headers = {}) => app.inject({ method: 'POST', url: '/api/bp/v1/chat-tools/media_transcribe', payload: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(tok ? { 'x-mam-chat-token': tok } : {}), ...headers } });
  try {
    const ok = await call(e.token, { name: 'v.mp3', data: Buffer.from('abc').toString('base64'), language: 'auto', translate: false });
    assert.deepEqual([ok.statusCode, ok.json().text], [200, 'language: french, duration: 01:01\n[00:00] Bonjour']);
    assert.equal((await call('', { name: 'v.mp3', data: 'YWJj' })).statusCode, 403);
    assert.equal((await call(e.token, { name: 'v.pdf', data: 'YWJj' })).statusCode, 400);
    const big = JSON.stringify({ name: 'v.mp3', data: 'A'.repeat(2 * 1024 * 1024) }); // over the old 1 MiB default: allowed with a token, refused up front without
    assert.equal((await app.inject({ method: 'POST', url: '/api/bp/v1/chat-tools/media_transcribe', payload: big, headers: { 'content-type': 'application/json', 'x-mam-chat-token': e.token } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/api/bp/v1/chat-tools/media_transcribe', payload: big, headers: { 'content-type': 'application/json' } })).statusCode, 403);
  } finally { delete process.env.MAM_WHISPER_URL; ws.closeAllConnections(); ws.close(); }
});

test('member secret: MAM_CHATD_SECRET wins; otherwise generated once, sealed in user_kv, stable', async () => {
  const { secretFor, KV_SECRET } = await import('../../server/lib/chatd.js');
  assert.equal(secretFor(u.id), SECRET);
  delete process.env.MAM_CHATD_SECRET;
  const a = secretFor(u.id);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(secretFor(u.id), a);
  assert.notEqual(getUserKv(u.id, KV_SECRET, ''), a, 'stored sealed');
  process.env.MAM_CHATD_SECRET = SECRET;
});

test('over the WS: member mode skips the monthly cap and records no usage, the turn streams to done', async () => {
  fresh('ok');
  const { sessionFor } = await import('../helpers.js');
  await app.listen({ port: 0, host: '127.0.0.1' });
  const sess = await sessionFor(u);
  const ws = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/blog/chat-ws`, { headers: { Origin: 'http://localhost:3000', Cookie: sess.cookie } });
  const frames = [];
  ws.onmessage = (ev) => frames.push(JSON.parse(ev.data));
  await new Promise((ok) => { ws.onopen = ok; });
  T.recordUsage(u.id, { usage: {}, total_cost_usd: 99 });
  assert.equal(T.capExceeded(u.id), true);
  const before = JSON.stringify(getUserKv(u.id, T.KV_USAGE, null));
  ws.send(JSON.stringify({ type: 'send', todo_id: todo.id, chat_id: 0, message: 'hello', model: 'haiku' }));
  for (let i = 0; i < 200 && !frames.some((f) => f.type === 'done' || f.type === 'error'); i++) await sleep(25);
  ws.close();
  assert.deepEqual(frames.map((f) => f.type).filter((t) => t !== 'delta'), ['start', 'done']);
  assert.equal(frames.find((f) => f.type === 'done').text, 'Hello');
  assert.equal(JSON.stringify(getUserKv(u.id, T.KV_USAGE, null)), before, 'no usage billed');
  process.env.MAM_CHAT_AUTH = 'other';
  assert.equal(T.capExceeded(u.id), true); // cap logic itself is untouched outside member mode
  process.env.MAM_CHAT_AUTH = 'member';
});
