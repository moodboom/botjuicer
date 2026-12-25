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
const proj = (id) => `<a class="bp-wikilink" data-bp-proj="${id}" href="#">proj</a>`;
const rows = (id) => db.all('SELECT kind, target FROM links WHERE src_post_id = :id ORDER BY kind, target', { id }).map((r) => ({ ...r }));

test('escHtml escapes the five WordPress characters and tolerates null', () => {
  assert.equal(W.escHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#039;');
  assert.equal(W.escHtml(null), '');
  assert.equal(W.escHtml(5), '5');
});

test('wikilinkAnchor renders the class/data contract and escapes label, type and href', () => {
  assert.equal(W.wikilinkAnchor('12', 'todo', '<b>"hi"</b>', '/x?a=1&b=2'),
    '<a class="bp-wikilink" data-bp-link="12" data-bp-type="todo" href="/x?a=1&amp;b=2">&lt;b&gt;&quot;hi&quot;&lt;/b&gt;</a>');
});

test('renderContent passes HTML through and maps null to ""', () => {
  assert.equal(W.renderContent('<p>x</p>'), '<p>x</p>');
  assert.equal(W.renderContent(null), '');
});

test('reindexLinks: post and project targets, deduped, self-links and zero ids dropped, malformed ignored', () => {
  const t1 = todo(a.id), t2 = todo(a.id), src = todo(a.id);
  W.reindexLinks(src.id, `${link(t1.id)}${link(t1.id)}${link(t2.id)}${link(src.id)}${link(0)}${proj(5)}${proj(5)}<a data-bp-link="abc">bad</a><a data-bp-link=${t1.id}>noquote</a>`);
  assert.deepEqual(rows(src.id), [{ kind: 'post', target: String(t1.id) }, { kind: 'post', target: String(t2.id) }, { kind: 'proj', target: '5' }].sort((x, y) => (x.kind + x.target < y.kind + y.target ? -1 : 1)));
});

test('reindexLinks replaces the previous rows; empty/null content clears them', () => {
  const t = todo(a.id), src = todo(a.id);
  W.reindexLinks(src.id, link(t.id));
  assert.equal(rows(src.id).length, 1);
  W.reindexLinks(src.id, 'plain');
  assert.equal(rows(src.id).length, 0);
  W.reindexLinks(src.id, link(t.id));
  W.reindexLinks(src.id, null);
  assert.equal(rows(src.id).length, 0);
});

test('saving a post rebuilds its index through createPost/updatePost', () => {
  const t = todo(a.id);
  const src = todo(a.id, { content: link(t.id) });
  assert.equal(rows(src.id).length, 1);
  P.updatePost(a.id, src, { content: '' });
  assert.equal(rows(src.id).length, 0);
});

test('plainText strips tags, decodes entities, collapses whitespace', () => {
  assert.equal(W.plainText('<p>a&nbsp;&amp;&nbsp;b</p>\n<p>&lt;c&gt; &quot;d&quot; &#39;e&#39; &#233;</p>'), 'a & b <c> "d" \'e\' é');
  assert.equal(W.plainText(null), '');
});

test('allPosts: todos and journal days incl. archived; no chats, no trash; parent/done/archived fields', () => {
  const t = todo(a.id, { title: 'T' });
  P.setMeta(t.id, '_todo_done', 1);
  P.setMeta(t.id, '_todo_done_date', '2026-01-01 09:00:00');
  const arch = todo(a.id, { title: 'A', status: 'bp_archived', parent: t.id });
  todo(a.id, { title: 'trashed', status: 'trash' });
  P.createPost(a.id, 'chat', { title: 'chat', status: 'publish' });
  P.createPost(a.id, 'journal', { title: '2026-01-01', status: 'private' });
  todo(b.id, { title: 'not mine' });
  const m = W.allPosts(a.id);
  assert.deepEqual([...m.values()].map((r) => r.title), ['T', 'A', '2026-01-01']);
  assert.deepEqual([m.get(t.id).done, m.get(t.id).done_date, m.get(arch.id).archived, m.get(arch.id).parent], [1, '2026-01-01 09:00:00', 1, t.id]);
});

test('linkTargets: todos (slim), journals newest first as {id,date}, projects from the provider; per user only', () => {
  const t = todo(a.id, { title: 'T' });
  P.createPost(a.id, 'journal', { title: '2026-01-01', status: 'private' });
  P.createPost(a.id, 'journal', { title: '2026-03-01', status: 'private' });
  todo(b.id, { title: 'other' });
  W.setProjectProvider((uid) => [{ id: 9, path: `p${uid}` }]);
  const r = W.linkTargets(a.id);
  assert.deepEqual(r.todos, [{ id: t.id, title: 'T', done: 0, archived: 0 }]);
  assert.deepEqual(r.journals.map((j) => j.date), ['2026-03-01', '2026-01-01']);
  assert.deepEqual(r.projects, [{ id: 9, path: `p${a.id}` }]);
});

test('linksFor: backlinks carry a snippet around the anchor; only the user\'s own posts; self excluded', () => {
  const target = todo(a.id, { title: 'Target one' });
  const src = todo(a.id, { title: 'Source', content: `<p>before ${link(target.id, 'Target one')} after</p>` });
  todo(b.id, { title: 'Spy', content: link(target.id) });
  const r = W.linksFor(a.id, target);
  assert.deepEqual(r.target, { id: target.id, type: 'todo', title: 'Target one' });
  assert.deepEqual(r.backlinks.map((x) => [x.id, x.title]), [[src.id, 'Source']]);
  assert.match(r.backlinks[0].snippet, /before Target one after/);
});

test('linksFor: unlinked mentions need a 4+ char title and exclude already-linked posts', () => {
  const target = todo(a.id, { title: 'Roadmap' });
  const mention = todo(a.id, { title: 'M', content: '<p>update the roadmap soon</p>' });
  const linked = todo(a.id, { title: 'L', content: `roadmap ${link(target.id)}` });
  const short = todo(a.id, { title: 'abc' });
  todo(a.id, { title: 'S', content: 'abc is short' });
  const r = W.linksFor(a.id, target);
  assert.deepEqual(r.mentions.map((m) => m.id), [mention.id]);
  assert.ok(r.backlinks.some((x) => x.id === linked.id));
  assert.deepEqual(W.linksFor(a.id, short).mentions, []);
});

test('linksFor: todo hierarchy has parent, children (open first, then by title) and all descendants; journals have none', () => {
  const root = todo(a.id, { title: 'Root' });
  const kb = todo(a.id, { title: 'b kid', parent: root.id }), ka = todo(a.id, { title: 'A kid', parent: root.id });
  const kdone = todo(a.id, { title: '0 done', parent: root.id });
  P.setMeta(kdone.id, '_todo_done', 1);
  const grand = todo(a.id, { title: 'grand', parent: kb.id });
  const h = W.linksFor(a.id, root).hierarchy;
  assert.equal(h.parent, null);
  assert.deepEqual(h.children.map((c) => c.title), ['A kid', 'b kid', '0 done']);
  assert.deepEqual(h.descendants.sort(), [kb.id, ka.id, kdone.id, grand.id].sort());
  assert.equal(W.linksFor(a.id, P.requirePost(a.id, grand.id)).hierarchy.parent.id, kb.id);
  assert.equal(W.linksFor(a.id, P.createPost(a.id, 'journal', { title: '2026-02-02' })).hierarchy, null);
});

test('linksForProject: backlinks of a project node, empty mentions', () => {
  const src = todo(a.id, { title: 'S', content: `<p>see ${proj(7)}</p>` });
  todo(b.id, { title: 'S2', content: proj(7) });
  const r = W.linksForProject(a.id, 7);
  assert.deepEqual(r.target, { id: 7, type: 'project' });
  assert.deepEqual(r.backlinks.map((x) => x.id), [src.id]);
  assert.deepEqual(r.mentions, []);
  assert.deepEqual(W.linksForProject(a.id, 8).backlinks, []);
});

test('graph: nodes for the user only with chat counts; link, tree and struct edges', () => {
  const root = todo(a.id, { title: 'Root' });
  const kid = todo(a.id, { title: 'Kid', parent: root.id }); // a step: no node, counted on Root while open
  const day = P.createPost(a.id, 'journal', { title: '2026-01-01', status: 'private', content: link(root.id) }); // a day with a link
  const fin = todo(a.id, { title: 'Fin' });
  P.setMeta(fin.id, '_todo_done', 1);
  P.setMeta(fin.id, '_todo_done_date', '2026-01-01 08:00:00');
  const src = todo(a.id, { title: 'Src', content: link(root.id) });
  const chat = P.createPost(a.id, 'chat', { title: 'c', status: 'publish' });
  db.run('UPDATE posts SET parent_id = :p WHERE id = :id', { p: root.id, id: chat.id });
  const other = todo(b.id, { title: 'Other', content: link(root.id) });
  const g = W.graph(a.id, false);
  assert.deepEqual(g.nodes.map((n) => n.key).sort(), [root, day, src].map((p) => 'p' + p.id).sort());
  assert.equal(g.nodes.find((n) => n.id === root.id).chats, 1);
  assert.equal(g.nodes.find((n) => n.id === root.id).steps, 1);
  assert.equal(g.nodes.some((n) => n.id === other.id || n.id === kid.id), false);
  const edge = (gg, s, t, kind) => gg.edges.some((e) => e.s === 'p' + s && e.t === 'p' + t && e.kind === kind);
  assert.ok(edge(g, src.id, root.id, 'link'));
  assert.ok(edge(g, day.id, root.id, 'link'));
  assert.equal(g.edges.some((e) => e.s === 'p' + other.id), false);
  const gf = W.graph(a.id, { finished: true }); // finished tasks on: Fin is a node with its struct edge to the done day
  assert.ok(gf.nodes.some((n) => n.id === fin.id));
  assert.ok(edge(gf, fin.id, day.id, 'struct'));
});

test('graph: project nodes from the provider; edges to unknown projects are dropped', () => {
  todo(a.id, { title: 'S', content: proj(5) + proj(6) });
  W.setProjectProvider(() => [{ id: 5, path: 'five' }]);
  const g = W.graph(a.id, false);
  assert.deepEqual(g.nodes.filter((n) => n.type === 'project'), [{ key: 'proj:5', id: 5, type: 'project', title: 'five' }]);
  assert.deepEqual(g.edges.map((e) => e.t), ['proj:5']);
});

test('graph: mention edges only with the flag, never for already-linked pairs', () => {
  const t = todo(a.id, { title: 'Roadmap' });
  const m = todo(a.id, { title: 'M', content: 'see the roadmap' });
  const l = todo(a.id, { title: 'L', content: `roadmap ${link(t.id)}` });
  assert.equal(W.graph(a.id, false).edges.some((e) => e.kind === 'mention'), false);
  const e = W.graph(a.id, true).edges.filter((x) => x.kind === 'mention');
  assert.deepEqual(e, [{ s: 'p' + m.id, t: 'p' + t.id, kind: 'mention' }]);
  assert.ok(l);
});

test('rewriteLabels returns the new content of linking posts only, label escaped, other anchors untouched', () => {
  const t = todo(a.id, { title: 'T' }), u = todo(a.id, { title: 'U' });
  const s1 = todo(a.id, { title: 's1', content: `${link(t.id, 'old')} and ${link(u.id, 'keep')}` });
  todo(a.id, { title: 's2', content: 'nothing' });
  todo(b.id, { title: 's3', content: link(t.id, 'old') });
  const r = W.rewriteLabels(a.id, t.id, 'N<>');
  assert.equal(r.length, 1);
  assert.equal(r[0].id, s1.id);
  assert.match(r[0].content, />N&lt;&gt;<\/a> and /);
  assert.match(r[0].content, />keep<\/a>/);
  assert.deepEqual(W.rewriteLabels(a.id, t.id, 'old'), []);
});

test('setProjectProvider swaps the project source', () => {
  W.setProjectProvider(() => [{ id: 1, path: 'x' }]);
  assert.deepEqual(W.linkTargets(a.id).projects, [{ id: 1, path: 'x' }]);
});
