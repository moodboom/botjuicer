import { addUser, freshDb, makeApp } from '../helpers.js';
import { createServer } from 'node:http';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

await freshDb();
const S = await import('../../server/chat/summary.js');
const P = await import('../../server/lib/posts.js');
const W = await import('../../server/lib/wikilinks.js');
const db = await import('../../server/lib/db.js');
let app, u, srv, reqs, mode, base, client;

// A fake mam-chatd: POST /turn answers per `mode`.
before(async () => {
  app = await makeApp();
  u = await addUser();
  srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      reqs.push({ url: req.url, body: body ? JSON.parse(body) : {} });
      if (req.url !== '/turn') return res.end('{"ok":true}');
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      if (mode === 'hang') return res.write('{"type":"system"}\n');
      if (mode === 'error') return res.end(JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in' }) + '\n');
      res.end(JSON.stringify({ type: 'result', is_error: false, result: '**Fixed the login bug**\nby rotating the key' }) + '\n');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { MAM_CHAT_AUTH: 'member', MAM_CHATD_URL: `http://127.0.0.1:${srv.address().port}`, MAM_CHATD_SECRET: 'x' });
});
after(async () => {
  for (const k of ['MAM_CHAT_AUTH', 'MAM_CHATD_URL', 'MAM_CHATD_SECRET', 'MAM_CLOSE_SUMMARY_S']) delete process.env[k];
  srv.closeAllConnections(); srv.close(); await app.close();
});
const fresh = (m) => { mode = m; reqs = []; };
const todo = (f) => P.createPost(u.id, 'todo', { status: 'publish', ...f });

test('plain: tags out, entities back, blocks on their own lines', () => {
  assert.equal(S.plain('<p>a &amp; b</p><p>c&nbsp;&lt;d&gt;</p><ul><li>x</li></ul>'), 'a & b\nc <d>\nx');
});

test('tidy: one line, markdown and quotes off, a period at the end, long replies cut at a sentence', () => {
  assert.equal(S.tidy(' "**Done**\n and `shipped`" '), 'Done and shipped.');
  assert.equal(S.tidy('Already ends!'), 'Already ends!');
  assert.equal(S.tidy(''), '');
  const long = S.tidy(`${'A sentence of words here. '.repeat(30)}`);
  assert.ok(long.length <= 400 && long.endsWith('.'));
});

test('summaryPrompt: empty for a title-only todo; carries title, notes and the chat transcript otherwise', () => {
  assert.equal(S.summaryPrompt(todo({ title: 'Only a title' }), []), '');
  const t = todo({ title: 'Fix login', content: '<p>rotate the key</p>' });
  const chat = todo({ title: 'c' });
  db.run("UPDATE posts SET type = 'chat', parent_id = :p WHERE id = :id", { p: t.id, id: chat.id });
  P.setMeta(chat.id, '_bp_chat_transcript', [{ role: 'user', content: 'why does login fail?' }, { role: 'assistant', content: 'the key expired last week' }]);
  const p = S.summaryPrompt(t, [chat]);
  for (const part of ['Task title: Fix login', 'rotate the key', 'Me: why does login fail?', 'Assistant: the key expired last week']) assert.ok(p.includes(part), part);
});

test('summarizeTodo (member mode): one haiku turn on a throwaway chat id through chatd, tidied; the process is stopped after', async () => {
  fresh('ok');
  const t = todo({ title: 'Fix login', content: '<p>rotate the key</p>' });
  assert.equal(await S.summarizeTodo(u.id, t, []), 'Fixed the login bug by rotating the key.');
  const turn = reqs.find((r) => r.url === '/turn');
  assert.equal(turn.body.spawn.model, 'haiku');
  assert.equal(String(turn.body.chat_id), `9${String(t.id).padStart(11, '0')}`);
  assert.ok(!turn.body.spawn.session_id && turn.body.text.includes('rotate the key'));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(reqs.some((r) => r.url === '/stop' && String(r.body.chat_id) === String(turn.body.chat_id)));
});

test('summarizeTodo: a Claude error, a hung turn (timeout) and a title-only todo all give "" without throwing', async () => {
  fresh('error');
  assert.equal(await S.summarizeTodo(u.id, todo({ title: 'a', content: 'notes' }), []), '');
  fresh('hang'); process.env.MAM_CLOSE_SUMMARY_S = '0.2';
  assert.equal(await S.summarizeTodo(u.id, todo({ title: 'b', content: 'notes' }), []), '');
  delete process.env.MAM_CLOSE_SUMMARY_S;
  fresh('ok');
  assert.equal(await S.summarizeTodo(u.id, todo({ title: 'c' }), []), '');
  assert.equal(reqs.length, 0);
});

test('rename of a closed todo keeps the fixed "link" label of its journal line, and still rewrites a title label', () => {
  const t = todo({ title: 'Old' });
  const a = (label) => W.wikilinkAnchor(t.id, 'todo', label, '/x');
  const j = P.createPost(u.id, 'journal', { title: '2026-01-01', status: 'private', content: `<p>✓ 10:00 Did it. ${a('link')}</p><p>see ${a('Old')}</p>` });
  const out = W.rewriteLabels(u.id, t.id, 'New');
  assert.equal(out.length, 1);
  assert.equal(out[0].id, j.id);
  assert.ok(out[0].content.includes('>link</a>') && out[0].content.includes('>New</a>') && !out[0].content.includes('>Old</a>'));
});
