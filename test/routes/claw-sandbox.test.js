import { fakeAgent, resetAgent, addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeDocker } from '../docker-fake.js';
const db = await freshDb();
const fd = await startFakeDocker();
const R = await import('../../server/lib/runtime/index.js');
let app, adm, cadm, member, cm;
before(async () => { app = await makeApp(); adm = await addUser({ role: 'admin' }); member = await addUser(); cadm = client(app, await sessionFor(adm)); cm = client(app, await sessionFor(member)); });
after(async () => { await app.close(); await fd.close(); });
beforeEach(() => { fd.reset(); R.resetCache(); delete process.env.MAM_RUNTIME; });
afterEach(() => { mock.restoreAll(); resetAgent(); });
const docker = () => { process.env.MAM_RUNTIME = 'docker'; };
const box = (u, o = {}) => fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ...o });
const base = '/api/bp/v1/claw/sandbox';

test('unconfigured: sandbox status is {configured:false}, stop is a no-op ok, sweep is 422 bp_sandbox_unconfigured', async () => {
  assert.deepEqual((await cadm('GET', base)).body, { configured: false });
  assert.deepEqual((await cadm('POST', `${base}/stop`, {})).body, { ok: true });
  const sw = await cadm('POST', `${base}/sweep`, {});
  assert.deepEqual([sw.status, sw.body.code], [422, 'bp_sandbox_unconfigured']);
  assert.equal(fd.calls(/GET \/containers/).length, 0);
});

const TIER = { name: 'low', memory: 1073741824, cpus: 1, pids: 512, storage: 2147483648, maxSessions: 2, idle: 30, attach: 6291456, media: 26214400, maxTodos: 50, maxProjects: 3, machines: 5, seats: 1, jobs: 2, jobMinInterval: 60, jobTimeout: 10, mailPerDay: null, mailRecipients: 5, mailAttach: 10485760, netMonth: 161061273600, unlimited: [] };
test('members are 403 bp_feature_off on all three (not member-login mode)', async () => {
  docker();
  const keep = process.env.MAM_CHAT_AUTH; delete process.env.MAM_CHAT_AUTH;
  try {
    for (const [m, p] of [['GET', base], ['POST', `${base}/stop`], ['POST', `${base}/sweep`]]) assert.equal((await cm(m, p, m === 'POST' ? {} : undefined)).body.code, 'bp_feature_off', p);
  } finally { if (keep !== undefined) process.env.MAM_CHAT_AUTH = keep; }
});

test('member-login mode: status and stop pass the gate for the member\'s own sandbox, sweep stays admin-only', async () => {
  docker();
  const keep = process.env.MAM_CHAT_AUTH; process.env.MAM_CHAT_AUTH = 'member';
  try {
    assert.notEqual((await cm('GET', base)).body.code, 'bp_feature_off');
    const st = await cm('POST', `${base}/stop`, {});
    assert.notEqual(st.body.code, 'bp_feature_off');
    assert.equal(st.status, 200);
    assert.deepEqual((await cm('POST', `${base}/stop`, { host: 'hostX' })).body.code, 'bp_feature_off');
    assert.equal((await cm('POST', `${base}/sweep`, {})).body.code, 'bp_feature_off');
  } finally { if (keep === undefined) delete process.env.MAM_CHAT_AUTH; else process.env.MAM_CHAT_AUTH = keep; }
});

test('configured with no container: STOPPED with empty fields', async () => {
  docker();
  const r = await cadm('GET', base);
  assert.deepEqual(r.body, { configured: true, status: 'STOPPED', address: '', id: '', host: '', reason: '', session: null, tier: TIER, tools: ['schedule', 'amazon', 'devtools'] });
});

test('configured with a running container: status, address, id, host and the remembered session; polling marks the sandbox as in use', async () => {
  docker();
  box(adm, { ip: '10.0.0.7' });
  db.setUserKv(adm.id, '_mam_sandbox_session', { name: 'claude-p-1', cwd: '/home/mam/projects/p', project: 'p' });
  const r = await cadm('GET', base);
  assert.deepEqual(r.body, { configured: true, status: 'RUNNING', address: '10.0.0.7', id: `mam-sandbox-u${adm.id}`, host: 'local', reason: '', session: { name: 'claude-p-1', cwd: '/home/mam/projects/p', project: 'p' }, tier: TIER, tools: ['schedule', 'amazon', 'devtools'] });
  assert.ok(db.getUserKv(adm.id, '_mam_sandbox_seen') > 0);
});

test('a sweep-hibernated sandbox is woken by the first poll (page open): container recreated, session remembered again, record cleared', async () => {
  docker(); fakeAgent().install(); // an agent answers: without one every exec in the wake sat out its full timeout
  const session = { name: 'claude-p-1', cwd: '/home/mam/projects/p', project: 'p' };
  db.setUserKv(adm.id, '_mam_sandbox_hibernated', { at: 5, idle_min: 30, sessions: ['claude-p-1'], session });
  const r = await cadm('GET', base);
  assert.equal(fd.calls(/POST \/containers\/create/).length, 1, 'ensure() recreated the container');
  assert.equal(fd.calls(/POST \/containers\/[^/]+\/start/).length, 1);
  assert.equal(r.body.status, 'RUNNING'); assert.deepEqual(r.body.session, session);
  assert.equal(r.body.hibernated, undefined, 'the record is consumed');
  assert.equal(db.getUserKv(adm.id, '_mam_sandbox_hibernated', null), null);
  assert.deepEqual(db.getUserKv(adm.id, '_mam_sandbox_session', null), session);
  // a second poll does nothing more
  await cadm('GET', base);
  assert.equal(fd.calls(/POST \/containers\/create/).length, 1);
  db.delUserKv(adm.id, '_mam_sandbox_session');
});

test('a hibernated sandbox already woken (a task-file poll) still gets its session back; a record without one just wakes; no record = no wake', async () => {
  docker(); fakeAgent().install(); // an agent answers: without one every exec in the wake sat out its full timeout
  box(adm, { ip: '10.0.0.7' }); // running again, but its terminals died with the hibernation
  const session = { name: 'claude-p-1', cwd: '/home/mam/projects/p', project: 'p' };
  db.setUserKv(adm.id, '_mam_sandbox_hibernated', { at: 5, idle_min: 30, sessions: ['claude-p-1'], session });
  assert.deepEqual((await cadm('GET', base)).body.session, session);
  assert.equal(fd.calls(/POST \/containers\/create/).length, 0, 'already running: nothing created');
  assert.equal(db.getUserKv(adm.id, '_mam_sandbox_hibernated', null), null);
  db.delUserKv(adm.id, '_mam_sandbox_session');
  fd.reset(); R.resetCache();
  db.setUserKv(adm.id, '_mam_sandbox_hibernated', { at: 5, idle_min: 30, sessions: [] }); // a pre-2026-11-05 record
  assert.equal((await cadm('GET', base)).body.status, 'RUNNING');
  assert.equal(fd.calls(/POST \/containers\/create/).length, 1);
  assert.equal(db.getUserKv(adm.id, '_mam_sandbox_session', null), null, 'nothing to remember');
  fd.reset(); R.resetCache();
  assert.equal((await cadm('GET', base)).body.status, 'STOPPED', 'a member-stopped sandbox (no record) is left alone');
  assert.equal(fd.calls(/POST \/containers\/create/).length, 0);
});

test('stop: removes the container, then status reads STOPPED', async () => {
  docker();
  box(adm);
  assert.equal((await cadm('GET', base)).body.status, 'RUNNING');
  assert.deepEqual((await cadm('POST', `${base}/stop`, {})).body, { ok: true });
  assert.equal(fd.containers.size, 0);
  assert.equal((await cadm('GET', base)).body.status, 'STOPPED');
});

test('sweep: runs one pass and returns the report (nothing running -> [])', async () => {
  docker();
  assert.deepEqual((await cadm('POST', `${base}/sweep`, {})).body, { ok: true, report: [] });
});

test('sweep stops an idle container and reports it', async () => {
  docker(); fakeAgent().install(); // reachable agent, no tmux sessions
  db.delUserKv(adm.id, '_mam_sandbox_seen');
  box(adm, { created: 1000 });
  const r = await cadm('POST', `${base}/sweep`, {});
  assert.deepEqual([r.body.report[0].uid, r.body.report[0].action], [adm.id, 'stopped']);
  assert.equal(fd.containers.size, 0);
  assert.ok(db.getUserKv(adm.id, '_mam_sandbox_hibernated'));
});

test('claw/sandbox/claude: not member mode, then member mode against a fake chatd (logged_in true/false, unreachable null)', async () => {
  const http = await import('node:http');
  let li = false;
  const srv = http.createServer((q, r) => {
    if (q.headers.authorization !== 'Bearer sek') { r.statusCode = 401; return r.end('{}'); }
    r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ ok: true, logged_in: li, chats: [] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const keep = { a: process.env.MAM_CHAT_AUTH, u: process.env.MAM_CHATD_URL, s: process.env.MAM_CHATD_SECRET };
  try {
    delete process.env.MAM_CHAT_AUTH;
    assert.deepEqual((await cm('GET', `${base}/claude`)).body, { member_mode: false, running: false, logged_in: null, last_known: null });
    process.env.MAM_CHAT_AUTH = 'member'; process.env.MAM_CHATD_SECRET = 'sek';
    process.env.MAM_CHATD_URL = `http://127.0.0.1:${srv.address().port}`;
    assert.deepEqual((await cm('GET', `${base}/claude`)).body, { member_mode: true, running: true, logged_in: false, last_known: false });
    li = true;
    assert.deepEqual((await cm('GET', `${base}/claude`)).body, { member_mode: true, running: true, logged_in: true, last_known: true });
    assert.equal(db.getUserKv(member.id, '_mam_claude_login').logged_in, true);
    assert.equal(db.getUserKv(member.id, '_mam_login_closed'), true, 'logged in: the sign-in terminal was closed once');
    await new Promise((r) => srv.close(r));
    assert.deepEqual((await cm('GET', `${base}/claude`)).body, { member_mode: true, running: true, logged_in: null, last_known: true }); // unreachable: the remembered yes/no
  } finally {
    for (const [k, v] of [['MAM_CHAT_AUTH', keep.a], ['MAM_CHATD_URL', keep.u], ['MAM_CHATD_SECRET', keep.s]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    srv.close();
  }
});

test('claw/sandbox/attention (polled only while the tab is visible) marks the sandbox as in use for the idle sweep', async () => {
  const keep = process.env.MAM_CHAT_AUTH;
  process.env.MAM_CHAT_AUTH = 'member'; docker();
  db.delUserKv(adm.id, '_mam_sandbox_seen');
  try {
    const r = await cadm('GET', `${base}/attention`);
    assert.equal(r.status, 200);
    assert.ok(db.getUserKv(adm.id, '_mam_sandbox_seen', 0) > 0);
  } finally { if (keep === undefined) delete process.env.MAM_CHAT_AUTH; else process.env.MAM_CHAT_AUTH = keep; }
});

test('claw/sandbox/claude warms a connected member\'s stopped sandbox at page load, and only a connected one', async () => {
  const keep = { a: process.env.MAM_CHAT_AUTH, u: process.env.MAM_CHATD_URL };
  process.env.MAM_CHAT_AUTH = 'member'; delete process.env.MAM_CHATD_URL; docker();
  const mine = () => [...fd.containers.keys()].filter((n) => n === `mam-sandbox-u${member.id}`).length;
  const settle = async (want) => { for (let i = 0; i < 40 && mine() !== want; i++) await new Promise((r) => setTimeout(r, 25)); return mine(); };
  try {
    db.setUserKv(member.id, '_mam_claude_login', { logged_in: false, at: 'x' });
    assert.equal((await cm('GET', `${base}/claude`)).body.last_known, false);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(mine(), 0, 'never connected: nothing starts');
    db.setUserKv(member.id, '_mam_claude_login', { logged_in: true, at: 'x' });
    assert.equal((await cm('GET', `${base}/claude`)).body.last_known, true);
    assert.equal(await settle(1), 1, 'connected: the sandbox starts without the request waiting for it');
  } finally {
    for (const [k, v] of [['MAM_CHAT_AUTH', keep.a], ['MAM_CHATD_URL', keep.u]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('Log out of Claude (separate from app logout): pending until the sandbox can be reached, reported as signed out meanwhile', async () => {
  const http = await import('node:http');
  const { requestClaudeLogout, claudeLogoutPending } = await import('../../server/lib/claudeLogout.js');
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ ok: true, logged_in: true, chats: [] })); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const keep = { a: process.env.MAM_CHAT_AUTH, u: process.env.MAM_CHATD_URL, s: process.env.MAM_CHATD_SECRET };
  try {
    delete process.env.MAM_CHAT_AUTH;
    await requestClaudeLogout(member.id);
    assert.equal(claudeLogoutPending(member.id), false); // not member mode: nothing to do
    assert.equal((await cm('POST', `${base}/claude/logout`, {})).status, 400);
    process.env.MAM_CHAT_AUTH = 'member'; process.env.MAM_CHATD_SECRET = 'sek';
    process.env.MAM_CHATD_URL = `http://127.0.0.1:${srv.address().port}`;
    assert.deepEqual((await cm('POST', `${base}/claude/logout`, {})).body, { ok: true, pending: true });
    assert.equal(claudeLogoutPending(member.id), true); // no exec channel in tests: stays pending
    assert.equal(db.getUserKv(member.id, '_mam_claude_login').logged_in, false);
    // chatd still sees the file, but the sign-out has not landed: signed out.
    assert.deepEqual((await cm('GET', `${base}/claude`)).body, { member_mode: true, running: true, logged_in: false, last_known: false });
    db.delUserKv(member.id, '_mam_claude_logout'); // as if the exec landed and the member signed in again
    assert.deepEqual((await cm('GET', `${base}/claude`)).body, { member_mode: true, running: true, logged_in: true, last_known: true });
  } finally {
    for (const [k, v] of [['MAM_CHAT_AUTH', keep.a], ['MAM_CHATD_URL', keep.u], ['MAM_CHATD_SECRET', keep.s]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    srv.close();
  }
});

test('claw/sandbox/attention: empty when not member mode / unreachable; asking from a fake chatd', async () => {
  const http = await import('node:http');
  let sessions = [{ key: 'claude-p', state: 'working', reason: 'PreToolUse', at: 5 }];
  const srv = http.createServer((q, r) => {
    if (q.headers.authorization !== 'Bearer sek' || q.url !== '/attention') { r.statusCode = 401; return r.end('{}'); }
    r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ ok: true, sessions }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const keep = { a: process.env.MAM_CHAT_AUTH, u: process.env.MAM_CHATD_URL, s: process.env.MAM_CHATD_SECRET };
  const none = { running: false, asking: false, sessions: [] };
  try {
    delete process.env.MAM_CHAT_AUTH;
    assert.deepEqual((await cm('GET', `${base}/attention`)).body, none);
    process.env.MAM_CHAT_AUTH = 'member'; process.env.MAM_CHATD_SECRET = 'sek';
    process.env.MAM_CHATD_URL = `http://127.0.0.1:${srv.address().port}`;
    assert.deepEqual((await cm('GET', `${base}/attention`)).body, { running: true, asking: false, sessions });
    sessions = [...sessions, { key: 'claude-q', state: 'asking', reason: 'question', at: 6 }];
    assert.deepEqual((await cm('GET', `${base}/attention`)).body, { running: true, asking: true, sessions });
    await new Promise((r) => srv.close(r));
    assert.deepEqual((await cm('GET', `${base}/attention`)).body, none);
  } finally {
    for (const [k, v] of [['MAM_CHAT_AUTH', keep.a], ['MAM_CHATD_URL', keep.u], ['MAM_CHATD_SECRET', keep.s]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    srv.close();
  }
});

test('claw/sandbox/claude/sessions: empty pre-flight outside member mode, claudeSessions() in member mode', async () => {
  delete process.env.MAM_CHAT_AUTH;
  assert.deepEqual((await cm('GET', `${base}/claude/sessions`)).body, { running: false, exact: true, sessions: [], chats_busy: 0 });
  process.env.MAM_CHAT_AUTH = 'member';
  try {
    const r = await cm('GET', `${base}/claude/sessions`);
    assert.equal(r.status, 200);
    assert.equal(r.body.running, false); // runtime unconfigured: nothing running to cut off
  } finally { delete process.env.MAM_CHAT_AUTH; }
});

test('claw/sandbox/updating: per member, kv-only, true between markUpdating and clearUpdating, self-expiring, session required', async () => {
  const S = await import('../../server/lib/sandbox.js');
  assert.deepEqual((await cm('GET', `${base}/updating`)).body, { updating: false });
  S.markUpdating(member.id);
  assert.deepEqual((await cm('GET', `${base}/updating`)).body, { updating: true });
  assert.deepEqual((await cadm('GET', `${base}/updating`)).body, { updating: false }); // someone else's restart is not mine
  assert.equal(S.isUpdating(member.id, Math.floor(Date.now() / 1000) + S.UPDATING_TTL_S + 5), false); // a crashed restart never leaves the cover up
  S.clearUpdating(member.id);
  assert.deepEqual((await cm('GET', `${base}/updating`)).body, { updating: false });
  assert.equal(fd.requests.length, 0); // never touches the docker host
  assert.equal((await client(app, null)('GET', `${base}/updating`)).status, 401);
});
