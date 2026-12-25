import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const P = await import('../../server/lib/posts.js');
P.VERSIONS.merge = 0; // every write its own version here (the 10 s merge window: test/lib/versions.test.js)
let a, b;
beforeEach(async () => { await freshDb(); a = await addUser(); b = await addUser(); });
const todo = (uid, f = {}) => P.createPost(uid, 'todo', { status: 'publish', ...f });
const rejects = (fn, status, code) => assert.throws(fn, (e) => e instanceof P.ApiError && e.statusCode === status && (!code || e.code === code));

test('ApiError carries statusCode and code; notFound is 404 bp_not_found', () => {
  const e = new P.ApiError(418, 'tea', 'pot');
  assert.deepEqual([e.statusCode, e.code, e.message], [418, 'tea', 'pot']);
  assert.ok(e instanceof Error);
  rejects(() => { throw P.notFound(); }, 404, 'bp_not_found');
});

test('ownedPost: own post of the right type is returned', () => {
  const t = todo(a.id);
  assert.equal(P.ownedPost(a.id, t.id, 'todo').id, t.id);
  assert.equal(P.ownedPost(a.id, t.id).id, t.id);
  assert.equal(P.ownedPost(a.id, String(t.id)).id, t.id);
});

test('ownedPost: missing, another user\'s, wrong type, and junk ids are all null', () => {
  const t = todo(a.id);
  assert.equal(P.ownedPost(a.id, 99999), null);
  assert.equal(P.ownedPost(b.id, t.id), null);
  assert.equal(P.ownedPost(a.id, t.id, 'journal'), null);
  for (const junk of ['abc', 0, -1, 1.5, null, undefined, NaN]) assert.equal(P.ownedPost(a.id, junk), null, String(junk));
});

test('requirePost returns the row or throws the 404', () => {
  const t = todo(a.id);
  assert.equal(P.requirePost(a.id, t.id, 'todo').id, t.id);
  rejects(() => P.requirePost(b.id, t.id), 404, 'bp_not_found');
});

test('getMeta/setMeta: default, JSON round trip, overwrite, corrupt JSON -> default', () => {
  const t = todo(a.id);
  assert.equal(P.getMeta(t.id, 'k'), null);
  assert.equal(P.getMeta(t.id, 'k', 7), 7);
  P.setMeta(t.id, 'k', { x: [1] });
  assert.deepEqual(P.getMeta(t.id, 'k'), { x: [1] });
  P.setMeta(t.id, 'k', 2);
  assert.equal(P.getMeta(t.id, 'k'), 2);
  db.run("UPDATE post_kv SET value = '{bad' WHERE post_id = :id", { id: t.id });
  assert.equal(P.getMeta(t.id, 'k', 'd'), 'd');
});

/* ---- create ---- */

test('createPost defaults: draft, no parent, empty title/content, menu_order 0, owner set', () => {
  const p = P.createPost(a.id, 'todo');
  assert.deepEqual([p.status, p.parent_id, p.title, p.content, p.menu_order, p.user_id, p.type], ['draft', null, '', '', 0, a.id, 'todo']);
  assert.ok(p.created_at > 0 && p.updated_at === p.created_at);
});

test('createPost accepts {raw} objects for title/content and parses menu_order', () => {
  const p = todo(a.id, { title: { raw: 'T' }, content: { raw: '<p>c</p>' }, menu_order: '5' });
  assert.deepEqual([p.title, p.content, p.menu_order], ['T', '<p>c</p>', 5]);
});

test('createPost with content snapshots a revision; without content makes none', () => {
  const p = todo(a.id, { content: 'hello' });
  assert.equal(db.all('SELECT * FROM revisions WHERE post_id = :id', { id: p.id }).length, 1);
  const q = todo(a.id);
  assert.equal(db.all('SELECT * FROM revisions WHERE post_id = :id', { id: q.id }).length, 0);
});

test('createPost rejects an unknown status with 400', () => {
  rejects(() => P.createPost(a.id, 'todo', { status: 'bogus' }), 400, 'rest_invalid_param');
});

test('createPost parent: own todo ok; others\' todo and unknown id are 404; journal type ignores parent', () => {
  const mine = todo(a.id), theirs = todo(b.id);
  assert.equal(todo(a.id, { parent: mine.id }).parent_id, mine.id);
  rejects(() => todo(a.id, { parent: theirs.id }), 404);
  rejects(() => todo(a.id, { parent: 99999 }), 404);
  assert.equal(P.createPost(a.id, 'journal', { title: '2026-01-01', parent: theirs.id }).parent_id, null);
  assert.equal(todo(a.id, { parent: 0 }).parent_id, null);
});

test('createPost indexes wikilinks found in the content', () => {
  const t = todo(a.id);
  const p = todo(a.id, { content: `<a data-bp-link="${t.id}">t</a>` });
  assert.deepEqual(db.all('SELECT kind, target FROM links WHERE src_post_id = :id', { id: p.id }).map((r) => ({ ...r })), [{ kind: 'post', target: String(t.id) }]);
});

test('createPost: a second journal day with the same title is a 422 bp_duplicate_day, never a raw DB error', () => {
  P.createPost(a.id, 'journal', { title: '2026-02-02' });
  rejects(() => P.createPost(a.id, 'journal', { title: '2026-02-02' }), 422, 'bp_duplicate_day');
  P.createPost(b.id, 'journal', { title: '2026-02-02' }); // another user may have the same date
});

/* ---- update ---- */

test('updatePost applies only the fields given and bumps updated_at', async () => {
  const t = todo(a.id, { title: 'one', content: 'c' });
  db.run('UPDATE posts SET updated_at = 1 WHERE id = :id', { id: t.id });
  const u = P.updatePost(a.id, P.requirePost(a.id, t.id), { title: 'two' });
  assert.deepEqual([u.title, u.content, u.status], ['two', 'c', 'publish']);
  assert.ok(u.updated_at > 1);
});

test('updatePost with nothing changed returns the same row and writes nothing', () => {
  const t = todo(a.id, { title: 'same' });
  db.run('UPDATE posts SET updated_at = 5 WHERE id = :id', { id: t.id });
  const row = P.requirePost(a.id, t.id);
  const u = P.updatePost(a.id, row, { title: 'same', status: 'publish', unknown: 'x' });
  assert.equal(u, row);
  assert.equal(P.requirePost(a.id, t.id).updated_at, 5);
});

test('updatePost ignores null/undefined fields (WP "not provided")', () => {
  const t = todo(a.id, { title: 'keep' });
  const u = P.updatePost(a.id, t, { title: null, content: undefined });
  assert.equal(u.title, 'keep');
});

test('updatePost status axis: every STATUS is accepted, an unknown one is 400', () => {
  let t = todo(a.id);
  for (const s of P.STATUSES) { t = P.updatePost(a.id, t, { status: s }); assert.equal(t.status, s); }
  rejects(() => P.updatePost(a.id, t, { status: 'nope' }), 400, 'rest_invalid_param');
});

test('updatePost parent: not yours is 404, own subtree is 409, self is 409, journal as parent is 404, 0 clears', () => {
  const root = todo(a.id), child = todo(a.id, { parent: root.id }), grand = todo(a.id, { parent: child.id });
  const other = todo(b.id);
  const day = P.createPost(a.id, 'journal', { title: '2026-03-03' });
  rejects(() => P.updatePost(a.id, root, { parent: grand.id }), 409, 'bp_parent_cycle');
  rejects(() => P.updatePost(a.id, root, { parent: child.id }), 409, 'bp_parent_cycle');
  rejects(() => P.updatePost(a.id, root, { parent: root.id }), 409, 'bp_parent_cycle');
  rejects(() => P.updatePost(a.id, root, { parent: other.id }), 404);
  rejects(() => P.updatePost(a.id, root, { parent: day.id }), 404);
  assert.equal(P.updatePost(a.id, grand, { parent: root.id }).parent_id, root.id);
  assert.equal(P.updatePost(a.id, grand, { parent: 0 }).parent_id, null);
});

test('updatePost: parent is ignored for journal days', () => {
  const day = P.createPost(a.id, 'journal', { title: '2026-04-04' });
  const t = todo(a.id);
  assert.equal(P.updatePost(a.id, day, { parent: t.id }).parent_id, null);
});

test('updatePost content change: new revision, links reindexed', () => {
  const t = todo(a.id), p = todo(a.id, { content: 'v1' });
  const u = P.updatePost(a.id, p, { content: `v2 <a data-bp-link="${t.id}">x</a>` });
  assert.equal(db.all('SELECT * FROM revisions WHERE post_id = :id', { id: p.id }).length, 2);
  assert.equal(db.all('SELECT * FROM links WHERE src_post_id = :id', { id: u.id }).length, 1);
  P.updatePost(a.id, u, { content: 'v3' });
  assert.equal(db.all('SELECT * FROM links WHERE src_post_id = :id', { id: u.id }).length, 0);
});

test('revisions: every version of the last hour is kept (the thinning is in test/lib/versions.test.js)', () => {
  let p = todo(a.id, { content: 'r0' });
  for (let i = 1; i <= 60; i++) p = P.updatePost(a.id, p, { content: 'r' + i });
  const revs = db.all('SELECT content FROM revisions WHERE post_id = :id ORDER BY id', { id: p.id });
  assert.equal(revs.length, 61);
  assert.equal(revs[0].content, 'r0');
  assert.equal(revs.at(-1).content, 'r60');
});

test('revisions: a snapshot equal to the latest revision is skipped', () => {
  const p = todo(a.id, { content: 'A' });
  db.run("UPDATE posts SET content = 'B' WHERE id = :id", { id: p.id }); // bypass: row differs from the last revision
  P.updatePost(a.id, P.requirePost(a.id, p.id), { content: 'A' });
  assert.equal(db.all('SELECT * FROM revisions WHERE post_id = :id', { id: p.id }).length, 1);
});

test('renaming a todo rewrites the labels of anchors in the posts that link to it', () => {
  const target = todo(a.id, { title: 'Old name' });
  const linker = todo(a.id, { content: `<p>see <a class="bp-wikilink" data-bp-link="${target.id}" href="#">Old name</a></p>` });
  P.updatePost(a.id, target, { title: 'New <name>' });
  assert.match(P.requirePost(a.id, linker.id).content, />New &lt;name&gt;<\/a>/);
});

test('renaming to a blank title does not touch linking posts', () => {
  const target = todo(a.id, { title: 'Keep' });
  const html = `<a data-bp-link="${target.id}">Keep</a>`;
  const linker = todo(a.id, { content: html });
  P.updatePost(a.id, target, { title: '   ' });
  assert.equal(P.requirePost(a.id, linker.id).content, html);
});

/* ---- delete ---- */

test('deletePost (no force) trashes; a second delete is 410 rest_already_trashed', () => {
  const t = todo(a.id);
  const trashed = P.deletePost(a.id, t, false);
  assert.equal(trashed.status, 'trash');
  rejects(() => P.deletePost(a.id, trashed, false), 410, 'rest_already_trashed');
});

test('deletePost force removes the row and its meta, revisions and links', () => {
  const t = todo(a.id, { content: 'x' });
  P.setMeta(t.id, 'k', 1);
  assert.equal(P.deletePost(a.id, t, true), null);
  for (const tbl of ['posts', 'post_kv', 'revisions']) assert.equal(db.all(`SELECT * FROM ${tbl} WHERE ${tbl === 'posts' ? 'id' : 'post_id'} = :id`, { id: t.id }).length, 0, tbl);
});

test('force-deleting a parent orphans its children (parent_id set null), not deletes them', () => {
  const p = todo(a.id), c = todo(a.id, { parent: p.id });
  P.deletePost(a.id, p, true);
  assert.equal(P.requirePost(a.id, c.id).parent_id, null);
});

/* ---- list ---- */

const seed = () => [
  todo(a.id, { title: 'Alpha', content: 'first' }), todo(a.id, { title: 'beta', content: '100% done_now' }),
  todo(a.id, { title: 'Gamma', status: 'draft' }), todo(a.id, { title: 'Hidden', status: 'bp_archived' }),
  todo(a.id, { title: 'Gone', status: 'trash' }), todo(a.id, { title: 'Private', status: 'private' }),
];
const titles = (r) => r.rows.map((x) => x.title);

test('listPosts default is publish only, newest first, only the caller\'s type and user', () => {
  seed(); todo(b.id, { title: 'Other user' }); P.createPost(a.id, 'journal', { title: '2026-05-05', status: 'publish' });
  const r = P.listPosts(a.id, 'todo');
  assert.deepEqual(titles(r), ['beta', 'Alpha']);
  assert.deepEqual([r.total, r.pages], [2, 1]);
});

test('listPosts status: CSV, repeated param (array), and any (= publish+private+draft, never trash/archived)', () => {
  seed();
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { status: 'draft,bp_archived', orderby: 'title', order: 'asc' })), ['Gamma', 'Hidden']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { status: ['trash', 'private'], orderby: 'title', order: 'asc' })), ['Gone', 'Private']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { status: 'any', orderby: 'title', order: 'asc' })), ['Alpha', 'beta', 'Gamma', 'Private']);
  rejects(() => P.listPosts(a.id, 'todo', { status: 'bogus' }), 400);
});

test('listPosts parent filter: by id, list, and 0 meaning top level', () => {
  const root = todo(a.id, { title: 'root' }), kid = todo(a.id, { title: 'kid', parent: root.id }), other = todo(a.id, { title: 'solo' });
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { parent: String(root.id) })), ['kid']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { parent: '0', orderby: 'id', order: 'asc' })), ['root', 'solo']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { parent: `${root.id},0`, orderby: 'id', order: 'asc' })), ['root', 'kid', 'solo']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { parent: 'junk' })), []);
  assert.ok(kid && other);
});

test('listPosts include/exclude (CSV); an empty include matches nothing', () => {
  const [x, y, z] = [todo(a.id, { title: 'x' }), todo(a.id, { title: 'y' }), todo(a.id, { title: 'z' })];
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { include: `${x.id},${z.id}`, orderby: 'id', order: 'asc' })), ['x', 'z']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { exclude: String(y.id), orderby: 'id', order: 'asc' })), ['x', 'z']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { include: '' })), []);
});

// BUG (found by this suite): `exclude=` (empty) renders `id NOT IN (NULL)`, which is never true in SQL, so the list is empty;
// WordPress treats an empty exclude as "exclude nothing".
test('listPosts: an empty exclude excludes nothing', () => {
  todo(a.id); todo(a.id);
  assert.equal(P.listPosts(a.id, 'todo', { exclude: '' }).total, 2);
});

test('listPosts search: matches title or content, AND-ed terms, case-insensitive', () => {
  seed();
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { search: 'ALPHA' })), ['Alpha']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { search: 'first alpha' })), ['Alpha']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { search: 'first beta' })), []);
});

test('listPosts search escapes % and _ so they are literal', () => {
  seed();
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { search: '100%' })), ['beta']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { search: 'done_now' })), ['beta']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { search: '%' })), ['beta']); // not "everything"
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { search: 'done_' })), ['beta']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { search: 'done%now' })), []);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { search: 'd_ne' })), []); // _ is not a wildcard
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { search: '\\' })), []);
});

test('listPosts orderby whitelist: every allowed key works, anything else is 400', () => {
  seed();
  for (const k of ['date', 'id', 'modified', 'menu_order', 'title', 'slug', 'relevance', 'include']) assert.doesNotThrow(() => P.listPosts(a.id, 'todo', { orderby: k }), k);
  rejects(() => P.listPosts(a.id, 'todo', { orderby: 'title; DROP TABLE posts' }), 400, 'rest_invalid_param');
  rejects(() => P.listPosts(a.id, 'todo', { orderby: 'user_id' }), 400);
  assert.ok(db.get("SELECT 1 AS x FROM sqlite_master WHERE name = 'posts'"));
});

test('listPosts order: title sort is case-insensitive; asc/desc; anything else is desc', () => {
  seed();
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { orderby: 'title', order: 'asc' })), ['Alpha', 'beta']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { orderby: 'title', order: 'DESC' })), ['beta', 'Alpha']);
  assert.deepEqual(titles(P.listPosts(a.id, 'todo', { orderby: 'title', order: 'sideways' })), ['beta', 'Alpha']);
});

test('listPosts paging: per_page/page slice, totals, out-of-range page and bad bounds are 400', () => {
  for (let i = 0; i < 5; i++) todo(a.id, { title: 't' + i });
  const p1 = P.listPosts(a.id, 'todo', { per_page: 2, page: 1, orderby: 'id', order: 'asc' });
  const p3 = P.listPosts(a.id, 'todo', { per_page: '2', page: '3', orderby: 'id', order: 'asc' });
  assert.deepEqual([titles(p1), p1.total, p1.pages], [['t0', 't1'], 5, 3]);
  assert.deepEqual(titles(p3), ['t4']);
  rejects(() => P.listPosts(a.id, 'todo', { per_page: 2, page: 4 }), 400, 'rest_post_invalid_page_number');
  for (const bad of [{ per_page: 0 }, { per_page: 101 }, { per_page: 'x' }, { page: 0 }, { page: 'x' }]) rejects(() => P.listPosts(a.id, 'todo', bad), 400, 'rest_invalid_param');
  assert.equal(P.listPosts(a.id, 'todo', { per_page: 100 }).rows.length, 5);
});

test('listPosts on an empty set: page 1 is fine (0 rows, 0 pages)', () => {
  assert.deepEqual(P.listPosts(a.id, 'todo', { page: 1 }), { rows: [], total: 0, pages: 0 });
});

test('childrenOf: the todo\'s children of one type in menu order, default statuses exclude trash', () => {
  const t = todo(a.id);
  const c2 = P.createPost(a.id, 'chat', { title: 'c2', status: 'publish', menu_order: 2 });
  const c1 = P.createPost(a.id, 'chat', { title: 'c1', status: 'publish', menu_order: 1 });
  db.run('UPDATE posts SET parent_id = :p WHERE id IN (:a, :b)', { p: t.id, a: c1.id, b: c2.id });
  const gone = P.createPost(a.id, 'chat', { title: 'gone', status: 'trash' });
  db.run('UPDATE posts SET parent_id = :p WHERE id = :id', { p: t.id, id: gone.id });
  assert.deepEqual(P.childrenOf(a.id, t.id, 'chat').map((r) => r.title), ['c1', 'c2']);
  assert.deepEqual(P.childrenOf(b.id, t.id, 'chat'), []);
  assert.equal(P.childrenOf(a.id, t.id, 'chat', ['trash']).length, 1);
});

/* ---- serializer ---- */

test('toWpPost shape for a todo: ids, slug todo-<id>, link, parent 0, meta defaults', () => {
  const t = todo(a.id, { title: 'T', content: '<p>x</p>' });
  const w = P.toWpPost(t);
  assert.deepEqual([w.id, w.slug, w.type, w.status, w.author, w.parent, w.menu_order], [t.id, `todo-${t.id}`, 'todo', 'publish', a.id, 0, 0]);
  assert.equal(w.link, `http://localhost:3000/?todo=${t.id}`);
  assert.deepEqual(w.meta, { _todo_done: 0, _todo_done_date: '' });
  assert.deepEqual(w.content, { raw: '<p>x</p>', rendered: '<p>x</p>', protected: false });
});

test('toWpPost title.rendered is HTML-escaped, title.raw is not', () => {
  const w = P.toWpPost(todo(a.id, { title: `<b>"A" & 'B'</b>` }));
  assert.equal(w.title.raw, `<b>"A" & 'B'</b>`);
  assert.equal(w.title.rendered, '&lt;b&gt;&quot;A&quot; &amp; &#039;B&#039;&lt;/b&gt;');
});

test('toWpPost meta reflects _todo_done / _todo_done_date; journals have empty meta', () => {
  const t = todo(a.id);
  P.setMeta(t.id, '_todo_done', 1);
  P.setMeta(t.id, '_todo_done_date', '2026-01-01 10:00:00');
  assert.deepEqual(P.toWpPost(t).meta, { _todo_done: 1, _todo_done_date: '2026-01-01 10:00:00' });
  P.setMeta(t.id, '_todo_done', '0');
  assert.equal(P.toWpPost(t).meta._todo_done, 0);
  assert.deepEqual(P.toWpPost(P.createPost(a.id, 'journal', { title: '2026-06-06' })).meta, {});
});

test('toWpPost journal slug is journal-<date>-u<uid>', () => {
  const d = P.createPost(a.id, 'journal', { title: '2026-07-07' });
  assert.equal(P.toWpPost(d).slug, `journal-2026-07-07-u${a.id}`);
});

test('toWpPost parent and rendered:false', () => {
  const p = todo(a.id), c = todo(a.id, { parent: p.id, content: 'abc' });
  const w = P.toWpPost(c, { rendered: false });
  assert.equal(w.parent, p.id);
  assert.equal(w.content.rendered, '');
  assert.equal(w.content.raw, 'abc');
});

test('dates: local YYYY-MM-DDTHH:MM:SS, gmt as ISO without zone, mysqlNow with a space', () => {
  const w = P.toWpPost({ ...todo(a.id), created_at: 1_700_000_000, updated_at: 1_700_000_000 });
  assert.match(w.date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
  assert.equal(w.date_gmt, '2023-11-14T22:13:20');
  assert.equal(w.modified_gmt, '2023-11-14T22:13:20');
  assert.equal(P.wpDate(1_700_000_000), w.date);
  assert.equal(new Date(w.date).getTime(), 1_700_000_000_000);
  assert.match(P.mysqlNow(), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
});

test('constants: STATUSES has the five axes, TYPES is todo+journal', () => {
  assert.deepEqual(P.STATUSES, ['publish', 'private', 'draft', 'bp_archived', 'trash']);
  assert.deepEqual(P.TYPES, ['todo', 'journal']);
});
