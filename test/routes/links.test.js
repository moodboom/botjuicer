import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
let app, a, b, ca, cb;
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(() => app.close());
const base = '/api/bp/v1';
const mk = async (c, body = {}) => (await c('POST', `${base}/todo`, { status: 'publish', ...body })).body;
const link = (id) => `<a class="bp-wikilink" data-bp-link="${id}" data-bp-type="todo" href="#">x</a>`;

test('links/targets lists the caller\'s todos, journal days and (no GitHub) no projects', async () => {
  const t = await mk(ca, { title: 'Mine' }); await mk(cb, { title: 'Theirs' });
  await ca('POST', `${base}/journal/day/2020-01-01`, { content: 'd' });
  const r = await ca('GET', `${base}/links/targets`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.todos, [{ id: t.id, title: 'Mine', done: 0, archived: 0 }]);
  assert.deepEqual(r.body.journals.map((j) => j.date), ['2020-01-01']);
  assert.deepEqual(r.body.projects, []);
});

test('links/<id>: backlinks, mentions and hierarchy for an owned todo; journals have hierarchy null', async () => {
  const t = await mk(ca, { title: 'Target topic' });
  const s = await mk(ca, { title: 'Src', content: `see ${link(t.id)}` });
  const m = await mk(ca, { title: 'Mentioner', content: 'about the target topic here' });
  const r = await ca('GET', `${base}/links/${t.id}`);
  assert.deepEqual(r.body.target, { id: t.id, type: 'todo', title: 'Target topic' });
  assert.deepEqual(r.body.backlinks.map((x) => x.id), [s.id]);
  assert.deepEqual(r.body.mentions.map((x) => x.id), [m.id]);
  assert.deepEqual(r.body.hierarchy, { parent: null, children: [], descendants: [] });
  const day = await ca('POST', `${base}/journal/day/2020-02-02`, { content: 'x' });
  assert.equal((await ca('GET', `${base}/links/${day.body.id}`)).body.hierarchy, null);
});

test('links/<id>: a stranger\'s id, a chat and an unknown id are all 404 bp_not_linkable', async () => {
  const t = await mk(cb, { title: 'foreign' });
  const chat = await mk(ca, { title: 'c' });
  db.run("UPDATE posts SET type = 'chat' WHERE id = :id", { id: chat.id });
  for (const id of [t.id, chat.id, 99999]) {
    const r = await ca('GET', `${base}/links/${id}`);
    assert.deepEqual([r.status, r.body.code], [404, 'bp_not_linkable'], String(id));
  }
});

test('links/proj?id=N returns project backlinks; a bad id is project 0 with none', async () => {
  const s = await mk(ca, { title: 'P', content: '<a data-bp-proj="5">p</a>' });
  const r = await ca('GET', `${base}/links/proj?id=5`);
  assert.deepEqual(r.body.target, { id: 5, type: 'project' });
  assert.deepEqual(r.body.backlinks.map((x) => x.id), [s.id]);
  assert.deepEqual((await ca('GET', `${base}/links/proj?id=abc`)).body, { target: { id: 0, type: 'project' }, backlinks: [], mentions: [] });
  assert.deepEqual((await cb('GET', `${base}/links/proj?id=5`)).body.backlinks, []);
});

test('graph: only the caller\'s nodes; mentions edges appear only with ?mentions=1', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const t = await mk(c, { title: 'Roadmap' });
  const m = await mk(c, { title: 'M', content: 'the roadmap' });
  const s = await mk(c, { title: 'S', content: link(t.id) });
  await mk(ca, { title: 'Other tenant', content: link(t.id) });
  const g = await c('GET', `${base}/graph`);
  assert.deepEqual(g.body.nodes.map((n) => n.id).sort(), [t.id, m.id, s.id].sort());
  assert.deepEqual(g.body.edges.map((e) => e.kind), ['link']);
  const gm = await c('GET', `${base}/graph?mentions=1`);
  assert.ok(gm.body.edges.some((e) => e.kind === 'mention' && e.s === 'p' + m.id));
  assert.ok(!(await c('GET', `${base}/graph?mentions=0`)).body.edges.some((e) => e.kind === 'mention'));
});
