// Who added a step and when (by / added), and moving a step (lib/taskTree.js moveStep) on the three route families:
// projects/steps/<id>/move, todo/<id>/steps/<sid>/move, the workspace bearer route, and the chat tool project_step_add.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const R = await import('../../server/lib/registry.js');
const P = await import('../../server/lib/posts.js');
const T = await import('../../server/lib/taskTree.js');
const D = await import('../../server/lib/db.js');
const { calendarCredential } = await import('../../server/lib/chatd.js');
const { projectStepAdd } = await import('../../server/chat/tools.js');
let app, ca, cb, a, b, root, rootObj;
before(async () => {
  app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b));
  root = R.upsertEntry(a.id, 'grp/app', {}).id; R.upsertEntry(a.id, 'other', {}); R.upsertEntry(b.id, 'grp/app', {});
  rootObj = T.rootFor(a.id, 'grp/app');
});
after(async () => { await app.close(); });
const base = '/api/bp/v1/projects/steps';
const add = async (title, f = {}) => (await ca('POST', base, { project: 'grp/app', title, ...f })).body.step;
const order = async (under) => { const l = (await ca('GET', `${base}?project=grp/app`)).body.steps; return (under ? l.find((s) => s.id === under).children : l).map((s) => s.title).join(','); };

test('by and added: a step added in the page is "you", one a session adds (bearer route, chat tool) is "session"; the body cannot claim it; a stored day wins', async () => {
  const mine = await add('by hand', { by: 'session' });
  assert.equal(mine.by, 'you'); assert.match(mine.added, /^\d{4}-\d{2}-\d{2}$/);
  const bearer = await app.inject({ method: 'POST', url: `/api/bp/v1/calendar/${a.id}/steps`, headers: { authorization: `Bearer ${calendarCredential(a.id)}` }, payload: { cwd: 'grp/app', title: 'from a session' } });
  assert.equal(bearer.statusCode, 201);
  const viaCli = bearer.json().step;
  assert.equal(viaCli.by, 'session');
  const msg = await projectStepAdd(a.id, 'grp/app', 'from chat');
  const chatId = Number(/step (\d+)/.exec(msg)[1]);
  const list = (await ca('GET', `${base}?project=grp/app`)).body.steps;
  assert.deepEqual(list.filter((s) => [mine.id, viaCli.id, chatId].includes(s.id)).map((s) => [s.title, s.by]).sort(), [['by hand', 'you'], ['from a session', 'session'], ['from chat', 'session']]);
  P.setMeta(mine.id, '_step_added', '2026-12-01');
  assert.equal((await ca('GET', `${base}/${mine.id}?project=grp/app`)).body.step.added, '2026-12-01');
  D.run('UPDATE posts SET created_at = :t WHERE id = :id', { t: Date.UTC(2026, 10, 5, 12) / 1000, id: viaCli.id });
  assert.equal(T.showStep(a.id, rootObj, viaCli.id).added, '2026-11-05');
});

test('moveStep: before a sibling, to the end, under another step (and back out), the siblings renumbered', async () => {
  const s = [];
  for (const t of ['m1', 'm2', 'm3', 'm4']) s.push(await add(t));
  const mv = (id, body) => ca('POST', `${base}/${id}/move`, { project: 'grp/app', ...body });
  const strip = async () => (await order()).split(',').filter((t) => /^m\d/.test(t)).join(',');
  assert.equal((await mv(s[3].id, { before: s[0].id })).status, 200);
  assert.equal(await strip(), 'm4,m1,m2,m3');
  assert.equal((await mv(s[3].id, { before: null })).status, 200);
  assert.equal(await strip(), 'm1,m2,m3,m4');
  assert.equal((await mv(s[0].id, { before: s[3].id })).body.step.title, 'm1');
  assert.equal(await strip(), 'm2,m3,m1,m4');
  const r = await mv(s[3].id, { parent: s[1].id, before: null });
  assert.equal(r.body.step.parent, s[1].id);
  assert.equal(await order(s[1].id), 'm4');
  assert.equal((await mv(s[0].id, { parent: s[1].id, before: s[3].id })).status, 200);
  assert.equal(await order(s[1].id), 'm1,m4');
  assert.equal((await mv(s[3].id, { parent: 0, before: null })).body.step.parent, 0);
  assert.equal(await order(s[1].id), 'm1');
  const mos = D.all('SELECT menu_order FROM posts WHERE parent_id = :p ORDER BY menu_order', { p: root }).map((x) => x.menu_order);
  assert.deepEqual(mos, [...mos].sort((x, y) => x - y)); assert.equal(new Set(mos).size, mos.length);
  assert.equal((await mv(s[2].id, { before: s[2].id })).status, 200); // before itself: nothing changes
});

test('moveStep refuses: itself or its own descendant as parent, a sibling that is elsewhere, another root, another member, no session', async () => {
  const p = await add('par'), k = await add('kid', { under: p.id }), g = await add('grandkid', { under: k.id }), x = await add('plain');
  const mv = (id, body, c = ca) => c('POST', `${base}/${id}/move`, { project: 'grp/app', ...body });
  assert.equal((await mv(p.id, { parent: p.id })).status, 400);
  assert.equal((await mv(p.id, { parent: g.id })).status, 400);
  assert.equal((await mv(x.id, { before: g.id })).status, 400); // g is not a child of the (unchanged) parent
  assert.equal((await mv(x.id, { parent: k.id, before: p.id })).status, 400);
  const o = (await ca('POST', base, { project: 'other', title: 'elsewhere' })).body.step;
  assert.equal((await mv(x.id, { parent: o.id })).status, 400);
  assert.equal((await mv(o.id, { before: null })).status, 404); // the step itself is not in this project
  assert.equal((await mv(x.id, { before: null }, cb)).status, 404);
  const theirs = P.createPost(b.id, 'todo', { status: 'publish', title: 'theirs', parent: R.upsertEntry(b.id, 'grp/app', {}).id });
  assert.equal((await mv(x.id, { parent: theirs.id })).status, 400);
  for (const bad of ['abc', false, true, -1, 1.5, '1.5', '', [], {}]) {
    for (const k of ['parent', 'before']) {
      const r = await mv(x.id, { [k]: bad });
      assert.equal(r.status, 400, `${k}: ${JSON.stringify(bad)}`); assert.equal(r.body.code, 'bp_task_bad_target');
    }
  }
  assert.equal((await client(app)('POST', `${base}/${x.id}/move`, { project: 'grp/app', before: null })).status, 401);
  assert.equal((await ca('POST', `${base}/${x.id}/move`, { project: 'grp/app', before: null }, { nonce: 'wrong' })).status, 403);
});

test('todo/<id>/steps/<sid>/move and the bearer route move steps too', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'plain task' });
  const url = (sid = '') => `/api/bp/v1/todo/${t.id}/steps${sid ? `/${sid}` : ''}`;
  const one = (await ca('POST', url(), { title: 'one' })).body.step, two = (await ca('POST', url(), { title: 'two' })).body.step, three = (await ca('POST', url(), { title: 'three' })).body.step;
  assert.equal((await ca('POST', url(`${three.id}/move`), { before: one.id })).status, 200);
  assert.deepEqual((await ca('GET', url())).body.steps.map((s) => s.title), ['three', 'one', 'two']);
  assert.equal((await ca('POST', url(`${one.id}/move`), { parent: two.id })).body.step.parent, two.id);
  assert.equal((await ca('POST', url(`${two.id}/move`), { parent: one.id })).status, 400);
  assert.equal((await cb('POST', url(`${two.id}/move`), { before: null })).status, 404);
  const hdr = { authorization: `Bearer ${calendarCredential(a.id)}` };
  const x = (await ca('POST', base, { project: 'grp/app', title: 'bx' })).body.step, y = (await ca('POST', base, { project: 'grp/app', title: 'by' })).body.step;
  const r = await app.inject({ method: 'POST', url: `/api/bp/v1/calendar/${a.id}/steps/${y.id}/move`, headers: hdr, payload: { cwd: 'grp/app', before: x.id } });
  assert.equal(r.statusCode, 200);
  assert.ok((await order()).indexOf('by,bx') >= 0);
  const bad = await app.inject({ method: 'POST', url: `/api/bp/v1/calendar/${a.id}/steps/${y.id}/move`, headers: hdr, payload: { cwd: 'grp/app', parent: y.id } });
  assert.equal(bad.statusCode, 400);
});
