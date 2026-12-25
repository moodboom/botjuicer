import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
let app, a, b, ca, cb;
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(() => app.close());
const base = '/api/bp/v1';
const local = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

test('GET today creates today\'s day once: date, slug with the uid, empty content', async () => {
  const r = await ca('GET', `${base}/today`);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.date, r.body.slug, r.body.content], [local(), `journal-${local()}-u${a.id}`, '']);
  assert.equal((await ca('GET', `${base}/today`)).body.id, r.body.id);
});

test('each user has their own today', async () => {
  assert.notEqual((await ca('GET', `${base}/today`)).body.id, (await cb('GET', `${base}/today`)).body.id);
});

test('GET of an absent day is id 0 and creates nothing', async () => {
  const r = await ca('GET', `${base}/journal/day/2020-01-02`);
  assert.deepEqual(r.body, { id: 0, date: '2020-01-02', content: '', content_rev: 'd41d8cd98f00b204e9800998ecf8427e' });
  assert.deepEqual((await ca('GET', `${base}/journal/day/2020-01-02`)).body, r.body);
  const list = await ca('GET', `${base}/journal?status=any&search=2020-01-02`);
  assert.deepEqual(list.body, []);
});

test('POST day materializes it on first edit and later GETs return the content; other users never see it', async () => {
  const r = await ca('POST', `${base}/journal/day/2020-02-03`, { content: '<p>hello</p>' });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.date, r.body.content], ['2020-02-03', '<p>hello</p>']);
  assert.ok(r.body.id > 0);
  const g = await ca('GET', `${base}/journal/day/2020-02-03`);
  assert.deepEqual(g.body, { id: r.body.id, date: '2020-02-03', content: '<p>hello</p>', content_rev: r.body.content_rev });
  assert.equal((await cb('GET', `${base}/journal/day/2020-02-03`)).body.id, 0);
  const second = await ca('POST', `${base}/journal/day/2020-02-03`, { content: 'v2' });
  assert.equal(second.body.id, r.body.id);
});

test('POST day with no body saves an empty day without error', async () => {
  const r = await ca('POST', `${base}/journal/day/2020-04-05`, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.content, '');
});

test('an impossible date matching the pattern is 400 bp_bad_date for both verbs; a non-pattern date never routes', async () => {
  for (const m of ['GET', 'POST']) {
    const r = await ca(m, `${base}/journal/day/2026-13-45`, m === 'POST' ? {} : undefined);
    assert.deepEqual([r.status, r.body.code], [400, 'bp_bad_date'], m);
  }
  assert.equal((await ca('GET', `${base}/journal/day/2026-02-30`)).status, 400);
  assert.equal((await ca('GET', `${base}/journal/day/yesterday`)).body.code, 'rest_no_route');
});

test('a trashed day is revived by POST (same id, content replaced)', async () => {
  const d = await ca('POST', `${base}/journal/day/2020-06-07`, { content: 'first' });
  await ca('DELETE', `${base}/journal/${d.body.id}`);
  assert.equal((await ca('GET', `${base}/journal/day/2020-06-07`)).body.id, 0);
  const again = await ca('POST', `${base}/journal/day/2020-06-07`, { content: 'second' });
  assert.deepEqual([again.body.id, again.body.content], [d.body.id, 'second']);
});

// ---- save guard + change revision (cross-tab sync) -------------------------

test('a journal save with a stale base is refused (409 + the current state); the fresh base, or no base, saves', async () => {
  const day = '2031-03-04';
  const seen = await ca('GET', `${base}/journal/day/${day}`); // tab 1 and tab 2 both load the (not yet existing) day
  assert.equal(seen.body.id, 0);
  const first = await ca('POST', `${base}/journal/day/${day}`, { content: 'from the phone', base: seen.body.content_rev });
  assert.equal(first.status, 200);
  const stale = await ca('POST', `${base}/journal/day/${day}`, { content: 'from the stale tab', base: seen.body.content_rev });
  assert.equal(stale.status, 409);
  assert.deepEqual([stale.body.conflict, stale.body.id, stale.body.content, stale.body.content_rev], [true, first.body.id, 'from the phone', first.body.content_rev]);
  // by id (POST journal/<id>): same guard, the WP post carries content_rev
  const byId = await ca('POST', `${base}/journal/${first.body.id}`, { content: 'second', base: first.body.content_rev });
  assert.equal(byId.status, 200);
  assert.notEqual(byId.body.content_rev, first.body.content_rev);
  assert.equal((await ca('POST', `${base}/journal/${first.body.id}`, { content: 'lost?', base: first.body.content_rev })).status, 409);
  assert.equal((await ca('GET', `${base}/journal/day/${day}`)).body.content, 'second');
  assert.equal((await ca('POST', `${base}/journal/${first.body.id}`, { content: 'unguarded' })).status, 200); // no base: older clients
});

test('recents rev moves on the member\'s own todo / journal writes only', async () => {
  const rev = async (c) => (await c('GET', `${base}/recents`)).body.rev;
  const a0 = await rev(ca), b0 = await rev(cb);
  assert.equal(await rev(ca), a0); // reads do not move it
  await ca('POST', `${base}/journal/day/2031-03-05`, { content: 'x' });
  const a1 = await rev(ca);
  assert.notEqual(a1, a0);
  await ca('POST', `${base}/todo`, { title: 'T', status: 'publish' });
  assert.notEqual(await rev(ca), a1);
  assert.equal(await rev(cb), b0);
});
