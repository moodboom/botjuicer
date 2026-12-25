// The project bridge end to end through the exec channel. Every op (the claw ops, the project file ops, upload) is ONE POST /ops to the REAL
// sandbox/bin/mam-ops, run by a fake mam-chatd in a temp HOME holding a real git clone + bare remote (1 MiB /exec, 16 MiB /ops request caps
// like sandbox/bin/mam-chatd.mjs). Plain /exec scripts (deliverContext, tmux probes) run with `sh -c`, with /home/mam rewritten to the temp HOME.
import { addUser, dir, freshDb } from '../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { startFakeDocker } from '../docker-fake.js';
await freshDb();
const fd = await startFakeDocker();
const B = await import('../../server/lib/bridge.js');
const R = await import('../../server/lib/runtime/index.js');
const SECRET = 'e2e-secret';
const HOME = join(dir, 'sbhome'), BARE = join(dir, 'remote.git'), CLONE = join(HOME, 'projects', 'octo', 'notes');
const sh = (cmd, cwd) => execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
import { OPS as OPS_SRC, RUN as MAM_OPS } from '../sandbox/ops-run.js'; // the real mam-ops, from cached bytecode (a plain start compiles it every time)
let u, calls = [], server, agentBase, noOps = 0; // noOps: the next N /ops calls get a 404, like an agent from before /ops (version skew during a roll); true = all of them
const MAX_BODY = 1 << 20, MAX_OUT = 1 << 20, OPS_MAX_BODY = 16 << 20; // /exec: 1 MiB each way; /ops: 16 MiB (mam-chatd.mjs OPS_MAX_BODY)
before(async () => {
  server = createServer((req, res) => {
    const parts = []; let n = 0;
    req.on('data', (d) => { n += d.length; parts.push(d); });
    req.on('end', () => {
      const send = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.headers.authorization !== 'Bearer ' + SECRET) return send(401, { error: 'unauthorized' });
      if (n > (req.url === '/ops' ? OPS_MAX_BODY : MAX_BODY)) return send(413, { error: 'too large' });
      const b = JSON.parse(Buffer.concat(parts).toString() || '{}');
      calls.push({ ...b, path: req.url });
      if (req.url === '/ops') { // the real sandbox/bin/mam-ops, as mam-chatd runs it (JSON on stdin, stdout back whole)
        if (noOps === true || noOps > 0) { if (noOps !== true) noOps--; return send(404, { error: 'not found' }); }
        const o = spawn(MAM_OPS, [], { cwd: HOME, env: { ...process.env, HOME, TMUX_TMPDIR: HOME, GIT_AUTHOR_NAME: 'sbx', GIT_AUTHOR_EMAIL: 'sbx@t', GIT_COMMITTER_NAME: 'sbx', GIT_COMMITTER_EMAIL: 'sbx@t' }, stdio: ['pipe', 'pipe', 'ignore'] });
        let so = ''; o.stdout.on('data', (d) => { so += d; });
        o.on('close', (code) => send(200, { ok: true, code, stdout: so, timed_out: false }));
        return o.stdin.end(JSON.stringify({ op: b.op, args: b.args }).replaceAll('/home/mam', HOME)); // the temp HOME stands in for the sandbox's /home/mam,
      }
      const script = String(b.script).replaceAll('/home/mam', HOME); // plain-text scripts (deliverContext)
      const p = spawn('sh', ['-c', script], { cwd: HOME, env: { ...process.env, HOME, GIT_AUTHOR_NAME: 'sbx', GIT_AUTHOR_EMAIL: 'sbx@t', GIT_COMMITTER_NAME: 'sbx', GIT_COMMITTER_EMAIL: 'sbx@t' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let buf = ''; p.stdout.on('data', (d) => { if (buf.length < MAX_OUT) buf += String(d).slice(0, MAX_OUT - buf.length); }); p.stderr.on('data', () => {});
      p.on('close', (code) => { const out = buf.split(/\r?\n/).map((l) => l.trimEnd()); if (out.at(-1) === '') out.pop(); send(200, { ok: true, code, out, timed_out: false }); });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  agentBase = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await fd.close(); });
beforeEach(async () => {
  u = await addUser(); fd.reset(); R.resetCache(); calls = []; noOps = 0; process.env.MAM_OPS_RETRY_MS = '1';
  Object.assign(process.env, { MAM_RUNTIME: 'docker', MAM_CHATD_URL: agentBase, MAM_CHATD_SECRET: SECRET });
  fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  // sandbox home: a seed clone (ToDo.md pushed to the bare remote) at projects/notes, mam-sync on PATH-via-~/.local/bin
  sh(`rm -rf '${HOME}' '${BARE}'; mkdir -p '${HOME}/projects/octo' '${HOME}/.local/bin'; git init -q --bare -b main '${BARE}'; git clone -q '${BARE}' '${CLONE}' 2>/dev/null; cd '${CLONE}'; git checkout -q -b main; printf -- '---\\n## ^ DONE\\n## v TO DO\\n---\\n- [ ] one\\n- [ ] a\\n- [ ] b\\n- [ ] c\\n' > ToDo.md; git add ToDo.md; git commit -qm init; git push -q origin main`);
  sh(`git -C '${CLONE}' branch -u origin/main >/dev/null`);
  symlinkSync(resolve(import.meta.dirname, '../../sandbox/bin/mam-sync'), join(HOME, '.local/bin/mam-sync'));
});
afterEach(() => { delete process.env.MAM_OPS_RETRY_MS; delete process.env.MAM_CHATD_URL; delete process.env.MAM_CHATD_SECRET; });
const bridge = (p) => B.projectBridge({ host: 'sandbox', ...p }, u.id);
const todo = (extra = {}) => ({ fullPath: 'octo/notes', cloneUrl: '', ...extra });
const remoteLog = () => sh(`git --git-dir='${BARE}' log --format=%s main`).trim().split('\n');

test('large payloads (> 2 MiB) cross the channel both ways in ONE /ops request each (no chunking, no script upload)', async () => {
  const bytes = Buffer.from(Array.from({ length: 2.4 * 1024 * 1024 }, (_, i) => i % 251));
  assert.ok(bytes.length > 2 * 1024 * 1024);
  const w = await bridge({ op: 'upload', name: 'big.bin', data: bytes.toString('base64') }); // in
  assert.equal(w.ok, true);
  assert.ok(readFileSync(join(HOME, '.claw-uploads', 'big.bin')).equals(bytes));
  writeFileSync(join(CLONE, 'big.bin'), bytes);
  const r = await bridge({ op: 'project_file', fullPath: 'octo/notes', path: 'big.bin' }); // out
  assert.equal(r.size, bytes.length);
  assert.ok(Buffer.from(r.data, 'base64').equals(bytes));
  assert.deepEqual(calls.map((c) => [c.path, c.op]), [['/ops', 'upload'], ['/ops', 'project_file']]);
});

test('version skew: an agent without /ops, or a mam-ops that does not know the op, is retried then the distinct 422 mam_ops_updating (never a failed save)', async () => {
  noOps = true;
  const w = await bridge({ op: 'upload', name: 'skew.bin', data: 'eA==' }).catch((e) => e);
  assert.deepEqual([w.statusCode, w.code, w.message], [422, 'mam_ops_updating', 'Your workspace is updating. Try again in a few seconds.']);
  assert.equal(calls.length, 7, 'the first try + 6 retries, all /ops');
  assert.ok(calls.every((c) => c.path === '/ops'), 'no /exec script, no bash bridge');
  assert.ok(!existsSync(join(HOME, '.claw-uploads', 'skew.bin')), 'nothing written');
  noOps = 0; calls = [];
  const u2 = await bridge({ op: 'no_such_op' }).catch((e) => e); // the real mam-ops answers {unsupported:true}
  assert.deepEqual([u2.statusCode, u2.code], [422, 'mam_ops_updating']);
  assert.equal(calls.length, 7);
});

test('version skew: an agent that starts answering after the first retry succeeds', async () => {
  noOps = 1;
  const h = await bridge({ op: 'claw_health', session: 'claude-x-1' });
  assert.match(h.raw, /EXISTS=0/);
  assert.deepEqual(calls.map((c) => c.path), ['/ops', '/ops']);
  noOps = 3; calls = [];
  const r = await bridge({ op: 'project_files', ...todo() });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 4);
});

test('a project op on a RUNNING sandbox is /ops requests only: no probe, no /exec script upload', async () => {
  const r = await bridge({ op: 'project_files', ...todo() });
  assert.equal(r.ok, true);
  assert.ok(r.files.includes('ToDo.md'));
  const f = await bridge({ op: 'project_file', ...todo({ path: 'ToDo.md' }) });
  assert.equal(f.ok, true);
  assert.deepEqual(calls.map((c) => [c.path, c.op, c.timeout_s]), [['/ops', 'project_files', 25], ['/ops', 'project_file', 40]]);
  assert.deepEqual(Object.keys(calls[0].args).sort(), ['cloneUrl', 'fullPath', 'projectDir'], 'host is not an arg; projectDir is derived, never requested');
  assert.equal(calls[0].args.projectDir, '/home/mam/projects/octo/notes');
  assert.ok(calls.every((c) => !('script' in c)));
});

test('claw_sync runs mam-sync in the clone (journal-safe: commits only what is staged) and reports its output', async () => {
  writeFileSync(join(CLONE, 'ToDo.md'), readFileSync(join(CLONE, 'ToDo.md'), 'utf8') + '- [ ] via sync\n');
  writeFileSync(join(CLONE, 'other.txt'), 'untracked');
  const s = await bridge({ op: 'claw_sync', fullPath: 'octo/notes' });
  assert.equal(s.ok, true);
  assert.deepEqual(calls.map((c) => [c.path, c.op, c.args, c.timeout_s]), [['/ops', 'claw_sync', { fullPath: 'octo/notes', projectDir: '/home/mam/projects/octo/notes' }, 100]]); // projectDir is derived, never requested
  // nothing staged: nothing committed (the modified ToDo.md is a file like any other)
  assert.doesNotMatch(remoteLog().join('\n'), /sync from journal/);
  assert.ok(!sh(`git --git-dir='${BARE}' ls-tree -r --name-only main`).includes('other.txt'));
  sh(`git -C '${CLONE}' add other.txt`);
  assert.equal((await bridge({ op: 'claw_sync', fullPath: 'octo/notes' })).ok, true);
  assert.match(remoteLog().join('\n'), /sync from journal/);
  assert.ok(sh(`git --git-dir='${BARE}' ls-tree -r --name-only main`).includes('other.txt'));
  assert.ok(!sh(`git --git-dir='${BARE}' show main:ToDo.md`).includes('via sync'));
});

test('mam-sync in a SECOND SEAT\'s clone commits and stops: nothing is pulled or pushed, in either form', async () => {
  await bridge({ op: 'seat_create', fullPath: 'octo/notes' });
  const seat2 = join(HOME, '.local', 'share', 'mam', 'seats', '2', 'octo', 'notes'), before = remoteLog().join('\n');
  mkdirSync(join(seat2, '.mam'), { recursive: true }); writeFileSync(join(seat2, '.mam', 'seat'), '2\n');
  sh(`cd '${CLONE}'; echo x > up.txt; git add up.txt; git -c user.name=t -c user.email=t@t.test commit -qm upstream; git push -q origin main`);
  const run = (args) => sh(`cd '${seat2}' && PATH="${HOME}/.local/bin:$PATH" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t.test GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t.test mam-sync ${args} 2>&1`);
  writeFileSync(join(seat2, 'ToDo.md'), readFileSync(join(seat2, 'ToDo.md'), 'utf8') + '- [ ] seat two\n');
  assert.match(run(''), /nothing staged/); // a bare sync commits only what is staged: ToDo.md is no exception
  sh(`cd '${seat2}'; git add ToDo.md`);
  assert.match(run(''), /seat 2 keeps its work local/);
  sh(`cd '${seat2}'; echo y >> ToDo.md`);
  assert.match(run('"full sync"'), /committed "full sync"[\s\S]*seat 2 keeps its work local/);
  assert.equal(sh(`git -C '${seat2}' rev-list --count origin/main..HEAD`).trim(), '2'); // both commits are local
  assert.ok(!existsSync(join(seat2, 'up.txt'))); // nothing was pulled
  assert.doesNotMatch(remoteLog().join('\n').replace(before, '').replace(/upstream/, ''), /sync|seat/); // nothing of seat 2 reached the remote
});

test('upload lands in ~/.claw-uploads inside the sandbox (ONE request, no chunking) and returns the sandbox path', async () => {
  const bytes = Buffer.from(Array.from({ length: 300000 }, (_, i) => i % 251));
  const r = await bridge({ op: 'upload', name: 'shot.bin', data: bytes.toString('base64') });
  assert.equal(r.path, join(HOME, '.claw-uploads', 'shot.bin')); // $HOME/.claw-uploads in the sandbox (the fake maps /home/mam to its temp HOME)
  assert.ok(readFileSync(join(HOME, '.claw-uploads', 'shot.bin')).equals(bytes));
  assert.deepEqual(calls.map((c) => [c.path, c.op, c.timeout_s]), [['/ops', 'upload', 100]]);
});

test('claw ops are ONE agent request to mam-ops: no probe, no token in the body', async () => {
  const h = await bridge({ op: 'claw_health', session: 'claude-x-1' });
  assert.match(h.raw, /EXISTS=0/);
  assert.deepEqual(calls, [{ op: 'claw_health', args: { session: 'claude-x-1' }, timeout_s: 20, path: '/ops' }]);
  await assert.rejects(bridge({ op: 'claw_stop', session: 'claude-x-1' }), (e) => e.statusCode === 422 && e.code === 'bp_bridge_failed' && /no such session/.test(e.message));
  await assert.rejects(bridge({ op: 'claw_stop', session: 'x;rm -rf' }), (e) => e.code === 'bp_bridge_failed' && /invalid session/.test(e.message));
  assert.deepEqual(await bridge({ op: 'claw_model', cwd: '/home/mam/projects/octo/notes' }), { ok: true, model: '' });
});

test('mam-ops answers an unknown op as unsupported (exec.ops resolves null: the skew signal)', async () => {
  const X = await import('../../server/lib/exec.js');
  assert.equal(await X.ops('no_such_op', {}, u.id), null);
});

test('claw_health / claw_buffer / claw_stop / claw_model run through the channel (no tmux session = a normal answer or a clean refusal)', async () => {
  const h = await bridge({ op: 'claw_health', session: 'claude-x-1' });
  assert.match(h.raw, /EXISTS=0/);
  assert.equal((await bridge({ op: 'claw_buffer', session: 'claude-x-1' })).ok, true);
  assert.equal((await bridge({ op: 'claw_selection', session: 'claude-x-1' })).ok, true);
  await assert.rejects(bridge({ op: 'claw_stop', session: 'claude-x-1' }), (e) => e.code === 'bp_bridge_failed' && /no such session/.test(e.message));
  const mdl = await bridge({ op: 'claw_model', cwd: '/home/mam/projects/octo/notes', session: 'claude-x-1' });
  assert.equal(mdl.ok, true);
});

test('the agent secret never reaches any error text', async () => {
  process.env.MAM_CHATD_SECRET = 'wrong-secret-xyz'; // agent answers 401: the message must not carry either secret
  for (const p of [{ op: 'claw_sync', fullPath: 'octo/notes' }, { op: 'claw_health', session: 'claude-x-1' }, { op: 'upload', name: 'a.png', data: 'aGk=' }, { op: 'claude_usage' }, { op: 'claw_heal', session: 'claude-x-1', cwd: '/home/mam/x' }]) {
    const r = await bridge(p).catch((e) => e);
    assert.ok(r instanceof Error, p.op); assert.doesNotMatch(r.message, /secret/, p.op);
  }
});

test('claw ops on a stopped sandbox are 409 mam_exec_not_running; project ops wake it', async () => {
  fd.containers.clear(); R.resetCache();
  fd.seed(`mam-sandbox-u${u.id}`, { status: 'exited', labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  await assert.rejects(bridge({ op: 'claw_health', session: 'claude-x-1' }), (e) => e.statusCode === 409 && e.code === 'mam_exec_not_running');
  const r = await bridge({ op: 'project_files', ...todo() });
  assert.equal(r.ok, true);
  assert.ok(fd.calls(/POST \/containers\/create/).length > 0 && fd.calls(/POST \/containers\/.*\/start/).length > 0, 'ensure() recreated and started it');
});

test('host must be the sandbox and a uid is required (tenancy: the target is never request-derived)', async () => {
  await assert.rejects(B.projectBridge({ op: 'project_files', host: 'evil', fullPath: 'a' }, u.id), (e) => e.statusCode === 400);
  await assert.rejects(B.projectBridge({ op: 'project_files', host: 'sandbox', fullPath: 'a' }), (e) => e.statusCode === 400);
  await assert.rejects(B.projectBridge({ op: 'project_files', host: 'sandbox', fullPath: 'a/..' }, u.id), (e) => e.statusCode === 400);
});

/* ---- the chat's project tools (server/chat/tools.js) through the same real bridge ---- */
test('chat project tools: project_step_add / project_step_done write the task rows and call no bridge op (the fake agent saw nothing)', async () => {
  const T = await import('../../server/chat/tools.js');
  const TT = await import('../../server/lib/taskTree.js');
  const Reg = await import('../../server/lib/registry.js');
  Reg.upsertEntry(u.id, 'octo/notes', { remote: 'alpha:/srv/git/notes.git' });
  const root = TT.rootFor(u.id, 'octo/notes');
  const calls0 = calls.length, log0 = remoteLog().length, md0 = readFileSync(join(CLONE, 'ToDo.md'), 'utf8');
  assert.match(await T.projectStepAdd(u.id, 'octo/notes', 'write the chat tools'), /^Added step \d+ to Notes: write the chat tools/);
  assert.deepEqual(TT.listSteps(u.id, root).map((x) => x.title), ['write the chat tools']);
  assert.match(await T.projectStepDone(u.id, 'octo/notes', 'chat TOOLS', 'done in test'), /^Marked step \d+ done in Notes/);
  assert.deepEqual(TT.listSteps(u.id, root), []);
  assert.match(await T.projectStepDone(u.id, 'octo/notes', String(TT.listSteps(u.id, root, { all: true })[0].id), 'again'), /^Already done/);
  await assert.rejects(T.projectStepDone(u.id, 'octo/notes', 'no such step here', 'x'), (e) => e.statusCode === 422 && e.code === 'bp_chat_tool');
  await assert.rejects(T.projectStepAdd(u.id, 'octo/notes', '  '), /step is required/);
  await assert.rejects(T.projectStepDone(u.id, 'octo/notes', 'one', ''), /explanation is required/);
  assert.equal(calls.length, calls0, 'no workspace call');
  assert.equal(remoteLog().length, log0, 'nothing pushed');
  assert.equal(readFileSync(join(CLONE, 'ToDo.md'), 'utf8'), md0, 'the old ToDo.md is untouched');
});

test('chat project tools: bad paths refused; another member can never reach this project', async () => {
  const T = await import('../../server/chat/tools.js');
  for (const p of ['', '../etc', 'a/../b', 'a b', '/', 'a//b/..']) await assert.rejects(T.projectStepAdd(u.id, p, 't'), /fullPath must be/, p);
  const bob = await addUser();
  const calls0 = calls.length;
  await assert.rejects(T.projectStepAdd(bob.id, 'octo/notes', 'intruder'), (e) => e.statusCode === 422);
  assert.ok(!readFileSync(join(CLONE, 'ToDo.md'), 'utf8').includes('intruder'));
  assert.equal(calls.length, calls0);
});

test('chat project_list: GitHub-less member = started projects only, never claude-login', async () => {
  const T = await import('../../server/chat/tools.js');
  assert.equal(await T.projectList(u.id), 'No projects yet.');
  const db = await import('../../server/lib/db.js');
  db.setUserKv(u.id, 'bp_project_hosts', { 'octo/notes': 'sandbox', 'claude-login': 'sandbox' });
  assert.equal(await T.projectList(u.id), 'Notes (path: octo/notes)'); // the name first (a folder with no task: its last name made readable), the path second
});

test('chat project tools: the registry is the list (a stale started-session key is not), a unique short name resolves, an ambiguous one is named back', async () => {
  const T = await import('../../server/chat/tools.js');
  const db = await import('../../server/lib/db.js');
  const Reg = await import('../../server/lib/registry.js');
  Reg.upsertEntry(u.id, 'octo/notes', { remote: 'alpha:/srv/git/notes.git' });
  Reg.upsertEntry(u.id, 'grp/sub/deep', { remote: 'alpha:/srv/git/deep.git' });
  db.setUserKv(u.id, 'bp_project_hosts', { notes: 'sandbox', 'octo/notes': 'sandbox' }); // "notes": a stale bare key with no clone and no remote
  assert.deepEqual((await T.projectList(u.id)).split('\n').sort(), ['Deep (path: grp/sub/deep)', 'Notes (path: octo/notes)']);
  assert.match(await T.projectStepAdd(u.id, 'notes', 'short name task'), /^Added step \d+ to Notes:/);
  Reg.upsertEntry(u.id, 'other/notes', { remote: 'alpha:/srv/git/other.git' });
  await assert.rejects(T.projectStepAdd(u.id, 'notes', 't2'), /matches several projects: .*Notes \(octo\/notes\)/);
  assert.match(await T.projectStepDone(u.id, 'octo/notes', 'short name task', 'done in the test'), /^Marked step \d+ done in Notes/);
});

/* ---- W3 nested layout + W4 clone URLs / context delivery ---- */
test('the bridge applies the same strict remote rules as the registry (injection, ext::, file://, spaces, local paths refused)', async () => {
  const bad = ['-oProxyCommand=touch /tmp/pwned', 'ext::sh -c id', 'file:///etc/passwd', '/srv/git/x.git', 'alpha:/srv/git/x y.git', 'alpha:/srv/../etc', 'https://user:pw@evil.com/x/y.git', 'ssh://-oProxyCommand=x/y'];
  for (const cloneUrl of bad) await assert.rejects(bridge({ op: 'project_clone', fullPath: 'octo/fresh', cloneUrl }), (e) => e.code === 'bp_bridge_failed' && /invalid cloneUrl/.test(e.message), cloneUrl);
  assert.ok(!existsSync('/tmp/pwned'));
  // accepted shapes get past validation (the clone itself then fails - nothing listens there - which is a different message)
  for (const cloneUrl of ['alpha:/srv/git/x/y.git', 'git@alpha:/srv/git/x/y.git', 'ssh://git@alpha/srv/git/x/y.git']) {
    await assert.rejects(bridge({ op: 'project_clone', fullPath: 'octo/fresh', cloneUrl }), (e) => /could not clone/.test(e.message), cloneUrl);
  }
});

test('mam-ops valid_clone_url agrees with validRemote() on a table of shapes (the two copies must stay in step)', async () => {
  const Rg = await import('../../server/lib/registry.js');
  const urls = ['git@github.com:o/r.git', 'git@github.com:o/r', 'https://github.com/o/r', 'https://github.com/o/r.git', 'https://github.com/o', 'https://github.com/o/r/x', 'https://evil.com/x/y.git', 'https://user:pw@evil.com/x/y.git', 'git@gitlab.com:group/repo.git', 'host:-oX/y', 'http://github.com/o/r',
    'alpha:/srv/git/x/y.git', 'git@alpha:/srv/git/x/y.git', 'ssh://git@alpha/srv/git/x/y.git', 'ssh://alpha:2222/srv/git/x.git', 'ssh://alpha:/x', 'ssh://-oProxyCommand=x/y', 'ssh://h/p q',
    '-oProxyCommand=touch /tmp/pwned', 'ext::sh -c id', 'file:///etc/passwd', '/srv/git/x.git', 'alpha:/srv/git/x y.git', 'alpha:/srv/../etc', 'x:/..', 'git://h:/x', 'fd::3', 'HTTPS://github.com/o/r',
    'alpha:/srv/git/x.git\n-oProxyCommand=y', 'a'.repeat(301) + ':/x', 'a'.repeat(250) + ':/x', '', 'host:', 'host:/', 'h@:/x', '_u@h:/x'];
  const py = 'import json,sys,importlib.machinery as m,importlib.util as u\nl=m.SourceFileLoader("mo",sys.argv[1]);s=u.spec_from_loader("mo",l);o=u.module_from_spec(s);l.exec_module(o)\nprint(json.dumps([o.valid_clone_url(x) for x in json.load(sys.stdin)]))';
  const got = JSON.parse(execFileSync('python3', ['-c', py, OPS_SRC], { input: JSON.stringify(urls), encoding: 'utf8' }));
  assert.deepEqual(got, urls.map((x) => Rg.validRemote(x)), urls.filter((x, i) => got[i] !== Rg.validRemote(x)).join(' | '));
});

test('the bridge refuses a traversal / invalid fullPath before anything runs', async () => {
  for (const fullPath of ['../x', 'a/../b', '/abs', 'a//b', '.hidden/x', 'a/.git/x']) {
    await assert.rejects(bridge({ op: 'project_files', fullPath, cloneUrl: '' }), (e) => e.statusCode === 400 && e.code === 'bp_bad', fullPath);
  }
  assert.equal(calls.length, 0);
});

test('two projects with the same basename are two distinct nested dirs', async () => {
  for (const g of ['x', 'y']) sh(`mkdir -p '${HOME}/projects/${g}/website' && cd '${HOME}/projects/${g}/website' && git init -q -b main && printf -- 'site of ${g}\\n' > index.txt && git add index.txt && git commit -qm i`);
  for (const g of ['x', 'y']) {
    const f = await bridge({ op: 'project_file', fullPath: `${g}/website`, path: 'index.txt' });
    assert.equal(Buffer.from(f.data, 'base64').toString(), `site of ${g}\n`);
  }
});

test('deliverContext: writes the GENERATED .mam/context.md in the clone, excludes .mam/ (git status clean), is idempotent, follows the settings, skips a missing clone', async () => {
  const Rg = await import('../../server/lib/registry.js');
  Rg.upsertEntry(u.id, 'octo/notes', { remote: 'alpha:/srv/git/octo/notes.git' });
  assert.equal(await Rg.deliverContext(u.id, 'octo/notes'), true);
  const md = readFileSync(join(CLONE, '.mam', 'context.md'), 'utf8');
  assert.equal(md, Rg.contextMarkdown(u.id, 'octo/notes'));
  assert.match(md, /^# Notes\n- Project: `octo\/notes` - this clone: `.*\/octo\/notes` \(your my AI mind sandbox\)\n- Clone remote: `alpha:\/srv\/git\/octo\/notes\.git`\n/);
  assert.equal(sh(`git -C '${CLONE}' status --porcelain`).trim(), '');
  assert.equal(await Rg.deliverContext(u.id, 'octo/notes'), true); // again: same file, one exclude line
  assert.equal(sh(`grep -c '^\\.mam/$' '${CLONE}/.git/info/exclude'`).trim(), '1');
  assert.equal(sh(`git -C '${CLONE}' status --porcelain`).trim(), '');
  Rg.upsertEntry(u.id, 'octo/notes', { show_hidden: true }); // a settings change regenerates the file
  assert.equal(await Rg.deliverContext(u.id, 'octo/notes'), true);
  assert.match(readFileSync(join(CLONE, '.mam', 'context.md'), 'utf8'), /^# Notes\n/);
  Rg.upsertEntry(u.id, 'octo/ghost', {});
  assert.equal(await Rg.deliverContext(u.id, 'octo/ghost'), false); // no clone yet: nothing written
  assert.ok(!existsSync(join(HOME, 'projects', 'octo', 'ghost')));
  assert.equal(await Rg.deliverContext(u.id, '../etc'), false);
});

test('claude_usage runs in the sandbox: no login file, or a login without a token, is a clear 422 (no network touched)', async () => {
  process.env.MAM_CLAUDE_USAGE = '1';
  try {
  await assert.rejects(bridge({ op: 'claude_usage' }), (e) => e.code === 'bp_bridge_failed' && /no Claude login in your sandbox yet/.test(e.message));
  mkdirSync(join(HOME, '.claude'), { recursive: true });
  writeFileSync(join(HOME, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { scopes: ['user:profile'] } }));
  try {
    await assert.rejects(bridge({ op: 'claude_usage' }), (e) => e.code === 'bp_bridge_failed' && /no Claude login in your sandbox yet/.test(e.message), 'the python side reports the same');
  } finally { writeFileSync(join(HOME, '.claude', '.credentials.json'), '{}'); }
  } finally { delete process.env.MAM_CLAUDE_USAGE; }
});

// A fake api.anthropic.com for the usage op (MAM_ANTHROPIC_API is the bridge's override seam): the account usage
// endpoint as an account without a 5-hour window answers it (five_hour null, the Fable weekly cap only in
// limits[] as the active weekly_scoped entry). Every other path is a 404.
async function withFakeApi(opts, fn) {
  const seen = [];
  const api = createServer((req, res) => {
    const parts = []; req.on('data', (d) => parts.push(d));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(parts).toString() });
      if (req.url === '/api/oauth/usage') {
        if (opts.usageCode) { res.writeHead(opts.usageCode, { 'content-type': 'application/json' }); return res.end('{}'); }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          five_hour: null,
          seven_day: { utilization: 31.0, resets_at: '2026-11-06T16:00:00.008337+00:00', limit_dollars: null, locked_reason: null },
          seven_day_opus: null, seven_day_sonnet: null, extra_usage: { is_enabled: false, utilization: null },
          limits: [
            { kind: 'weekly_all', group: 'weekly', percent: 31, severity: 'normal', resets_at: '2026-11-06T16:00:00.008337+00:00', scope: null, is_active: false },
            { kind: 'weekly_scoped', group: 'weekly', percent: 53, severity: 'normal', resets_at: '2026-11-06T16:00:00.008503+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: true },
          ],
          spend: { used: { amount_minor: 0 }, percent: 0 },
        }));
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  process.env.MAM_ANTHROPIC_API = `http://127.0.0.1:${api.address().port}`;
  if (opts.on !== false) process.env.MAM_CLAUDE_USAGE = '1'; else delete process.env.MAM_CLAUDE_USAGE; // the site's switch, as the workspace's environment
  mkdirSync(join(HOME, '.claude'), { recursive: true });
  writeFileSync(join(HOME, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-test-token', scopes: opts.scopes } }));
  try { return await fn(seen); } finally { delete process.env.MAM_ANTHROPIC_API; delete process.env.MAM_CLAUDE_USAGE; writeFileSync(join(HOME, '.claude', '.credentials.json'), '{}'); api.close(); }
}

test('claude_usage (account endpoint): limits[] yields the Fable weekly cap as a tier window, binding_tier, and an absent 5h window', async () => {
  await withFakeApi({ scopes: ['user:profile', 'user:inference'] }, async (seen) => {
    const r = await bridge({ op: 'claude_usage' });
    assert.equal(r.source, 'usage');
    assert.deepEqual(seen.map((s) => s.url), ['/api/oauth/usage'], 'one request');
    assert.equal(seen[0].auth, 'Bearer sk-ant-test-token', 'the login in the sandbox is used in place');
    assert.equal(r.seven_day.utilization, 0.31); assert.equal(r.seven_day.reset, Date.parse('2026-11-06T16:00:00Z') / 1000);
    assert.equal(r.five_hour.utilization, 0); assert.equal(r.five_hour.reset, null); assert.equal(r.five_hour.absent, true, 'no 5h window');
    assert.equal(r.representative, 'seven_day'); assert.equal(r.binding_tier, 'fable');
    assert.deepEqual(Object.keys(r.windows), ['7d'], 'pool windows carry no model cap');
    const f = r.tiers.fable;
    assert.equal(f.state, 'available'); assert.equal(f.representative, 'seven_day_overage_included', 'the active scoped limit is the binding window');
    assert.equal(f.windows['7d_oi'].utilization, 0.53); assert.equal(f.windows['7d_oi'].status, 'allowed'); assert.equal(f.windows['7d'].utilization, 0.31);
    assert.equal(f.seven_day.utilization, 0.31); assert.equal(f.five_hour.absent, true);
    for (const k of ['sonnet', 'opus']) {
      assert.equal(r.tiers[k].state, 'available'); assert.equal(r.tiers[k].representative, 'seven_day');
      assert.deepEqual(Object.keys(r.tiers[k].windows), ['7d'], k + ' tracks the pool (no cap)');
    }
    assert.ok(!JSON.stringify(r).includes('sk-ant-test-token'), 'only numbers come back');
  });
});

test('claude_usage through the bridge: a login without user:profile gives { available: false } and no request; with the meter off, the same for any login', async () => {
  await withFakeApi({ scopes: ['user:inference'] }, async (seen) => {
    const r = await bridge({ op: 'claude_usage' });
    assert.deepEqual([r.available, r.why], [false, 'login']);
    assert.equal(seen.length, 0, 'nothing is asked, and no message is sent to a model in its place');
  });
  await withFakeApi({ scopes: ['user:profile', 'user:inference'], on: false }, async (seen) => {
    const r = await bridge({ op: 'claude_usage' });
    assert.deepEqual([r.available, r.why], [false, 'site']);
    assert.equal(seen.length, 0);
  });
});

test('claude_usage: a 401 from the account endpoint is the stale-login message, after one request', async () => {
  await withFakeApi({ scopes: ['user:profile'], usageCode: 401 }, async (seen) => {
    await assert.rejects(bridge({ op: 'claude_usage' }), (e) => e.code === 'bp_bridge_failed' && /Claude login needs a refresh/.test(e.message));
    assert.deepEqual(seen.map((s) => s.url), ['/api/oauth/usage']);
  });
});

// ---- the second seat (docs/design/second-seat.md): seat_create / seat_remove / seat_origin through the real mam-ops, seat contexts through deliverContext ----
const SEAT2 = join(HOME, '.local', 'share', 'mam', 'seats', '2', 'octo', 'notes');
const g = (dir, cmd) => sh(`git -C '${dir}' ${cmd}`).trim();

test('seat_create with a remote: a full clone of origin at the seats root (outside projects), identity copied, .mam/ excluded, idempotent', async () => {
  sh(`git -C '${CLONE}' config user.name 'Seat Owner'; git -C '${CLONE}' config user.email seat@owner.test`);
  const r = await bridge({ op: 'seat_create', fullPath: 'octo/notes' });
  assert.deepEqual([r.ok, r.created, r.hub], [true, true, false]);
  assert.ok(existsSync(join(SEAT2, '.git')) && existsSync(join(SEAT2, 'ToDo.md')));
  assert.equal(g(SEAT2, 'config --get remote.origin.url'), BARE);
  assert.deepEqual([g(SEAT2, 'config --local --get user.name'), g(SEAT2, 'config --local --get user.email')], ['Seat Owner', 'seat@owner.test']);
  assert.equal(sh(`grep -c '^\\.mam/$' '${SEAT2}/.git/info/exclude'`).trim(), '1');
  assert.ok(!existsSync(join(HOME, 'projects', 'octo', 'notes', '.git', 'x')) && !existsSync(join(HOME, 'projects', '.local')));
  assert.equal((await bridge({ op: 'seat_create', fullPath: 'octo/notes' })).created, false);
  assert.ok(!existsSync(join(HOME, 'hubs')) && !existsSync(join(HOME, '.local', 'share', 'mam', 'hubs'))); // a remote means no hub
});

test('seat_create installs the project\'s node dependencies: npm ci runs detached in the new clone when it has a package-lock.json, and only then', async () => {
  const marker = join(HOME, 'npm-ran');
  writeFileSync(join(HOME, '.local/bin/npm'), `#!/bin/sh\necho "$PWD $*" > '${marker}'\necho installed\n`, { mode: 0o755 });
  assert.equal((await bridge({ op: 'seat_create', fullPath: 'octo/notes' })).deps, false); // no lock file: nothing is started
  assert.equal((await bridge({ op: 'seat_remove', fullPath: 'octo/notes' })).removed, true);
  sh(`cd '${CLONE}'; echo '{}' > package-lock.json; git add package-lock.json; git -c user.name=t -c user.email=t@t.test commit -qm lock; git push -q origin main`);
  const r = await bridge({ op: 'seat_create', fullPath: 'octo/notes' });
  assert.deepEqual([r.created, r.deps], [true, true]);
  for (let i = 0; i < 100 && !existsSync(marker); i++) await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(readFileSync(marker, 'utf8').trim(), `${SEAT2} ci --no-audit --no-fund`);
  for (let i = 0; i < 100 && !readFileSync(join(SEAT2, '.mam/tmp/npm-ci.log'), 'utf8'); i++) await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(readFileSync(join(SEAT2, '.mam/tmp/npm-ci.log'), 'utf8').trim(), 'installed');
  assert.equal(g(SEAT2, 'status --porcelain'), ''); // the log sits under the excluded .mam/
});

test('seat_status: a seat\'s clone against its remote - clean, uncommitted, unpushed, behind after a fetch, and a side branch against main', async () => {
  const st = async (seat, fetch) => { const r = await bridge({ op: 'seat_status', fullPath: 'octo/notes', clone: seat, fetch }); return [r.exists, r.branch, r.main, r.dirty, r.ahead, r.behind, r.unmerged, r.behind_main]; };
  assert.deepEqual(await st(2), [false, '', '', 0, 0, 0, 0, 0]); // no second seat yet
  await bridge({ op: 'seat_create', fullPath: 'octo/notes' });
  assert.deepEqual(await st(2), [true, 'main', 'main', 0, 0, 0, 0, 0]);
  const ci = (dir, f) => sh(`cd '${dir}'; echo x >> ${f}; git add ${f}; git -c user.name=t -c user.email=t@t.test commit -qm ${f}`);
  writeFileSync(join(SEAT2, 'note.txt'), 'x'); ci(SEAT2, 'a.txt');
  assert.deepEqual(await st(2), [true, 'main', 'main', 1, 1, 0, 0, 0]); // one untracked file, one commit not pushed
  ci(CLONE, 'b.txt'); sh(`git -C '${CLONE}' push -q origin main`);
  assert.deepEqual((await st(2)).slice(4, 6), [1, 0]); // seat 1 pushed, but nobody asked the remote yet
  assert.deepEqual((await st(2, true)).slice(4, 6), [1, 1]);
  assert.deepEqual(await st(1), [true, 'main', 'main', 0, 0, 0, 0, 0]);
  sh(`cd '${SEAT2}'; git checkout -q -b research; git push -q -u origin research 2>/dev/null`);
  assert.deepEqual(await st(2), [true, 'research', 'main', 1, 0, 0, 1, 1]); // pushed to its own branch: one commit main lacks, one it lacks
});

test('seat_create without a remote: a bare hub becomes seat 1\'s origin (upstream set) and seat 2 clones it; the two share work through it', async () => {
  const files = { 'ToDo.md': '---\n## ^ DONE\n## v TO DO\n---\n- [ ] first\n', 'README.md': 'solo\n' };
  assert.equal((await bridge({ op: 'project_create', fullPath: 'octo/solo', files })).created, true);
  const one = join(HOME, 'projects', 'octo', 'solo'), two = join(HOME, '.local', 'share', 'mam', 'seats', '2', 'octo', 'solo'), hub = join(HOME, '.local', 'share', 'mam', 'hubs', 'octo', 'solo.git');
  assert.equal(sh(`git -C '${one}' remote`).trim(), ''); // no origin yet
  const r = await bridge({ op: 'seat_create', fullPath: 'octo/solo' });
  assert.deepEqual([r.created, r.hub], [true, true]);
  assert.equal(sh(`git --git-dir='${hub}' rev-parse --is-bare-repository`).trim(), 'true');
  assert.equal(g(one, 'config --get remote.origin.url'), hub);
  assert.equal(g(one, 'rev-parse --abbrev-ref @{u}'), 'origin/main');
  assert.equal(g(two, 'config --get remote.origin.url'), hub);
  // seat 2 commits and pushes, seat 1 pulls it
  sh(`cd '${two}' && echo two > two.txt && git add two.txt && git commit -qm 'from seat 2' && git push -q origin HEAD`);
  sh(`cd '${one}' && git pull -q --rebase`);
  assert.equal(readFileSync(join(one, 'two.txt'), 'utf8'), 'two\n');
  // a second create (hub already there, origin set) changes nothing
  assert.deepEqual([(await bridge({ op: 'seat_create', fullPath: 'octo/solo' })).created, g(one, 'config --get remote.origin.url')], [false, hub]);
});

test('seat_create / seat_remove / seat_origin: refusals - no seat-1 clone, a foreign projectDir, bad paths', async () => {
  await assert.rejects(bridge({ op: 'seat_create', fullPath: 'octo/ghost' }), /no clone in your workspace/);
  await assert.rejects(bridge({ op: 'seat_origin', fullPath: 'octo/notes', url: 'file:///etc' }), /not a valid clone URL/);
  for (const bad of ['../x', 'a/../b']) await assert.rejects(bridge({ op: 'seat_remove', fullPath: bad }), /Bad project path/);
  const { ops } = await import('../../server/lib/exec.js');
  const r = await ops('seat_create', { fullPath: 'octo/notes', projectDir: '/home/mam/projects/elsewhere' }, u.id, 20);
  assert.deepEqual([r.ok, r.error], [false, 'missing or invalid projectDir']);
});

test('seat_remove refuses while seat 2 has uncommitted changes or commits no remote holds, then removes the clone (and empty parents), keeping seat 1', async () => {
  await bridge({ op: 'seat_create', fullPath: 'octo/notes' });
  sh(`echo wip > '${SEAT2}/wip.txt'`);
  let r = await bridge({ op: 'seat_remove', fullPath: 'octo/notes' });
  assert.deepEqual([r.removed, r.dirty, r.unpushed], [false, 1, 0]);
  assert.match(r.blocked, /1 uncommitted change\./);
  sh(`cd '${SEAT2}' && git add wip.txt && git commit -qm wip`);
  r = await bridge({ op: 'seat_remove', fullPath: 'octo/notes' });
  assert.deepEqual([r.removed, r.dirty, r.unpushed], [false, 0, 1]);
  assert.match(r.blocked, /1 commit not on origin\./);
  sh(`echo more > '${SEAT2}/more.txt'`);
  assert.match((await bridge({ op: 'seat_remove', fullPath: 'octo/notes' })).blocked, /1 uncommitted change and 1 commit not on origin/);
  assert.ok(existsSync(join(SEAT2, 'wip.txt'))); // refusals touch nothing
  sh(`rm '${SEAT2}/more.txt'; cd '${SEAT2}' && git push -q origin HEAD`);
  r = await bridge({ op: 'seat_remove', fullPath: 'octo/notes', session: 'claude-octo-notes-none' }); // a session that is not running is fine
  assert.deepEqual(r, { ok: true, removed: true });
  assert.ok(!existsSync(SEAT2) && !existsSync(join(HOME, '.local', 'share', 'mam', 'seats', '2', 'octo')));
  assert.ok(existsSync(join(CLONE, '.git')));
  assert.deepEqual(await bridge({ op: 'seat_remove', fullPath: 'octo/notes' }), { ok: true, removed: true, absent: true });
  await assert.rejects(bridge({ op: 'seat_remove', fullPath: 'octo/notes', session: 'bash' }), /refusing to stop a non-claw session/);
});

test('seat_origin: seat 2\'s origin follows a changed remote (set-url, fetch), no seat 2 = nothing to do', async () => {
  assert.deepEqual((await bridge({ op: 'seat_origin', fullPath: 'octo/notes', url: 'host:/a/b.git' })).updated, false);
  await bridge({ op: 'seat_create', fullPath: 'octo/notes' });
  const other = join(dir, 'other.git');
  sh(`rm -rf '${other}'; git clone -q --bare '${BARE}' '${other}'; printf '[url "${dir}/"]\\n\\tinsteadOf = fakehost:/\\n' > '${HOME}/.gitconfig'`);
  const r = await bridge({ op: 'seat_origin', fullPath: 'octo/notes', url: 'fakehost:/other.git' });
  assert.equal(r.updated, true);
  assert.equal(g(SEAT2, 'config --get remote.origin.url'), 'fakehost:/other.git');
  assert.equal(g(SEAT2, 'rev-parse --abbrev-ref @{u}'), 'origin/main');
  sh(`rm -f '${HOME}/.gitconfig'`);
});

test('deliverContext with a second seat: BOTH clones get their own context.md and .mam/seat; removing the seat clears the file in seat 1', async () => {
  const Rg = await import('../../server/lib/registry.js');
  Rg.upsertEntry(u.id, 'octo/notes', { remote: BARE.replace(dir, 'fakehost:') });
  assert.equal(await Rg.deliverContext(u.id, 'octo/notes'), true);
  assert.ok(!existsSync(join(CLONE, '.mam', 'seat'))); // no seat 2: no seat file
  await bridge({ op: 'seat_create', fullPath: 'octo/notes' });
  Rg.upsertEntry(u.id, 'octo/notes', { seat2: true });
  assert.equal(await Rg.deliverContext(u.id, 'octo/notes'), true);
  assert.deepEqual([readFileSync(join(CLONE, '.mam', 'seat'), 'utf8'), readFileSync(join(SEAT2, '.mam', 'seat'), 'utf8')], ['1\n', '2\n']);
  assert.equal(readFileSync(join(CLONE, '.mam', 'context.md'), 'utf8'), Rg.contextMarkdown(u.id, 'octo/notes', 1).replaceAll('/home/mam', HOME).replaceAll(HOME, '/home/mam'));
  const c2 = readFileSync(join(SEAT2, '.mam', 'context.md'), 'utf8');
  assert.match(c2, /You are seat 2\./);
  assert.match(c2, /this clone: `\/home\/mam\/\.local\/share\/mam\/seats\/2\/octo\/notes`/);
  assert.equal(sh(`git -C '${SEAT2}' status --porcelain`).trim(), ''); // .mam/ is excluded in the second clone too
  Rg.upsertEntry(u.id, 'octo/notes', { seat2: false });
  assert.equal(await Rg.deliverContext(u.id, 'octo/notes'), true);
  assert.ok(!existsSync(join(CLONE, '.mam', 'seat')));
  assert.doesNotMatch(readFileSync(join(CLONE, '.mam', 'context.md'), 'utf8'), /Two seats/);
});

test('claude_plan: the plan NAMES of the sandbox login and nothing else (no token); no login is the same clear refusal', async () => {
  const cf = join(HOME, '.claude', '.credentials.json');
  mkdirSync(join(HOME, '.claude'), { recursive: true });
  writeFileSync(cf, '{}');
  await assert.rejects(bridge({ op: 'claude_plan' }), (e) => /no Claude login in your sandbox yet/.test(e.message));
  writeFileSync(cf, JSON.stringify({ claudeAiOauth: { accessToken: 'sk-secret-token', refreshToken: 'r-secret', subscriptionType: 'Max', rateLimitTier: 'default_claude_max_20x' } }));
  try {
    const r = await bridge({ op: 'claude_plan' });
    assert.deepEqual({ plan: r.plan, tier: r.tier }, { plan: 'max', tier: 'default_claude_max_20x' });
    assert.ok(!/secret/.test(JSON.stringify(r)));
  } finally { writeFileSync(cf, '{}'); }
});
