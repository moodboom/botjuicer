// GET todo/states: the left bar's tasks by state (lib/taskList.js): the six states, a parent in progress through
// a dated child at any depth, only top-level tasks, folder + path, the closed counts and ?closed=1, member scoping, and speed with 2,000 children.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
let app, ca, cb, ua;
before(async () => { app = await makeApp(); ua = await addUser(); const b = await addUser(); ca = client(app, await sessionFor(ua)); cb = client(app, await sessionFor(b)); });
after(() => app.close());
const base = '/api/bp/v1';
const { memberToday } = await import('../../server/lib/calendar.js');
const { upsertEntry } = await import('../../server/lib/registry.js');
const shift = (s, n) => { const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10) + n)); return d.toISOString().slice(0, 10); };
const mk = async (c, title, extra = {}) => (await c('POST', `${base}/todo`, { status: 'publish', title, ...extra })).body;
const dated = async (c, title, date, extra = {}) => { const t = await mk(c, title, extra); await c('POST', `${base}/todo/${t.id}/task`, { date }); return t; };
const get = async (c, q = '') => (await c('GET', `${base}/todo/states${q}`)).body;
const titles = (g) => g.map((r) => r.title);
const fin = (id) => db.run("INSERT OR REPLACE INTO post_kv (post_id, key, value) VALUES (:id, '_todo_done', '1')", { id });
const arch = (id, t = 0) => db.run("UPDATE posts SET status = 'bp_archived', updated_at = updated_at + :t WHERE id = :id", { id, t });

test('the six states, their groups and their order', async () => {
	const today = memberToday(ua.id), tomorrow = shift(today, 1), yest = shift(today, -1);
	const n1 = await mk(ca, 'new one'), n2 = await mk(ca, 'new two');
	const p2 = await dated(ca, 'plan later', shift(today, 5)), p1 = await dated(ca, 'plan soon', tomorrow);
	const i1 = await dated(ca, 'today task', today);
	const i2 = await dated(ca, 'carried', shift(today, -3)); await ca('POST', `${base}/todo/${i2.id}/carry`, { carry: true });
	const b1 = await dated(ca, 'old backlog', shift(today, -9)), b2 = await dated(ca, 'yesterday backlog', yest);
	const d1 = await mk(ca, 'finished'); fin(d1.id);
	const a1 = await mk(ca, 'shelved'); arch(a1.id);
	const g = await get(ca);
	assert.equal(g.ok, true);
	assert.deepEqual(Object.keys(g.groups), ['in_progress', 'planned', 'new', 'backlog']);
	assert.deepEqual(titles(g.groups.in_progress), ['carried', 'today task']); // oldest day first
	assert.deepEqual(titles(g.groups.planned), ['plan soon', 'plan later']); // soonest first
	assert.deepEqual(titles(g.groups.new), ['new one', 'new two']); // menu_order, then id
	assert.deepEqual(titles(g.groups.backlog), ['old backlog', 'yesterday backlog']);
	assert.deepEqual(g.closed, { done: 1, archived: 1 });
	const row = g.groups.planned[0];
	assert.deepEqual(row, { id: p1.id, title: 'plan soon', state: 'planned', date: tomorrow, folder: false, path: '' });
	assert.equal(g.groups.new[0].date, null);
	const c = await get(ca, '?closed=1');
	assert.deepEqual(titles(c.groups.done), ['finished']); assert.deepEqual(titles(c.groups.archived), ['shelved']);
	assert.equal(c.groups.done[0].state, 'done'); assert.equal(c.groups.archived[0].state, 'archived');
	assert.deepEqual(c.closed, { done: 1, archived: 1 });
	assert.ok(!('done' in (await get(ca)).groups));
	for (const t of [n1, n2, p1, p2, i1, i2, b1, b2, d1, a1]) db.run('DELETE FROM posts WHERE id = :id', { id: t.id });
});

test('a parent is in progress through a dated child or grandchild; a done or archived parent is not pulled in; only top-level tasks list', async () => {
	const today = memberToday(ua.id);
	const parent = await mk(ca, 'parent'), mid = await mk(ca, 'mid', { parent: parent.id }), leaf = await dated(ca, 'leaf', today, { parent: mid.id });
	assert.equal(db.get('SELECT parent_id FROM posts WHERE id = :id', { id: leaf.id }).parent_id, mid.id);
	const donep = await mk(ca, 'done parent'), archp = await mk(ca, 'archived parent'), planp = await dated(ca, 'planned parent', shift(today, 3));
	const k1 = await dated(ca, 'kid1', today, { parent: donep.id }), k2 = await dated(ca, 'kid2', today, { parent: archp.id }), k3 = await dated(ca, 'kid3', today, { parent: planp.id });
	fin(donep.id); arch(archp.id);
	const g = await get(ca, '?closed=1');
	const all = [...Object.values(g.groups)].flat().map((r) => r.title);
	assert.ok(g.groups.in_progress.some((r) => r.id === parent.id && r.state === 'in_progress' && r.date === null), 'parent in progress via grandchild');
	assert.ok(!all.includes('mid') && !all.includes('leaf') && !all.includes('kid1') && !all.includes('kid2') && !all.includes('kid3'), 'children never list');
	assert.ok(g.groups.done.some((r) => r.id === donep.id) && g.groups.archived.some((r) => r.id === archp.id));
	assert.ok(!g.groups.in_progress.some((r) => r.id === donep.id || r.id === archp.id));
	assert.equal(g.groups.in_progress.find((r) => r.id === planp.id)?.state, 'in_progress'); // a planned parent with a child due today
	// a child that is done no longer pulls the parent in; a trashed one neither
	fin(leaf.id);
	assert.ok(!(await get(ca)).groups.in_progress.some((r) => r.id === parent.id));
	assert.ok((await get(ca)).groups.new.some((r) => r.id === parent.id));
	for (const t of [k1, k2, k3, donep, archp, planp, leaf, mid, parent]) db.run('DELETE FROM posts WHERE id = :id', { id: t.id });
});

test('a project task carries folder and path; another member sees none of it', async () => {
	upsertEntry(ua.id, 'states-app', { display_name: 'States App' }); // top level (a nested path goes under the directory tasks of its path: tree-drift.test.js)
	const g = await get(ca);
	const row = Object.values(g.groups).flat().find((r) => r.title === 'States App');
	assert.ok(row, JSON.stringify(g)); assert.equal(row.folder, true); assert.equal(row.path, 'states-app'); assert.equal(row.state, 'new');
	const gb = await get(cb);
	assert.ok(!JSON.stringify(gb).includes('States App'));
	await mk(ca, 'only a');
	assert.ok(!JSON.stringify(await get(cb, '?closed=1')).includes('only a'));
	assert.equal((await ca('GET', `${base}/todo/states`)).status, 200);
});

test('closed lists are capped at 100, newest change first; the counts are the full numbers', async () => {
	const ids = [];
	for (let i = 0; i < 105; i++) { const t = await mk(cb, `closed ${i}`); ids.push(t.id); fin(t.id); db.run('UPDATE posts SET updated_at = updated_at + :n WHERE id = :id', { id: t.id, n: i }); }
	const g = await get(cb, '?closed=1');
	assert.equal(g.groups.done.length, 100); assert.equal(g.closed.done, 105);
	assert.equal(g.groups.done[0].id, ids[104]);
	for (const id of ids) db.run('DELETE FROM posts WHERE id = :id', { id });
});

test('a project with 2,000 child tasks answers fast', async () => {
	const today = memberToday(ua.id);
	const root = await mk(ca, 'big project');
	db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
		INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at) SELECT :uid, 'todo', :p, 'step ' || i, '', 'publish', i, 1, 1 FROM n`, { uid: ua.id, p: root.id });
	const kid = db.get("SELECT id FROM posts WHERE parent_id = :p AND title = 'step 1999'", { p: root.id }).id;
	const t0 = performance.now();
	let g = await get(ca);
	const slow = performance.now() - t0;
	assert.ok(slow < 800, `answered in ${Math.round(slow)} ms`);
	assert.ok(!g.groups.in_progress.some((r) => r.id === root.id));
	await ca('POST', `${base}/todo/${kid}/task`, { date: today });
	const t1 = performance.now();
	g = await get(ca);
	const t2 = performance.now() - t1;
	assert.ok(t2 < 800, `answered in ${Math.round(t2)} ms`);
	assert.ok(g.groups.in_progress.some((r) => r.id === root.id), 'one dated child of 2,000 puts the project in progress');
	assert.ok(!JSON.stringify(g).includes('step 1999'));
});
