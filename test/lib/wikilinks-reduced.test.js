// The links panel and the graph after every step became a task: what "linked from" and "mentions" leave
// out, the counts call, the cap; the graph's reduced node set, step-link lifting, directory tasks, the switches, the node cap; tenancy.
import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const W = await import('../../server/lib/wikilinks.js');
const P = await import('../../server/lib/posts.js');
let a, b;
beforeEach(async () => { await freshDb(); a = await addUser(); b = await addUser(); W.setProjectProvider(() => []); });
const todo = (uid, f = {}) => P.createPost(uid, 'todo', { status: 'publish', ...f });
const link = (id, label = 'x') => `<a class="bp-wikilink" data-bp-link="${id}" data-bp-type="todo" href="#">${label}</a>`;
const projLink = (id) => `<a class="bp-wikilink" data-bp-proj="${id}" href="#">proj</a>`;
const folder = (p, path) => db.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:t, :u, :p, 0, 0)', { t: p.id, u: p.user_id, p: path });
const dirTask = (uid, title, parent) => { const d = todo(uid, { title, ...(parent ? { parent: parent.id } : {}) }); P.setMeta(d.id, '_dir_name', title); return d; };
const finish = (p) => { P.setMeta(p.id, '_todo_done', 1); db.run("UPDATE posts SET status = 'bp_archived' WHERE id = :id", { id: p.id }); };
const touch = (p, t) => db.run('UPDATE posts SET updated_at = :t WHERE id = :id', { t, id: p.id });
const ids = (l) => l.map((x) => x.id).sort((x, y) => x - y);
const sorted = (...l) => l.map((x) => x.id).sort((x, y) => x - y);

test('linked from: explicit links only, minus the task\'s own subtree and its ancestors; a folder task counts project links too', () => {
  const top = todo(a.id, { title: 'Top' });
  const t = todo(a.id, { title: 'The task', parent: top.id });
  const step = todo(a.id, { title: 'Its step', parent: t.id });
  const deep = todo(a.id, { title: 'Deeper', parent: step.id });
  const x = todo(a.id, { title: 'Elsewhere' });
  for (const p of [top, step, deep, x]) P.updatePost(a.id, P.ownedPost(a.id, p.id), { content: link(t.id) });
  const r = W.linksFor(a.id, t);
  assert.deepEqual(ids(r.backlinks), [x.id]);
  assert.equal(r.counts.linked, 1);
  folder(t, 'the-task');
  const y = todo(a.id, { title: 'Names the folder', content: projLink(-t.id) });
  assert.deepEqual(ids(W.linksFor(a.id, t).backlinks), sorted(x, y));
});

test('mentions: subtree, ancestors, finished, archived, trashed, directory tasks and session-written steps are left out', () => {
  const top = todo(a.id, { title: 'Top', content: '<p>Roadmap planning lives here</p>' }); // ancestor
  const t = todo(a.id, { title: 'Roadmap planning', parent: top.id });
  todo(a.id, { title: 'own step', parent: t.id, content: 'Roadmap planning, step one' }); // own subtree
  const done = todo(a.id, { title: 'done one', content: 'roadmap planning' }); P.setMeta(done.id, '_todo_done', 1);
  const arch = todo(a.id, { title: 'archived one', content: 'roadmap planning' }); finish(arch);
  const trash = todo(a.id, { title: 'trashed one', content: 'roadmap planning' }); db.run("UPDATE posts SET status = 'trash' WHERE id = :id", { id: trash.id });
  const dir = dirTask(a.id, 'a-dir'); P.updatePost(a.id, P.ownedPost(a.id, dir.id), { content: 'roadmap planning' });
  const other = todo(a.id, { title: 'Other project' });
  const sess = todo(a.id, { title: 'session step', parent: other.id, content: 'roadmap planning (by a session)' }); P.setMeta(sess.id, '_step_by', 'session');
  const imp = todo(a.id, { title: 'Imported project' });
  const impStep = todo(a.id, { title: 'imported step', parent: imp.id, content: 'roadmap planning (imported)' });
  P.setMeta(imp.id, '_steps_import', { file: 'ToDo.md', at: Math.floor(Date.now() / 1000) + 5 });
  db.run('UPDATE posts SET created_at = :t WHERE id = :id', { t: Math.floor(Date.now() / 1000), id: impStep.id });
  const later = todo(a.id, { title: 'added later by the member', parent: imp.id, content: 'roadmap planning again' });
  db.run('UPDATE posts SET created_at = :t WHERE id = :id', { t: Math.floor(Date.now() / 1000) + 100, id: later.id });
  const member = todo(a.id, { title: 'member step', parent: other.id, content: 'roadmap planning by hand' });
  const day = P.createPost(a.id, 'journal', { title: '2026-03-03', status: 'private', content: '<p>worked on Roadmap Planning</p>' });
  const plain = todo(a.id, { title: 'plain task', content: 'see roadmap planning' });
  todo(b.id, { title: 'stranger', content: 'roadmap planning' }); // another member
  const r = W.linksFor(a.id, t);
  assert.deepEqual(ids(r.mentions), sorted(later, member, day, plain));
  assert.deepEqual(r.counts, { linked: 0, mentions: 4 });
  assert.equal(r.mentions_more, 0);
});

test('mentions: a task whose only mentions are its own steps has none; the counts call carries no lists', () => {
  const t = todo(a.id, { title: 'my-ai-mind' });
  for (let i = 0; i < 5; i++) todo(a.id, { title: 'step ' + i, parent: t.id, content: `resume — my-ai-mind ${i}` });
  const r = W.linksFor(a.id, t, { lists: false });
  assert.deepEqual(r.counts, { linked: 0, mentions: 0 });
  assert.equal(r.mentions, undefined);
  assert.equal(r.backlinks, undefined);
  assert.equal(r.hierarchy.descendants.length, 5);
});

test('mentions: newest first, capped at 50 with the rest counted; the LIKE prefilter finds a title with an HTML character', () => {
  const t = todo(a.id, { title: 'R&D roadmap' });
  const made = [], holder = todo(a.id, { title: 'Holder' }); // child tasks: the plan limit counts top-level tasks only
  for (let i = 0; i < 55; i++) { const p = todo(a.id, { title: 'm' + i, parent: holder.id, content: '<p>the R&amp;D roadmap, take ' + i + '</p>' }); touch(p, 1000 + i); made.push(p); }
  const r = W.linksFor(a.id, t);
  assert.equal(r.counts.mentions, 55);
  assert.equal(r.mentions.length, W.MENTIONS_CAP);
  assert.equal(r.mentions_more, 5);
  assert.equal(r.mentions[0].id, made[54].id);
  assert.match(r.mentions[0].snippet, /R&D roadmap/);
});

test('linkTargets marks steps and directory tasks', () => {
  const t = todo(a.id, { title: 'T' }), s = todo(a.id, { title: 'S', parent: t.id }), d = dirTask(a.id, 'D');
  const tg = W.linkTargets(a.id).todos;
  assert.equal(tg.find((x) => x.id === s.id).step, 1);
  assert.equal(tg.find((x) => x.id === d.id).dir, 1);
  assert.equal(tg.find((x) => x.id === t.id).step, undefined);
});

test('graph: steps are no nodes; their links are lifted to the nearest shown ancestor, deduplicated, self-links dropped', () => {
  const proj = todo(a.id, { title: 'Project' }); folder(proj, 'project');
  const s1 = todo(a.id, { title: 's1', parent: proj.id }), s2 = todo(a.id, { title: 's2', parent: proj.id });
  const s1a = todo(a.id, { title: 's1a', parent: s1.id });
  const doneStep = todo(a.id, { title: 'old', parent: proj.id }); finish(doneStep);
  const x = todo(a.id, { title: 'X', content: link(s1a.id) });
  for (const [p, c] of [[s1, link(x.id) + link(s2.id)], [s2, link(x.id)]]) P.updatePost(a.id, P.ownedPost(a.id, p.id), { content: c });
  const g = W.graph(a.id, {});
  assert.deepEqual(g.nodes.map((n) => n.key).sort(), ['p' + proj.id, 'p' + x.id].sort());
  const pn = g.nodes.find((n) => n.id === proj.id);
  assert.equal(pn.type, 'project'); assert.equal(pn.folder, 1); assert.equal(pn.steps, 3);
  const links = g.edges.filter((e) => e.kind === 'link').map((e) => e.s + '>' + e.t).sort();
  assert.deepEqual(links, ['p' + proj.id + '>p' + x.id, 'p' + x.id + '>p' + proj.id].sort());
  assert.equal(g.edges.some((e) => e.s === e.t), false);
});

test('graph: a project link (minus the task id) lands on the task node; no second node for the same project', () => {
  const proj = todo(a.id, { title: 'P' }); folder(proj, 'p');
  const src = todo(a.id, { title: 'S', content: projLink(-proj.id) + projLink(77) });
  W.setProjectProvider(() => [{ id: -proj.id, path: 'p' }, { id: 77, path: 'gh/repo' }]);
  const g = W.graph(a.id, {});
  assert.deepEqual(g.nodes.map((n) => n.key).sort(), ['p' + proj.id, 'p' + src.id, 'proj:77'].sort());
  assert.deepEqual(g.edges.map((e) => e.t).sort(), ['p' + proj.id, 'proj:77'].sort());
});

test('graph: a directory task is a node only with more than one child shown, else its child hangs on the next shown ancestor', () => {
  const d1 = dirTask(a.id, 'outer');
  const f1 = todo(a.id, { title: 'F1', parent: d1.id }), f2 = todo(a.id, { title: 'F2', parent: d1.id });
  folder(f1, 'outer/F1'); folder(f2, 'outer/F2');
  const d2 = dirTask(a.id, 'inner', d1);
  const f3 = todo(a.id, { title: 'F3', parent: d2.id }); folder(f3, 'outer/inner/F3');
  const d3 = dirTask(a.id, 'lonely');
  const f4 = todo(a.id, { title: 'F4', parent: d3.id }); folder(f4, 'lonely/F4');
  const g = W.graph(a.id, {});
  const keys = g.nodes.map((n) => n.key);
  assert.ok(keys.includes('p' + d1.id));
  assert.equal(keys.includes('p' + d2.id) || keys.includes('p' + d3.id), false);
  const tree = (s, t) => g.edges.some((e) => e.kind === 'tree' && e.s === 'p' + s.id && e.t === 'p' + t.id);
  assert.ok(tree(f1, d1) && tree(f2, d1) && tree(f3, d1));
  assert.equal(g.edges.some((e) => e.s === 'p' + f4.id), false);
});

test('graph switches: Steps adds the focus node\'s own steps only; Finished adds finished tasks; events are nodes', () => {
  const p1 = todo(a.id, { title: 'P1' }), p2 = todo(a.id, { title: 'P2' });
  const a1 = todo(a.id, { title: 'a1', parent: p1.id }), a2 = todo(a.id, { title: 'a2', parent: p1.id });
  const a1x = todo(a.id, { title: 'a1x', parent: a1.id });
  const af = todo(a.id, { title: 'af', parent: p1.id }); finish(af);
  todo(a.id, { title: 'b1', parent: p2.id });
  const ev = todo(a.id, { title: 'Meeting', parent: p2.id });
  db.run("INSERT INTO todo_when (todo, uid, kind, date, start_min, end_min, created_at, updated_at) VALUES (:t, :u, 'event', '2026-05-05', 600, 660, 0, 0)", { t: ev.id, u: a.id });
  const top = todo(a.id, { title: 'Top done' }); finish(top);
  const keys = (g) => g.nodes.map((n) => n.id).sort((x, y) => x - y);
  assert.deepEqual(keys(W.graph(a.id, {})), sorted(p1, p2, ev));
  assert.deepEqual(keys(W.graph(a.id, { steps: true })), sorted(p1, p2, ev)); // no focus: no steps
  const gs = W.graph(a.id, { steps: true, focus: p1.id });
  assert.deepEqual(keys(gs), sorted(p1, p2, ev, a1, a2));
  assert.ok(gs.edges.some((e) => e.kind === 'tree' && e.s === 'p' + a1.id && e.t === 'p' + p1.id));
  assert.equal(gs.nodes.find((n) => n.id === a1.id).steps, 1); // a1x is counted on a1
  assert.deepEqual(keys(W.graph(a.id, { steps: true, focus: p1.id, finished: true })), sorted(p1, p2, ev, a1, a2, af, top));
  assert.deepEqual(keys(W.graph(a.id, { focus: p1.id })), sorted(p1, p2, ev)); // focus without Steps: nothing
  assert.ok(a1x);
});

test('graph: over the cap the most linked and most recent are kept, "total" says how many there were, no dangling edge', () => {
  const hub = todo(a.id, { title: 'Hub' });
  const made = [];
  for (let i = 0; i < 30; i++) { const p = todo(a.id, { title: 'n' + i }); touch(p, 100 + i); made.push(p); }
  P.updatePost(a.id, P.ownedPost(a.id, made[0].id), { content: link(hub.id) });
  touch(hub, 1); touch(made[0], 2);
  const g = W.graph(a.id, { cap: 10 });
  assert.equal(g.total, 31); assert.equal(g.nodes.length, 10);
  const keys = new Set(g.nodes.map((n) => n.key));
  assert.ok(keys.has('p' + hub.id) && keys.has('p' + made[0].id)); // linked first
  assert.ok(keys.has('p' + made[29].id) && !keys.has('p' + made[1].id)); // then the newest
  assert.ok(g.edges.every((e) => keys.has(e.s) && keys.has(e.t)));
  assert.equal(W.GRAPH_CAP, 600);
  assert.equal(W.graph(a.id, {}).cap, 600);
});

test('graph: mention edges on the shown nodes only (a step\'s text makes none)', () => {
  const t = todo(a.id, { title: 'Roadmap' });
  const m = todo(a.id, { title: 'M', content: 'see the roadmap' });
  const host = todo(a.id, { title: 'Host' });
  todo(a.id, { title: 'step', parent: host.id, content: 'the roadmap again' });
  const e = W.graph(a.id, { mentions: true }).edges.filter((x) => x.kind === 'mention');
  assert.deepEqual(e, [{ s: 'p' + m.id, t: 'p' + t.id, kind: 'mention' }]);
});

test('tenancy: another member\'s posts and links never reach the panel or the graph', () => {
  const t = todo(a.id, { title: 'Secret plan' });
  const theirs = todo(b.id, { title: 'Theirs', content: link(t.id) + ' Secret plan' });
  const r = W.linksFor(a.id, t);
  assert.deepEqual(r.counts, { linked: 0, mentions: 0 });
  const g = W.graph(a.id, { mentions: true, finished: true, steps: true, focus: theirs.id });
  assert.equal(g.nodes.some((n) => n.id === theirs.id), false);
  assert.equal(g.edges.some((e) => e.s === 'p' + theirs.id || e.t === 'p' + theirs.id), false);
});

test('graph cap with Steps on: the focus, then the graph, then as many of the focus\'s steps as there is room for', () => {
  const tops = []; for (let i = 0; i < 6; i++) tops.push(todo(a.id, { title: 't' + i }));
  for (let i = 0; i < 20; i++) todo(a.id, { title: 's' + i, parent: tops[0].id });
  const g = W.graph(a.id, { steps: true, focus: tops[0].id, cap: 10 });
  assert.equal(g.total, 26); assert.equal(g.nodes.length, 10);
  assert.ok(tops.every((t) => g.nodes.some((n) => n.id === t.id)));
  assert.equal(g.nodes.filter((n) => n.step).length, 4);
});

test('closed_steps=0: the quick switcher\'s text search leaves out archived steps, not archived tasks or open steps', () => {
  const t = todo(a.id, { title: 'Parent', content: 'needle' });
  const open = todo(a.id, { title: 'open step', parent: t.id, content: 'needle' });
  const old = todo(a.id, { title: 'old step', parent: t.id, content: 'needle' }); finish(old);
  const top = todo(a.id, { title: 'archived task', content: 'needle' }); finish(top);
  const got = P.listPosts(a.id, 'todo', { status: 'publish,bp_archived', search: 'needle', closed_steps: '0', orderby: 'id', order: 'asc' }).rows.map((r) => r.id);
  assert.deepEqual(got, sorted(t, open, top));
});

test('the [[ palette (links-pure.js wlFilter): steps rank below tasks, finished steps only by their full title, directory tasks never browse', async () => {
  const { wlFilter } = await import('../../journal-app/dashboard/app/links-pure.js'); // a pure module of the SPA: node loads it as it is
  const targets = { todos: [
    { id: 1, title: 'Deploy notes', done: 0, archived: 0 },
    { id: 2, title: 'Deploy the app', done: 0, archived: 0, step: 1 },
    { id: 3, title: 'Deploy old', done: 1, archived: 1, step: 1 },
    { id: 4, title: 'deploy-dir', done: 0, archived: 0, dir: 1 },
    { id: 5, title: 'Write deploy docs', done: 0, archived: 0 },
  ], journals: [], projects: [] };
  assert.deepEqual(wlFilter(targets, 'deploy').map((r) => r.id), [1, 5, 4, 2]); // the low ones: shorter label first
  assert.deepEqual(wlFilter(targets, 'deploy old').map((r) => r.id), [3]);
  assert.deepEqual(wlFilter(targets, '').map((r) => r.id), [1, 5, 2]); // open tasks, then open steps; no finished step, no directory task
});

test('graph: a step shown under Steps that names its parent gets the tree edge only, no mention edge', () => {
  const p = todo(a.id, { title: 'Parent project' });
  const s = todo(a.id, { title: 'a step', parent: p.id, content: 'resume — Parent project' });
  const e = W.graph(a.id, { steps: true, focus: p.id, mentions: true }).edges;
  assert.deepEqual(e.filter((x) => x.s === 'p' + s.id).map((x) => x.kind), ['tree']);
});
