import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
(await import('../../server/lib/posts.js')).VERSIONS.merge = 0; // every write its own version here (the 10 s merge window: test/lib/versions.test.js)
let app, a, b, ca, cb;
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(() => app.close());
const mk = async (c, body = {}) => (await c('POST', '/api/bp/v1/todo', { status: 'publish', ...body })).body;
const base = '/api/bp/v1';

test('POST /todo creates (201) with the WP post shape and the caller as author', async () => {
  const r = await ca('POST', `${base}/todo`, { title: 'Buy milk', content: '<p>2%</p>', status: 'publish' });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.type, r.body.status, r.body.author, r.body.title, r.body.parent], ['todo', 'publish', a.id, { raw: 'Buy milk', rendered: 'Buy milk' }, 0]);
  assert.equal(r.body.content.raw, '<p>2%</p>');
  assert.equal(r.body.slug, `todo-${r.body.id}`);
  assert.deepEqual(r.body.meta, { _todo_done: 0, _todo_done_date: '' });
});

test('POST /todo defaults to draft; a bad status is 400', async () => {
  assert.equal((await ca('POST', `${base}/todo`, { title: 'd' })).body.status, 'draft');
  const bad = await ca('POST', `${base}/todo`, { status: 'nope' });
  assert.deepEqual([bad.status, bad.body.code], [400, 'rest_invalid_param']);
});

test('GET /todo lists only the caller\'s published todos with X-WP-Total headers', async () => {
  await mk(ca, { title: 'mine-1' }); await mk(cb, { title: 'theirs' });
  const r = await ca('GET', `${base}/todo?per_page=1&orderby=id&order=asc&search=mine`);
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body));
  assert.ok(r.body.every((p) => p.author === a.id));
  assert.ok(Number(r.headers['x-wp-total']) >= 1);
  assert.ok(Number(r.headers['x-wp-totalpages']) >= 1);
});

test('GET /todo paging headers: total and pages for a known set', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  for (let i = 0; i < 5; i++) await mk(c, { title: 't' + i });
  const r = await c('GET', `${base}/todo?per_page=2&page=3`);
  assert.deepEqual([r.headers['x-wp-total'], r.headers['x-wp-totalpages'], r.body.length], ['5', '3', 1]);
  assert.equal((await c('GET', `${base}/todo?per_page=2&page=4`)).status, 400);
  assert.equal((await c('GET', `${base}/todo?per_page=101`)).status, 400);
  assert.equal((await c('GET', `${base}/todo?orderby=bogus`)).status, 400);
});

test('GET /todo?status=any includes drafts, hides trash and archived', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  await mk(c, { title: 'p' }); await mk(c, { title: 'd', status: 'draft' }); await mk(c, { title: 'a', status: 'bp_archived' }); await mk(c, { title: 't', status: 'trash' });
  const titles = (await c('GET', `${base}/todo?status=any&orderby=title&order=asc`)).body.map((p) => p.title.raw);
  assert.deepEqual(titles, ['d', 'p']);
});

test('GET /todo/:id returns the post; another user\'s id and a journal id are 404 bp_not_found', async () => {
  const mine = await mk(ca, { title: 'x' });
  assert.equal((await ca('GET', `${base}/todo/${mine.id}`)).body.id, mine.id);
  const r = await cb('GET', `${base}/todo/${mine.id}`);
  assert.deepEqual([r.status, r.body.code], [404, 'bp_not_found']);
  const day = (await ca('POST', `${base}/journal`, { title: '2026-01-01', status: 'private' })).body;
  assert.equal((await ca('GET', `${base}/todo/${day.id}`)).status, 404);
  assert.equal((await ca('GET', `${base}/journal/${day.id}`)).status, 200);
  assert.equal((await ca('GET', `${base}/todo/99999`)).status, 404);
});

test('a non-numeric id never reaches the handler (rest_no_route 404)', async () => {
  const r = await ca('GET', `${base}/todo/abc`);
  assert.deepEqual([r.status, r.body.code], [404, 'rest_no_route']);
});

test('update via POST, PUT and PATCH all apply partial fields; other users get 404 and nothing changes', async () => {
  const t = await mk(ca, { title: 'orig', content: 'c' });
  for (const m of ['POST', 'PUT', 'PATCH']) {
    const r = await ca(m, `${base}/todo/${t.id}`, { title: 'by ' + m });
    assert.equal(r.status, 200, m);
    assert.deepEqual([r.body.title.raw, r.body.content.raw], ['by ' + m, 'c']);
  }
  assert.equal((await cb('POST', `${base}/todo/${t.id}`, { title: 'hijack' })).status, 404);
  assert.equal((await ca('GET', `${base}/todo/${t.id}`)).body.title.raw, 'by PATCH');
});

test('update parent rules over HTTP: foreign parent 404, cycle 409, clearing with 0', async () => {
  const p = await mk(ca, { title: 'p' }), c = await mk(ca, { title: 'c', parent: p.id });
  const other = await mk(cb, { title: 'o' });
  assert.equal(c.parent, p.id);
  assert.equal((await ca('POST', `${base}/todo/${c.id}`, { parent: other.id })).status, 404);
  const cyc = await ca('POST', `${base}/todo/${p.id}`, { parent: c.id });
  assert.deepEqual([cyc.status, cyc.body.code], [409, 'bp_parent_cycle']);
  assert.equal((await ca('POST', `${base}/todo/${c.id}`, { parent: 0 })).body.parent, 0);
});

test('a todo cannot be parented under a journal day (404)', async () => {
  const day = (await ca('POST', `${base}/journal`, { title: '2026-02-02', status: 'private' })).body;
  assert.equal((await ca('POST', `${base}/todo`, { title: 'x', parent: day.id })).status, 404);
});

test('DELETE trashes (returns the post), a second DELETE is 410, ?force=true removes for good', async () => {
  const t = await mk(ca, { title: 'del' });
  const r = await ca('DELETE', `${base}/todo/${t.id}`);
  assert.deepEqual([r.status, r.body.status], [200, 'trash']);
  const again = await ca('DELETE', `${base}/todo/${t.id}`);
  assert.deepEqual([again.status, again.body.code], [410, 'rest_already_trashed']);
  const forced = await ca('DELETE', `${base}/todo/${t.id}?force=true`);
  assert.deepEqual([forced.status, forced.body.deleted, forced.body.previous.id], [200, true, t.id]);
  assert.equal((await ca('GET', `${base}/todo/${t.id}`)).status, 404);
});

test('force-DELETE of someone else\'s post is 404 and leaves it alone', async () => {
  const t = await mk(ca, { title: 'keepme' });
  assert.equal((await cb('DELETE', `${base}/todo/${t.id}?force=1`)).status, 404);
  assert.equal((await ca('GET', `${base}/todo/${t.id}`)).status, 200);
});

test('journal facade: create, a duplicate date is 422 bp_duplicate_day, list by title', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const r = await c('POST', `${base}/journal`, { title: '2026-03-03', status: 'private', content: '<p>day</p>' });
  assert.deepEqual([r.status, r.body.slug], [201, `journal-2026-03-03-u${u.id}`]);
  const dup = await c('POST', `${base}/journal`, { title: '2026-03-03', status: 'private' });
  assert.deepEqual([dup.status, dup.body.code], [422, 'bp_duplicate_day']);
  const list = await c('GET', `${base}/journal?status=any&search=2026-03`);
  assert.equal(list.body.length, 1);
});

test('PATCH of content snapshots a revision (DB check) and reindexes wikilinks', async () => {
  const target = await mk(ca, { title: 'T' });
  const src = await mk(ca, { title: 'S' });
  await ca('PATCH', `${base}/todo/${src.id}`, { content: `<a data-bp-link="${target.id}">T</a>` });
  assert.equal(db.all('SELECT * FROM revisions WHERE post_id = :id', { id: src.id }).length, 2); // the titled todo's first version at create, then the PATCH
  const g = await ca('GET', `${base}/links/${target.id}`);
  assert.deepEqual(g.body.backlinks.map((x) => x.id), [src.id]);
});

test('every list is invisible across tenants even with include=<foreign id>', async () => {
  const t = await mk(cb, { title: 'secret' });
  const r = await ca('GET', `${base}/todo?include=${t.id}&status=any`);
  assert.deepEqual(r.body, []);
});

test('POST /todo over the tier cap is 409 mam_tier_todos naming the plan and the number; archiving one frees a slot', async () => {
  const keep = process.env.MAM_TIERS;
  process.env.MAM_TIERS = JSON.stringify({ low: { maxTodos: 2 } });
  try {
    const u = await addUser(); const c = client(app, await sessionFor(u));
    const one = await mk(c); await mk(c);
    const r = await c('POST', `${base}/todo`, { title: 'third', status: 'publish' });
    assert.deepEqual([r.status, r.body.code], [409, 'mam_tier_todos']);
    assert.match(r.body.message, /\(low\)/); assert.match(r.body.message, /\b2 open tasks/);
    assert.equal((await c('POST', `${base}/todo/${one.id}`, { status: 'bp_archived' })).status, 200);
    assert.equal((await c('POST', `${base}/todo`, { title: 'third', status: 'publish' })).status, 201);
  } finally { if (keep === undefined) delete process.env.MAM_TIERS; else process.env.MAM_TIERS = keep; }
});

test('a new todo is at the top of the recents at once, before any view call', async () => {
  const t = await mk(ca, { title: 'Fresh one' });
  const r = await ca('GET', `${base}/recents`);
  assert.deepEqual([r.body.recents[0].type, Number(r.body.recents[0].id), r.body.recents[0].title], ['todo', t.id, 'Fresh one']);
  assert.equal((await cb('GET', `${base}/recents`)).body.recents.some((x) => Number(x.id) === t.id), false);
});
