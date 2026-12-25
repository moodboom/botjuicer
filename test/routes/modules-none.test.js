// The core alone (MAM_MODULES=none, server/lib/modules.js): no optional module is loaded. The pages boot with billing off, the hosted
// routes are not there, and the product still works: sign-up through the wizard, a todo there and back.
import { addUser, browser, client, freshDb, makeApp, sessionFor, load, withModules } from '../helpers.js';
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const undo = await withModules('none');
const M = await load('lib/modules.js');
let app, u, gone, c, anon;
before(async () => { app = await makeApp(); u = await addUser(); gone = await addUser(); c = client(app, await sessionFor(u)); anon = client(app, null); });
after(async () => { await app.close(); undo(); });
const base = '/api/bp/v1';
const bootOf = (r) => JSON.parse(/window\.BP_BOOT = (.*?);<\/script>/s.exec(r.text)[1]);

test('nothing is loaded: no hook has an answer, no module command', () => {
  for (const h of ['boot', 'notReady', 'setupPaths', 'claudeOptional', 'sessionStart', 'billingExempt', 'signupGate', 'accountRemoval.purge', 'mailBackend', 'mailHeaders', 'mailBlocked', 'adminMember', 'transcriber', 'hostPower']) assert.equal(M.hooks.has(h), false, h);
  assert.deepEqual(M.cliCommands(), {});
});

test('BOOT: billing is off, amazon is off, no ext and no modules list', async () => {
  const boot = bootOf(await c('GET', '/app/'));
  assert.deepEqual(boot.billing, { on: false });
  assert.equal(boot.billing.on, false);
  assert.equal(boot.amazon, false);
  assert.equal('ext' in boot, false);
  assert.equal('modules' in boot, false);
  assert.equal(boot.uid, u.id);
});

test('the hosted routes answer 404, signed in and anonymous', async () => {
  for (const [m, p] of [['POST', 'billing/checkout'], ['POST', 'billing/wait'], ['POST', 'billing/portal'], ['GET', 'billing'], ['GET', 'amazon']]) {
    const r = await c(m, `${base}/${p}`, m === 'POST' ? {} : undefined);
    assert.deepEqual([p, r.status, r.body.code], [p, 404, 'rest_no_route']);
  }
  for (const p of ['ses/feedback', 'relay/account-mail', 'stripe/webhook']) { // open paths of the gate: nobody is asked to sign in, nothing is there
    for (const who of [c, anon]) assert.deepEqual([p, (await who('POST', `${base}/${p}`, {})).status], [p, 404]);
  }
  assert.equal((await anon('GET', `${base}/amazon/1/status`)).status, 404); // the sandbox's public amazon route (ctx.routes.open)
});

test('the gates ask nothing of a module: set up, no billing set-up route, no member the Claude step is not asked of, no managed host, no relay backend', async () => {
  const R = await load('lib/ready.js');
  assert.equal(R.notReady(u), null);
  assert.equal(R.setupRoute('billing/checkout'), false);
  assert.equal(R.setupRoute('account/security'), true);
  const host = await load('lib/runtime/host.js');
  process.env.MAM_SANDBOX_HOST_INSTANCE = 'i-0123456789abcdef0';
  try { assert.equal(host.managed(), false); } finally { delete process.env.MAM_SANDBOX_HOST_INSTANCE; }
  const { createBackend } = await load('lib/mailbackend.js');
  assert.deepEqual((({ name, why }) => [name, why])(createBackend({ MAM_MAIL_BACKEND: 'ssh-relay', MAM_MAIL_RELAY_HOST: 'relay.example.test' })), ['none', 'unknown MAM_MAIL_BACKEND ssh-relay']);
  const err = mock.method(console, 'error', () => {});
  try { assert.equal(await (await load('lib/mail.js')).sendMail('a@example.test', 'verify', 'https://x.example.test/v', { env: { MAM_ACCOUNT_MAIL: 'ssh-relay' } }), false); } finally { err.mock.restore(); }
  const RA = await load('lib/removeAccount.js');
  assert.equal(RA.paidUntil(u.id), 0);
});

test('sign-up through the wizard works: the account is made, the mailed link confirms it', async () => {
  const log = mock.method(console, 'log', () => {});
  try {
    const b = browser(app, '10.9.0.1');
    const page = await b('GET', '/');
    assert.doesNotMatch(page.text, /id="wz-away"/);
    const r = await b('POST', '/login/', { from: 'welcome', mam_auth: b.token(page.text), action: 'signup', email: 'solo@example.test', name: 'Solo', pwd: 'correct horse 1', pwd2: 'correct horse 1' });
    assert.equal(r.status, 200);
    assert.match(r.text, /"step":"account","part":"b","email":"solo@example\.test"/);
    const link = new URL(log.mock.calls.filter((x) => String(x.arguments[0]).startsWith('MAIL-LINK')).at(-1).arguments[0].slice(11));
    assert.equal(db.get("SELECT verified_at FROM users WHERE email = 'solo@example.test'").verified_at, null);
    const v = await b('GET', link.pathname + link.search);
    assert.ok(v.status < 400, `the link answered ${v.status}`);
    assert.ok(db.get("SELECT verified_at FROM users WHERE email = 'solo@example.test'").verified_at > 0);
  } finally { log.mock.restore(); }
});

test('a todo there and back; removing an account needs no module', async () => {
  const t = (await c('POST', `${base}/todo`, { status: 'publish', title: 'Core alone', content: '<p>works</p>' })).body;
  assert.ok(t.id > 0);
  const r = await c('GET', `${base}/todo/${t.id}/well`);
  assert.deepEqual([r.status, r.body.todo.title, r.body.todo.content], [200, 'Core alone', '<p>works</p>']);
  await (await load('lib/removeAccount.js')).removeAccount(gone.id);
  assert.equal(db.get('SELECT id FROM users WHERE id = :id', { id: gone.id }), undefined);
});
