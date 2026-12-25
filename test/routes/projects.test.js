import { FAKE_SECRET, fakeAgent, resetAgent, addUser, client, dir, freshDb, makeApp, mockFetch, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { opsReply } from '../../dev/stubs/fake-ops.js';
Object.assign(process.env, { MAM_GITHUB_CLIENT_ID: 'cid', MAM_GITHUB_CLIENT_SECRET: 'csecret', MAM_GITHUB_API: 'http://gh.test', MAM_GITHUB_OAUTH: 'http://oauth.test', MAM_RUNTIME: 'docker' });
// the fake agent of the current test: the project ops are POST /ops to it (the realistic mam-ops replies of dev/stubs/fake-ops.js)
let ag;
const realFetch = globalThis.fetch;
// the last /ops request as {op, args} (the agent saw the session user's own bearer)
// (the last op that is not a context delivery's source_list or a settings read's repo_key)
const lastSent = () => { const r = ag.opsCalls.filter((c) => c.op !== 'source_list' && c.op !== 'repo_key').at(-1); assert.equal(r.auth, 'Bearer ' + FAKE_SECRET); assert.ok(!('host' in r.args) && !('exec' in r.args)); return { op: r.op, args: r.args }; };
import { startFakeDocker } from '../docker-fake.js';
const db = await freshDb();
const fd = await startFakeDocker();
const RT = await import('../../server/lib/runtime/index.js');
const { seal } = await import('../../server/lib/seal.js');
const G = await import('../../server/lib/github.js');
let app, m, adm, cm, cadm, calls;
const repo = (id, owner, name, extra = {}) => ({ id, name, full_name: `${owner}/${name}`, owner: { login: owner, id: owner === 'octoalice' ? 1001 : 2002 }, html_url: `https://github.com/${owner}/${name}`, ssh_url: 'git@gh:o/n.git', clone_url: 'https://gh/o/n.git', description: '', archived: false, pushed_at: '', ...extra });
before(async () => {
  app = await makeApp();
  m = await addUser(); adm = await addUser({ role: 'admin' });
  const { setTier } = await import('../../server/lib/tiers.js'); // the default low tier caps projects (lib/caps.js); this file registers more
  setTier(m.id, 'unlimited'); setTier(adm.id, 'unlimited');
  cm = client(app, await sessionFor(m)); cadm = client(app, await sessionFor(adm));
  for (const u of [m, adm]) { db.setUserKv(u.id, 'github_token', seal('gho_t')); db.setUserKv(u.id, 'github', { login: 'octoalice', id: 1001 }); }
});
after(async () => { await app.close(); await fd.close(); });
beforeEach(() => {
  calls = []; process.env.MAM_RUNTIME = 'docker'; fd.reset(); RT.resetCache(); ag = fakeAgent({ ops: opsReply }).install();
  for (const u of [m, adm]) fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' }); G.dropRepoCache(m.id); G.dropRepoCache(adm.id);
  mockFetch(mock, async (r) => {
    if (r.url.pathname === '/ops') { const f = await realFetch(r.url, { method: r.method, headers: r.headers, body: JSON.stringify(r.body) }); return [f.status, await f.json()]; } // the member's own agent
    if (r.url.pathname === '/exec') return [200, { ok: true, code: 0, out: [], timed_out: false }]; // the sandbox wake probe (exec.js), not GitHub
    calls.push(r);
    const k = `${r.method} ${r.url.pathname}`;
    const first = r.url.searchParams.get('page') === '1';
    const t = {
      'GET /user': [200, { login: 'octoalice', id: 1001, html_url: 'https://github.com/octoalice' }],
      'GET /user/orgs': [200, first ? [{ id: 2002, login: 'acme' }] : []],
      'GET /user/repos': [200, first ? [repo(11, 'octoalice', 'notes'), repo(12, 'acme', 'tools')] : []],
      'POST /user/repos': [201, repo(99, 'octoalice', r.body?.name)],
      'PATCH /repos/octoalice/notes': [200, r.body],
      'POST /repos/octoalice/notes/transfer': [202, {}],
    };
    return t[k] || (k.startsWith('PUT /repos/') ? [201, {}] : [404, { message: 'Not Found' }]);
  });
});
afterEach(() => { mock.restoreAll(); resetAgent(); });
const base = '/api/bp/v1/projects';

test('tree/create/edit/transfer are member routes over the member\'s own GitHub', async () => {
  const t = await cm('GET', `${base}/tree`);
  assert.equal(t.status, 200);
  assert.deepEqual(t.body.groups, []); // folders come from registry paths only, never GitHub owners
  assert.deepEqual(t.body.projects, []);
  assert.deepEqual(t.body.github_repos.map((p) => p.full_path), ['octoalice/notes', 'acme/tools']);
  assert.equal(t.body.github, true);
  const c = await cm('POST', `${base}/create`, { name: 'Fresh', namespace_id: 1001 });
  assert.deepEqual([c.status, c.body.full_path], [200, 'octoalice/fresh']);
  assert.deepEqual((await cm('POST', `${base}/11/edit`, { name: 'Notes', archived: false })).body, { ok: true });
  assert.deepEqual((await cm('POST', `${base}/11/transfer`, { namespace_id: 2002 })).body, { ok: true, full_path: 'acme/notes' });
});

test('create with missing fields is 400 bp_bad; transfer to a foreign namespace is 400', async () => {
  let r = await cm('POST', `${base}/create`, { name: '   ' });
  assert.deepEqual([r.status, r.body.code], [400, 'bp_bad']);
  r = await cm('POST', `${base}/create`, { name: 'x', parent: 987654 }); // a parent that is none of the member's tasks
  assert.deepEqual([r.status, r.body.code], [400, 'bp_bad']);
  assert.equal((await cm('POST', `${base}/11/transfer`, { namespace_id: 9 })).status, 400);
  assert.equal((await cm('POST', `${base}/11/transfer`, {})).status, 400);
});

test('without a GitHub connection the member routes are 403 bp_gh_not_connected', async () => {
  const other = await addUser();
  const r = await client(app, await sessionFor(other))('GET', `${base}/tree`);
  assert.deepEqual([r.status, r.body.code], [403, 'bp_gh_not_connected']);
});

test('bridge-backed routes are 403 bp_feature_off for a member', async () => {
  for (const [meth, url] of [['GET', `${base}/active-host?project=p`], ['POST', `${base}/active-host`], ['GET', `${base}/files?project=p`], ['GET', `${base}/file?project=p&path=a`]]) {
    const r = await cm(meth, url, meth === 'POST' ? { project: 'p', host: 'sandbox' } : undefined);
    assert.deepEqual([r.status, r.body.code], [403, 'bp_feature_off'], url);
  }
});

test('active-host: set (allowlist), get, and 400 for an unknown host or missing project', async () => {
  assert.deepEqual((await cadm('GET', `${base}/active-host?project=grp/p`)).body, { host: '' });
  assert.deepEqual((await cadm('POST', `${base}/active-host`, { project: 'grp//p/', host: 'sandbox' })).body, { ok: true, host: 'sandbox' });
  assert.deepEqual((await cadm('GET', `${base}/active-host?project=grp/p`)).body, { host: 'sandbox' });
  for (const body of [{ project: 'p', host: 'evil' }, { host: 'sandbox' }, { project: 'p' }]) {
    const r = await cadm('POST', `${base}/active-host`, body);
    assert.deepEqual([r.status, r.body.code], [400, 'bp_bad_host']);
  }
});

test('member-login mode: a member lists the files of THEIR OWN sandbox (target from their uid); no session is refused', async () => {
  const keep = process.env.MAM_CHAT_AUTH; process.env.MAM_CHAT_AUTH = 'member';
  try {
    assert.equal((await cm('POST', `${base}/registry`, { project: 'octoalice/ml' })).status, 200);
    assert.equal((await cm('GET', `${base}/files?project=octoalice/ml&host=sandbox`)).status, 200);
    assert.equal((await cm('POST', `${base}/active-host`, { project: 'notes', host: 'sandbox' })).status, 200);
    assert.deepEqual((await cm('GET', `${base}/files?project=octoalice/ml&host=evil`)).body.code, 'bp_feature_off', 'another host is admin-only');
    const wakes = fd.calls(/POST \/containers\/create/).length;
    fd.containers.clear(); RT.resetCache(); // stopped sandbox: the project ops wake it
    assert.equal((await cm('GET', `${base}/files?project=octoalice/ml&host=sandbox`)).status, 200);
    assert.ok(fd.calls(/POST \/containers\/create/).length > wakes);
    const anon = await app.inject({ method: 'GET', url: `${base}/files?project=octoalice/ml&host=sandbox` });
    assert.ok([401, 403].includes(anon.statusCode));
  } finally { if (keep === undefined) delete process.env.MAM_CHAT_AUTH; else process.env.MAM_CHAT_AUTH = keep; }
});

test('the four projects/todo* routes (the steps file) are 410 bp_steps_file_gone for a member and for an admin, and make NO /ops call', async () => {
  const before = ag.opsCalls.length, wakes = fd.calls(/POST \/containers\/create/).length;
  for (const c of [cm, cadm]) {
    for (const [meth, url, body] of [['GET', `${base}/todo?project=notes&host=sandbox`], ['POST', `${base}/todo`, { project: 'notes', host: 'sandbox', content: 'c', base: 'b' }], ['POST', `${base}/todo/archive`, { project: 'notes', host: 'sandbox', todo: 't', task: 'k' }], ['POST', `${base}/todo/migrate`, { project: 'notes', host: 'sandbox' }]]) {
      const r = await c(meth, url, body);
      assert.deepEqual([r.status, r.body.code], [410, 'bp_steps_file_gone'], `${meth} ${url}`);
    }
  }
  const anon = await app.inject({ method: 'GET', url: `${base}/todo?project=notes` });
  assert.ok([401, 403].includes(anon.statusCode), 'a signed-out caller is still refused first');
  assert.equal(ag.opsCalls.length, before, 'no /ops call');
  assert.equal(fd.calls(/POST \/containers\/create/).length, wakes, 'no sandbox woken');
});

test('an agent that cannot be reached or answers badly is a 422 (never 5xx) on bridge-backed routes', async () => {
  await cadm('POST', `${base}/registry`, { project: 'docs/bad' });
  ag.set({ opsRaw: 'not json at all' });
  const r = await cadm('GET', `${base}/files?project=docs/bad`);
  assert.deepEqual([r.status, r.body.code], [422, 'mam_exec_failed']);
});

test('a sandbox that cannot run the op yet is the retryable 422 mam_ops_updating, not a failed save', async () => {
  process.env.MAM_OPS_RETRY_MS = '1';
  try {
    await cadm('POST', `${base}/registry`, { project: 'docs/upd' });
    ag.set({ opsStatus: 404 });
    const r = await cadm('GET', `${base}/files?project=docs/upd`);
    assert.deepEqual([r.status, r.body.code], [422, 'mam_ops_updating']);
    assert.ok(ag.opsCalls.length > 1, 'retried');
  } finally { delete process.env.MAM_OPS_RETRY_MS; }
});

// the open steps of a project: its child tasks in order (titles), by the project id the create route answered (minus the task id)
const stepTitles = (pid) => db.all("SELECT title FROM posts WHERE parent_id = :p AND type = 'todo' ORDER BY menu_order, id", { p: -pid }).map((r) => r.title);

test('projects/create: step text becomes child tasks of the new project\'s task, in order, nested ones under their step; none given = no steps', async () => {
  ag.set({ ops: (op) => (op === 'project_create' ? { ok: true, created: true } : { ok: false, error: 'unexpected ' + op }) });
  const r = await cm('POST', `${base}/create`, { name: 'Steps proj', folder: '', todo: '- [ ] first\n  - [ ] inner\n- [ ] second\n- [ ] third\n' });
  assert.equal(r.status, 200);
  assert.deepEqual(stepTitles(r.body.id), ['first', 'second', 'third']);
  const first = db.get("SELECT id FROM posts WHERE parent_id = :p AND title = 'first'", { p: -r.body.id }).id;
  assert.deepEqual(db.all('SELECT title FROM posts WHERE parent_id = :p', { p: first }).map((x) => x.title), ['inner']);
  const files = ag.opsCalls.filter((x) => x.op === 'project_create').pop().args.files;
  assert.ok(!('ToDo.md' in files));
  const none = await cm('POST', `${base}/create`, { name: 'No steps', folder: '' });
  assert.deepEqual(stepTitles(none.body.id), []);
});

test('projects/create: an adopted folder gets no steps and no file', async () => {
  ag.set({ ops: (op) => (op === 'project_create' ? { ok: true, created: false, adopted: true } : { ok: false, error: 'unexpected ' + op }) });
  const r = await cm('POST', `${base}/create`, { name: 'Adopted one', folder: 'inbox', todo: '- [ ] should not appear\n' });
  assert.deepEqual([r.body.ok, r.body.adopted], [true, true]);
  assert.deepEqual(stepTitles(r.body.id), []);
});

test('projects/create with from_todo: the todo chat history goes along as todo-chat.md and analysing it is the first task', async () => {
  const P = await import('../../server/lib/posts.js');
  ag.set({ ops: (op) => (op === 'project_create' ? { ok: true, created: true } : { ok: false, error: 'unexpected ' + op }) });
  const t = P.createPost(m.id, 'todo', { title: 'Coffee machine' });
  const S = await import('../../server/chat/store.js');
  P.setMeta(S.resolveOrCreate(m.id, t.id), '_bp_chat_transcript', [{ role: 'user', content: 'Which machine?', ts: '2026-12-13 10:00:00' }, { role: 'assistant', content: 'Four best choices: A, B, C, D.', ts: '2026-12-13 10:00:05' }]);
  const r = await cm('POST', `${base}/create`, { name: 'Coffee machine', folder: '', todo: '- [ ] Coffee machine\n', from_todo: t.id });
  assert.equal(r.status, 200);
  const files = ag.opsCalls.filter((x) => x.op === 'project_create').pop().args.files;
  assert.match(files['todo-chat.md'], /^# Chat history of the task "Coffee machine"/);
  assert.match(files['todo-chat.md'], /## Member \(2026-12-13 10:00:00\)\n\nWhich machine\?\n\n## Assistant \(2026-12-13 10:00:05\)\n\nFour best choices: A, B, C, D\.\n$/);
  assert.ok(!('ToDo.md' in files) && !('ToDo.txt' in files), 'no steps file');
  const st = stepTitles(r.body.id);
  assert.equal(st.length, 2); assert.match(st[0], /^Read todo-chat\.md /); assert.equal(st[1], 'Coffee machine');
  // another member's todo, a todo without chat, a bad id: an ordinary project, no file
  const other = await addUser(); const ot = P.createPost(other.id, 'todo', { title: 'theirs' });
  P.setMeta(S.resolveOrCreate(other.id, ot.id), '_bp_chat_transcript', [{ role: 'user', content: 'secret' }]);
  const bare = P.createPost(m.id, 'todo', { title: 'no chat' });
  let n = 0;
  for (const id of [ot.id, bare.id, 'x', 0]) {
    const r2 = await cm('POST', `${base}/create`, { name: 'Plain ' + (++n), folder: '', todo: '- [ ] one\n', from_todo: id });
    assert.equal(r2.status, 200);
    const f2 = ag.opsCalls.filter((x) => x.op === 'project_create').pop().args.files;
    assert.ok(!('todo-chat.md' in f2) && !/todo-chat/.test(JSON.stringify(f2)), String(id));
    assert.deepEqual(stepTitles(r2.body.id), ['one']);
  }
});

test('projects/create with a folder: a local project via the project_create op, registered, id is the negative registry id', async () => {
  ag.set({ ops: (op) => (op === 'project_create' ? { ok: true, created: true } : { ok: false, error: 'unexpected ' + op }) });
  const r = await cm('POST', `${base}/create`, { name: 'My New App', folder: 'lab/sub', description: 'about', todo: '- [ ] seeded\n' });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.ok, r.body.full_path, r.body.adopted], [true, 'lab/sub/my-new-app', false]);
  assert.ok(r.body.id < 0);
  const sent = ag.opsCalls.find((c) => c.op === 'project_create');
  assert.equal(sent.args.fullPath, 'lab/sub/my-new-app');
  assert.deepEqual(Object.keys(sent.args.files).sort(), ['.claude/settings.json', '.gitignore', 'CLAUDE.md', 'README.md']);
  assert.match(sent.args.files['CLAUDE.md'], /`mam-task list`/);
  assert.ok(!/ToDo/.test(JSON.stringify(sent.args.files)), 'nothing in the scaffold mentions a steps file');
  assert.deepEqual(stepTitles(r.body.id), ['seeded']);
  assert.ok(!/wiki/i.test(sent.args.files['CLAUDE.md']));
  const top = await cm('POST', `${base}/create`, { name: 'Solo', folder: '' });
  assert.deepEqual([top.body.ok, top.body.full_path], [true, 'solo']);
  const tree = await cm('GET', `${base}/tree`);
  assert.ok(tree.body.projects.some((p) => p.full_path === 'lab/sub/my-new-app' && p.registry && p.id === r.body.id));
  assert.ok(tree.body.groups.some((g) => g.full_path === 'lab/sub' && !('kind' in g)));
});

test('projects/create with a folder: a bad folder is 400, a duplicate is 409, a failing op registers nothing', async () => {
  ag.set({ ops: (op) => (op === 'project_create' ? { ok: false, error: 'project already exists' } : { ok: true }) });
  for (const folder of ['../x', 'a b', 'a/./b']) assert.equal((await cm('POST', `${base}/create`, { name: 'p', folder })).status, 400, folder);
  const bad = await cm('POST', `${base}/create`, { name: 'boom', folder: 'f2' });
  assert.deepEqual([bad.status, bad.body.code], [422, 'bp_bridge_failed']);
  assert.match(bad.body.message, /already exists/);
  const tree = await cm('GET', `${base}/tree`);
  assert.ok(!tree.body.projects.some((p) => p.full_path === 'f2/boom'));
  ag.set({ ops: () => ({ ok: true, created: true }) });
  assert.equal((await cm('POST', `${base}/create`, { name: 'dup', folder: 'f3' })).status, 200);
  const dup = await cm('POST', `${base}/create`, { name: 'dup', folder: 'f3' });
  assert.deepEqual([dup.status, dup.body.code], [409, 'bp_exists']);
});

test('tree: a registry project that is also a GitHub repo keeps the repo id and leaves github_repos; the rest stay listed there', async () => {
  const u = await addUser(); db.setUserKv(u.id, 'github_token', seal('gho_t')); db.setUserKv(u.id, 'github', { login: 'octoalice', id: 1001 });
  fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  const c = client(app, await sessionFor(u));
  assert.equal((await c('POST', `${base}/registry`, { project: 'octoalice/notes' })).status, 200);
  const t = await c('GET', `${base}/tree`);
  assert.deepEqual(t.body.projects.map((p) => [p.full_path, p.id, p.registry]), [['octoalice/notes', 11, true]]);
  assert.deepEqual(t.body.groups.map((g) => g.full_path), ['octoalice']);
  assert.deepEqual(t.body.github_repos.map((p) => p.full_path), ['acme/tools']);
  assert.deepEqual(Object.keys(t.body.github_repos[0]).sort(), ['archived', 'clone_url', 'full_path', 'id', 'name', 'owner', 'web_url']);
});

test('projects/create: an adopted folder is registered; clone_url clones through project_clone, a failed clone unregisters and reports git\'s error', async () => {
  ag.set({ ops: (op) => (op === 'project_create' ? { ok: true, created: false, adopted: true } : { ok: false, error: 'unexpected ' + op }) });
  const ad = await cadm('POST', `${base}/create`, { name: 'old repo', folder: 'inbox' });
  assert.deepEqual([ad.body.ok, ad.body.full_path, ad.body.adopted], [true, 'inbox/old-repo', true]);
  const url = 'git@git.example.com:/team/app.git';
  ag.set({ ops: (op) => (op === 'project_clone' ? { ok: true, cloned: true } : { ok: false, error: 'unexpected ' + op }) });
  const cl = await cadm('POST', `${base}/create`, { name: 'app', folder: 'work', clone_url: url });
  assert.deepEqual([cl.body.ok, cl.body.full_path, cl.body.cloning], [true, 'work/app', true]);
  for (const end = Date.now() + 3000; Date.now() < end && !ag.opsCalls.some((c) => c.op === 'project_clone' && c.args.fullPath === 'work/app'); ) await new Promise((r) => setTimeout(r, 25));
  const sent = ag.opsCalls.find((c) => c.op === 'project_clone' && c.args.fullPath === 'work/app');
  assert.equal(sent.args.cloneUrl, url);
  assert.equal((await cadm('GET', `${base}/settings?project=work/app`)).body.remote, url);
  ag.set({ ops: (op) => (op === 'project_clone' ? { ok: false, error: 'could not clone work/bad on sandbox' } : { ok: true, reachable: false, error: 'Permission denied (publickey).' }) });
  const bad = await cadm('POST', `${base}/create`, { name: 'bad', folder: 'work', clone_url: url }); // (the clone runs in the background: a failure is the project's not-cloned state, not an error of the create)
  assert.deepEqual([bad.status, bad.body.cloning], [200, true]);
  assert.equal((await cadm('GET', `${base}/settings?project=work/bad`)).body.registered, true, 'the record stays with its address: Clone it again');
  const inv = await cadm('POST', `${base}/create`, { name: 'x', folder: 'work', clone_url: 'file:///etc' });
  assert.deepEqual([inv.status, inv.body.code], [422, 'bp_bad_remote']);
});

test('projects/file: a download (attachment, octet-stream, nosniff); own project only; a path is required', async () => {
  await cadm('POST', `${base}/registry`, { project: 'docs/dl' });
  ag.set({ ops: () => ({ ok: true, name: 'my "a".bin', size: 3, data: Buffer.from([0, 255, 7]).toString('base64') }) });
  const r = await cadm('GET', `${base}/file?project=docs/dl&path=${encodeURIComponent('sub/my "a".bin')}`);
  assert.equal(r.status, 200);
  assert.deepEqual([...r.raw], [0, 255, 7]);
  assert.equal(r.headers['content-type'], 'application/octet-stream');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['content-disposition'], `attachment; filename="my _a_.bin"; filename*=UTF-8''my%20_a_.bin`);
  assert.deepEqual(lastSent(), { op: 'project_file', args: { fullPath: 'docs/dl', path: 'sub/my "a".bin', projectDir: '/home/mam/projects/docs/dl' } });
  assert.equal((await cadm('GET', `${base}/file?project=docs/dl`)).status, 400);
  assert.equal((await cadm('GET', `${base}/file?project=nobody/knows&path=a`)).status, 404);
  ag.set({ ops: () => ({ ok: false, error: 'no such file in the project' }) });
  assert.equal((await cadm('GET', `${base}/file?project=docs/dl&path=a`)).body.code, 'bp_bridge_failed');
});

test('projects/file?inline=1: the same handler; fixed type map, nosniff, CSP sandbox, no attachment; the same refusals as the download', async () => {
  await cadm('POST', `${base}/registry`, { project: 'docs/pv' });
  const send = (name, bytes = 'hi', extra = {}) => ag.set({ ops: () => ({ ok: true, name, size: Buffer.byteLength(bytes), data: Buffer.from(bytes).toString('base64'), ...extra }) });
  const get = (path, q = '') => cadm('GET', `${base}/file?project=docs/pv&path=${encodeURIComponent(path)}&inline=1${q}`);
  const want = { 'a.png': 'image/png', 'a.JPG': 'image/jpeg', 'a.svg': 'image/svg+xml', 'a.mp4': 'video/mp4', 'a.mov': 'video/quicktime', 'a.mp3': 'audio/mpeg', 'a.flac': 'audio/flac',
    'a.md': 'text/plain; charset=utf-8', 'x/a.html': 'text/plain; charset=utf-8', 'a.htm': 'text/plain; charset=utf-8', 'a.xml': 'text/plain; charset=utf-8', 'Dockerfile': 'text/plain; charset=utf-8',
    'LICENSE': 'text/plain; charset=utf-8', 'a.json': 'text/plain; charset=utf-8' };
  for (const [path, type] of Object.entries(want)) {
    send(path.split('/').pop(), '<script>alert(1)</script>');
    const r = await get(path);
    assert.equal(r.status, 200, path);
    assert.equal(r.headers['content-type'], type, path);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['content-security-policy'], "sandbox; default-src 'none'");
    assert.equal(r.headers['cache-control'], 'private, no-store');
    assert.equal(r.headers['content-disposition'], undefined);
    assert.equal(r.headers['x-file-size'], '25');
  }
  assert.equal((await get('a.zip')).status, 415); // a known binary / unknown extension: no preview
  assert.equal((await get('a.exe')).status, 415);
  // max: passed to the op, capped at the download limit; a cut says so
  send('big.txt', 'abcd', { truncated: true, total: 900000 });
  const cut = await get('big.txt', '&max=524288');
  assert.deepEqual([cut.headers['x-preview-truncated'], cut.headers['x-file-size'], cut.raw.length], ['1', '900000', 4]);
  assert.equal(lastSent().args.max, 524288);
  await get('big.txt', '&max=999999999'); assert.equal(lastSent().args.max, 10 * 1024 * 1024);
  await get('big.txt', '&max=-5'); assert.ok(!('max' in lastSent().args));
  await get('big.txt', '&max=abc'); assert.ok(!('max' in lastSent().args));
  await cadm('GET', `${base}/file?project=docs/pv&path=big.txt&max=5`); assert.ok(!('max' in lastSent().args)); // max is a preview flag only
  // the download itself is unchanged
  send('a.html', '<b>x</b>');
  const dl = await cadm('GET', `${base}/file?project=docs/pv&path=a.html`);
  assert.deepEqual([dl.headers['content-type'], /^attachment/.test(dl.headers['content-disposition']), dl.headers['content-security-policy']], ['application/octet-stream', true, undefined]);
  // the same refusals: path required, not your project, hidden file with Show hidden files off (download too), the op's own (outside the project, too large)
  assert.equal((await cadm('GET', `${base}/file?project=docs/pv&inline=1`)).status, 400);
  assert.equal((await cadm('GET', `${base}/file?project=nobody/knows&path=a.png&inline=1`)).status, 404);
  assert.notEqual((await cm('GET', `${base}/file?project=docs/pv&path=a.png&inline=1`)).status, 200); // another member's project
  for (const p of ['.gitignore', '.claude/notes.md', 'ToDo.md', 'CLAUDE.md', 'src/.hidden/a.txt']) {
    assert.equal((await get(p)).status, 404, p);
    assert.equal((await cadm('GET', `${base}/file?project=docs/pv&path=${encodeURIComponent(p)}`)).status, 404, p);
  }
  assert.equal((await get('README.md')).status, 200);
  assert.equal((await cadm('PUT', `${base}/settings`, { project: 'docs/pv', show_hidden: true })).body.show_hidden, true);
  send('.gitignore', 'node_modules\n');
  assert.equal((await get('.gitignore')).status, 200);
  for (const error of ['invalid file path', 'that file is outside the project', 'that file is too large to download here (11.0 MB; the limit is 10 MB)']) {
    ag.set({ ops: () => ({ ok: false, error }) });
    const r = await get('a.png');
    assert.deepEqual([r.status, r.body.code, r.body.message], [422, 'bp_bridge_failed', error]);
  }
});

test('projects/files: sizes for the preview limits, only for the paths shown', async () => {
  await cadm('POST', `${base}/registry`, { project: 'docs/sz' });
  ag.set({ ops: () => ({ ok: true, files: ['.gitignore', 'README.md', 'a.png', 'ToDo.md'], sizes: [3, 10, 20, 7], truncated: false }) });
  const r = await cadm('GET', `${base}/files?project=docs/sz`);
  assert.deepEqual([r.body.files, r.body.sizes, r.body.hidden], [['README.md', 'a.png'], { 'README.md': 10, 'a.png': 20 }, 2]);
  ag.set({ ops: () => ({ ok: true, files: ['a'], sizes: [1, 2], truncated: false }) }); // a mismatched list is ignored
  assert.equal((await cadm('GET', `${base}/files?project=docs/sz`)).body.sizes, undefined);
  ag.set({ ops: () => ({ ok: true, files: ['.gitignore', 'README.md', 'a.png'], sizes: [1, 1, 1], mtimes: [5, 1700000000, -1], truncated: false }) }); // mtimes: a map of the shown paths with a known time
  const rm = await cadm('GET', `${base}/files?project=docs/sz`);
  assert.deepEqual(rm.body.mtimes, { 'README.md': 1700000000 });
});

test('projects/files: the member\'s project only; shapes {files, truncated}; unknown project is 404', async () => {
  await cadm('POST', `${base}/registry`, { project: 'docs/handbook' });
  ag.set({ ops: opsReply });
  const r = await cadm('GET', `${base}/files?project=docs/handbook`);
  assert.deepEqual([r.status, r.body], [200, { files: ['README.md', 'docs/a.md'], truncated: false, hidden: 3 }]); // internal files stay out by default
  ag.set({ ops: () => ({ ok: true, files: ['.claude/skills/x/SKILL.md', '.gitignore', 'CLAUDE.md', 'README.md', 'ToDo.md', 'docs/.keep', 'docs/README.md', 'src/a.js'], truncated: false }) });
  assert.deepEqual((await cadm('GET', `${base}/files?project=docs/handbook`)).body, { files: ['README.md', 'docs/README.md', 'src/a.js'], truncated: false, hidden: 5 });
  assert.equal((await cadm('PUT', `${base}/settings`, { project: 'docs/handbook', show_hidden: true })).body.show_hidden, true);
  assert.equal((await cadm('GET', `${base}/files?project=docs/handbook`)).body.files.length, 8); // the project's "Show hidden files" setting
  assert.equal((await cadm('PUT', `${base}/settings`, { project: 'docs/handbook', name_depth: 0 })).body.show_hidden, true); // other saves leave it
  ag.set({ ops: opsReply });
  assert.deepEqual(lastSent(), { op: 'project_files', args: { fullPath: 'docs/handbook', projectDir: '/home/mam/projects/docs/handbook' } });
  assert.equal((await cadm('GET', `${base}/files?project=nobody/knows`)).status, 404);
  assert.equal((await cadm('GET', `${base}/files`)).status, 400);
  ag.set({ ops: () => ({ ok: false, error: 'the project folder is not in your workspace yet' }) });
  const miss = await cadm('GET', `${base}/files?project=docs/handbook`);
  assert.deepEqual([miss.status, miss.body.gone, miss.body.files], [200, true, []]); // a registered folder that is not in the workspace: the task says so (lib/folderGone.js), not an error
  ag.set({ ops: () => ({ ok: false, error: 'the workspace is busy' }) });
  assert.deepEqual([(await cadm('GET', `${base}/files?project=docs/handbook`)).status, (await cadm('GET', `${base}/files?project=docs/handbook`)).body.code], [422, 'bp_bridge_failed']); // any other failure stays an error
  assert.equal((await cm('GET', `${base}/files?project=docs/handbook`)).status, 403);
});

test('projects/files: the links map of the .url files shown; projects/links is quiet; move + delete: same project rules, the workspace\'s own files refused', async () => {
  await cadm('POST', `${base}/registry`, { project: 'docs/lk' });
  ag.set({ ops: () => ({ ok: true, files: ['links/a.url', '.hid/b.url', 'README.md'], sizes: [1, 1, 1], truncated: false, links: { 'links/a.url': 'https://a.example/x', '.hid/b.url': 'https://b.example/', 'bad': 5 } }) });
  assert.deepEqual((await cadm('GET', `${base}/files?project=docs/lk`)).body.links, { 'links/a.url': 'https://a.example/x' }, 'a hidden path and a non-string url are left out');
  ag.set({ ops: () => ({ ok: true, added: 2, paths: ['links/x.url', 'links/y.url'] }) });
  assert.deepEqual((await cadm('GET', `${base}/links?project=docs/lk`)).body, { ok: true, added: 2, paths: ['links/x.url', 'links/y.url'] });
  assert.deepEqual(lastSent(), { op: 'project_links', args: { fullPath: 'docs/lk', projectDir: '/home/mam/projects/docs/lk' } });
  ag.set({ ops: () => ({ ok: false, error: 'the project folder is not in your workspace yet' }) });
  assert.deepEqual((await cadm('GET', `${base}/links?project=docs/lk`)).body, { ok: true, added: 0, paths: [] }, 'a not-yet-cloned project is quiet');
  assert.equal((await cadm('GET', `${base}/links?project=nobody/knows`)).status, 404);
  ag.set({ ops: opsReply });
  let r = await cadm('POST', `${base}/file/move`, { project: 'docs/lk', from: 'links/a.url', to: 'refs/a.url' });
  assert.deepEqual([r.status, r.body], [200, { ok: true, moved: true, to: 'refs/a.url' }]);
  assert.deepEqual(lastSent(), { op: 'project_move', args: { fullPath: 'docs/lk', projectDir: '/home/mam/projects/docs/lk', from: 'links/a.url', to: 'refs/a.url' } });
  r = await cadm('POST', `${base}/file/delete`, { project: 'docs/lk', path: 'links/a.url' });
  assert.deepEqual([r.status, r.body], [200, { ok: true, deleted: true, files: 1 }]);
  const n = ag.opsCalls.length;
  for (const [route, b] of [['move', { from: 'ToDo.md', to: 'x.md' }], ['move', { from: 'a.md', to: 'CLAUDE.md' }], ['delete', { path: 'ToDo.txt' }], ['move', { from: '.claude/a', to: 'a' }], ['delete', { path: 'src/.hidden/x' }]]) {
    r = await cadm('POST', `${base}/file/${route}`, { project: 'docs/lk', ...b });
    assert.deepEqual([r.status, r.body.message], [422, 'That file belongs to the workspace.'], JSON.stringify(b));
  }
  for (const [route, b] of [['move', { from: 'a' }], ['move', { to: 'a' }], ['delete', {}], ['delete', { path: 'a\0b' }]]) assert.equal((await cadm('POST', `${base}/file/${route}`, { project: 'docs/lk', ...b })).status, 400, JSON.stringify(b));
  assert.equal((await cadm('POST', `${base}/file/delete`, { project: 'nobody/knows', path: 'a' })).status, 404);
  assert.equal((await cadm('POST', `${base}/file/delete`, { project: 'docs/lk', path: 'a' }, { nonce: '' })).status, 403, 'CSRF');
  assert.equal(ag.opsCalls.length, n, 'no refused request reached the sandbox');
  assert.equal((await cadm('PUT', `${base}/settings`, { project: 'docs/lk', show_hidden: true })).body.show_hidden, true);
  assert.equal((await cadm('POST', `${base}/file/delete`, { project: 'docs/lk', path: '.claude/a' })).status, 200, 'Show hidden files lifts the hidden rule');
  assert.equal((await cadm('POST', `${base}/file/delete`, { project: 'docs/lk', path: 'ToDo.md' })).status, 422, 'never the workspace files');
  ag.set({ ops: () => ({ ok: false, error: 'something with that name already exists' }) });
  r = await cadm('POST', `${base}/file/move`, { project: 'docs/lk', from: 'a', to: 'b' });
  assert.deepEqual([r.status, r.body.code, r.body.message], [422, 'bp_bridge_failed', 'something with that name already exists']);
});

test('projects/link: saves the remote and runs repo_link; owner scoped, bad remote 422, unregistered 404; a settings remote change links too', async () => {
  ag.set({ ops: opsReply });
  await cadm('PUT', `${base}/settings`, { project: 'link/one', name_depth: 0 });
  const ok = await cadm('POST', `${base}/link`, { project: 'link/one', remote: 'git@git.example.com:/a/b.git' });
  assert.deepEqual([ok.status, ok.body.linked, ok.body.pushed, ok.body.remote], [200, true, true, 'git@git.example.com:/a/b.git']);
  assert.deepEqual(ag.opsCalls.filter((c) => c.op === 'repo_link').at(-1).args, { fullPath: 'link/one', projectDir: '/home/mam/projects/link/one', url: 'git@git.example.com:/a/b.git', own_key: false });
  assert.equal((await cadm('GET', `${base}/settings?project=link/one`)).body.remote, 'git@git.example.com:/a/b.git');
  const hist = await cadm('POST', `${base}/link`, { project: 'link/one', remote: 'git@h.example.com:/history.git' });
  assert.deepEqual([hist.body.pushed, hist.body.reason], [false, 'the remote already has history']);
  const n = ag.opsCalls.length;
  for (const remote of ['', '-oProxyCommand=x', 'file:///etc/passwd']) assert.equal((await cadm('POST', `${base}/link`, { project: 'link/one', remote })).status, 422, remote);
  assert.equal((await cadm('POST', `${base}/link`, { project: 'nobody/knows', remote: 'git@h:/a/b.git' })).status, 404);
  assert.equal((await cadm('POST', `${base}/link`, { remote: 'git@h:/a/b.git' })).status, 400);
  assert.equal(ag.opsCalls.length, n);
  assert.equal((await cm('POST', `${base}/link`, { project: 'link/one', remote: 'git@h:/a/b.git' })).status, 403); // not an admin sandbox user
  const s = await cadm('PUT', `${base}/settings`, { project: 'link/one', remote: 'git@git.example.com:/c/d.git' });
  assert.deepEqual([s.body.link.linked, s.body.link.pushed], [true, true]);
  ag.set({ ops: () => ({ ok: false, error: 'boom' }) });
  const f = await cadm('PUT', `${base}/settings`, { project: 'link/one', remote: 'git@git.example.com:/e/f.git' });
  assert.deepEqual([f.status, f.body.remote, f.body.link.linked], [200, 'git@git.example.com:/e/f.git', false]); // the save stands
  // the same address again: no link op, unless the page asks for the retry (`link: true`, after a link that failed)
  assert.equal((await cadm('PUT', `${base}/settings`, { project: 'link/one', remote: 'git@git.example.com:/e/f.git' })).body.link, undefined);
  ag.set({ ops: opsReply });
  const again = await cadm('PUT', `${base}/settings`, { project: 'link/one', remote: 'git@git.example.com:/e/f.git', link: true });
  assert.equal(again.body.link.linked, true);
});

test('projects/repo-check and projects/access-key: bridge ops, bad urls refused before the sandbox', async () => {
  ag.set({ ops: opsReply });
  const ok = await cadm('POST', `${base}/repo-check`, { url: 'git@git.example.com:/a/b.git' });
  assert.deepEqual([ok.status, ok.body], [200, { ok: true, reachable: true }]);
  const no = await cadm('POST', `${base}/repo-check`, { url: 'git@unreachable.example.com:/a/b.git' });
  assert.deepEqual([no.body.reachable, no.body.error], [false, 'fatal: could not read from remote repository']);
  const n = ag.opsCalls.length;
  for (const url of ['', '-oProxyCommand=x', 'file:///etc/passwd']) assert.equal((await cadm('POST', `${base}/repo-check`, { url })).status, 422, url);
  assert.equal(ag.opsCalls.length, n);
  assert.deepEqual((await cadm('GET', `${base}/access-key`)).body, { ok: true, key: 'ssh-ed25519 AAAAFAKE my-ai-mind' });
  assert.deepEqual((await cadm('POST', `${base}/access-key`)).body, { ok: true, key: 'ssh-ed25519 AAAAFAKE my-ai-mind', created: false });
  assert.equal((await cm('POST', `${base}/access-key`)).status, 403);
});

test('projects/sources: cloning / failed rows pass through, the context is re-delivered (it reads source_list once more) when a copy ends or a source is added / removed; the project\'s own repository key routes', async () => {
  let phase = 'cloning';
  const nList = () => ag.opsCalls.filter((c) => c.op === 'source_list').length; // a context delivery asks for the sources too (what it writes: test/routes/seat.test.js)
  ag.set({ ops: (op, args) => {
    if (op === 'source_list') return { ok: true, sources: phase === 'cloning'
      ? [{ name: 'big', url: 'git@github.com:o/big.git', own_key: false, branch: '', state: 'cloning' }, { name: 'bad', url: '', own_key: false, branch: '', state: 'failed', error: 'fatal: nope' }]
      : [{ name: 'big', url: 'git@github.com:o/big.git', own_key: false, branch: 'main', state: 'ready' }] };
    if (op === 'source_add') return { ok: true, added: true, cloning: true };
    if (op === 'source_remove') return { ok: true, removed: true };
    if (op === 'repo_key') return { ok: true, key: args.create ? 'ssh-ed25519 AAAA my-ai-mind repo' : '', in_use: true };
    return opsReply(op, args);
  } });
  await cadm('PUT', `${base}/settings`, { project: 'src/two', name_depth: 0 });
  assert.equal((await cadm('GET', `${base}/settings?project=src/two`)).body.own_key, true); // the clone uses its own repository key
  assert.equal((await cadm('GET', `${base}/settings?project=src/nope`)).body.own_key, false);
  const n0 = nList();
  const l = await cadm('GET', `${base}/sources?project=src/two`);
  assert.deepEqual(l.body.sources, [
    { name: 'big', url: 'git@github.com:o/big.git', own_key: false, branch: '', state: 'cloning' },
    { name: 'bad', url: '', own_key: false, branch: '', state: 'failed', error: 'fatal: nope' }]);
  assert.equal(nList(), n0 + 1); // the read itself only: nothing finished, no delivery
  phase = 'ready';
  await cadm('GET', `${base}/sources?project=src/two`); // the copy ended between two reads: the context is delivered again
  assert.equal(nList(), n0 + 3);
  await cadm('GET', `${base}/sources?project=src/two`); assert.equal(nList(), n0 + 4); // unchanged: no delivery
  await cadm('POST', `${base}/sources`, { project: 'src/two', name: 'big', url: 'git@github.com:o/big.git' });
  assert.equal(nList(), n0 + 6); // delivered after an add ...
  await cadm('POST', `${base}/sources/remove`, { project: 'src/two', name: 'big' });
  assert.equal(nList(), n0 + 8); // ... and after a remove
  // the project's own repository key: made through the route (registered projects only), used by the check and the link
  assert.deepEqual((await cadm('POST', `${base}/repo/key`, { project: 'src/two' })).body, { ok: true, key: 'ssh-ed25519 AAAA my-ai-mind repo' });
  assert.equal((await cadm('POST', `${base}/repo/key`, { project: 'src/nope' })).status, 404);
  assert.equal((await cm('POST', `${base}/repo/key`, { project: 'src/two' })).status, 403);
  const c = await cadm('POST', `${base}/repo-check`, { url: 'git@git.example.com:/a/b.git', project: 'src/two', own_key: true });
  assert.equal(c.body.reachable, true);
  assert.deepEqual(ag.opsCalls.filter((x) => x.op === 'repo_check').at(-1).args, { fullPath: 'src/two', projectDir: '/home/mam/projects/src/two', url: 'git@git.example.com:/a/b.git', own_key: true });
  assert.equal((await cadm('POST', `${base}/repo-check`, { url: 'git@git.example.com:/a/b.git', project: 'src/nope', own_key: true })).status, 404);
  await cadm('POST', `${base}/link`, { project: 'src/two', remote: 'git@git.example.com:/a/b.git', own_key: true });
  assert.equal(ag.opsCalls.filter((x) => x.op === 'repo_link').at(-1).args.own_key, true);
  await cadm('PUT', `${base}/settings`, { project: 'src/two', remote: 'git@git.example.com:/c/d.git', link: true });
  assert.equal(ag.opsCalls.filter((x) => x.op === 'repo_link').at(-1).args.own_key, false); // without the flag the link drops the key
});

test('projects/sources: registered projects only, names and addresses checked before the sandbox, a refused removal is a 409', async () => {
  const seen = [];
  ag.set({ ops: (op, args) => {
    if (!String(op).startsWith('source_')) return opsReply(op, args);
    seen.push([op, args.name || '', args.url || '', !!args.own_key]);
    if (op === 'source_list') return { ok: true, sources: [{ name: 'lib', url: 'git@github.com:o/lib.git', own_key: true, branch: 'main', extra: 1 }] };
    if (op === 'source_key') return { ok: true, key: 'ssh-ed25519 AAAA my-ai-mind lib', created: true };
    if (op === 'source_check') return { ok: true, reachable: false, error: 'Permission denied (publickey).' };
    if (op === 'source_remove') return { ok: true, removed: false, blocked: 'sources/lib still has 1 uncommitted change.' };
    return { ok: true, added: true };
  } });
  await cadm('PUT', `${base}/settings`, { project: 'src/one', name_depth: 0 });
  assert.equal((await cadm('GET', `${base}/sources?project=src/nope`)).status, 404);
  const l = await cadm('GET', `${base}/sources?project=src/one`);
  assert.deepEqual(l.body.sources, [{ name: 'lib', url: 'git@github.com:o/lib.git', own_key: true, branch: 'main', state: 'ready' }]);
  for (const name of ['', '../x', 'a/b', 'x.git']) assert.equal((await cadm('POST', `${base}/sources`, { project: 'src/one', name, url: 'git@github.com:o/lib.git' })).status, 422, name);
  assert.equal((await cadm('POST', `${base}/sources`, { project: 'src/one', name: 'lib', url: 'file:///etc' })).status, 422);
  assert.equal((await cadm('POST', `${base}/sources/key`, { project: 'src/one', name: 'lib' })).body.key, 'ssh-ed25519 AAAA my-ai-mind lib');
  const c = await cadm('POST', `${base}/sources/check`, { project: 'src/one', name: 'lib', url: 'git@github.com:o/lib.git', own_key: true });
  assert.deepEqual([c.body.reachable, c.body.error], [false, 'Permission denied (publickey).']);
  const a = await cadm('POST', `${base}/sources`, { project: 'src/one', name: 'lib', url: 'git@github.com:o/lib.git', own_key: true });
  assert.deepEqual([a.status, a.body.sources.length], [200, 1]);
  assert.ok(seen.some((s) => s[0] === 'source_add' && s[1] === 'lib' && s[2] === 'git@github.com:o/lib.git' && s[3] === true));
  assert.equal((await cadm('POST', `${base}/sources/remove`, { project: 'src/one', name: 'lib' })).status, 409);
});

test('project archives: archive hides the project while it packs, then drops the row; list, download, restore and delete', async () => {
  const P = 'arch/demo', name = 'demo-20260101-000000.tar.gz', repos = async () => (await cadm('GET', '/api/bp/v1/github/repos')).body.map((p) => p.path);
  await cadm('POST', `${base}/registry`, { project: P, remote: 'git@h.example:g/demo.git' });
  await cadm('PUT', `${base}/settings`, { project: P, display_name: 'Demo!', show_hidden: true }); // a name of its own (the same folder)
  let state = 'packing', list = () => [{ name, state, project: P, size: 5, mtime: 7, ...(state === 'failed' ? { error: 'not enough disk space' } : {}) }], seen = [];
  ag.set({ ops: (op, r) => {
    seen.push([op, r.name, r.marker]);
    if (op === 'archive_create') return { ok: true, started: true, name };
    if (op === 'archive_list') return { ok: true, archives: list() };
    if (op === 'archive_read') return r.offset ? { ok: true, size: 8, data: Buffer.from('lo!').toString('base64'), eof: true } : { ok: true, size: 8, data: Buffer.from('hello').toString('base64'), eof: false };
    if (op === 'archive_restore') return { ok: true, started: true, name, project: P, entry: { remote: 'git@h.example:g/demo.git', display_name: 'Demo!', show_hidden: true, machines: [999], seat2: true } };
    return opsReply(op, r);
  } });
  assert.equal((await cadm('POST', `${base}/archive`, { project: 'nobody/knows' })).status, 404);
  assert.equal((await cadm('POST', `${base}/archive`, { project: P }, { nonce: '' })).status, 403, 'CSRF');
  const pid = (await cadm('GET', '/api/bp/v1/github/repos')).body.find((p) => p.path === P).id, recent = async () => (await cadm('GET', '/api/bp/v1/recents')).body.recents.some((x) => x.type === 'project' && x.id === pid);
  db.setUserKv(adm.id, '_bp_recents', [{ type: 'project', id: pid, title: 'demo', ts: 1 }]); assert.equal(await recent(), true);
  let r = await cadm('POST', `${base}/archive`, { project: P });
  assert.deepEqual([r.status, r.body], [200, { ok: true, name }]);
  assert.equal(await recent(), false, 'an archived project leaves RECENT at once');
  const sent = ag.opsCalls.filter((c) => c.op === 'archive_create').at(-1).args;
  assert.match(sent.session, /^claude-arch-demo-[0-9a-f]{8}$/); delete sent.session;
  assert.deepEqual(sent, { fullPath: P, projectDir: '/home/mam/projects/arch/demo', meta: { remote: 'git@h.example:g/demo.git', display_name: 'Demo!', name_depth: 0, show_hidden: true, // the title goes into the archive's record from now on
   machines: [], email: false } });
  assert.equal((await cadm('POST', `${base}/archive`, { project: P })).status, 409, 'already packing');
  assert.ok(!(await repos()).includes(P), 'not listed while it packs');
  r = await cadm('GET', `${base}/archives`);
  assert.deepEqual(r.body, { ok: true, archives: [{ name, state: 'packing', project: P, title: 'Demo!', size: 5, mtime: 7 }], notices: [], changed: false });
  // a failed pack: told once, the project is listed again, the note is cleared
  state = 'failed';
  r = await cadm('GET', `${base}/archives`);
  assert.deepEqual([r.body.archives, r.body.changed, r.body.notices.map((n) => n.ok)], [[], true, [false]]);
  assert.match(r.body.notices[0].text, /not archived: not enough disk space/);
  assert.ok(seen.some((s) => s[0] === 'archive_delete' && s[2] === true), 'the failure note is cleared');
  assert.ok((await repos()).includes(P));
  // a finished pack drops the row
  state = 'packing'; await cadm('POST', `${base}/archive`, { project: P }); state = 'ready';
  r = await cadm('GET', `${base}/archives`);
  assert.deepEqual([r.body.archives.map((a) => a.state), r.body.changed, r.body.notices], [['ready'], true, [{ ok: true, text: 'Demo! is archived.' }]]);
  assert.ok(!(await repos()).includes(P)); assert.equal((await cadm('GET', `${base}/settings?project=${P}`)).body.registered, false);
  // download: streamed in pieces
  r = await cadm('GET', `${base}/archives/file?name=${name}`);
  assert.deepEqual([r.status, r.raw.toString(), r.headers['content-length'], r.headers['content-disposition']], [200, 'hello' + 'lo!', '8', `attachment; filename="${name}"`]);
  assert.equal((await cadm('GET', `${base}/archives/file?name=../etc`)).status, 400);
  // restore: the row comes back from the archive's record once the file is gone; fields it cannot hold are dropped
  assert.equal((await cadm('POST', `${base}/archives/restore`, { name: 'nope-1.tar.gz' })).status, 404);
  r = await cadm('POST', `${base}/archives/restore`, { name });
  assert.deepEqual([r.status, r.body], [200, { ok: true, name, project: P }]);
  assert.equal((await cadm('POST', `${base}/archives/delete`, { name })).status, 409, 'busy while it restores');
  state = 'restoring'; assert.deepEqual((await cadm('GET', `${base}/archives`)).body.notices, []);
  list = () => [];
  r = await cadm('GET', `${base}/archives`);
  assert.deepEqual(r.body, { ok: true, archives: [], notices: [{ ok: true, text: 'Demo! is restored.' }], changed: true });
  const s = (await cadm('GET', `${base}/settings?project=${P}`)).body;
  assert.deepEqual([s.registered, s.remote, s.display_name, s.name, s.show_hidden, s.machines, s.seat2], [true, 'git@h.example:g/demo.git', 'Demo!', 'Demo!', true, [], false]); // a restored project keeps the title it had
  // delete
  list = () => [{ name, state: 'ready', project: P, size: 5, mtime: 7 }];
  ag.set({ ops: (op, r2) => (op === 'archive_delete' ? { ok: true, deleted: true } : opsReply(op, r2)) });
  assert.deepEqual((await cadm('POST', `${base}/archives/delete`, { name })).body, { ok: true, deleted: true });
  assert.equal((await cadm('POST', `${base}/archives/delete`, { name: 'x' })).status, 400);
});

// A task grows a folder in place (POST todo/<id>/folder): the task_dir row sits on THAT task, no second task.
test('todo/<id>/folder: the same task gets the folder (scaffold, task_dir row), no second task; idempotent; a taken name gets a suffix', async () => {
  const P = await import('../../server/lib/posts.js');
  ag.set({ ops: (op) => (op === 'project_create' ? { ok: true, created: true } : opsReply(op)) });
  const t = P.createPost(m.id, 'todo', { title: 'Spring newsletter' });
  const step = P.createPost(m.id, 'todo', { title: 'a step', parent: t.id });
  const before = db.get("SELECT COUNT(*) AS n FROM posts WHERE user_id = :u AND type = 'todo'", { u: m.id }).n;
  const r = await cm('POST', `/api/bp/v1/todo/${t.id}/folder`);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.ok, r.body.id, r.body.project_id, r.body.full_path, r.body.created], [true, t.id, -t.id, 'spring-newsletter', true]);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM posts WHERE user_id = :u AND type = 'todo'", { u: m.id }).n, before, 'no second task');
  assert.deepEqual({ ...db.get('SELECT todo, full_path FROM task_dir WHERE todo = :t', { t: t.id }) }, { todo: t.id, full_path: 'spring-newsletter' });
  assert.equal(db.get('SELECT title, parent_id FROM posts WHERE id = :t', { t: t.id }).title, 'Spring newsletter');
  const call = ag.opsCalls.filter((x) => x.op === 'project_create').pop();
  assert.equal(call.args.fullPath, 'spring-newsletter');
  assert.ok(call.args.files['CLAUDE.md'].startsWith('# Spring newsletter') && !('ToDo.md' in call.args.files));
  assert.equal(db.get('SELECT parent_id FROM posts WHERE id = :s', { s: step.id }).parent_id, t.id, 'the steps stay its children');
  // idempotent: no new bridge call, no new row
  const n1 = ag.opsCalls.filter((x) => x.op === 'project_create').length;
  const again = await cm('POST', `/api/bp/v1/todo/${t.id}/folder`);
  assert.deepEqual([again.status, again.body.created, again.body.full_path], [200, false, 'spring-newsletter']);
  assert.equal(ag.opsCalls.filter((x) => x.op === 'project_create').length, n1);
  // a second task of the same title: unique folder name
  const t2 = P.createPost(m.id, 'todo', { title: 'Spring newsletter' });
  const r2 = await cm('POST', `/api/bp/v1/todo/${t2.id}/folder`);
  assert.deepEqual([r2.status, r2.body.full_path, r2.body.id], [200, 'spring-newsletter-2', t2.id]);
});

test('todo/<id>/folder: a child task grows its own folder (rule C), another member\'s task and an unknown id are 404, a failing bridge registers nothing', async () => {
  const P = await import('../../server/lib/posts.js');
  const t = P.createPost(m.id, 'todo', { title: 'Parent task' });
  const step = P.createPost(m.id, 'todo', { title: 'Child step', parent: t.id });
  const deep = P.createPost(m.id, 'todo', { title: 'Grandchild', parent: step.id });
  ag.set({ ops: (op) => (op === 'project_create' ? { ok: true, created: true } : opsReply(op)) });
  const r = await cm('POST', `/api/bp/v1/todo/${step.id}/folder`);
  assert.equal(r.status, 200); assert.equal(r.body.full_path, 'parent-task/child-step'); // where the tree puts it: under its parent's place
  assert.equal(db.get('SELECT COUNT(*) AS n FROM task_dir WHERE todo = :s', { s: step.id }).n, 1);
  assert.equal(db.get('SELECT parent_id FROM posts WHERE id = :s', { s: step.id }).parent_id, t.id, 'it stays where it is in the tree');
  // a task without a folder uses the nearest ancestor that has one
  const w = await cm('GET', `/api/bp/v1/todo/${deep.id}/well`);
  assert.deepEqual([w.body.home.id, w.body.home.path], [step.id, 'parent-task/child-step']);
  assert.equal((await cm('GET', `/api/bp/v1/todo/${t.id}/well`)).body.home, null);
  db.run('DELETE FROM task_dir WHERE todo = :s', { s: step.id });
  const other = await addUser(); const ot = P.createPost(other.id, 'todo', { title: 'theirs' });
  assert.equal((await cm('POST', `/api/bp/v1/todo/${ot.id}/folder`)).status, 404);
  assert.equal((await cm('POST', '/api/bp/v1/todo/999999/folder')).status, 404);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM task_dir WHERE todo = :s', { s: ot.id }).n, 0);
  ag.set({ ops: (op) => (op === 'project_create' ? { ok: false, error: 'disk full' } : opsReply(op)) });
  const bad = await cm('POST', `/api/bp/v1/todo/${t.id}/folder`);
  assert.ok(bad.status >= 400);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM task_dir WHERE todo = :s', { s: t.id }).n, 0);
});

test('todo/<id>/folder: the plan\'s project limit holds (409 mam_tier_projects), a task that already has its folder still answers', async () => {
  const P = await import('../../server/lib/posts.js');
  const { setTier } = await import('../../server/lib/tiers.js');
  const u = await addUser(); setTier(u.id, 'low'); // maxProjects 3
  fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  const cu = client(app, await sessionFor(u));
  ag.set({ ops: (op) => (op === 'project_create' ? { ok: true, created: true } : opsReply(op)) });
  const ts = [1, 2, 3, 4].map((i) => P.createPost(u.id, 'todo', { title: 'Cap task ' + i }));
  for (const t of ts.slice(0, 3)) assert.equal((await cu('POST', `/api/bp/v1/todo/${t.id}/folder`)).status, 200);
  const r = await cu('POST', `/api/bp/v1/todo/${ts[3].id}/folder`);
  assert.equal(r.status, 409); assert.equal(r.body.code, 'mam_tier_projects');
  assert.equal((await cu('POST', `/api/bp/v1/todo/${ts[0].id}/folder`)).body.created, false);
});

// Review fixes of the grow (POST todo/<id>/folder): never adopt a folder already on disk, names that always make a valid folder, the race
// with another tab, and a former nested project taking its folder back.
const growCalls = () => ag.opsCalls.filter((x) => x.op === 'project_create');
test('todo/<id>/folder: a folder already on disk (a removed project\'s repo, loose files) is never adopted; a name a removed project remembers is skipped', async () => {
  const P = await import('../../server/lib/posts.js');
  const R = await import('../../server/lib/registry.js');
  const { takenDirs } = await import('../../dev/stubs/fake-ops.js');
  takenDirs.add('legacy-repo'); takenDirs.add('legacy-repo-2'); // the first: a git repo left on disk; the second: loose files, no git
  try {
    const t = P.createPost(m.id, 'todo', { title: 'Legacy repo' });
    const n0 = growCalls().length;
    const r = await cm('POST', `/api/bp/v1/todo/${t.id}/folder`);
    assert.deepEqual([r.status, r.body.full_path, r.body.id, r.body.project_id, r.body.created], [200, 'legacy-repo-3', t.id, -t.id, true]);
    const calls = growCalls().slice(n0);
    assert.deepEqual(calls.map((c) => [c.args.fullPath, c.args.fresh]), [['legacy-repo', true], ['legacy-repo-2', true], ['legacy-repo-3', true]]);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM task_dir WHERE full_path IN ('legacy-repo', 'legacy-repo-2')").n, 0, 'nothing registered on a taken folder');
  } finally { takenDirs.clear(); }
  // A removed project leaves its archived task with the path (WAS): a new task of the same name never takes that path, so a restore can.
  const old = P.createPost(m.id, 'todo', { title: 'Old thing', content: 'keep me' });
  R.upsertEntry(m.id, 'old-thing', { todo: old.id });
  R.deleteEntry(m.id, 'old-thing');
  assert.equal(db.get("SELECT value FROM post_kv WHERE post_id = :id AND key = '_task_dir_was'", { id: old.id }).value, '"old-thing"');
  const t2 = P.createPost(m.id, 'todo', { title: 'Old thing' });
  const n1 = growCalls().length;
  const r2 = await cm('POST', `/api/bp/v1/todo/${t2.id}/folder`);
  assert.deepEqual([r2.status, r2.body.full_path, r2.body.id], [200, 'old-thing-2', t2.id]);
  assert.deepEqual(growCalls().slice(n1).map((c) => c.args.fullPath), ['old-thing-2'], 'the remembered name is not even tried');
});

test('todo/<id>/folder: every title gives a valid folder name (leading . _ -, very long, only punctuation)', async () => {
  const P = await import('../../server/lib/posts.js');
  const { growSlug } = await import('../../server/lib/projects.js');
  const { validProjectPath } = await import('../../server/lib/sandbox.js');
  assert.equal(growSlug('.NET migration'), 'dot-net-migration');
  assert.equal(growSlug('_draft'), 'draft');
  assert.equal(growSlug('-x-'), 'x');
  assert.equal(growSlug('!!!'), 'project');
  assert.equal(growSlug('...'), 'project');
  assert.equal(growSlug('a'.repeat(300)).length, 60);
  assert.equal(growSlug('a'.repeat(59) + '.b'), 'a'.repeat(59), 'a cut that ends in punctuation is trimmed');
  const long = 'Word '.repeat(60).trim();
  for (const [title, want] of [['.NET migration', /^dot-net-migration$/], ['_draft', /^draft$/], [long, /^(word-){11}word$/], ['!!!', /^project(-\d+)?$/], ['...', /^project(-\d+)?$/]]) {
    const t = P.createPost(m.id, 'todo', { title });
    const r = await cm('POST', `/api/bp/v1/todo/${t.id}/folder`);
    assert.equal(r.status, 200, title); assert.match(r.body.full_path, want, title); assert.ok(validProjectPath(r.body.full_path), title);
    assert.equal(r.body.id, t.id);
  }
  // the numbered names of a capped slug are still valid
  const t1 = P.createPost(m.id, 'todo', { title: 'z'.repeat(300) }), t2 = P.createPost(m.id, 'todo', { title: 'z'.repeat(300) });
  await cm('POST', `/api/bp/v1/todo/${t1.id}/folder`);
  const r2 = await cm('POST', `/api/bp/v1/todo/${t2.id}/folder`);
  assert.deepEqual([r2.status, r2.body.full_path], [200, 'z'.repeat(60) + '-2']);
});

test('todo/<id>/folder: another tab taking the name while the op runs (registry row, or the UNIQUE constraint) moves on to the next name, never answers another task\'s id', async () => {
  const P = await import('../../server/lib/posts.js');
  const R = await import('../../server/lib/registry.js');
  const t = P.createPost(m.id, 'todo', { title: 'Race one' }), rival = P.createPost(m.id, 'todo', { title: 'Race one' });
  let once = false;
  ag.set({ ops: (op, a) => { if (op === 'project_create' && a.fullPath === 'race-one' && !once) { once = true; R.upsertEntry(m.id, 'race-one', { todo: rival.id }); } return opsReply(op, a); } });
  const r = await cm('POST', `/api/bp/v1/todo/${t.id}/folder`);
  assert.deepEqual([r.status, r.body.id, r.body.project_id, r.body.full_path, r.body.created], [200, t.id, -t.id, 'race-one-2', true]);
  assert.equal(db.get("SELECT todo FROM task_dir WHERE full_path = 'race-one'").todo, rival.id, 'the other task keeps its folder');
  assert.equal(db.get('SELECT full_path FROM task_dir WHERE todo = :t', { t: t.id }).full_path, 'race-one-2');
  // the write itself fails on the constraint (simulated with a trigger): the next name, the right id
  const u = P.createPost(m.id, 'todo', { title: 'Race two' });
  db.run(`CREATE TEMP TRIGGER grow_race BEFORE INSERT ON task_dir WHEN NEW.full_path = 'race-two' BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: task_dir.uid, task_dir.full_path'); END`);
  try {
    ag.set({ ops: opsReply });
    const r2 = await cm('POST', `/api/bp/v1/todo/${u.id}/folder`);
    assert.deepEqual([r2.status, r2.body.id, r2.body.full_path], [200, u.id, 'race-two-2']);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM task_dir WHERE full_path = 'race-two'").n, 0);
  } finally { db.run('DROP TRIGGER grow_race'); }
});

test('todo/<id>/folder: a former nested project (a step that remembers its removed folder) takes it back; an ordinary step grows a new one (rule C)', async () => {
  const P = await import('../../server/lib/posts.js');
  const R = await import('../../server/lib/registry.js');
  const parent = P.createPost(m.id, 'todo', { title: 'Outer' });
  const inner = P.createPost(m.id, 'todo', { title: 'Inner', parent: parent.id, content: 'notes' });
  R.upsertEntry(m.id, 'outer/inner', { todo: inner.id });
  R.deleteEntry(m.id, 'outer/inner');
  assert.ok(db.get("SELECT 1 AS x FROM post_kv WHERE post_id = :id AND key = '_task_dir_was'", { id: inner.id }));
  const n0 = growCalls().length;
  const r = await cm('POST', `/api/bp/v1/todo/${inner.id}/folder`);
  assert.deepEqual([r.status, r.body.id, r.body.full_path, r.body.created], [200, inner.id, 'outer/inner', true]);
  const c = growCalls().slice(n0);
  assert.deepEqual(c.map((x) => [x.args.fullPath, !!x.args.fresh]), [['outer/inner', false]], 'its own old folder is adopted as it is');
  assert.equal(db.get('SELECT parent_id FROM posts WHERE id = :id', { id: inner.id }).parent_id, parent.id, 'still a step of its task');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM post_kv WHERE post_id = :id AND key = '_task_dir_was'", { id: inner.id }).n, 0);
  const step = P.createPost(m.id, 'todo', { title: 'Plain step', parent: parent.id });
  ag.set({ ops: (op) => (op === 'project_create' ? { ok: true, created: true } : opsReply(op)) });
  const g = await cm('POST', `/api/bp/v1/todo/${step.id}/folder`);
  assert.deepEqual([g.status, g.body.full_path, g.body.created], [200, 'outer/plain-step', true]); // under its parent's place
});
