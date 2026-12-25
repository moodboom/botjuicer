// import routes: POST import/opml (session + CSRF, JSON or multipart, dry run, caps, 5,000 limit, tenancy, one transaction).
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const db = await freshDb();
const P = await import('../../server/lib/posts.js');
const C = await import('../../server/lib/caps.js');
const FIX = readFileSync(new URL('../fixtures/workflowy-sample.opml', import.meta.url), 'utf8');
const URL_ = '/api/bp/v1/import/opml';
let app, a, b, ca, cb;
before(async () => { app = await makeApp(); });
after(async () => { await app.close(); });
beforeEach(async () => {
  await freshDb(); delete process.env.MAM_TIERS;
  a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b));
});
afterEach(() => { delete process.env.MAM_TIERS; });
const b64 = (s) => Buffer.from(s).toString('base64');
const up = (c, text, o = {}) => c('POST', URL_, { name: 'sample.opml', data: b64(text), ...o });
const bullets = (n) => `<opml><body>${Array.from({ length: n }, (_, i) => `<outline text="Task ${i}" _note="note ${i}"><outline text="sub ${i}"/></outline>`).join('')}</body></opml>`;
const count = (uid) => db.get('SELECT COUNT(*) AS n FROM posts WHERE user_id = :u', { u: uid }).n;
const noCap = () => { process.env.MAM_TIERS = JSON.stringify({ low: { maxTodos: 0 } }); };

test('signed out is refused; a missing or wrong CSRF token is refused; nothing is written', async () => {
  assert.equal((await client(app)('POST', URL_, { name: 'x', data: b64(FIX) })).status, 401);
  const r = await ca('POST', URL_, { data: b64(FIX) }, { nonce: 'wrong' });
  assert.deepEqual([r.status, r.body.code], [403, 'rest_cookie_invalid_nonce']);
  assert.equal((await ca('POST', URL_, { data: b64(FIX) }, { nonce: '' })).status, 403);
  assert.equal(count(a.id), 0);
});

test('imports the sample: a parent, a child per top-level bullet in file order, HTML content, the parent alone in recents', async () => {
  const r = await up(ca, FIX);
  assert.equal(r.status, 200);
  assert.deepEqual({ ...r.body, parent_id: 0 }, { ok: true, dry: false, parent_id: 0, parent_title: `sample (imported ${P.mysqlNow().slice(0, 10)})`, created: 5, done: 0, skipped_completed: 8, dropped: 1 });
  const parent = P.ownedPost(a.id, r.body.parent_id, 'todo');
  assert.deepEqual([parent.status, parent.parent_id], ['publish', null]);
  const kids = P.childrenOf(a.id, parent.id, 'todo');
  assert.deepEqual(kids.map((k) => k.title), ['Launch plan Q1', 'Research & reading', 'Home', 'Read this later', 'Ideas']);
  assert.equal(kids.every((k) => k.status === 'publish' && k.user_id === a.id), true);
  assert.deepEqual(kids.map((k) => k.menu_order), [...kids.map((k) => k.menu_order)].sort((x, y) => x - y));
  assert.match(kids[0].content, /^<p>Owner: Sam &amp; Lee<br>Review weekly<\/p><ul><li>Website/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM revisions WHERE post_id = :id', { id: kids[0].id }).n, 1);
  assert.deepEqual(JSON.parse(db.get("SELECT value FROM user_kv WHERE user_id = :u AND key = '_bp_recents'", { u: a.id }).value).map((x) => x.id), [parent.id]);
  const w = await ca('GET', `/api/bp/v1/todo/${kids[0].id}/well`);
  assert.equal(w.body.todo.content, kids[0].content);
});

test('completed: true imports a completed top-level bullet as a done todo, the state the close route sets', async () => {
  const r = await up(ca, FIX, { completed: true });
  assert.deepEqual([r.body.created, r.body.done, r.body.skipped_completed], [6, 1, 0]);
  const done = P.childrenOf(a.id, r.body.parent_id, 'todo').find((k) => k.title === 'Taxes');
  assert.equal(done.status, 'bp_archived');
  assert.equal(Number(P.getMeta(done.id, '_todo_done', 0)), 1);
  assert.match(P.getMeta(done.id, '_todo_done_date', ''), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.equal(C.openTodos(a.id), 1); // the plan limit counts the parent only: child tasks are free (lib/caps.js)
  const open = P.childrenOf(a.id, r.body.parent_id, 'todo').find((k) => k.title === 'Home');
  assert.match(open.content, /\u2713 Renew passport/); // a completed descendant stays, marked
});

test('multipart upload works like JSON; the flags arrive as text', async () => {
  const B = 'XBOUNDARYX';
  const part = (name, val, file) => `--${B}\r\nContent-Disposition: form-data; name="${name}"${file ? `; filename="${file}"\r\nContent-Type: text/x-opml` : ''}\r\n\r\n${val}\r\n`;
  const payload = part('completed', 'true') + part('data', FIX, 'My Plan.opml') + `--${B}--\r\n`;
  const r = await ca('POST', URL_, payload, { headers: { 'content-type': `multipart/form-data; boundary=${B}` } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.body.created, r.body.done, r.body.parent_title.startsWith('My Plan (imported ')], [6, 1, true]);
});

test('dry run answers the same numbers and writes nothing', async () => {
  const wet = (await up(ca, FIX)).body;
  const before_ = count(a.id);
  const dry = await up(ca, FIX, { dry: true });
  assert.equal(dry.status, 200);
  assert.deepEqual([dry.body.dry, dry.body.parent_id, dry.body.created, dry.body.skipped_completed, dry.body.dropped], [true, 0, wet.created, wet.skipped_completed, wet.dropped]);
  assert.equal(count(a.id), before_);
});

test('another member sees none of it', async () => {
  const r = await up(ca, FIX);
  assert.equal(count(b.id), 0);
  assert.equal(P.ownedPost(b.id, r.body.parent_id), null);
  assert.equal((await cb('GET', `/api/bp/v1/todo/${r.body.parent_id}/well`)).status, 404);
  assert.deepEqual((await cb('GET', '/api/bp/v1/todo?status=any&per_page=100')).body, []);
  assert.equal(C.openTodos(b.id), 0);
});

test('over the open-todo cap: refused with the numbers in one sentence, nothing created', async () => {
  for (let i = 0; i < 45; i++) P.createPost(a.id, 'todo', { status: 'publish', title: 't' + i }); // low = 50 open
  const n = count(a.id);
  const r = await up(ca, FIX);
  assert.deepEqual([r.status, r.body.code], [409, 'mam_tier_todos']);
  assert.match(r.body.message, /holds 6 open tasks .*room for 5 more/);
  assert.equal(count(a.id), n);
  assert.equal((await up(ca, FIX, { dry: true })).status, 409); // a dry run says the same
  const ok = await up(ca, FIX, { completed: true }); // 6 children (1 done) + the parent = 6 open: still over
  assert.equal(ok.status, 409);
  P.updatePost(a.id, P.ownedPost(a.id, 1, 'todo'), { status: 'bp_archived' }); // room for 6
  assert.equal((await up(ca, FIX)).status, 200);
});

test('more than 5,000 top-level items is refused with the number found', async () => {
  noCap();
  const r = await up(ca, bullets(5001).replace(/<outline text="sub \d+"\/>/g, ''));
  assert.deepEqual([r.status, r.body.code], [413, 'bp_import_too_many']);
  assert.match(r.body.message, /5,001 top-level items.*at most 5,000/);
  assert.equal(count(a.id), 0);
});

test('bad input: no file, not OPML, DOCTYPE, empty outline, over 10 MB - 4xx with a sentence, nothing created', async () => {
  const cases = [[{ name: 'x' }, 400], [{ data: b64('<rss/>') }, 400], [{ data: b64('<!DOCTYPE x><opml><body><outline text="a"/></body></opml>') }, 400],
    [{ data: b64('<opml><body/></opml>') }, 400], [{ data: '!!!not base64!!!' }, 413], [{ data: 'A'.repeat(14 * 1024 * 1024) }, 413]];
  for (const [body, status] of cases) {
    const r = await ca('POST', URL_, body);
    assert.equal(r.status, status, JSON.stringify(r.body).slice(0, 100));
    assert.equal(typeof r.body.message, 'string');
  }
  assert.equal(count(a.id), 0);
});

test('all or nothing: a failure part-way rolls the whole import back', async () => {
  noCap();
  const db_ = await import('../../server/lib/db.js');
  db_.run("CREATE TRIGGER IF NOT EXISTS imp_fail BEFORE INSERT ON posts WHEN NEW.title = 'Task 7' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  try {
    const r = await up(ca, bullets(10));
    assert.equal(r.status >= 400, true);
    assert.equal(count(a.id), 0);
    assert.equal(db_.get('SELECT COUNT(*) AS n FROM revisions').n, 0);
  } finally { db_.run('DROP TRIGGER IF EXISTS imp_fail'); }
});

test('3,000 bullets (with a note and a sub-bullet each) import in one call, fast', async () => {
  noCap();
  const text = bullets(3000);
  const t0 = process.hrtime.bigint();
  const r = await up(ca, text);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`# 3000-bullet import: ${Math.round(ms)} ms (${(text.length / 1024).toFixed(0)} KiB file)`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.created, 3000);
  assert.equal(count(a.id), 3001);
  assert.equal(P.childrenOf(a.id, r.body.parent_id, 'todo').length, 3000);
  assert.equal(C.openTodos(a.id), 1); // child tasks do not count against the plan limit
  assert.equal(JSON.parse(db.get("SELECT value FROM user_kv WHERE user_id = :u AND key = '_bp_recents'", { u: a.id }).value).length, 1);
  assert.ok(ms < 8000, `took ${ms} ms`);
});
