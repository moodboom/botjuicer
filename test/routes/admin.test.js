import { client, freshDb, makeApp, mockFetch, addUser, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const { recordEvent } = await import('../../server/lib/toolevents.js');
const { grantPerm, permsOf } = await import('../../server/lib/perms.js');
let app, adm, member, cadm, cm;
before(async () => { app = await makeApp(); adm = await addUser({ role: 'admin' }); member = await addUser({ email: 'mem@example.test' }); cadm = client(app, await sessionFor(adm)); cm = client(app, await sessionFor(member)); });
after(async () => { await app.close(); });
beforeEach(() => { delete process.env.MAM_TOOLS_DISABLED; db.setSiteKv('tools_disabled', []); });
afterEach(() => mock.restoreAll());
const base = '/api/bp/v1/admin';

test('members and operators: every admin route is 403 for a member', async () => {
  for (const [m, p] of [['GET', `${base}/members`], ['POST', `${base}/members/${member.id}`], ['GET', `${base}/tools`], ['POST', `${base}/tools/mail`]]) {
    assert.equal((await cm(m, p, m === 'POST' ? {} : undefined)).body.code, 'bp_feature_off', p);
  }
});

test('GET admin/members: tier, perms, effective tools, variant and usage per member', async () => {
  grantPerm(member.id, 'tool_browser'); recordEvent(member.id, 'mail', { to: 1 });
  const r = await cadm('GET', `${base}/members`);
  assert.equal(r.status, 200);
  const m = r.body.find((x) => x.uid === member.id);
  assert.deepEqual([m.email, m.verified, m.tier, m.perms, m.tools, m.variant, m.sandbox], ['mem@example.test', true, 'low', ['tool_browser'], ['browser', 'schedule', 'amazon', 'devtools'], 'browser', '']);
  assert.deepEqual(m.usage, { mail: { today: 1, week: 1 } });
  assert.ok(r.body.find((x) => x.uid === adm.id).perms.includes('admin'));
});

test('POST admin/members/<uid>: tier, grant, revoke are validated; the row comes back; own admin cannot be revoked', async () => {
  const url = `${base}/members/${member.id}`;
  let r = await cadm('POST', url, { tier: 'med', grant: ['tool_mail', 'lan_access'], revoke: ['tool_browser'] });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.tier, r.body.perms, r.body.tools], ['med', ['lan_access', 'tool_mail'], ['browser', 'mail', 'schedule', 'amazon', 'devtools']]);
  assert.equal(permsOf(member.id).length, 2);
  r = await cadm('POST', url, { tier: '' }); assert.equal(r.body.tier, 'low');
  assert.equal((await cadm('POST', url, { tier: 'huge' })).status, 400);
  assert.equal((await cadm('POST', url, { grant: ['root'] })).status, 400);
  assert.equal((await cadm('POST', url, { revoke: 'admin' })).status, 400);
  assert.equal((await cadm('POST', `${base}/members/${adm.id}`, { revoke: ['admin'] })).status, 400);
  assert.ok(permsOf(adm.id).includes('admin'));
  assert.equal((await cadm('POST', `${base}/members/9999`, { tier: 'low' })).status, 404);
  r = await cadm('POST', url, { grant: ['admin'] }); assert.ok(r.body.perms.includes('admin')); // granting another admin is allowed
  assert.equal((await cadm('POST', url, { revoke: ['admin'] })).status, 200);
});

test('GET admin/tools: registry with tier defaults, kill switches, mail gateway health (ok, or {ok:false, reason})', async () => {
  mockFetch(mock, ({ url }) => (url.href === 'http://mailgw:7690/health' ? [200, { ok: true, enabled: true, backend: 'smtp', reachable: true, sentToday: 3, lastError: '' }] : [404, {}]));
  let r = await cadm('GET', `${base}/tools`);
  assert.deepEqual(r.body.registry.map((t) => t.name), ['browser', 'mail', 'schedule', 'amazon', 'devtools']);
  assert.deepEqual(r.body.registry[0].tiers, ['med', 'high', 'unlimited']);
  assert.deepEqual(r.body.disabled, { site: [], env: [], effective: [] });
  assert.deepEqual([r.body.gateways.mail.ok, r.body.gateways.mail.backend, r.body.gateways.mail.sentToday], [true, 'smtp', 3]);
  mock.restoreAll(); mockFetch(mock, () => new Error('getaddrinfo ENOTFOUND mailgw'));
  r = await cadm('GET', `${base}/tools`);
  assert.deepEqual([r.body.gateways.mail.ok, /ENOTFOUND/.test(r.body.gateways.mail.reason)], [false, true]);
});

test('POST admin/tools/<tool>: the site-wide switch drives effective tools; env switches are reported, bad input refused', async () => {
  mockFetch(mock, () => [200, { ok: true }]);
  grantPerm(member.id, 'tool_mail');
  let r = await cadm('POST', `${base}/tools/mail`, { disabled: true });
  assert.deepEqual(r.body.disabled.site, ['mail']);
  assert.ok(!(await cadm('GET', `${base}/members`)).body.find((x) => x.uid === member.id).tools.includes('mail'));
  process.env.MAM_TOOLS_DISABLED = 'browser';
  r = await cadm('GET', `${base}/tools`); assert.deepEqual([r.body.disabled.env, r.body.disabled.effective], [['browser'], ['browser', 'mail']]);
  delete process.env.MAM_TOOLS_DISABLED;
  r = await cadm('POST', `${base}/tools/mail`, { disabled: false }); assert.deepEqual(r.body.disabled.site, []);
  assert.equal((await cadm('POST', `${base}/tools/nope`, { disabled: true })).status, 404);
  assert.equal((await cadm('POST', `${base}/tools/mail`, { disabled: 'yes' })).status, 400);
});

test('the members row carries mailBlocked (null unless a module marks it) + the probation end; a non-boolean mail_blocked is 400', async () => {
  const url = `${base}/members/${member.id}`;
  let r = await cadm('GET', `${base}/members`);
  const row = () => r.body.find((x) => x.uid === member.id);
  assert.deepEqual([row().mailBlocked, row().probationUntil], [null, 0]); // test accounts are created_at 1: long past probation
  assert.equal((await cadm('POST', url, { mail_blocked: 'yes' })).status, 400);
  db.run('UPDATE users SET created_at = :t WHERE id = :id', { t: Math.floor(Date.now() / 1000), id: member.id });
  await cadm('POST', url, { revoke: ['tool_mail', 'unlimited_tools'] }); // an explicit grant (left by earlier tests) lifts probation
  r = await cadm('GET', `${base}/members`);
  assert.ok(row().probationUntil > Date.now() / 1000);
});

test('admin/claude: 403 for members; status, auto toggle, upgrade (store off = 409; store on = check forced)', async () => {
  const claude = await import('../../server/lib/claudeStore.js');
  for (const [m, p] of [['GET', `${base}/claude`], ['POST', `${base}/claude/upgrade`], ['POST', `${base}/claude/auto`]]) assert.equal((await cm(m, p, m === 'POST' ? {} : undefined)).body.code, 'bp_feature_off', p);
  let r = await cadm('GET', `${base}/claude`);
  assert.deepEqual([r.status, r.body.enabled, r.body.installed, r.body.auto], [200, false, null, true]);
  assert.equal((await cadm('POST', `${base}/claude/auto`, { on: 'x' })).status, 400);
  r = await cadm('POST', `${base}/claude/auto`, { on: false });
  assert.equal(r.body.auto, false);
  assert.equal((await cadm('POST', `${base}/claude/upgrade`, {})).status, 409);
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs'), { join } = await import('node:path'), { tmpdir } = await import('node:os');
  process.env.MAM_CLAUDE_STORE = mkdtempSync(join(tmpdir(), 'cs-'));
  claude._deps.fetch = async () => ({ ok: true, json: async () => ({ 'dist-tags': { latest: '3.1.4' } }) });
  claude._deps.npmInstall = async (prefix) => { mkdirSync(join(prefix, 'bin'), { recursive: true }); writeFileSync(join(prefix, 'bin/claude'), ''); };
  claude._deps.cliVersion = async () => '3.1.4';
  try {
    r = await cadm('POST', `${base}/claude/upgrade`, {}); // auto is off, but upgrade forces
    assert.deepEqual([r.status, r.body.status.installed, r.body.status.latest], [200, '3.1.4', '3.1.4']);
  } finally { delete process.env.MAM_CLAUDE_STORE; db.setSiteKv('claude_auto_upgrade', true); }
});

test('admin/autoscale: 403 for members; a stranger\'s install is off with one host and no ceiling; an admin sets the three values, null goes back, a bad value is 400', async () => {
  for (const k of ['MAM_SANDBOX_AUTOSCALE', 'MAM_SANDBOX_HOSTS_MAX', 'MAM_SANDBOX_SPEND_MAX']) delete process.env[k];
  db.run("DELETE FROM site_kv WHERE key LIKE 'sandbox_%' OR key = 'autoscale_notice'");
  try {
    for (const m of ['GET', 'POST']) assert.equal((await cm(m, `${base}/autoscale`, m === 'POST' ? { on: true } : undefined)).body.code, 'bp_feature_off');
    let r = await cadm('GET', `${base}/autoscale`);
    assert.deepEqual([r.status, r.body.limits.on, r.body.limits.hostsMax, r.body.limits.spendMax, r.body.notice], [200, false, 1, 0, null]);
    assert.deepEqual(r.body.hosts.map((h) => [h.id, h.instance]), [[1, 'local']]);
    r = await cadm('POST', `${base}/autoscale`, { on: true, hostsMax: 3, spendMax: 1000 });
    assert.deepEqual([r.status, r.body.limits.on, r.body.limits.hostsMax, r.body.limits.spendMax, r.body.limits.spendMaxSet], [200, true, 3, 1000, true]);
    r = await cadm('POST', `${base}/autoscale`, { spendMax: null });
    assert.deepEqual([r.body.limits.spendMax, r.body.limits.spendMaxSet, r.body.limits.hostsMax], [0, false, 3], 'only the named value changes');
    for (const bad of [{}, { hostsMax: 0 }, { spendMax: '12' }, { on: 'yes' }]) assert.equal((await cadm('POST', `${base}/autoscale`, bad)).status, 400);
    assert.equal((await cadm('GET', `${base}/autoscale`)).body.limits.hostsMax, 3);
  } finally { db.run("DELETE FROM site_kv WHERE key LIKE 'sandbox_%' OR key = 'autoscale_notice'"); }
});
