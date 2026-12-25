// posts/<id>/versions: the History panel's list, one version, and the restore (lib/versions.js). Member-scoped, CSRF'd.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const P = await import('../../server/lib/posts.js');
P.VERSIONS.merge = 0; // every write its own version here (the 10 s merge window has its own test in test/lib/versions.test.js)
let app, ca, cb, a, b;
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(async () => { await app.close(); });
const V = (id, vid = '', rest = '') => `/api/bp/v1/posts/${id}/versions${vid ? '/' + vid : ''}${rest}`;

test('list newest first, read one, restore: the body and the title come back and the restore is itself undoable', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'First', content: '<p>one</p>' });
  await ca('POST', `/api/bp/v1/todo/${t.id}/note`, { title: 'Second', content: '<p>two <b>bold</b></p>' });
  let list = (await ca('GET', V(t.id))).body;
  assert.deepEqual(list.map((v) => [v.title, v.excerpt, v.by]), [['Second', 'two bold', 'you'], ['First', 'one', 'you']]);
  assert.ok(list[0].at > 0 && list[0].size === '<p>two <b>bold</b></p>'.length);
  const old = (await ca('GET', V(t.id, list[1].id))).body;
  assert.deepEqual([old.title, old.content], ['First', '<p>one</p>']);
  const r = (await ca('POST', V(t.id, list[1].id, '/restore'))).body;
  assert.deepEqual([r.ok, r.content, r.title], [true, '<p>one</p>', 'First']);
  assert.equal(r.content_rev, P.contentRev('<p>one</p>'));
  const row = P.requirePost(a.id, t.id);
  assert.deepEqual([row.title, row.content], ['First', '<p>one</p>']);
  list = (await ca('GET', V(t.id))).body;
  assert.equal(list.length, 3);
  // undo the restore: the state before it is a version
  const back = (await ca('POST', V(t.id, list[1].id, '/restore'))).body;
  assert.deepEqual([back.content, back.title], ['<p>two <b>bold</b></p>', 'Second']);
});

test('a state that was never a version (written behind the app) becomes one before a restore replaces it', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'T', content: 'a' });
  const v1 = (await ca('GET', V(t.id))).body[0].id;
  P.updatePost(a.id, P.requirePost(a.id, t.id), { content: 'b' });
  // the row moves on without a version (an import, an old write path)
  const { run } = await import('../../server/lib/db.js');
  run("UPDATE posts SET content = 'typed outside' WHERE id = :id", { id: t.id });
  await ca('POST', V(t.id, v1, '/restore'));
  const list = (await ca('GET', V(t.id))).body;
  assert.deepEqual(list.map((v) => v.excerpt), ['a', 'typed outside', 'b', 'a']);
});

test('a journal day: restore changes the body only; an old version without a title keeps the title', async () => {
  const d = (await ca('POST', '/api/bp/v1/journal/day/2026-03-04', { content: '<p>morning</p>' })).body;
  await ca('POST', '/api/bp/v1/journal/day/2026-03-04', { content: '<p>evening</p>' });
  const list = (await ca('GET', V(d.id))).body;
  assert.deepEqual(list.map((v) => v.excerpt), ['evening', 'morning']);
  const r = (await ca('POST', V(d.id, list[1].id, '/restore'))).body;
  assert.deepEqual([r.content, r.title], ['<p>morning</p>', '2026-03-04']);
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'Keep me', content: 'x' });
  const { run, get } = await import('../../server/lib/db.js');
  run('INSERT INTO revisions (post_id, content, created_at) VALUES (:id, :c, :t)', { id: t.id, c: 'legacy', t: 1 });
  const legacy = get("SELECT id FROM revisions WHERE post_id = :id AND content = 'legacy'", { id: t.id }).id;
  assert.equal((await ca('GET', V(t.id, legacy))).body.title, null);
  assert.deepEqual(((await ca('POST', V(t.id, legacy, '/restore'))).body).title, 'Keep me');
});

test('tenancy, trash, a version of another post, CSRF and no session', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'Mine', content: 'secret' });
  const other = P.createPost(a.id, 'todo', { status: 'publish', title: 'Other', content: 'o' });
  const vid = (await ca('GET', V(t.id))).body[0].id;
  assert.equal((await cb('GET', V(t.id))).status, 404);
  assert.equal((await cb('GET', V(t.id, vid))).status, 404);
  assert.equal((await cb('POST', V(t.id, vid, '/restore'))).status, 404);
  assert.equal((await ca('GET', V(other.id, vid))).status, 404, 'a version of another post');
  assert.equal((await ca('POST', V(other.id, vid, '/restore'))).status, 404);
  assert.equal((await ca('GET', V(999999))).status, 404);
  assert.equal((await client(app)('GET', V(t.id))).status, 401);
  assert.equal((await ca('POST', V(t.id, vid, '/restore'), {}, { nonce: 'wrong' })).status, 403);
  P.updatePost(a.id, P.requirePost(a.id, t.id), { status: 'trash' });
  assert.equal((await ca('GET', V(t.id))).status, 404);
  assert.equal((await ca('GET', V(t.id, vid))).status, 404);
  assert.equal((await ca('POST', V(t.id, vid, '/restore'))).status, 404);
});

test('a write through the workspace routes (mam-calendar / mam-task) is recorded as the session; the page as you', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'T', content: 'a' });
  const { calendarCredential } = await import('../../server/lib/chatd.js');
  const r = await app.inject({ method: 'PATCH', url: `/api/bp/v1/calendar/${a.id}/todos/${t.id}`, headers: { authorization: `Bearer ${calendarCredential(a.id)}`, 'content-type': 'application/json' }, payload: JSON.stringify({ title: 'Renamed in the workspace' }) });
  assert.equal(r.statusCode, 200, r.body);
  let list = (await ca('GET', V(t.id))).body;
  assert.deepEqual([list[0].title, list[0].by], ['Renamed in the workspace', 'session']);
  await ca('POST', `/api/bp/v1/todo/${t.id}/note`, { content: 'typed on the page' });
  list = (await ca('GET', V(t.id))).body;
  assert.equal(list[0].by, 'you');
});
