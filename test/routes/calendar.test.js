// routes/calendar.js + todo/<id>/{task,event,when}: a todo's "when" (task / event), the range read, the one-step creators.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
let app, a, b, ca, cb;
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(() => app.close());
const base = '/api/bp/v1';
const mk = async (c, body = {}) => (await c('POST', `${base}/todo`, { status: 'publish', title: 't', ...body })).body;
const under = async (c, parent, title) => { const t = await mk(c, { title }); db.run('UPDATE posts SET parent_id = :p WHERE id = :id', { p: parent.id, id: t.id }); return t; }; // a todo in the tree
const code = (r) => [r.status, r.body.code];
const when = async (c, id) => (await c('GET', `${base}/todo/${id}/well`)).body.todo.when;
const cal = (c, from, to, q = '') => c('GET', `${base}/calendar?from=${from}&to=${to}${q}`);
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const shift = (s, n) => { const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10) + n)); return d.toISOString().slice(0, 10); };

test('a task with no date has when null; task with no date is today; moving it; the head label', async () => {
  const t = await mk(ca, { title: 'plain' });
  assert.equal(await when(ca, t.id), null);
  const r = await ca('POST', `${base}/todo/${t.id}/task`, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.when.kind, 'task'); assert.equal(r.body.when.date, today());
  const m = await ca('POST', `${base}/todo/${t.id}/task`, { date: '2026-12-18' });
  assert.deepEqual([m.body.when.date, m.body.when.text], ['2026-12-18', 'Fri 18 Dec']);
  assert.equal((await when(ca, t.id)).text, 'Fri 18 Dec');
  assert.equal((await ca('POST', `${base}/todo/${t.id}/task`, { date: '2026-02-30' })).status, 422);
});

test('foreign and unknown todos are 404 on every per-todo route; other members see nothing', async () => {
  const t = await mk(ca);
  for (const [m, p] of [['POST', 'task'], ['POST', 'event'], ['DELETE', 'when']]) {
    assert.equal((await cb(m, `${base}/todo/${t.id}/${p}`, m === 'POST' ? { date: '2026-12-18' } : undefined)).status, 404, p);
    assert.equal((await ca(m, `${base}/todo/999999/${p}`, m === 'POST' ? { date: '2026-12-18' } : undefined)).status, 404, p);
  }
  assert.equal(db.get('SELECT COUNT(*) AS n FROM todo_when WHERE todo = :id', { id: t.id }).n, 0);
});

test('event: timed (end defaults to +1 h), all day, several days; 422 for bad input', async () => {
  const t = await mk(ca);
  const r = await ca('POST', `${base}/todo/${t.id}/event`, { date: '2026-12-18', start: '15:00' });
  assert.deepEqual([r.body.when.start, r.body.when.end, r.body.when.text], ['15:00', '16:00', 'Fri 18 Dec 15:00 - 16:00']);
  const d = await ca('POST', `${base}/todo/${t.id}/event`, { date: '2026-12-18', end_date: '2026-12-20' });
  assert.deepEqual([d.body.when.start, d.body.when.text], [null, 'Fri 18 Dec - Sun 20 Dec']);
  for (const f of [{ date: '2026-12-18', start: '15:00', end: '14:00' }, { date: 'nope' }, { end_date: '2026-12-01', date: '2026-12-18' }, { date: '2026-12-18', start: '25:00' }, { date: '2026-12-18', every: 'hourly' }]) {
    const e = await ca('POST', `${base}/todo/${t.id}/event`, f);
    assert.equal(e.status, 422, JSON.stringify(f)); assert.ok(e.body.message);
  }
  assert.equal((await when(ca, t.id)).text, 'Fri 18 Dec - Sun 20 Dec'); // refusals changed nothing
});

test('task becomes an event (row replaced); an event is refused as a task until removed; delete is idempotent', async () => {
  const t = await mk(ca);
  await ca('POST', `${base}/todo/${t.id}/task`, { date: '2026-12-18' });
  assert.equal((await ca('POST', `${base}/todo/${t.id}/event`, { date: '2026-12-19', start: '09:00', end: '10:30' })).body.when.kind, 'event');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM todo_when WHERE todo = :id', { id: t.id }).n, 1);
  const r = await ca('POST', `${base}/todo/${t.id}/task`, { date: '2026-12-20' });
  assert.deepEqual(code(r), [422, 'bp_is_event']); assert.equal(r.body.message, 'This is an event. Remove it as an event first.');
  assert.equal((await ca('DELETE', `${base}/todo/${t.id}/when`)).status, 200);
  assert.equal(await when(ca, t.id), null);
  assert.equal((await ca('DELETE', `${base}/todo/${t.id}/when`)).status, 200); // again
  assert.equal((await ca('POST', `${base}/todo/${t.id}/task`, { date: '2026-12-20' })).status, 200);
});

test('a repeating event: the rule is kept when absent, cleared by an empty every, label and next', async () => {
  const t = await mk(ca);
  const r = await ca('POST', `${base}/todo/${t.id}/event`, { date: '2026-12-04', start: '15:00', every: 'week', until: '2027-06-30' });
  assert.deepEqual([r.body.when.text, r.body.when.rule], ['every week 15:00 - 16:00 until 30 Jun', 'every week until 30 Jun']);
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(r.body.when.next));
  const k = await ca('POST', `${base}/todo/${t.id}/event`, { date: '2026-12-04', start: '16:00' });
  assert.deepEqual([k.body.when.every, k.body.when.until, k.body.when.start], ['week', '2027-06-30', '16:00']);
  const c = await ca('POST', `${base}/todo/${t.id}/event`, { date: '2026-12-04', start: '16:00', every: '' });
  assert.deepEqual([c.body.when.every, c.body.when.until, c.body.when.next], [null, null, undefined]);
});

test('calendar/task and calendar/event make the todo and its when in one step; title and day are required', async () => {
  const r = await ca('POST', `${base}/calendar/task`, { date: '2026-12-18', title: 'Pay rent' });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.title.raw, r.body.status, r.body.when.kind, r.body.when.date], ['Pay rent', 'publish', 'task', '2026-12-18']);
  const e = await ca('POST', `${base}/calendar/event`, { date: '2026-12-18', title: 'Dentist', start: '09:00' });
  assert.deepEqual([e.status, e.body.when.kind, e.body.when.end, e.body.menu_order > r.body.menu_order], [201, 'event', '10:00', true]);
  const open = (await ca('GET', `${base}/todo?context=edit&status=publish&per_page=100`)).body.map((x) => x.id);
  assert.ok(open.includes(r.body.id) && open.includes(e.body.id));
  const rec = (await ca('GET', `${base}/recents`)).body;
  assert.ok(JSON.stringify(rec).includes('Dentist'));
  assert.equal((await ca('POST', `${base}/calendar/task`, { date: '2026-12-18', title: '  ' })).status, 422);
  assert.equal((await ca('POST', `${base}/calendar/task`, { title: 'x' })).status, 422);
  assert.equal((await ca('POST', `${base}/calendar/event`, { date: '2026-12-18', title: 'x', start: '10:00', end: '09:00' })).status, 422);
});

test('calendar/task honours the todo cap and leaves nothing behind when it fails', async () => {
  const keep = process.env.MAM_TIERS;
  process.env.MAM_TIERS = JSON.stringify({ low: { maxTodos: 1 } });
  try {
    const u = await addUser(); const c = client(app, await sessionFor(u));
    assert.equal((await c('POST', `${base}/calendar/task`, { date: '2026-12-18', title: 'one' })).status, 201);
    const r = await c('POST', `${base}/calendar/task`, { date: '2026-12-18', title: 'two' });
    assert.deepEqual(code(r), [409, 'mam_tier_todos']);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM posts WHERE user_id = :u AND type = :t', { u: u.id, t: 'todo' }).n, 1);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM todo_when WHERE uid = :u', { u: u.id }).n, 1);
  } finally { if (keep === undefined) delete process.env.MAM_TIERS; else process.env.MAM_TIERS = keep; }
});

test('a failing when write rolls the new todo back (no todo left behind)', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  db.run("CREATE TRIGGER cal_fail BEFORE INSERT ON todo_when WHEN NEW.uid = " + u.id + " BEGIN SELECT RAISE(ABORT, 'boom'); END");
  try {
    const r = await c('POST', `${base}/calendar/task`, { date: '2026-12-18', title: 'doomed' });
    assert.ok(r.status >= 500);
  } finally { db.run('DROP TRIGGER cal_fail'); }
  assert.equal(db.get("SELECT COUNT(*) AS n FROM posts WHERE user_id = :u AND type = 'todo'", { u: u.id }).n, 0);
});

test('GET calendar: items by day, events before tasks, repeating events on each day with the same id, ranges and refusals', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const t1 = (await c('POST', `${base}/calendar/task`, { date: '2030-03-05', title: 'task A' })).body;
  const e1 = (await c('POST', `${base}/calendar/event`, { date: '2030-03-05', title: 'timed', start: '15:00', end: '16:00' })).body;
  const e0 = (await c('POST', `${base}/calendar/event`, { date: '2030-03-05', title: 'allday' })).body;
  const span = (await c('POST', `${base}/calendar/event`, { date: '2030-03-04', end_date: '2030-03-06', title: 'span' })).body;
  const rep = (await c('POST', `${base}/calendar/event`, { date: '2030-03-04', title: 'weekly', start: '09:00', every: 'week' })).body;
  const r = await cal(c, '2030-03-01', '2030-03-31');
  assert.equal(r.status, 200);
  const d5 = r.body.days['2030-03-05'].items;
  assert.deepEqual(d5.map((i) => i.title), ['allday', 'span', 'timed', 'task A']);
  assert.deepEqual([d5[2].start, d5[2].end, d5[3].kind, d5[3].done], ['15:00', '16:00', 'task', 0]);
  assert.deepEqual(Object.keys(r.body.days).filter((d) => r.body.days[d].items.some((i) => i.id === rep.id)), ['2030-03-04', '2030-03-11', '2030-03-18', '2030-03-25']);
  assert.equal(r.body.days['2030-03-11'].items[0].repeat, true);
  assert.deepEqual(['2030-03-04', '2030-03-05', '2030-03-06'].map((d) => r.body.days[d].items.some((i) => i.id === span.id)), [true, true, true]);
  assert.equal(r.body.days['2030-03-07'], undefined); // only days that have something
  const edge = await cal(c, '2030-03-06', '2030-03-06'); // the span began before the range
  assert.deepEqual(edge.body.days['2030-03-06'].items.map((i) => i.id), [span.id]);
  assert.equal(typeof r.body.unfinished, 'number');
  // refusals
  assert.equal((await cal(c, '2030-03-01', '2030-02-01')).status, 422);
  assert.equal((await cal(c, '2030-01-01', '2031-03-01')).status, 422);
  assert.equal((await cal(c, '2030-01-01', '2031-02-05')).status, 422); // 400 days is the limit: 401 refused
  assert.equal((await cal(c, '2030-01-01', '2031-02-04')).status, 200);
  assert.equal((await cal(c, 'x', '2030-01-01')).status, 422);
  assert.equal((await cal(c, '2030-01-01', '2030-01-02', '&project=foo')).status, 404); // an unknown project
  assert.equal((await cb('GET', `${base}/calendar?from=2030-03-01&to=2030-03-31`)).body.days['2030-03-05'], undefined);
  assert.equal(t1.when.date, '2030-03-05'); assert.ok(e1.id && e0.id);
});

test('GET calendar: a closed (archived) task stays as done, a trashed todo is gone, an event is never done; written marks a day with a journal', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const closed = (await c('POST', `${base}/calendar/task`, { date: '2030-04-02', title: 'closed' })).body;
  const doneMeta = (await c('POST', `${base}/calendar/task`, { date: '2030-04-02', title: 'doneMeta' })).body;
  const trashed = (await c('POST', `${base}/calendar/task`, { date: '2030-04-02', title: 'trashed' })).body;
  const ev = (await c('POST', `${base}/calendar/event`, { date: '2030-04-02', title: 'closedEvent' })).body;
  await c('POST', `${base}/todo/${closed.id}`, { status: 'bp_archived' });
  await c('POST', `${base}/todo/${ev.id}`, { status: 'bp_archived' });
  db.run("INSERT INTO post_kv (post_id, key, value) VALUES (:id, '_todo_done', '1')", { id: doneMeta.id });
  await c('DELETE', `${base}/todo/${trashed.id}`);
  await c('POST', `${base}/journal/day/2030-04-02`, { content: '<p>x</p>' });
  const r = await cal(c, '2030-04-01', '2030-04-03');
  const day = r.body.days['2030-04-02'];
  assert.equal(day.written, true);
  const by = Object.fromEntries(day.items.map((i) => [i.title, i]));
  assert.deepEqual([by.closed.done, by.doneMeta.done, by.closedEvent.done, by.trashed], [1, 1, 0, undefined]);
  assert.equal(r.body.days['2030-04-01'], undefined);
});

test('unfinished counts only undone past tasks (not events, not future, not done, not trashed)', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const y = shift(today(), -3);
  const mkTask = async (title, date) => (await c('POST', `${base}/calendar/task`, { date, title })).body;
  const n0 = (await cal(c, y, y)).body.unfinished;
  assert.equal(n0, 0);
  const open = await mkTask('open', y); const done = await mkTask('done', y); const trash = await mkTask('trash', y); await mkTask('future', shift(today(), 3)); await mkTask('today', today());
  await c('POST', `${base}/calendar/event`, { date: y, title: 'past event' });
  await c('POST', `${base}/todo/${done.id}/close`, {});
  await c('DELETE', `${base}/todo/${trash.id}`);
  assert.equal((await cal(c, y, y)).body.unfinished, 1);
  await c('POST', `${base}/todo/${open.id}/task`, { date: today() });
  assert.equal((await cal(c, y, y)).body.unfinished, 0);
});

test('todo= narrows to a todo and its descendants; a foreign or unknown todo is 404', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  const parent = (await c('POST', `${base}/calendar/task`, { date: '2030-05-01', title: 'parent' })).body;
  const kid = (await c('POST', `${base}/calendar/task`, { date: '2030-05-01', title: 'kid' })).body;
  await c('POST', `${base}/calendar/task`, { date: '2030-05-01', title: 'other' });
  await c('POST', `${base}/todo/${kid.id}`, { parent: parent.id });
  const r = await cal(c, '2030-05-01', '2030-05-01', `&todo=${parent.id}`);
  assert.deepEqual(r.body.days['2030-05-01'].items.map((i) => i.title).sort(), ['kid', 'parent']);
  assert.equal((await cal(c, '2030-05-01', '2030-05-01', `&todo=${kid.id}`)).body.days['2030-05-01'].items.length, 1);
  assert.equal((await cb('GET', `${base}/calendar?from=2030-05-01&to=2030-05-01&todo=${parent.id}`)).status, 404);
  assert.equal((await cal(c, '2030-05-01', '2030-05-01', '&todo=99999999')).status, 404);
});

test('a deleted todo takes its when with it', async () => {
  const t = await mk(ca); await ca('POST', `${base}/todo/${t.id}/task`, {});
  await ca('DELETE', `${base}/todo/${t.id}?force=true`);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM todo_when WHERE todo = :id', { id: t.id }).n, 0);
});

/* ---- phase 1b, server half: written days, project / todo narrowing, projects + under, jobs, counts ---- */
const C = await import('../../server/lib/calendar.js');
const W = await import('../../server/lib/wikilinks.js');
const Sched = await import('../../server/lib/schedule.js');
const { upsertEntry, listRegistry } = await import('../../server/lib/registry.js');
const projLink = (id) => `<p><a class="bp-wikilink" data-bp-proj="${id}" href="#">p</a></p>`;
const todoLink = (id) => `<a class="bp-wikilink" data-bp-link="${id}" data-bp-type="todo" href="#">t</a>`;
const fresh = async () => { const u = await addUser(); return { u, c: client(app, await sessionFor(u)) }; };
const projId = (uid, path) => { upsertEntry(uid, path, {}); return -listRegistry(uid).find((r) => r.full_path === path).id; };
const ins = (uid, o) => db.run(`INSERT INTO jobs (uid, project, todo, kind, name, cron, tz, command, prompt, enabled, next_at, created_at, updated_at)
  VALUES (:uid, :project, :todo, :kind, :name, :cron, :tz, :command, :prompt, :enabled, 0, 1, 1)`,
{ project: '', todo: null, kind: 'command', command: 'x', prompt: '', tz: 'UTC', enabled: 1, name: 'j', cron: '0 9 * * *', ...o, uid }).id;
const T = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +(s.slice(11, 13) || 0), +(s.slice(14, 16) || 0)); // UTC ms of 'YYYY-MM-DD[ HH:MM]'

test('GET calendar: a day with only a journal text is listed (written), only non-trashed days of the member inside the range', async () => {
  const { c } = await fresh(); const { c: other } = await fresh();
  await c('POST', `${base}/journal/day/2031-05-02`, { content: '<p>x</p>' });
  await c('POST', `${base}/journal/day/2031-05-09`, { content: '<p>outside</p>' });
  await other('POST', `${base}/journal/day/2031-05-03`, { content: '<p>theirs</p>' });
  const r = (await cal(c, '2031-05-01', '2031-05-05')).body;
  assert.deepEqual(r.days, { '2031-05-02': { items: [], written: true, projects: [], todos: [] } });
  assert.equal((await cal(other, '2031-05-01', '2031-05-05')).body.days['2031-05-02'], undefined);
});

test('GET calendar: items carry projects (paths) and under (ancestors, nearest first); project= and todo= narrow items and written days; a foreign project is 404', async () => {
  const { u, c } = await fresh(); const { u: v, c: cv } = await fresh();
  const pid = projId(u.id, 'work/app'), qid = projId(u.id, 'work/other'); projId(v.id, 'theirs/x');
  const root = await mk(c, { title: 'root' });
  const mid = await under(c, root, 'mid');
  const leaf = await under(c, mid, 'leaf');
  const loose = await mk(c, { title: 'loose' });
  for (const t of [root, mid, leaf, loose]) await c('POST', `${base}/todo/${t.id}/task`, { date: '2031-06-10' });
  W.reindexLinks(leaf.id, projLink(pid) + projLink(qid)); // a registry project is linked by MINUS its row id
  W.reindexLinks(loose.id, projLink(qid));
  await c('POST', `${base}/journal/day/2031-06-11`, { content: '<p>a</p>' });
  await c('POST', `${base}/journal/day/2031-06-12`, { content: '<p>b</p>' });
  const d11 = db.get("SELECT id FROM posts WHERE user_id = :u AND type = 'journal' AND title = '2031-06-11'", { u: u.id }).id;
  const d12 = db.get("SELECT id FROM posts WHERE user_id = :u AND type = 'journal' AND title = '2031-06-12'", { u: u.id }).id;
  W.reindexLinks(d11, projLink(pid) + todoLink(mid.id)); W.reindexLinks(d12, todoLink(loose.id) + todoLink(d11));
  const all = (await cal(c, '2031-06-01', '2031-06-30')).body.days;
  const by = Object.fromEntries(all['2031-06-10'].items.map((i) => [i.title, i]));
  assert.deepEqual([by.leaf.projects, by.leaf.under, by.mid.under, by.root.under, by.loose.projects, by.root.projects], [['work/app', 'work/other'], [mid.id, root.id], [root.id], [], ['work/other'], []]);
  assert.deepEqual(all['2031-06-11'], { items: [], written: true, projects: ['work/app'], todos: [mid.id] }); // a link to a journal day is not a todo
  assert.deepEqual(all['2031-06-12'].todos, [loose.id]);
  const names = (r, d) => (r.body.days[d]?.items || []).map((i) => i.title).sort();
  let r = await cal(c, '2031-06-01', '2031-06-30', '&project=work/app');
  assert.deepEqual([names(r, '2031-06-10'), Object.keys(r.body.days)], [['leaf'], ['2031-06-10', '2031-06-11']]);
  r = await cal(c, '2031-06-01', '2031-06-30', '&project=work/other');
  assert.deepEqual([names(r, '2031-06-10'), Object.keys(r.body.days)], [['leaf', 'loose'], ['2031-06-10']]);
  r = await cal(c, '2031-06-01', '2031-06-30', `&todo=${mid.id}`); // the todo and the ones under it; days that link to something in that subtree
  assert.deepEqual([names(r, '2031-06-10'), Object.keys(r.body.days)], [['leaf', 'mid'], ['2031-06-10', '2031-06-11']]);
  r = await cal(c, '2031-06-01', '2031-06-30', `&todo=${loose.id}&project=work/other`);
  assert.deepEqual([names(r, '2031-06-10'), Object.keys(r.body.days)], [['loose'], ['2031-06-10']]);
  assert.equal((await cal(c, '2031-06-01', '2031-06-30', '&project=theirs/x')).status, 404);
  assert.equal((await cal(cv, '2031-06-01', '2031-06-30', '&project=work/app')).status, 404);
  assert.equal((await cal(c, '2031-06-01', '2031-06-30', '&project=nope')).status, 404);
  assert.equal((await cal(cv, '2031-06-01', '2031-06-30', `&todo=${mid.id}`)).status, 404);
});

test('reindexLinks keeps a registry project link (negative id) so the calendar and the graph can name it', () => {
  const t = db.run("INSERT INTO posts (user_id, type, status, title, content, created_at, updated_at) VALUES (1, 'todo', 'publish', 'x', '', 1, 1)").id;
  W.reindexLinks(t, projLink(-7) + projLink(-7) + projLink(0) + projLink(3));
  assert.deepEqual(db.all("SELECT target FROM links WHERE src_post_id = :t AND kind = 'proj' ORDER BY target", { t }).map((r) => r.target), ['-7', '3']);
});

test('GET calendar jobs: coming runs are bucketed into the MEMBER\'s day and time (job zone on either side of midnight), one entry per job per day', async () => {
  const { u } = await fresh();
  db.setUserKv(u.id, 'tz', 'Pacific/Auckland'); // +13 in January
  const la = ins(u.id, { project: 'work/app', name: 'la', cron: '0 8 * * *', tz: 'America/Los_Angeles' }); // 16:00 UTC = 05:00 the NEXT day in Auckland
  const now = T('2031-01-01');
  let r = C.range(u.id, '2031-01-10', '2031-01-12', { now });
  assert.deepEqual(Object.fromEntries(Object.entries(r.days).map(([d, v]) => [d, v.jobs])), {
    '2031-01-10': [{ id: la, name: 'la', at: '05:00', n: 1, status: null }], '2031-01-11': [{ id: la, name: 'la', at: '05:00', n: 1, status: null }], '2031-01-12': [{ id: la, name: 'la', at: '05:00', n: 1, status: null }],
  });
  db.setUserKv(u.id, 'tz', 'America/Los_Angeles');
  const nz = ins(u.id, { project: 'work/app', name: 'nz', cron: '0 1,2 * * *', tz: 'Pacific/Auckland' }); // 01:00 and 02:00 NZ = 04:00 and 05:00 the PREVIOUS day in LA
  r = C.range(u.id, '2031-01-10', '2031-01-10', { now });
  assert.deepEqual(r.days['2031-01-10'].jobs.map((j) => [j.name, j.at, j.n]), [['nz', '04:00', 2], ['la', '08:00', 1]]);
  assert.equal(r.jobs.length, 2); assert.equal(r.jobs[0].words !== undefined, true); // the top-level list is GET schedule's jobs
  assert.deepEqual(r.jobs, Sched.listJobs(u.id));
  assert.equal(r.jobs_truncated, undefined);
  assert.ok(nz);
});

test('GET calendar jobs: n and many cap at 48 a day, the walk is capped per request (jobs_truncated), a paused job is in no coming day', async () => {
  const { u } = await fresh();
  const busy = ins(u.id, { project: 'work/app', name: 'busy', cron: '* * * * *' });
  const paused = ins(u.id, { project: 'work/app', name: 'paused', cron: '0 9 * * *', enabled: 0 });
  const now = T('2031-02-01');
  let r = C.range(u.id, '2031-02-10', '2031-02-10', { now });
  assert.deepEqual(r.days['2031-02-10'].jobs, [{ id: busy, name: 'busy', at: '00:00', n: 48, status: null, many: true }]);
  assert.equal(r.jobs_truncated, undefined);
  assert.deepEqual(r.jobs.map((j) => [j.name, j.enabled]), [['busy', true], ['paused', false]]); // paused: only in the list
  r = C.range(u.id, '2031-01-01', '2032-02-04', { now }); // 400 days of a per-minute job: more than 5000 next() calls
  assert.equal(r.jobs_truncated, true);
  assert.ok(Object.keys(r.days).length > 50 && Object.keys(r.days).length < 400);
  assert.ok(Object.values(r.days).every((d) => d.jobs.every((j) => j.id !== paused)));
});

test('GET calendar jobs: past runs come from job_runs (failed wins the day, else the last status), today merges past and coming, a paused job keeps its history', async () => {
  const { u } = await fresh();
  const a = ins(u.id, { project: 'work/app', name: 'a', cron: '0 */6 * * *' }); // 00, 06, 12, 18 UTC
  const p = ins(u.id, { project: 'work/app', name: 'p', cron: '0 9 * * *', enabled: 0 });
  const run = (job, at, status) => db.run("INSERT INTO job_runs (job_id, uid, at, status, ms, note) VALUES (:job, :uid, :at, :status, 5, '')", { job, uid: u.id, at: T(at) / 1000, status });
  run(a, '2031-03-03 09:00', 'ok'); run(a, '2031-03-03 15:00', 'fail'); run(a, '2031-03-03 21:00', 'ok'); // a failure earlier in the day
  run(a, '2031-03-04 03:00', 'ok'); run(a, '2031-03-04 04:00', 'skipped'); // the last one rules
  run(p, '2031-03-04 09:00', 'timeout');
  run(a, '2031-03-05 00:00', 'ok'); run(a, '2031-03-05 06:00', 'error'); // today, up to now (07:30)
  const now = T('2031-03-05 07:30');
  const r = C.range(u.id, '2031-03-03', '2031-03-06', { now });
  const j = (d) => r.days[d].jobs.map((x) => [x.name, x.at, x.n, x.status]);
  assert.deepEqual(j('2031-03-03'), [['a', '09:00', 3, 'failed']]);
  assert.deepEqual(j('2031-03-04'), [['a', '03:00', 2, 'skipped'], ['p', '09:00', 1, 'failed']]); // p is paused: its past run still shows, nothing coming
  assert.deepEqual(j('2031-03-05'), [['a', '00:00', 4, 'failed']]); // 2 ran + 12:00 and 18:00 to come
  assert.deepEqual(j('2031-03-06'), [['a', '00:00', 4, null]]);
  assert.equal(Object.keys(r.days).length, 4);
});

test('GET calendar jobs: project= and todo= narrow jobs, top-level jobs and run history; no jobs keys without the schedule tool; a removed job takes its runs', async () => {
  const { u, c } = await fresh();
  upsertEntry(u.id, 'work/app', {}); upsertEntry(u.id, 'work/other', {});
  const todo = await mk(c, { title: 'asks' }); const child = await under(c, todo, 'child'); const stray = await mk(c, { title: 'stray' });
  const ja = ins(u.id, { project: 'work/app', name: 'ja' }), jo = ins(u.id, { project: 'work/other', name: 'jo' });
  ins(u.id, { todo: child.id, name: 'jt', kind: 'prompt', command: '', prompt: 'hi' }); ins(u.id, { todo: stray.id, name: 'js', kind: 'prompt', command: '', prompt: 'hi' });
  db.run("INSERT INTO job_runs (job_id, uid, at, status, ms, note) VALUES (:j, :u, :at, 'ok', 1, '')", { j: jo, u: u.id, at: T('2031-04-01 09:00') / 1000 });
  const names = (r) => r.body.jobs.map((x) => x.name).sort();
  let r = await cal(c, '2031-04-01', '2031-04-02');
  assert.deepEqual(names(r), ['ja', 'jo', 'js', 'jt']);
  assert.equal(r.body.days['2031-04-01'].jobs.length, 4);
  r = await cal(c, '2031-04-01', '2031-04-02', '&project=work/other');
  assert.deepEqual([names(r), r.body.days['2031-04-01'].jobs.map((x) => x.name)], [['jo'], ['jo']]);
  r = await cal(c, '2031-04-01', '2031-04-02', `&todo=${todo.id}`);
  assert.deepEqual([names(r), r.body.days['2031-04-01'].jobs.map((x) => x.name)], [['jt'], ['jt']]);
  assert.equal((await cal(c, '2031-04-01', '2031-04-02', '&project=work/app')).body.jobs[0].id, ja);
  assert.deepEqual(Object.keys((await c('GET', `${base}/schedule`)).body).sort(), ['count', 'jobs', 'limits', 'tool']); // GET schedule keeps its shape
  Sched.removeJob(u.id, jo);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM job_runs WHERE job_id = :j', { j: jo }).n, 0);
  process.env.MAM_TOOLS_DISABLED = 'schedule';
  try {
    r = await cal(c, '2031-04-01', '2031-04-02');
    assert.equal('jobs' in r.body, false); assert.equal('jobs_truncated' in r.body, false);
    assert.equal(Object.keys(r.body.days).length, 0);
  } finally { delete process.env.MAM_TOOLS_DISABLED; }
});

test('GET calendar/counts: tasks not done, events from today on, enabled jobs; per project and per todo; nothing rolls up; other members do not leak', async () => {
  const { u, c } = await fresh(); const { c: other } = await fresh();
  const pid = projId(u.id, 'work/app'); upsertEntry(u.id, 'work/empty', {});
  assert.deepEqual((await c('GET', `${base}/calendar/counts`)).body, { '': 0, ev: {} });
  assert.equal((await other('GET', `${base}/calendar/counts`)).status, 200);
  const day = (n) => shift(today(), n);
  const parent = await mk(c, { title: 'parent' }); const kid = await under(c, parent, 'kid');
  const open = await mk(c, { title: 'open' }), done = await mk(c, { title: 'done' }), pastTask = await mk(c, { title: 'pastTask' }), trashed = await mk(c, { title: 'trashed' });
  for (const [t, d] of [[kid, day(2)], [open, day(1)], [done, day(1)], [pastTask, day(-3)], [trashed, day(1)]]) await c('POST', `${base}/todo/${t.id}/task`, { date: d });
  await c('POST', `${base}/todo/${done.id}/close`, {}); await c('DELETE', `${base}/todo/${trashed.id}`);
  const ev = async (title, body) => (await c('POST', `${base}/calendar/event`, { title, ...body })).body;
  const evPast = await ev('past', { date: day(-5) }), evToday = await ev('today', { date: day(0) }), evSpan = await ev('span', { date: day(-2), end_date: day(1) });
  const evRep = await ev('rep', { date: day(-30), every: 'week' }), evRepEnded = await ev('repEnded', { date: day(-30), every: 'week', until: day(-10) }), evRepUntil = await ev('repUntil', { date: day(-30), every: 'week', until: day(0) });
  W.reindexLinks(open.id, projLink(pid)); W.reindexLinks(evToday.id, projLink(pid)); W.reindexLinks(evPast.id, projLink(pid));
  ins(u.id, { project: 'work/app', name: 'j1' }); ins(u.id, { project: 'work/app', name: 'off', enabled: 0 });
  ins(u.id, { todo: kid.id, name: 'jk', kind: 'prompt', command: '', prompt: 'x' }); ins(u.id, { project: 'work/other', name: 'jother' });
  const { ev: evs, ...r } = (await c('GET', `${base}/calendar/counts`)).body;
  // ev: every event of the member by id -> the day a list shows (a repeat's next day; its first day once it is over)
  assert.deepEqual(Object.keys(evs).map(Number).sort((a, b) => a - b), [evPast, evToday, evSpan, evRep, evRepEnded, evRepUntil].map((e) => e.id).sort((a, b) => a - b));
  assert.deepEqual([evs[evPast.id], evs[evToday.id], evs[evSpan.id], evs[evRepEnded.id]], [day(-5), day(0), day(-2), day(-30)]);
  assert.ok(evs[evRep.id] >= day(0) && evs[evRep.id] <= day(6));
  // not done: kid, open, pastTask (3 tasks); events: today, span, rep, repUntil (4); enabled jobs: j1, jk, jother (3)
  assert.deepEqual(r, { '': 10, [`t${kid.id}`]: 2, [`t${open.id}`]: 1, [`t${pastTask.id}`]: 1, [`t${evToday.id}`]: 1, [`t${evSpan.id}`]: 1, [`t${evRep.id}`]: 1, [`t${evRepUntil.id}`]: 1, 'pwork/app': 3, 'pwork/other': 1 });
  assert.equal(r[`t${parent.id}`], undefined); // the parent has nothing of its own: no roll-up
  assert.equal(r[`t${done.id}`] ?? r[`t${evPast.id}`] ?? r[`t${evRepEnded.id}`] ?? r[`t${trashed.id}`], undefined);
  process.env.MAM_TOOLS_DISABLED = 'schedule';
  try {
    const off = (await c('GET', `${base}/calendar/counts`)).body;
    assert.deepEqual([off[''], off['pwork/app'], off['pwork/other'], off[`t${kid.id}`]], [7, 2, undefined, 1]);
  } finally { delete process.env.MAM_TOOLS_DISABLED; }
});

/* ---- the workspace's bearer routes (/api/bp/v1/calendar/<uid>/..., mam-calendar): auth, scoping, every operation, read-back ---- */
const { calendarCredential } = await import('../../server/lib/chatd.js');
const bear = (uid, method, path, body, cred = calendarCredential(uid)) => app.inject({ method, url: `${base}/calendar/${uid}${path}`,
  headers: { ...(cred === null ? {} : { authorization: `Bearer ${cred}` }), ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })
  .then((r) => ({ status: r.statusCode, body: r.json() }));

test('workspace routes: no, forged, another member\'s credential and an unknown uid are 401 on every route; nothing is made', async () => {
  const todos = db.get("SELECT COUNT(*) AS n FROM posts WHERE type = 'todo'").n;
  for (const [uid, cred] of [[a.id, null], [a.id, 'x'.repeat(64)], [a.id, calendarCredential(b.id)], [a.id, nearMiss(a.id)], [99999, 'a'.repeat(64)]]) {
    for (const [m, p, body] of [['GET', '/status'], ['GET', '/items?from=2026-12-01&to=2026-12-02'], ['POST', '/task', { title: 'x', date: '2026-12-18' }],
      ['POST', '/event', { title: 'x', date: '2026-12-18' }], ['PATCH', '/todos/1', { title: 'x' }], ['DELETE', '/todos/1/when']]) {
      const r = await bear(uid, m, p, body, cred);
      assert.equal(r.status, 401, `${m} ${p} ${uid}`);
      assert.equal(r.body.code, 'bp_calendar_auth');
    }
  }
  assert.equal(db.get("SELECT COUNT(*) AS n FROM posts WHERE type = 'todo'").n, todos);
});
function nearMiss(uid) { return calendarCredential(uid).replace(/.$/, (c) => (c === '0' ? '1' : '0')); } // a near miss

test('workspace routes: add a task and an event (same path as the page, read-back), status and list with today', async () => {
  let r = await bear(a.id, 'GET', '/status');
  assert.deepEqual([r.status, r.body.ok, r.body.today, typeof r.body.schedule], [200, true, today(), 'boolean']);
  r = await bear(a.id, 'POST', '/task', { title: 'Bearer task', date: '2026-12-18' });
  assert.equal(r.status, 201);
  const t = r.body.item;
  assert.deepEqual([t.title, t.when.kind, t.when.date], ['Bearer task', 'task', '2026-12-18']);
  assert.equal(db.get('SELECT user_id AS u FROM posts WHERE id = :id', { id: t.id }).u, a.id);
  r = await bear(a.id, 'POST', '/event', { title: 'Standup', date: 'tomorrow', start: '09:00', every: 'weekday' });
  assert.equal(r.status, 201);
  const e = r.body.item;
  assert.deepEqual([e.when.kind, e.when.date, e.when.start, e.when.end, e.when.every], ['event', shift(today(), 1), '09:00', '10:00', 'weekday']);
  assert.equal((await bear(a.id, 'POST', '/task', { title: 'No day' })).status, 422);
  assert.equal((await bear(a.id, 'POST', '/event', { title: 'Bad', date: 'someday' })).status, 422);
  assert.equal((await bear(a.id, 'POST', '/event', { title: '', date: '2026-12-18' })).body.code, 'bp_no_title');
  r = await bear(a.id, 'GET', '/items?from=2026-12-18&to=2026-12-18');
  assert.equal(r.status, 200); assert.equal(r.body.today, today());
  assert.ok(r.body.days['2026-12-18'].items.some((i) => i.id === t.id));
  r = await bear(a.id, 'GET', '/items?from=today');
  assert.ok(Object.keys(r.body.days).length >= 1);
  const span = Object.keys(r.body.days).sort().at(-1);
  assert.ok(span <= shift(today(), 29), 'the default range is today + 29 days');
  assert.equal((await bear(a.id, 'GET', '/items?from=2026-01-01&to=2027-12-31')).body.code, 'bp_bad_range');
  assert.equal((await bear(a.id, 'GET', '/items?from=2026-12-18&to=2026-12-18&project=nope/none')).status, 404);
});

test('workspace routes: change touches only the fields named (a move keeps times and repeat, a time change keeps the day), answers the item read back', async () => {
  const e = (await bear(a.id, 'POST', '/event', { title: 'Weekly', date: '2026-12-14', start: '09:00', end: '09:30', every: 'week', until: '2027-06-30' })).body.item;
  let r = await bear(a.id, 'PATCH', `/todos/${e.id}`, { date: '2026-12-16' });
  assert.equal(r.status, 200);
  let w = r.body.item.when;
  assert.deepEqual([r.body.item.id, w.date, w.start, w.end, w.every, w.until], [e.id, '2026-12-16', '09:00', '09:30', 'week', '2027-06-30']);
  w = (await bear(a.id, 'PATCH', `/todos/${e.id}`, { start: '10:00' })).body.item.when;
  assert.deepEqual([w.date, w.start, w.end, w.every, w.until], ['2026-12-16', '10:00', '10:30', 'week', '2027-06-30']);
  r = await bear(a.id, 'PATCH', `/todos/${e.id}`, { title: 'Weekly sync', until: '2027-02-28' });
  assert.deepEqual([r.body.item.title, r.body.item.when.until, r.body.item.when.start], ['Weekly sync', '2027-02-28', '10:00']);
  assert.equal((await when(ca, e.id)).start, '10:00', 'the page reads the same row');
  r = await bear(a.id, 'PATCH', `/todos/${e.id}`, { no_repeat: true });
  assert.deepEqual([r.body.item.when.every, r.body.item.when.until], [null, null]);
  // event -> task: the page's message, nothing changed
  r = await bear(a.id, 'PATCH', `/todos/${e.id}`, { kind: 'task', date: '2026-12-20' });
  assert.deepEqual([r.status, r.body.code, r.body.message], [422, 'bp_is_event', 'This is an event. Remove it as an event first.']);
  assert.equal((await when(ca, e.id)).kind, 'event');
  // todo -> task -> event; a task with no date with nothing but a field is refused
  const p = await mk(ca, { title: 'plain' });
  assert.equal((await bear(a.id, 'PATCH', `/todos/${p.id}`, { start: '10:00' })).body.code, 'bp_no_when');
  assert.equal((await bear(a.id, 'PATCH', `/todos/${p.id}`, {})).body.code, 'bp_nothing');
  assert.equal((await bear(a.id, 'PATCH', `/todos/${p.id}`, { title: 'renamed only' })).body.item.when, null);
  assert.equal((await bear(a.id, 'PATCH', `/todos/${p.id}`, { kind: 'task', date: 'today' })).body.item.when.date, today());
  r = await bear(a.id, 'PATCH', `/todos/${p.id}`, { kind: 'event', start: '14:00' });
  assert.deepEqual([r.body.item.when.kind, r.body.item.when.date, r.body.item.when.end], ['event', today(), '15:00']);
});

test('workspace routes: remove the when keeps the todo; idempotent; foreign and unknown todos are 404 and untouched', async () => {
  const t = (await bear(a.id, 'POST', '/task', { title: 'Keep me', date: '2026-12-18' })).body.item;
  let r = await bear(a.id, 'DELETE', `/todos/${t.id}/when`);
  assert.deepEqual([r.status, r.body.item.id, r.body.item.title, r.body.item.when], [200, t.id, 'Keep me', null]);
  assert.equal(db.get('SELECT status FROM posts WHERE id = :id', { id: t.id }).status, 'publish');
  assert.equal((await bear(a.id, 'DELETE', `/todos/${t.id}/when`)).status, 200);
  const mine = (await bear(a.id, 'POST', '/event', { title: 'Alice only', date: '2026-12-18', start: '08:00' })).body.item;
  for (const [m, p, body] of [['PATCH', `/todos/${mine.id}`, { title: 'hijack', date: '2026-12-19' }], ['DELETE', `/todos/${mine.id}/when`]]) {
    r = await bear(b.id, m, p, body);
    assert.equal(r.status, 404, `${m} by another member`);
  }
  assert.equal((await bear(a.id, 'PATCH', '/todos/999999', { title: 'x' })).status, 404);
  assert.equal((await bear(a.id, 'DELETE', '/todos/999999/when')).status, 404);
  const w = (await when(ca, mine.id));
  assert.deepEqual([w.date, w.start], ['2026-12-18', '08:00']);
  assert.equal(db.get('SELECT title FROM posts WHERE id = :id', { id: mine.id }).title, 'Alice only');
  // the other member's list never shows it, and a todo filter on a foreign id is 404
  assert.ok(!Object.values((await bear(b.id, 'GET', '/items?from=2026-12-18&to=2026-12-18')).body.days).some((d) => d.items.some((i) => i.id === mine.id)));
  assert.equal((await bear(b.id, 'GET', `/items?from=2026-12-18&to=2026-12-18&todo=${mine.id}`)).status, 404);
});

test('workspace routes: the todo cap holds (same path as the page) and a refused event leaves no todo', async () => {
  const before = db.get("SELECT COUNT(*) AS n FROM posts WHERE user_id = :u AND type = 'todo'", { u: b.id }).n;
  assert.equal((await bear(b.id, 'POST', '/event', { title: 'bad', date: '2026-12-18', start: '09:00', end: '08:00' })).status, 422);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM posts WHERE user_id = :u AND type = 'todo'", { u: b.id }).n, before);
});
