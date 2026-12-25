import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
await freshDb();
const { createGateway } = await import('../../server/mailgw.js');
const { mailCredential } = await import('../../server/lib/chatd.js');
const P = await import('../../server/lib/perms.js');
const db = await import('../../server/lib/db.js');
const { usageOf } = await import('../../server/lib/toolevents.js');
process.env.MAM_CHATD_SECRET = 'cd'.repeat(32);

let u, sent, fail, server, base, env;
const backend = () => ({ name: 'stub', enabled: true, why: '', async send(m) { if (fail) throw new Error('smtp down'); sent.push(m); return { via: 'stub', messageId: '<1>' }; }, async probe() { return { reachable: true }; } });
async function start(b = backend()) {
  await new Promise((r) => (server?.listening ? server.close(r) : r()));
  server = createGateway({ backend: b, env, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}
beforeEach(async () => { await freshDb(); u = await addUser(); sent = []; fail = false; env = {}; await start(); });
after(() => server?.close());
const post = (uid, cred, body, raw) => fetch(`${base}/send/${uid}`, { method: 'POST', headers: { authorization: cred === null ? '' : `Bearer ${cred}`, 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
const msg = { to: ['bob@example.org'], subject: 'hello', text: 'body' };
const ok = (uid = u.id) => post(uid, mailCredential(uid), msg);

test('mailCredential: hex HMAC per uid; the same secret gives different credentials per member', () => {
  assert.match(mailCredential(u.id), /^[0-9a-f]{64}$/);
  assert.notEqual(mailCredential(1), mailCredential(2));
});

test('GET /health: 200, no auth, no secrets; reports backend, reachability, sends today, last error', async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(r.status, 200);
  const h = await r.json();
  assert.deepEqual(h, { ok: true, enabled: true, backend: 'stub', reachable: true, sentToday: 0, lastError: '' });
  assert.equal((await fetch(`${base}/nope`)).status, 404);
  assert.equal((await fetch(`${base}/send/1`)).status, 404); // GET is not a send
});

test('auth: no/forged/other-member credentials and unknown uids are all 401; nothing is sent', async () => {
  P.grantPerm(u.id, 'tool_mail');
  const v = await addUser();
  for (const [uid, cred] of [[u.id, null], [u.id, 'x'], [u.id, mailCredential(v.id)], [v.id, mailCredential(u.id)], [99999, mailCredential(99999)]]) {
    const r = await post(uid, cred, msg);
    assert.deepEqual([r.status, r.body.error], [401, 'bad credential']);
  }
  assert.equal(sent.length, 0);
});

// A request that declares a body but never sends it: the answer must come from the headers alone (nothing is buffered first).
const headersOnly = (uid, cred, len) => new Promise((resolve, reject) => {
  const r = httpRequest(`${base}/send/${uid}`, { method: 'POST', headers: { 'content-length': String(len), ...(cred ? { authorization: `Bearer ${cred}` } : {}) } }, (res) => { res.resume(); resolve(res.statusCode); r.destroy(); });
  r.on('error', (e) => (e.code === 'ECONNRESET' ? null : reject(e)));
  r.flushHeaders();
  setTimeout(() => reject(new Error('no answer before the body')), 3000).unref();
});
test('auth and size are checked before the body is read: no/forged bearer -> 401, an authed Content-Length over 40 MiB -> 413, both without a body', async () => {
  assert.equal(await headersOnly(u.id, null, 100), 401);
  assert.equal(await headersOnly(u.id, 'x', 100), 401);
  assert.equal(await headersOnly(u.id, 'x', 50 * 1024 * 1024), 401, 'an unauthenticated caller gets 401, not 413');
  assert.equal(await headersOnly(u.id, mailCredential(u.id), 50 * 1024 * 1024), 413);
});

test('policy per request: without tool_mail 403 (low tier); grant -> sent with Reply-To; revoke is immediate; kill switch too', async () => {
  let r = await ok();
  assert.deepEqual([r.status, /not enabled/.test(r.body.error)], [403, true]);
  P.grantPerm(u.id, 'tool_mail');
  r = await ok();
  assert.deepEqual([r.status, r.body.ok, r.body.via, r.body.to], [200, true, 'stub', ['bob@example.org']]);
  assert.equal(sent[0].replyTo, u.email);
  assert.ok(!('from' in sent[0]));
  P.revokePerm(u.id, 'tool_mail');
  assert.equal((await ok()).status, 403);
  P.grantPerm(u.id, 'tool_mail');
  db.setSiteKv('tools_disabled', ['mail']);
  assert.equal((await ok()).status, 403);
});

test('tool_events: one row per accepted send; per_day counts them (429 with the cap), unlimited_tools lifts it; refusals and backend failures leave no row', async () => {
  P.grantPerm(u.id, 'tool_mail');
  env.MAM_MAIL_TEST_PER_DAY = '2';
  assert.equal((await post(u.id, mailCredential(u.id), { to: ['not-an-address'], subject: 's', text: 't' })).status, 400);
  fail = true;
  assert.equal((await ok()).status, 502);
  fail = false;
  assert.deepEqual(usageOf(u.id), []); // the failed hand-off was released
  assert.equal((await ok()).status, 200);
  assert.equal((await ok()).status, 200);
  const r = await ok();
  assert.deepEqual([r.status, /per_day/.test(r.body.error)], [429, true]);
  assert.deepEqual(usageOf(u.id).map((x) => [x.tool, x.today, x.total]), [['mail', 2, 2]]);
  assert.equal(JSON.parse(db.get('SELECT meta FROM tool_events').meta).backend, 'stub');
  P.grantPerm(u.id, 'unlimited_tools');
  assert.equal((await ok()).status, 200);
});

test('MAM_MAIL_DAY_CAP is site-wide and not lifted by unlimited_tools; the health count follows', async () => {
  P.grantPerm(u.id, 'tool_mail'); P.grantPerm(u.id, 'unlimited_tools');
  const v = await addUser(); P.grantPerm(v.id, 'tool_mail');
  env.MAM_MAIL_DAY_CAP = '2';
  assert.equal((await ok()).status, 200);
  assert.equal((await ok(v.id)).status, 200);
  const r = await ok();
  assert.deepEqual([r.status, /service-wide/.test(r.body.error)], [429, true]);
  assert.equal((await (await fetch(`${base}/health`)).json()).sentToday, 2);
});

test('unverified member 403; bad JSON 400; a disabled backend is 503 after auth (and health says disabled)', async () => {
  P.grantPerm(u.id, 'tool_mail');
  assert.equal((await post(u.id, mailCredential(u.id), null, '{nope')).status, 400);
  const w = await addUser({ verified: false }); P.grantPerm(w.id, 'tool_mail');
  assert.equal((await ok(w.id)).status, 403);
  await start({ name: 'none', enabled: false, why: 'MAM_MAIL_BACKEND is none', send: async () => { throw new Error('x'); }, probe: async () => ({ reachable: false }) });
  assert.equal((await ok()).status, 503);
  assert.equal((await post(u.id, 'bad', msg)).status, 401);
  const h = await (await fetch(`${base}/health`)).json();
  assert.deepEqual([h.enabled, h.backend, h.reachable, h.lastError], [false, 'none', false, 'MAM_MAIL_BACKEND is none']);
});

test('a backend failure is 502 with a generic message and shows as lastError in /health', async () => {
  P.grantPerm(u.id, 'tool_mail');
  fail = true;
  const r = await ok();
  assert.deepEqual([r.status, r.body.error], [502, 'the mail backend failed; try again later']);
  assert.equal((await (await fetch(`${base}/health`)).json()).lastError, 'smtp down');
});

// ---- sandbox/bin/mam-mail against the real gateway (async spawn: the gateway lives in this process) ----
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const CLI = fileURLToPath(new URL('../../sandbox/bin/mam-mail', import.meta.url));
const mam = (args, { input = '', envx } = {}) => new Promise((res) => {
  const c = execFile(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, ...envx }, timeout: 15000 }, (err, stdout, stderr) => res({ code: err ? err.code : 0, stdout, stderr }));
  c.stdin.end(input);
});
const on = () => ({ MAM_MAIL_URL: base, MAM_MAIL_CREDENTIAL: mailCredential(u.id), MAM_MAIL_UID: String(u.id) });

test('mam-mail: not enabled without the env (exit 2, also --status); --dry-run needs no gateway; usage errors exit 2', async () => {
  let r = await mam(['-s', 'x', '-t', 'a@b.co', 'body']);
  assert.deepEqual([r.code, /not enabled/.test(r.stderr)], [2, true]);
  assert.equal((await mam(['--status'])).code, 2);
  r = await mam(['--dry-run', '--json'], { input: '{"to":["a@b.co"],"subject":"x","text":"body"}' });
  assert.deepEqual([r.code, JSON.parse(r.stdout).dryRun], [0, true]);
  r = await mam(['--dry-run', '-s', 'x', '-t', 'a@b.co', 'body']);
  assert.deepEqual([r.code, /would POST/.test(r.stdout)], [0, true]);
  assert.equal((await mam(['body'], { envx: on() })).code, 2); // no subject
  assert.equal((await mam(['--bogus'])).code, 2);
});

test('mam-mail: send with -t/-s/--md/-a and stdin body (exit 0); the gateway refusals exit 1 with the reason; a tool revoked after the start is a 403 refusal (exit 1); --status', async () => {
  const { writeFileSync } = await import('node:fs');
  const { dir } = await import('../helpers.js');
  const f = `${dir}/note.txt`; writeFileSync(f, 'attached');
  P.grantPerm(u.id, 'tool_mail');
  let r = await mam(['-s', 'Subj', '-t', 'a@b.co,c@d.co', '--md', '-a', f], { input: '# Hi\n\n**there**', envx: on() });
  assert.deepEqual([r.code, r.stdout.trim()], [0, 'sent to a@b.co, c@d.co via stub']);
  assert.deepEqual([sent[0].to, sent[0].subject, sent[0].attachments[0].filename, /<h2/.test(sent[0].html)], [['a@b.co', 'c@d.co'], 'Subj', 'note.txt', true]);
  r = await mam(['--json'], { input: JSON.stringify({ to: 'x@y.zz', subject: 'j', text: 't', attachments: [{ filename: 'a.txt', content: 'aGk=', encoding: 'base64' }] }), envx: on() });
  assert.deepEqual([r.code, JSON.parse(r.stdout).ok, sent[1].attachments[0].filename], [0, true, 'a.txt']);
  r = await mam(['-s', 's', '-t', 'a@b.co,b@b.co,c@b.co,d@b.co,e@b.co,f@b.co', 'x'], { envx: on() });
  assert.deepEqual([r.code, /at most 5/.test(r.stderr)], [1, true]);
  r = await mam(['--status'], { envx: on() });
  assert.deepEqual([r.code, /enabled; gateway backend stub/.test(r.stdout)], [0, true]);
  P.revokePerm(u.id, 'tool_mail');
  r = await mam(['-s', 's', '-t', 'a@b.co', 'x'], { envx: on() });
  assert.deepEqual([r.code, /not enabled/.test(r.stderr)], [1, true]); // refused by the gateway (403), not absent here
});

test('GET /status/<uid>: needs the member credential (401 otherwise); {tool} follows the grant and the kill switch live', async () => {
  const st = (uid, cred) => fetch(`${base}/status/${uid}`, { headers: cred === null ? {} : { authorization: `Bearer ${cred}` } }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal((await st(u.id, null)).status, 401);
  assert.equal((await st(u.id, mailCredential(u.id + 1))).status, 401);
  let r = await st(u.id, mailCredential(u.id));
  assert.deepEqual([r.status, r.body.ok, r.body.backend, r.body.tool], [200, true, 'stub', false]);
  P.grantPerm(u.id, 'tool_mail');
  assert.equal((await st(u.id, mailCredential(u.id))).body.tool, true);
  db.setSiteKv('tools_disabled', ['mail']);
  assert.equal((await st(u.id, mailCredential(u.id))).body.tool, false);
});

test('probation (T5): a young account on tier-default mail sends nothing (429 names it), an explicit grant / unlimited_tools / 0 days lift it; /status shows it', async () => {
  const { setTier } = await import('../../server/lib/tiers.js');
  setTier(u.id, 'med'); // mail is on by tier default, not by grant
  db.run('UPDATE users SET created_at = :t WHERE id = :id', { t: Math.floor(Date.now() / 1000) - 86400, id: u.id });
  const st = () => fetch(`${base}/status/${u.id}`, { headers: { authorization: `Bearer ${mailCredential(u.id)}` } }).then((r) => r.json());
  let r = await ok();
  assert.deepEqual([r.status, /per_day: 0.*probation until/.test(r.body.error)], [429, true], JSON.stringify(r.body));
  assert.equal(sent.length, 0);
  const s = await st();
  assert.ok(s.probationUntil > Date.now() / 1000 && s.blocked === null && s.tool === true, JSON.stringify(s));
  P.grantPerm(u.id, 'unlimited_tools');
  assert.equal((await ok()).status, 200);
  P.revokePerm(u.id, 'unlimited_tools');
  assert.equal((await ok()).status, 429);
  env.MAM_MAIL_PROBATION_DAYS = '0'; // read per request
  assert.equal((await ok()).status, 200);
  env.MAM_MAIL_PROBATION_DAYS = '7';
  P.grantPerm(u.id, 'tool_mail');
  assert.equal((await ok()).status, 200);
  assert.equal((await st()).probationUntil, 0);
});

test('the plan decides the caps: med = 50/day, 5 recipients; high 20 recipients; GET /status carries the member\'s own limits + today\'s own count', async () => {
  const T = await import('../../server/lib/tiers.js');
  const st = () => fetch(`${base}/status/${u.id}`, { headers: { authorization: `Bearer ${mailCredential(u.id)}` } }).then((r) => r.json());
  T.setTier(u.id, 'med');
  assert.equal((await ok()).status, 200);
  let s = await st();
  assert.deepEqual(s.limits, { per_day: 50, recipients: 5, attach_mb: 10, sent_today: 1 });
  const many = (n) => post(u.id, mailCredential(u.id), { ...msg, to: Array.from({ length: n }, (_, i) => `a${i}@example.org`) });
  assert.equal((await many(6)).status, 422);
  T.setTier(u.id, 'high');
  assert.equal((await many(20)).status, 200);
  assert.equal((await many(21)).status, 422);
  s = await st();
  assert.deepEqual(s.limits, { per_day: 500, recipients: 20, attach_mb: 25, sent_today: 2 });
  T.setTier(u.id, 'unlimited');
  s = await st();
  assert.deepEqual(s.limits, { per_day: 0, recipients: 100, attach_mb: 0, sent_today: 2 }); // 0 = no limit
  T.setTier(u.id, 'low');
  P.grantPerm(u.id, 'tool_mail'); // low + a grant: the registry per_day applies (the tier names none)
  assert.deepEqual((await st()).limits, { per_day: 50, recipients: 5, attach_mb: 10, sent_today: 2 });
});

test('a backend that is adminOnly: a non-admin is refused 403 "not enabled" whatever the grant or unlimited_tools; /status says tool:false; an admin sends', async () => {
  await start({ ...backend(), adminOnly: true });
  P.grantPerm(u.id, 'tool_mail');
  P.grantPerm(u.id, 'unlimited_tools');
  const r = await ok();
  assert.equal(r.status, 403);
  assert.match(r.body.error, /not enabled for your account/);
  assert.equal(sent.length, 0);
  const st = await (await fetch(`${base}/status/${u.id}`, { headers: { authorization: `Bearer ${mailCredential(u.id)}` } })).json();
  assert.equal(st.tool, false);
  P.grantPerm(u.id, 'admin');
  assert.equal((await ok()).status, 200);
  assert.equal(sent.length, 1);
  const st2 = await (await fetch(`${base}/status/${u.id}`, { headers: { authorization: `Bearer ${mailCredential(u.id)}` } })).json();
  assert.equal(st2.tool, true);
});

test('set-up gate: a member who is not set up gets 422 bp_2fa_required on send and status; set up -> unchanged', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    let r = await ok();
    assert.deepEqual([r.status, r.body.code], [422, 'bp_2fa_required']);
    assert.equal(sent.length, 0);
    r = await fetch(`${base}/status/${u.id}`, { headers: { authorization: `Bearer ${mailCredential(u.id)}` } });
    assert.deepEqual([r.status, (await r.json()).code], [422, 'bp_2fa_required']);
    assert.equal((await post(u.id, 'x'.repeat(64), msg)).status, 401); // a bad credential is still 401
    db.run('UPDATE users SET totp_secret = :s, totp_confirmed_at = 5 WHERE id = :id', { s: 'x', id: u.id });
    assert.notEqual((await ok()).status, 422);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});
