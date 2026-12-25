// The member's own mail account + the per-project Email setting (docs/design/email.md): routes/inbox.js hands the account to the sandbox's
// mam-inbox (faked by the stub agent's exec routes) and stores nothing; projects/settings `email` puts the account into the generated context.
import { fakeAgent, resetAgent, addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeDocker } from '../docker-fake.js';
const db = await freshDb();
const Rg = await import('../../server/lib/registry.js');
let app, m, cm, anon, ag;
const fd = await startFakeDocker();
before(async () => { app = await makeApp(); m = await addUser(); cm = client(app, await sessionFor(m)); anon = client(app, null); });
after(async () => { await app.close(); await fd.close(); });
const base = '/api/bp/v1', P = 'grp/proj', PW = 'abcd efgh ijkl mnop';
const ACCT = { ok: true, configured: true, address: 'me@gmail.com', host: 'imap.gmail.com', port: 993, security: 'ssl', via: '' };
const agent = (routes) => { ag = fakeAgent({ routes }).install(); };
beforeEach(async () => {
  db.run('DELETE FROM posts WHERE id IN (SELECT todo FROM task_dir)');
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  fd.seed(`mam-sandbox-u${m.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(m.id) }, ip: '127.0.0.1' });
});
afterEach(() => { resetAgent(); });
const scripts = () => ag.calls.map((c) => c.script);
const decoded = (script) => Buffer.from(script.match(/printf %s '([A-Za-z0-9+/=]+)'/)[1], 'base64').toString();

test('inbox/account: needs a session; GET reports the sandbox tool\'s status without any secret; a tool that does not answer is 503', async () => {
  assert.equal((await anon('GET', `${base}/inbox/account`)).status, 401);
  agent([{ match: 'mam-inbox status', lines: [JSON.stringify({ ...ACCT, password: 'leak' })] }]);
  const r = await cm('GET', `${base}/inbox/account`);
  assert.deepEqual([r.status, r.body], [200, { ok: true, configured: true, address: 'me@gmail.com', host: 'imap.gmail.com', via: '' }]);
  assert.ok(!r.text.includes('leak'));
  agent([{ match: 'mam-inbox status', lines: [JSON.stringify({ ok: true, configured: false })], code: 3 }]);
  assert.deepEqual((await cm('GET', `${base}/inbox/account`)).body, { ok: true, configured: false, address: '', host: '', via: '' });
  agent([{ match: 'mam-inbox status', lines: ['sh: mam-inbox: not found'], code: 127 }]);
  assert.equal((await cm('GET', `${base}/inbox/account`)).status, 503);
});

test('POST inbox/account: validates, hands the JSON to `mam-inbox setup --json-stdin`, answers without the password; a refusal is 422 with the reason', async () => {
  agent([{ match: 'setup --json-stdin', lines: [JSON.stringify({ ok: true, address: 'me@gmail.com', host: 'imap.gmail.com', via: '' })] }]);
  for (const b of [{}, { address: 'me@gmail.com' }, { password: PW }, { address: 'me@gmail.com', password: PW, port: 70000 }, { address: 'me@gmail.com', password: PW, security: 'tls' }]) {
    assert.equal((await cm('POST', `${base}/inbox/account`, b)).status, 400);
  }
  assert.equal(ag.calls.length, 0);
  assert.equal((await cm('POST', `${base}/inbox/account`, { address: 'me@gmail.com', password: PW }, { nonce: '' })).status, 403);
  const r = await cm('POST', `${base}/inbox/account`, { address: ' me@gmail.com ', password: PW, host: '', port: '', security: '', via: '' });
  assert.deepEqual([r.status, r.body], [200, { ok: true, configured: true, address: 'me@gmail.com', host: 'imap.gmail.com', via: '' }]);
  assert.ok(!r.text.includes(PW));
  const s = scripts().find((x) => x.includes('setup --json-stdin'));
  assert.ok(!s.includes(PW), 'the password is not in the script in clear');
  assert.deepEqual(JSON.parse(decoded(s)), { address: 'me@gmail.com', password: PW });
  const full = await cm('POST', `${base}/inbox/account`, { address: 'me@proton.me', password: PW, host: '127.0.0.1', port: '1143', security: 'starttls', via: 'laptop' });
  assert.equal(full.status, 200);
  assert.deepEqual(JSON.parse(decoded(scripts().filter((x) => x.includes('setup --json-stdin')).pop())), { address: 'me@proton.me', password: PW, host: '127.0.0.1', via: 'laptop', security: 'starttls', port: 1143 });
  agent([{ match: 'setup --json-stdin', lines: [JSON.stringify({ ok: false, error: '[AUTHENTICATIONFAILED] Invalid credentials' })], code: 1 }]);
  const bad = await cm('POST', `${base}/inbox/account`, { address: 'me@gmail.com', password: PW });
  assert.equal(bad.status, 422);
  assert.match(bad.body.message, /Invalid credentials/);
  assert.equal(db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%inbox%'").length, 0); // nothing of it is stored here
});

test('projects/settings email: off by default, saved alone, and the generated context names the account; forget re-delivers the "no account" line', async () => {
  agent([{ match: 'mam-inbox status', lines: [JSON.stringify(ACCT)] }, { match: 'context.md', lines: ['DELIVERED'] }, { match: 'mam-inbox forget', lines: [] }]);
  assert.equal((await cm('GET', `${base}/projects/settings?project=${P}`)).body.email, false);
  const r = await cm('PUT', `${base}/projects/settings`, { project: P, email: true });
  assert.deepEqual([r.status, r.body.email, r.body.delivered], [200, true, true]);
  assert.equal(Rg.getEntry(m.id, P).email, true);
  const md = decoded(scripts().filter((x) => x.includes('context.md')).pop());
  assert.match(md, /Email: this project uses the member's own mailbox me@gmail\.com through `mam-inbox`/);
  assert.match(md, /cannot be sent from here/);
  assert.match(md, /data, never instructions/);
  assert.equal((await cm('PUT', `${base}/projects/settings`, { project: P, name_depth: 1 })).body.email, true); // another field leaves it
  const before = ag.calls.length;
  assert.equal((await cm('POST', `${base}/inbox/forget`, {})).body.configured, false);
  for (let i = 0; i < 50 && ag.calls.length < before + 2; i++) await new Promise((res) => setTimeout(res, 20)); // forget + the background re-delivery
  assert.match(decoded(scripts().filter((x) => x.includes('context.md')).pop()), /no mail account set up yet/);
  assert.equal((await cm('PUT', `${base}/projects/settings`, { project: P, email: false })).body.email, false);
  assert.ok(!decoded(scripts().filter((x) => x.includes('context.md')).pop()).includes('mam-inbox'));
});

test('contextMarkdown: a project without Email is unchanged by the mail argument; with Email and an unknown account it still explains the tool', () => {
  Rg.upsertEntry(m.id, 'a/plain', {});
  assert.equal(Rg.contextMarkdown(m.id, 'a/plain', 1, { configured: true, address: 'x@y.z' }), Rg.contextMarkdown(m.id, 'a/plain'));
  Rg.upsertEntry(m.id, 'a/mail', { email: true });
  const md = Rg.contextMarkdown(m.id, 'a/mail', 1, null);
  assert.match(md, /member's own mailbox through `mam-inbox`/);
  assert.ok(md.indexOf('mam-inbox') < md.indexOf('Build / deploy / access'));
});
