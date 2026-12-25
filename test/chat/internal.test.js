import { addUser, freshDb, makeApp } from '../helpers.js';
import { fakeBridge, spawns, until } from './fake.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const db = await freshDb();
const P = await import('../../server/lib/posts.js');
const W = await import('../../server/chat/warm.js');
let app, alice, bob, todo, token;
const mk = (t, f = {}) => P.createPost(alice.id, 'todo', { title: t, status: 'publish', ...f });
before(async () => {
  app = await makeApp();
  alice = await addUser(); bob = await addUser();
  (await import('../../server/lib/tiers.js')).setTier(alice.id, 'unlimited'); // the default low tier caps open tasks (lib/caps.js); this file creates more
  todo = mk('Current', { content: '<p>old notes</p>' });
  const marker = fakeBridge('normal');
  W.spawnWarm(alice.id, 4242, 'haiku', '', todo.id);
  token = (await until(() => { const s = spawns(marker); return s.length && s; }))[0].BP_CHAT_TOKEN;
});
after(async () => { W.stopAll(); await app.close(); });

const call = (tool, body = {}, { tok = token, ip, headers = {} } = {}) => app.inject({
  method: 'POST', url: `/internal/chat/${tool}`, payload: JSON.stringify(body), remoteAddress: ip,
  headers: { 'content-type': 'application/json', ...(tok ? { 'x-mam-chat-token': tok } : {}), ...headers },
}).then((r) => ({ status: r.statusCode, json: r.json() }));
const content = () => P.ownedPost(alice.id, todo.id).content;

test('gate: non-loopback peers, proxied requests, a missing/invalid/revoked token are all refused; unknown tool 404', async () => {
  assert.equal((await call('links', {}, { ip: '10.1.2.3' })).status, 403);
  assert.equal((await call('links', {}, { headers: { 'x-forwarded-for': '9.9.9.9' } })).status, 403);
  assert.equal((await call('links', {}, { tok: '' })).status, 403);
  assert.equal((await call('links', {}, { tok: 'f'.repeat(48) })).status, 403);
  assert.equal((await call('constructor', {})).status, 404);
  assert.equal((await call('nope', {})).json.code, 'bp_no_tool');
  assert.equal((await call('links', {}, { ip: '::1' })).status, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/internal/chat/links', payload: '{bad', headers: { 'content-type': 'application/json', 'x-mam-chat-token': token } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/internal/chat/links', headers: { 'content-type': 'application/json', 'x-mam-chat-token': token } })).statusCode, 200); // empty body
  assert.equal((await call('links', 'a string')).status, 200); // non-object body treated as {}
  assert.equal((await app.inject({ method: 'GET', url: '/internal/chat/links' })).statusCode, 302); // not a GET route: the app's catch-all
});

test('the todo and member come from the token: a body todo_id/user is ignored', async () => {
  const other = P.createPost(bob.id, 'todo', { title: 'Bobs', content: 'bob', status: 'publish' });
  const r = await call('note_append', { text: 'hello', todo_id: other.id, user_id: bob.id });
  assert.equal(r.status, 200);
  assert.equal(P.ownedPost(bob.id, other.id).content, 'bob');
  assert.match(content(), /hello/);
});

test('note_append: escapes HTML, blank line = <p>, newline = <br>, appends after existing notes', async () => {
  P.updatePost(alice.id, P.ownedPost(alice.id, todo.id), { content: '<p>old notes</p>\n\n' });
  const r = await call('note_append', { text: ' a <b>&</b>\nsecond line\r\n\r\n\r\nnew para ' });
  assert.deepEqual(r.json, { ok: true, text: 'Added to this task’s notes.' });
  assert.equal(content(), '<p>old notes</p>\n<p>a &lt;b&gt;&amp;&lt;/b&gt;<br>second line</p>\n<p>new para</p>');
  P.updatePost(alice.id, P.ownedPost(alice.id, todo.id), { content: '' });
  await call('note_append', { text: 'first' });
  assert.equal(content(), '<p>first</p>');
  assert.equal((await call('note_append', { text: '   ' })).json.message, 'text is required');
  assert.equal((await call('note_append', {})).status, 422);
});

test('note_append wikilinks: exact unique title / journal day become anchors; unknown and ambiguous stay plain text and are reported', async () => {
  const target = mk('Buy "milk" <now>');
  mk('Twin'); mk('twin');
  const day = P.createPost(alice.id, 'journal', { title: '2026-10-28', status: 'private' });
  P.createPost(bob.id, 'todo', { title: 'Bobs secret', status: 'publish' });
  const r = await call('note_append', { text: 'see [[Buy "milk" <now>]] and [[2026-10-28]] and [[ buy "MILK" <now> ]]\n\n[[Twin]] [[Nothing here]] [[Bobs secret]] [[a]]x' });
  assert.equal(r.status, 200);
  const esc = 'Buy "milk" &lt;now&gt;';
  const a1 = `<a class="bp-wikilink" data-bp-link="${target.id}" data-bp-type="todo">${esc}</a>`;
  const a2 = `<a class="bp-wikilink" data-bp-link="${day.id}" data-bp-type="journal">2026-10-28</a>`;
  assert.ok(content().includes(`<p>see ${a1} and ${a2} and ${a1}</p>`), content());
  assert.ok(content().includes('<p>Twin Nothing here Bobs secret a'), content());
  assert.equal(r.json.text, 'Added to this task’s notes. No task/journal day is titled exactly: [[Twin]], [[Nothing here]], [[Bobs secret]], [[a]] -- left as plain text (use todo_find for the exact title).');
  // the link index follows the saved body
  assert.ok(db.get("SELECT 1 AS x FROM links WHERE src_post_id = :s AND kind = 'post' AND target = :t", { s: todo.id, t: String(target.id) }));
});

test('set_title: plain text, trailing punctuation trimmed, 120 cap; empty is refused and the title kept', async () => {
  const before = P.ownedPost(alice.id, todo.id).title;
  let r = await call('set_title', { title: '  <b>Tax</b>   filing deadline for 2026?  ' });
  assert.deepEqual(r.json, { ok: true, text: 'Title set: "Tax filing deadline for 2026".' });
  assert.equal(P.ownedPost(alice.id, todo.id).title, 'Tax filing deadline for 2026');
  r = await call('set_title', { title: 'x'.repeat(300) });
  assert.equal(P.ownedPost(alice.id, todo.id).title.length, 120);
  r = await call('set_title', { title: ' ?! ' });
  assert.equal(r.status, 422);
  assert.equal(P.ownedPost(alice.id, todo.id).title.length, 120);
  P.updatePost(alice.id, P.ownedPost(alice.id, todo.id), { title: before });
});

test('set_parent: by exact title or id, clear words, ambiguity/unknown list candidates, guards', async () => {
  const dad = mk('Dad project'), kid = mk('Kid of current');
  const dup1 = mk('Same name'), dup2 = mk('same name');
  let r = await call('set_parent', { parent: ' dad PROJECT ' });
  assert.equal(r.json.text, `Parent set: this task is now under Dad project (#${dad.id}).`);
  assert.equal(P.ownedPost(alice.id, todo.id).parent_id, dad.id);
  r = await call('set_parent', { parent: String(dad.id) });
  assert.match(r.json.text, /now under Dad project/);
  for (const clear of ['', 'none', 'NULL', '0', 'Clear']) {
    await call('set_parent', { parent: 'Dad project' });
    r = await call('set_parent', { parent: clear });
    assert.equal(r.json.text, 'Parent cleared: this task is now top-level.');
    assert.equal(P.ownedPost(alice.id, todo.id).parent_id, null);
  }
  assert.equal((await call('set_parent', {})).json.text, 'Parent cleared: this task is now top-level.');
  r = await call('set_parent', { parent: 'same name' });
  assert.equal(r.status, 422);
  assert.match(r.json.message, new RegExp(`Several tasks are titled "same name": Same name \\(#${dup1.id}\\); same name \\(#${dup2.id}\\)\\. Use the id\\.`));
  r = await call('set_parent', { parent: 'Dad proj' });
  assert.match(r.json.message, new RegExp(`No task titled exactly "Dad proj"\\. Near matches: Dad project \\(#${dad.id}\\)\\. Use the exact title or the id\\.`));
  assert.equal((await call('set_parent', { parent: 'zzz-nothing' })).json.message, 'No task titled exactly "zzz-nothing".');
  assert.equal((await call('set_parent', { parent: '99999' })).json.message, 'No task with id 99999.');
  // hierarchy guard: self, and a cycle (a child of this todo as its parent)
  assert.match((await call('set_parent', { parent: String(todo.id) })).json.message, /own subtree/);
  await call('set_parent', { parent: '' });
  P.updatePost(alice.id, kid, { parent: todo.id });
  assert.match((await call('set_parent', { parent: 'Kid of current' })).json.message, /own subtree/);
  // done/archived show in labels
  P.setMeta(dad.id, '_todo_done', 1);
  P.updatePost(alice.id, P.ownedPost(alice.id, dad.id), { status: 'bp_archived' });
  assert.match((await call('set_parent', { parent: 'Dad project' })).json.text, new RegExp(`\\(#${dad.id}, done, archived\\)`));
  await call('set_parent', { parent: '' });
});

test('links: parent, children, backlinks, mentions - the MCP text format', async () => {
  const lone = mk('Lonely');
  const t2 = P.createPost(alice.id, 'todo', { title: 'Hub', status: 'publish' });
  let r = await call('links');
  assert.match(r.json.text, new RegExp(`^Task: Current \\(#${todo.id}\\)\\nParent: \\(none -- top-level\\)\\nChildren \\(1\\): Kid of current \\(#\\d+\\)\\nLinked from \\(0\\): \\(none\\)\\nMentioned in \\(0\\): \\(none\\)$`));
  P.updatePost(alice.id, P.ownedPost(alice.id, todo.id), { parent: t2.id });
  P.updatePost(alice.id, t2, { content: `<p>see <a class="bp-wikilink" data-bp-link="${todo.id}" data-bp-type="todo">Current</a></p>` });
  P.updatePost(alice.id, lone, { content: '<p>talks about Current stuff</p>' });
  const t3 = mk('Linker'); // the parent's link down is the tree, not a backlink: only Linker counts
  P.updatePost(alice.id, t3, { content: `<p>see <a class="bp-wikilink" data-bp-link="${todo.id}" data-bp-type="todo">Current</a></p>` });
  r = await call('links');
  assert.match(r.json.text, new RegExp(`Parent: Hub \\(#${t2.id}\\)`));
  assert.match(r.json.text, new RegExp(`Linked from \\(1\\): Linker \\[todo #${t3.id}\\]`));
  assert.match(r.json.text, new RegExp(`Mentioned in \\(\\d+\\): .*Lonely \\[todo #${lone.id}\\]`));
  P.updatePost(alice.id, P.ownedPost(alice.id, todo.id), { parent: 0 });
});

test('find: case-insensitive substring over this member\'s todos only; parent/done/archived tags; empty lists all; 40 cap', async () => {
  const p = mk('Find parent'), c = mk('Find child', { parent: p.id });
  P.setMeta(c.id, '_todo_done', 1);
  P.updatePost(alice.id, c, { status: 'bp_archived' });
  P.createPost(bob.id, 'todo', { title: 'Find bobs', status: 'publish' });
  let r = await call('find', { query: ' FIND ' });
  assert.equal(r.json.text, `#${p.id} Find parent\n#${c.id} Find child (under Find parent) [done] [archived]`);
  assert.equal((await call('find', { query: 'qqqq' })).json.text, 'No task title contains "qqqq".');
  assert.equal((await call('find')).status, 200);
  for (let i = 0; i < 42; i++) mk(`bulk ${i}`);
  r = await call('find', { query: 'bulk' });
  assert.equal(r.json.text.split('\n').length, 41);
  assert.match(r.json.text, /\n… 2 more; narrow the query\.$/);
});

test('a token whose todo was deleted gets 404 from the tools', async () => {
  const gone = mk('Gone');
  const marker = fakeBridge('normal');
  W.spawnWarm(alice.id, 4343, 'haiku', '', gone.id);
  const tok = (await until(() => { const s = spawns(marker); return s.length && s; }))[0].BP_CHAT_TOKEN;
  P.deletePost(alice.id, P.ownedPost(alice.id, gone.id), true);
  for (const t of ['note_append', 'set_parent', 'links']) assert.equal((await call(t, { text: 'x' }, { tok })).status, 404);
  W.stopWarm(4343);
  assert.equal((await call('links', {}, { tok })).status, 403, 'a revoked token (process gone) is refused');
});

test('project tools: gated like the todo tools; fullPath is validated; the member is the token\'s, never the body\'s', async () => {
  for (const t of ['project_list', 'project_step_add', 'project_step_done', 'project_task_add', 'project_task_done']) {
    assert.equal((await call(t, {}, { tok: '' })).status, 403, t);
    assert.equal((await call(t, {}, { tok: 'f'.repeat(48) })).status, 403, t);
    assert.equal((await call(t, {}, { ip: '10.1.2.3' })).status, 403, t);
  }
  assert.equal((await call('project_list', { user_id: bob.id })).json.text, 'No projects yet.');
  const r = await call('project_task_add', { fullPath: '../x', task: 'a', user_id: bob.id });
  assert.deepEqual([r.status, r.json.code], [422, 'bp_chat_tool']);
  assert.equal((await call('project_task_done', { fullPath: 'o/r', task: 'a' })).json.message, 'explanation is required (what was done)');
  // a path that is not one of the member's projects is a clean refusal
  const s = await call('project_task_add', { fullPath: 'o/r', task: 'a' });
  assert.deepEqual([s.status, s.json.code], [422, 'bp_chat_tool']);
  // the new names and the `step` field answer the same as the old ones (an older sandbox's MCP server still sends project_task_* / task)
  const r2 = await call('project_step_add', { fullPath: '../x', step: 'a', user_id: bob.id });
  assert.deepEqual([r2.status, r2.json.code, r2.json.message], [r.status, r.json.code, r.json.message]);
  assert.equal((await call('project_step_done', { fullPath: 'o/r', step: 'a' })).json.message, 'explanation is required (what was done)');
  assert.equal((await call('project_step_add', { fullPath: 'o/r', step: '  ' })).json.message, 'step is required');
  assert.equal((await call('project_task_add', { fullPath: 'o/r', task: '  ' })).json.message, 'step is required');
});

// The step tools write the task rows (lib/taskTree.js). No sandbox is configured in this test, so a bridge op could not succeed: the
// successes below prove none is called.
test('step tools: add lands as a child task of the project; done by number and by text; ambiguous and unknown text refuse with candidates; another member\'s project is refused', async () => {
  const R = await import('../../server/lib/registry.js');
  const T = await import('../../server/lib/taskTree.js');
  const proj = R.upsertEntry(alice.id, 'grp/steps-app', {});
  R.upsertEntry(bob.id, 'grp/bob-app', {});
  const root = T.rootFor(alice.id, 'grp/steps-app');
  const a1 = await call('project_step_add', { fullPath: 'grp/steps-app', step: 'write the tests' });
  assert.equal(a1.status, 200);
  const rows = T.listSteps(alice.id, root);
  assert.deepEqual(rows.map((x) => x.title), ['write the tests']);
  assert.equal(P.ownedPost(alice.id, rows[0].id).parent_id, root.id);
  assert.match(a1.json.text, new RegExp(`^Added step ${rows[0].id} to Steps App`));
  // a short name works too
  await call('project_step_add', { fullPath: 'steps-app', step: 'write the docs' });
  await call('project_step_add', { fullPath: 'grp/steps-app', step: 'ship it' });
  const ids = Object.fromEntries(T.listSteps(alice.id, root).map((x) => [x.title, x.id]));
  // ambiguous text: refused with the candidates and their numbers
  let d = await call('project_step_done', { fullPath: 'grp/steps-app', step: '  WRITE   the ', explanation: 'x' });
  assert.equal(d.status, 422);
  assert.match(d.json.message, /matches 2 open steps/);
  assert.ok(d.json.message.includes(`${ids['write the tests']}: write the tests`) && d.json.message.includes(`${ids['write the docs']}: write the docs`));
  // unknown text: refused, the open steps are listed
  d = await call('project_step_done', { fullPath: 'grp/steps-app', step: 'nothing like it', explanation: 'x' });
  assert.equal(d.status, 422);
  assert.ok(d.json.message.includes(`${ids['ship it']}: ship it`));
  // by text
  d = await call('project_step_done', { fullPath: 'grp/steps-app', step: 'the TESTS', explanation: 'done in test' });
  assert.equal(d.status, 200);
  assert.equal(T.showStep(alice.id, root, ids['write the tests']).state, 'done');
  assert.match(T.showStep(alice.id, root, ids['write the tests']).notes, /Done: done in test/);
  // by number
  d = await call('project_step_done', { fullPath: 'grp/steps-app', step: String(ids['ship it']), explanation: 'by number' });
  assert.equal(d.status, 200);
  assert.equal(T.showStep(alice.id, root, ids['ship it']).state, 'done');
  assert.match((await call('project_step_done', { fullPath: 'grp/steps-app', step: String(ids['ship it']), explanation: 'again' })).json.text, /^Already done/);
  assert.deepEqual(T.listSteps(alice.id, root).map((x) => x.title), ['write the docs']);
  // a step number of another project / member is not found
  const other = await call('project_step_done', { fullPath: 'grp/steps-app', step: String(todo.id), explanation: 'x' });
  assert.equal(other.status, 422);
  // another member's project is refused, and nothing was written under it
  const bobRoot = T.rootFor(bob.id, 'grp/bob-app');
  const x = await call('project_step_add', { fullPath: 'grp/bob-app', step: 'intruder' });
  assert.equal(x.status, 422);
  assert.deepEqual(T.listSteps(bob.id, bobRoot), []);
  void proj;
});

test('set-up gate: a member who is not set up gets 422 bp_2fa_required from the chat MCP tools; set up -> unchanged', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    const r = await call('links', {});
    assert.deepEqual([r.status, r.json.code], [422, 'bp_2fa_required']);
    db.run('UPDATE users SET totp_secret = :s, totp_confirmed_at = 5 WHERE id = :id', { s: 'x', id: alice.id });
    assert.equal((await call('links', {})).status, 200);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});
