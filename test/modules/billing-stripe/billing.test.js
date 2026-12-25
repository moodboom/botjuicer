// billing: Stripe subscription billing (server/modules/billing-stripe/) against a stand-in Stripe HTTP server
// (MAM_STRIPE_API points at it; the real api.stripe.com is never called): off = never blocks, checkout parameters per country, one free
// month, the webhook's signature + duplicate handling, the gate per subscription state, exemptions, the foreign-billing-country
// repair, refresh, the portal fallback and the cancel on account deletion.
import { addUser, browser, client, freshDb, makeApp, sessionFor } from '../../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
const db = await freshDb();
const B = await import('../../../server/modules/billing-stripe/billing.js');
const P = await import('../../../server/lib/perms.js');
const SECRET = 'whsec_testsecret', KEY = 'sk_test_SECRETKEY';
const API = '/api/bp/v1';
let app, stripeSrv, calls, st, u, c;

const sign = (body, t = Math.floor(Date.now() / 1000), secret = SECRET) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
let evn = 0;
const event = (type, object, id = `evt_${++evn}`) => JSON.stringify({ id, type, data: { object } });
const hook = (body, sig = sign(body)) => client(app)('POST', `${API}/stripe/webhook`, body, { headers: { 'stripe-signature': sig } });
const sub = (status, o = {}) => ({ id: 'sub_1', status, created: 1, trial_end: status === 'trialing' ? 2000000000 : null, current_period_end: 2000000000, cancel_at_period_end: false, ...o });

before(async () => {
  app = await makeApp();
  stripeSrv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const form = Object.fromEntries(new URLSearchParams(raw));
      calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), form, auth: req.headers.authorization, idem: req.headers['idempotency-key'] });
      const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      const p = url.pathname;
      if (req.method === 'POST' && p === '/v1/customers') return send(200, { id: 'cus_1' });
      if (req.method === 'POST' && p === '/v1/checkout/sessions') return send(200, { id: 'cs_1', url: 'https://checkout.test/c/cs_1' });
      if (req.method === 'GET' && p.startsWith('/v1/checkout/sessions/')) return send(200, st.session);
      if (req.method === 'GET' && p.startsWith('/v1/subscriptions/')) return st.issueFail ? send(500, { error: { type: 'api_error' } }) : send(200, { id: p.split('/').pop(), default_payment_method: st.issuer === undefined ? null : { card: { country: st.issuer } } }); // the issuing-country read (home mode)
      if (req.method === 'GET' && p === '/v1/subscriptions') return send(st.subsFail ? 500 : 200, st.subsFail ? { error: { type: 'api_error' } } : { data: st.subs });
      if (req.method === 'POST' && p.startsWith('/v1/subscriptions/')) { st.subs = st.subs.map((s) => (s.id !== p.split('/').pop() ? s : { ...s, ...(form.pause_collection === '' ? { pause_collection: null } : {}), ...('cancel_at_period_end' in form ? { cancel_at_period_end: form.cancel_at_period_end === 'true' } : {}) })); return send(200, {}); }
      if (req.method === 'DELETE' && p.startsWith('/v1/customers/')) return send(st.customerFail ? 500 : 200, st.customerFail ? { error: { type: 'api_error' } } : { id: p.split('/').pop(), deleted: true });
      if (req.method === 'DELETE' && p.startsWith('/v1/subscriptions/')) { st.subs = st.subs.map((s) => (s.id === p.split('/').pop() ? { ...s, status: 'canceled' } : s)); return send(200, { status: 'canceled' }); }
      if (req.method === 'POST' && p === '/v1/billing_portal/sessions') return st.portalFail ? send(400, { error: { type: 'invalid_request_error', message: 'no portal' } }) : send(200, { url: 'https://portal.test/p/1' });
      return send(404, { error: { type: 'invalid_request_error' } });
    });
  });
  await new Promise((r) => stripeSrv.listen(0, '127.0.0.1', r));
});
after(async () => { await app.close(); stripeSrv.close(); });
beforeEach(async () => {
  await freshDb(); db.run('DELETE FROM billing'); db.run('DELETE FROM stripe_events'); db.run('DELETE FROM user_permissions');
  Object.assign(process.env, { MAM_STRIPE_SECRET_KEY: KEY, MAM_STRIPE_WEBHOOK_SECRET: SECRET, MAM_STRIPE_PRICE: 'price_1', MAM_STRIPE_API: `http://127.0.0.1:${stripeSrv.address().port}` });
  calls = []; st = { subs: [], session: {}, portalFail: false, subsFail: false };
  await B._rechecks(); B._forgetRechecks();
  u = await addUser(); c = client(app, await sessionFor(u));
});
afterEach(() => { for (const k of Object.keys(process.env)) if (k.startsWith('MAM_STRIPE_')) delete process.env[k]; });
const checkout = (country) => c('POST', `${API}/billing/checkout`, {}, country ? { headers: { 'cf-ipcountry': country } } : {});
const create = () => calls.filter((x) => x.path === '/v1/checkout/sessions').pop()?.form;
const rowOf = () => db.get('SELECT * FROM billing WHERE user_id = :u', { u: u.id });
// link the member to cus_1 (what a checkout does), then let a webhook report the subscription
const subscribe = async (status = 'trialing') => { await checkout('US'); st.subs = [sub(status)]; return hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' })); };

test('the module: its hooks, its cli command and its set-up routes are there by default, and gone when it is not loaded', async () => {
  const { load, withModules } = await import('../../helpers.js');
  const M = await load('lib/modules.js'), R = await load('lib/ready.js');
  const HOOKS = ['boot', 'notReady', 'setupPaths', 'signupHolds', 'signupGate',
    'accountRemoval.paidUntil', 'accountRemoval.schedule', 'accountRemoval.keep', 'accountRemoval.due', 'accountRemoval.purge'];
  for (const h of HOOKS) assert.equal(M.hooks.has(h), true, h);
  assert.equal(M.cliCommands().trials.module, 'billing-stripe');
  for (const p of ['billing', 'billing/checkout', 'billing/wait', 'billing/portal']) assert.equal(R.setupRoute(p), true, p);
  let undo = await withModules(['billing-stripe']);
  for (const h of HOOKS) assert.equal(M.hooks.has(h), true, h);
  assert.deepEqual(Object.keys(M.cliCommands()), ['trials']);
  undo();
  undo = await withModules('none');
  for (const h of HOOKS) assert.equal(M.hooks.has(h), false, h);
  assert.equal(M.cliCommands().trials, undefined);
  assert.equal(R.setupRoute('billing/checkout'), false);
  undo();
  assert.equal(M.hooks.has('notReady'), true);
});

test('a sign-up the wizard may cancel: not once a card was added (signupHolds)', async () => {
  const R = await import('../../../server/lib/ready.js');
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    db.run('DELETE FROM posts');
    assert.equal(R.freshSignup(u), true);
  db.run("INSERT INTO billing (user_id, customer_id, subscription_id, status, managed, country, trial_end, period_end, cancel_at_period_end, had_trial, force_managed, updated_at) VALUES (:u, 'cus_1', 'sub_1', 'trialing', 0, '', 0, 0, 0, 1, 0, 1)", { u: u.id });
  for (const st of ['trialing', 'active', 'canceled', '']) { // a card was added (or the free month used): from there on it is Settings, Delete account
    db.run('UPDATE billing SET status = :s', { s: st });
    assert.equal(R.freshSignup(u), false, st);
  }
    db.run('DELETE FROM billing');
    assert.equal(R.freshSignup(u), true);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});

test('billing off (no key or no price): the gate never blocks, routes say off, the webhook never touches Stripe', async () => {
  delete process.env.MAM_STRIPE_SECRET_KEY;
  assert.equal(B.billingOn(), false);
  assert.deepEqual((await c('GET', `${API}/billing`)).body, { on: false });
  assert.equal((await checkout('US')).status, 404);
  assert.equal((await c('POST', `${API}/billing/portal`, {})).status, 404);
  assert.notEqual((await c('GET', `${API}/todo`)).body.code, 'bp_billing_required');
  assert.deepEqual(B.billingBoot(u).on, false);
  process.env.MAM_STRIPE_SECRET_KEY = KEY; delete process.env.MAM_STRIPE_PRICE;
  assert.equal(B.billingOn(), false);
  assert.equal(calls.length, 0);
});

test('the gate: a member without a subscription gets 422 bp_billing_required, the billing routes stay open, other set-up routes too', async () => {
  const r = await c('GET', `${API}/todo`);
  assert.deepEqual([r.status, r.body.code, r.body.message], [422, 'bp_billing_required', 'Start your subscription first.']);
  assert.equal((await c('GET', `${API}/billing`)).status, 200);
  assert.equal((await c('GET', `${API}/recents`)).status, 200);
  // the wizard's voice page comes before the card page: its two calls are not refused for the missing card
  assert.equal((await c('POST', `${API}/voice/pause`, { ms: 2000 })).status, 200);
  assert.notEqual((await c('POST', `${API}/transcribe`, { data: '' })).body?.code, 'bp_billing_required');
  assert.deepEqual(B.billingBoot(u), { full: false, waiting: false, on: true, price: '$20', trialDays: 14, trial: true, exempt: false, need: true, card: false, away: false, cardAway: false, home: ['US'] });
});

test('the gate follows the subscription state: trialing, active, past_due pass; canceled, unpaid, incomplete and none block', async () => {
  for (const [s, ok] of [['trialing', true], ['active', true], ['past_due', true], ['canceled', false], ['unpaid', false], ['incomplete', false], ['paused', false]]) {
    st.subs = [sub(s)]; db.run('DELETE FROM billing');
    await checkout('US'); await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
    const r = await c('GET', `${API}/todo`);
    assert.equal(r.body?.code === 'bp_billing_required', !ok, s);
    assert.equal((await c('GET', `${API}/billing`)).body.ok, ok, s);
  }
  db.run('DELETE FROM billing');
  assert.equal((await c('GET', `${API}/todo`)).body.code, 'bp_billing_required'); // none
});

test('the billing check comes after two-step and Claude: a member missing two-step is told that first', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try { assert.equal((await c('GET', `${API}/todo`)).body.code, 'bp_2fa_required'); } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});

test('checkout, US visitor: plain session, billing address required, the trial, the customer made once; keys are not echoed', async () => {
  const r = await checkout('US');
  assert.deepEqual([r.status, r.body], [200, { url: 'https://checkout.test/c/cs_1' }]);
  const f = create();
  assert.equal(f.mode, 'subscription'); assert.equal(f['line_items[0][price]'], 'price_1'); assert.equal(f['line_items[0][quantity]'], '1');
  assert.equal(f.client_reference_id, String(u.id)); assert.equal(f['subscription_data[metadata][uid]'], String(u.id));
  assert.equal(f['subscription_data[trial_period_days]'], '14'); assert.equal(f.billing_address_collection, 'required');
  assert.equal('managed_payments[enabled]' in f, false);
  assert.equal(f.success_url, 'http://localhost:3000/app/?billing=done'); assert.equal(f.cancel_url, 'http://localhost:3000/app/?billing=cancel');
  assert.equal(f.customer, 'cus_1');
  const cust = calls.find((x) => x.path === '/v1/customers');
  assert.equal(cust.form.email, u.email); assert.equal(cust.form['metadata[uid]'], String(u.id)); assert.ok(cust.idem);
  assert.ok(calls.every((x) => x.auth === `Bearer ${KEY}`));
  await checkout('US');
  assert.equal(calls.filter((x) => x.path === '/v1/customers').length, 1);
  assert.equal(JSON.stringify(r).includes(KEY), false);
});

test('checkout, visitor outside the home countries or without a header: Managed Payments, no billing address; MAM_STRIPE_MANAGED all / off; trial days 0', async () => {
  for (const country of ['DE', '']) {
    await checkout(country);
    const f = create();
    assert.equal(f['managed_payments[enabled]'], 'true', country); assert.equal('billing_address_collection' in f, false, country);
    assert.equal(f['subscription_data[trial_period_days]'], '14');
  }
  process.env.MAM_STRIPE_MANAGED = 'all'; await checkout('US'); assert.equal(create()['managed_payments[enabled]'], 'true');
  process.env.MAM_STRIPE_MANAGED = 'off'; await checkout('DE'); assert.equal(create().billing_address_collection, 'required');
  delete process.env.MAM_STRIPE_MANAGED; process.env.MAM_STRIPE_HOME_COUNTRIES = 'US,CA'; await checkout('CA'); assert.equal(create().billing_address_collection, 'required');
  process.env.MAM_STRIPE_TRIAL_DAYS = '0'; await checkout('US'); assert.equal('subscription_data[trial_period_days]' in create(), false);
});

test('no second free month: a member who had a trial gets none; an already subscribed member is refused with 409', async () => {
  await subscribe('trialing');
  assert.equal(rowOf().had_trial, 1);
  const again = await checkout('US');
  assert.deepEqual([again.status, again.body.code], [409, 'bp_billing_active']);
  st.subs = [sub('canceled')]; await hook(event('customer.subscription.deleted', { id: 'sub_1', customer: 'cus_1' }));
  assert.equal(rowOf().status, 'canceled');
  assert.equal((await checkout('US')).status, 200);
  assert.equal('subscription_data[trial_period_days]' in create(), false);
  assert.equal(B.billingBoot(u).trial, false);
});

test('webhook: a good signature updates the member from a FRESH read of the subscription, not from the event body', async () => {
  await checkout('US');
  st.subs = [sub('active', { cancel_at_period_end: true })];
  const r = await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1', status: 'canceled' })); // the body lies
  assert.deepEqual([r.status, r.body.ok], [200, true]);
  const row = rowOf();
  assert.deepEqual([row.status, row.subscription_id, row.cancel_at_period_end, row.period_end], ['active', 'sub_1', 1, 2000000000]);
  const g = (await c('GET', `${API}/billing`)).body;
  assert.deepEqual([g.on, g.ok, g.status, g.cancel_at_period_end, g.managed, g.exempt], [true, true, 'active', true, false, false]);
  // the customer portal's Cancel plan sets `cancel_at` and leaves the flag false: still "Ends <date>"
  st.subs = [sub('trialing', { cancel_at: 2000000000 })];
  await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
  assert.deepEqual([rowOf().status, rowOf().cancel_at_period_end], ['trialing', 1]);
  st.subs = [sub('active', { cancel_at_period_end: true })];
  await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
  // a member is also found by metadata.uid when no customer is stored yet
  const u2 = await addUser(); st.subs = [sub('active')];
  assert.equal((await hook(event('customer.subscription.created', { id: 'sub_1', customer: 'cus_2', metadata: { uid: String(u2.id) } }))).status, 200);
  assert.equal(db.get('SELECT customer_id FROM billing WHERE user_id = :u', { u: u2.id }).customer_id, 'cus_2');
});

test('webhook: bad, missing, wrong-secret and stale signatures are 400 and change nothing; no secret = 503; unknown customer and type = 200', async () => {
  await checkout('US'); st.subs = [sub('active')];
  const body = event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' });
  const now = Math.floor(Date.now() / 1000);
  for (const sig of [undefined, 'garbage', sign(body, now, 'whsec_other'), sign(body, now - 400), sign(body, now + 400), sign(body + ' ')]) {
    const r = await client(app)('POST', `${API}/stripe/webhook`, body, { headers: sig ? { 'stripe-signature': sig } : {} });
    assert.equal(r.status, 400, String(sig));
  }
  assert.equal(rowOf().status, '');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM stripe_events').n, 0);
  // one good v1 among several is enough (signed with the SAME t as the header: a fresh clock read here failed when the second ticked over)
  assert.equal((await hook(body, `${sign(body, now, 'whsec_other')},${sign(body, now).split(',')[1]}`)).status, 200);
  const n = calls.length;
  assert.equal((await hook(event('customer.subscription.updated', { id: 'sub_9', customer: 'cus_unknown' }))).status, 200);
  assert.equal((await hook(event('invoice.paid', { customer: 'cus_1' }))).status, 200);
  assert.equal(calls.length, n);
  delete process.env.MAM_STRIPE_WEBHOOK_SECRET;
  assert.equal((await hook(body)).status, 503);
});

test('webhook: an event id seen before is answered 200 and ignored; a Stripe failure while re-reading is 500 and the id is not recorded', async () => {
  await checkout('US'); st.subs = [sub('active')];
  const body = event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }, 'evt_dup');
  assert.deepEqual((await hook(body)).body, { ok: true });
  const n = calls.length;
  assert.deepEqual((await hook(body)).body, { ok: true, duplicate: true });
  assert.equal(calls.length, n);
  st.subsFail = true;
  assert.equal((await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }, 'evt_retry'))).status, 500);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM stripe_events WHERE id = 'evt_retry'").n, 0);
  db.run("UPDATE stripe_events SET received_at = 1 WHERE id = 'evt_dup'");
  st.subsFail = false; await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
  assert.equal(db.get("SELECT COUNT(*) AS n FROM stripe_events WHERE id = 'evt_dup'").n, 0); // pruned after 30 days
});

test('the webhook needs no session and no CSRF, and the member routes still do', async () => {
  assert.equal((await client(app)('GET', `${API}/billing`)).status, 401);
  assert.equal((await client(app)('POST', `${API}/billing/checkout`, {})).status, 401);
  assert.deepEqual([(await c('POST', `${API}/billing/checkout`, {}, { nonce: 'wrong' })).status], [403]);
});

test('exemptions: an admin, a member a module exempts (the billingExempt hook) and a billing_exempt holder pass the gate without a subscription', async () => {
  assert.equal((await c('GET', `${API}/todo`)).body.code, 'bp_billing_required');
  P.grantPerm(u.id, 'billing_exempt');
  assert.notEqual((await c('GET', `${API}/todo`)).body.code, 'bp_billing_required');
  const g = (await c('GET', `${API}/billing`)).body;
  assert.deepEqual([g.exempt, g.ok], [true, true]);
  assert.equal(B.billingBoot(u).exempt, true);
  P.revokePerm(u.id, 'billing_exempt');
  const a = await addUser(); P.grantPerm(a.id, 'admin');
  assert.notEqual((await client(app, await sessionFor(a))('GET', `${API}/todo`)).body.code, 'bp_billing_required');
  const t = await addUser(); const ct = client(app, await sessionFor(t));
  assert.equal((await ct('GET', `${API}/todo`)).body.code, 'bp_billing_required');
  let exempt = 0;
  (await import('../../../server/lib/modules.js')).hooks.on('billingExempt', (user) => user.id === exempt); // stays for this process: only ever true for this member
  exempt = t.id;
  assert.notEqual((await ct('GET', `${API}/todo`)).body.code, 'bp_billing_required');
});

test('a plain session whose billing country is not a home country: subscription cancelled at Stripe, force_managed set, the next checkout is managed (and gets the free month back)', async () => {
  await checkout('US'); assert.equal(rowOf().managed, 0);
  st.subs = [sub('trialing')]; st.session = { id: 'cs_1', subscription: 'sub_1', customer: 'cus_1', customer_details: { address: { country: 'DE' } } };
  assert.equal((await hook(event('checkout.session.completed', { id: 'cs_1', customer: 'cus_1', client_reference_id: String(u.id) }))).status, 200);
  assert.ok(calls.some((x) => x.method === 'DELETE' && x.path === '/v1/subscriptions/sub_1'));
  const row = rowOf();
  assert.deepEqual([row.force_managed, row.status, row.country, row.had_trial], [1, 'canceled', 'DE', 0]);
  assert.equal((await c('GET', `${API}/todo`)).body.code, 'bp_billing_required');
  await checkout('US'); // a US header again: still managed
  const f = create();
  assert.equal(f['managed_payments[enabled]'], 'true'); assert.equal(f['subscription_data[trial_period_days]'], '14');
  assert.equal(rowOf().managed, 1);
  // a US billing country, or a managed session, is left alone
  db.run('DELETE FROM billing'); calls.length = 0; await checkout('US');
  st.subs = [sub('trialing')]; st.session = { id: 'cs_1', subscription: 'sub_1', customer_details: { address: { country: 'US' } } };
  await hook(event('checkout.session.completed', { id: 'cs_1', customer: 'cus_1' }));
  assert.equal(calls.some((x) => x.method === 'DELETE'), false);
  assert.equal(rowOf().status, 'trialing');
});

test('refresh: GET billing?refresh=1 re-reads Stripe (the return from checkout can beat the webhook); without it nothing is read; Stripe down still answers', async () => {
  await checkout('US'); st.subs = [sub('trialing')];
  assert.equal((await c('GET', `${API}/billing`)).body.ok, false);
  const r = (await c('GET', `${API}/billing?refresh=1`)).body;
  assert.deepEqual([r.ok, r.status, r.trial_end], [true, 'trialing', 2000000000]);
  st.subsFail = true; assert.equal((await c('GET', `${API}/billing?refresh=1`)).status, 200);
});

test('paused in the portal = unpaid: the gate blocks, Subscribe takes the pause off the same subscription', async () => {
  await subscribe('active');
  assert.equal((await c('GET', `${API}/billing`)).body.ok, true);
  st.subs = [sub('active', { pause_collection: { behavior: 'void' } })];
  await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
  const g = (await c('GET', `${API}/billing`)).body;
  assert.deepEqual([g.status, g.ok, rowOf().subscription_id], ['paused', false, 'sub_1']);
  const n = calls.filter((x) => x.path === '/v1/checkout/sessions').length;
  const r = await checkout('US');
  assert.equal(r.status, 200);
  assert.match(r.body.url, /\?billing=done$/);
  assert.equal(calls.filter((x) => x.path === '/v1/checkout/sessions').length, n); // no new Checkout Session
  assert.deepEqual(calls.filter((x) => x.method === 'POST' && x.path === '/v1/subscriptions/sub_1').pop().form, { pause_collection: '' });
  assert.deepEqual([rowOf().status, (await c('GET', `${API}/billing`)).body.ok], ['active', true]);
});

test('a cancelled sign-up: forgetCustomer removes the customer at Stripe (email and card); no customer or billing off = nothing', async () => {
  assert.equal(await B.forgetCustomer(u.id), false); // no customer yet
  await subscribe('trialing');
  assert.equal(B.billingBoot(u).card, true);
  assert.equal(await B.forgetCustomer(u.id), true);
  assert.deepEqual(calls.filter((x) => x.method === 'DELETE').map((x) => x.path), ['/v1/customers/cus_1']);
  st.customerFail = true;
  await assert.rejects(() => B.forgetCustomer(u.id)); // Stripe refusing = the caller leaves the account
  delete process.env.MAM_STRIPE_SECRET_KEY;
  assert.equal(await B.forgetCustomer(u.id), false);
});

test('delete account with paid time left: renewal stops, the account stays until the paid day, the sweep removes it only when Stripe says it is over; undo keeps it', async () => {
  const RM = await import('../../../server/lib/removeAccount.js');
  const { hashPassword } = await import('../../../server/lib/auth.js');
  db.run('UPDATE users SET pass_hash = :p WHERE id = :i', { p: hashPassword('right pass 123'), i: u.id });
  const user = () => db.get('SELECT id FROM users WHERE id = :i', { i: u.id });
  await subscribe('active'); // period_end 2000000000: paid time is running
  assert.equal((await c('GET', `${API}/account/security`)).body.paidUntil, 2000000000);
  let r = await c('POST', `${API}/account/delete`, { proof: 'right pass 123' });
  assert.deepEqual([r.status, r.body], [200, { ok: true, scheduled: 2000000000 }]);
  assert.ok(user());
  assert.equal(st.subs[0].cancel_at_period_end, true); // no renewal
  assert.equal((await c('GET', `${API}/account/security`)).body.deleteAt, 2000000000);
  assert.equal((await c('GET', `${API}/todo`)).status, 200); // still usable
  await RM.sweepRemovals({}); // the day has not come
  assert.ok(user());
  r = await c('POST', `${API}/account/delete/undo`, {}); // "Keep my account"
  assert.deepEqual(r.body, { ok: true, kept: true });
  assert.deepEqual([st.subs[0].cancel_at_period_end, RM.removalAt(u.id)], [false, 0]);
  // set again, the day comes, but Stripe still shows the subscription running: not removed, the mark moves to the real end
  await c('POST', `${API}/account/delete`, { proof: 'right pass 123' });
  db.run("UPDATE user_kv SET value = '5' WHERE user_id = :i AND key = '_mam_delete_at'", { i: u.id });
  await RM.sweepRemovals({});
  assert.ok(user());
  assert.equal(RM.removalAt(u.id), 2000000000);
  // the day comes and Stripe says it is over: removed, customer included
  db.run("UPDATE user_kv SET value = '5' WHERE user_id = :i AND key = '_mam_delete_at'", { i: u.id });
  st.subs = [sub('canceled')];
  await RM.sweepRemovals({});
  assert.equal(user(), undefined);
  assert.ok(calls.some((x) => x.method === 'DELETE' && x.path === '/v1/customers/cus_1'));
});

test('delete account: `now` gives the paid time up and removes at once; the free month is not paid time', async () => {
  const { hashPassword } = await import('../../../server/lib/auth.js');
  db.run('UPDATE users SET pass_hash = :p WHERE id = :i', { p: hashPassword('right pass 123'), i: u.id });
  await subscribe('trialing');
  assert.equal((await c('GET', `${API}/account/security`)).body.paidUntil, 0);
  st.subs = [sub('active')]; await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
  const r = await c('POST', `${API}/account/delete`, { proof: 'right pass 123', now: true });
  assert.deepEqual(r.body, { ok: true });
  assert.equal(db.get('SELECT id FROM users WHERE id = :i', { i: u.id }), undefined);
});

test('portal: a Stripe portal session, https://app.link.com when Stripe refuses; no customer = 404', async () => {
  assert.equal((await c('POST', `${API}/billing/portal`, {})).status, 404);
  await subscribe('active');
  assert.deepEqual((await c('POST', `${API}/billing/portal`, {})).body, { url: 'https://portal.test/p/1' });
  const p = calls.filter((x) => x.path === '/v1/billing_portal/sessions').pop().form;
  assert.deepEqual([p.customer, p.return_url], ['cus_1', 'http://localhost:3000/app/']);
  st.portalFail = true;
  assert.deepEqual((await c('POST', `${API}/billing/portal`, {})).body, { url: 'https://app.link.com' });
});

test('portal in the free period: the portal configuration that cancels at once, only while trialing and only when set', async () => {
  const last = () => calls.filter((x) => x.path === '/v1/billing_portal/sessions').pop().form;
  await subscribe('trialing');
  await c('POST', `${API}/billing/portal`, {});
  assert.equal(last().configuration, undefined, 'not set: the default portal');
  process.env.MAM_STRIPE_PORTAL_TRIAL = 'bpc_trialNow1';
  try {
    await c('POST', `${API}/billing/portal`, {});
    assert.equal(last().configuration, 'bpc_trialNow1');
    st.subs = [sub('active')]; await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
    await c('POST', `${API}/billing/portal`, {});
    assert.equal(last().configuration, undefined, 'a paying member keeps the default (ends with the paid period)');
    process.env.MAM_STRIPE_PORTAL_TRIAL = 'not an id';
    st.subs = [sub('trialing')]; await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
    await c('POST', `${API}/billing/portal`, {});
    assert.equal(last().configuration, undefined, 'a value that is not a configuration id is ignored');
  } finally { delete process.env.MAM_STRIPE_PORTAL_TRIAL; }
});

test('Stripe unreachable at checkout: 502 with a plain sentence and no key in it', async () => {
  process.env.MAM_STRIPE_API = 'http://127.0.0.1:1';
  const r = await checkout('US');
  assert.deepEqual([r.status, r.body.code], [502, 'bp_billing_unavailable']);
  assert.equal(JSON.stringify(r.body).includes(KEY), false);
});

test('account deletion: cancelFor ends every live subscription of the member at Stripe; off or no customer = nothing', async () => {
  assert.equal(await B.cancelFor(u.id), 0);
  await subscribe('active');
  st.subs = [sub('active'), sub('canceled', { id: 'sub_old' })];
  assert.equal(await B.cancelFor(u.id), 1);
  const del = calls.filter((x) => x.method === 'DELETE');
  assert.deepEqual(del.map((x) => x.path), ['/v1/subscriptions/sub_1']);
  delete process.env.MAM_STRIPE_SECRET_KEY; calls.length = 0;
  assert.equal(await B.cancelFor(u.id), 0); assert.equal(calls.length, 0);
});

test('cli delete-user cancels the Stripe subscription and removes the Stripe customer first, and leaves the account when Stripe refuses', async () => {
  const { execFile } = await import('node:child_process'); // async: the stand-in Stripe lives in THIS process, a blocking spawn would starve it
  const { dir } = await import('../../helpers.js');
  const { join } = await import('node:path');
  const file = join(dir, 'data', 'cli-billing.sqlite');
  const d2 = await import('../../../server/lib/db.js');
  d2.closeDb(); const h = d2.openDb(file);
  h.exec(`INSERT INTO users (id, login, email, pass_hash, display_name, role, verified_at, created_at) VALUES (900, 'del', 'del@example.test', 'x', 'Del', 'member', 1, 1);
          INSERT INTO billing (user_id, customer_id, status) VALUES (900, 'cus_1', 'active')`);
  d2.closeDb();
  st.subs = [sub('active')];
  const env = { ...process.env, MAM_DB: file, MAM_SECRETS: '/dev/null', MAM_RUNTIME: '' };
  const cli = () => new Promise((res) => execFile('node', ['server/cli.js', 'delete-user', 'del@example.test', '--yes'], { env, cwd: new URL('../../..', import.meta.url).pathname, timeout: 20000 }, (e, stdout, stderr) => res({ status: e ? (e.code ?? 1) : 0, stdout, stderr })));
  st.subsFail = true;
  let r = await cli();
  assert.notEqual(r.status, 0); assert.match(r.stderr, /account is untouched/); assert.equal(r.stderr.includes(KEY), false);
  st.subsFail = false; st.customerFail = true; // the customer (their email and card at Stripe) goes too; Stripe refusing that also keeps the account
  r = await cli();
  assert.notEqual(r.status, 0); assert.match(r.stdout, /1 Stripe subscription\(s\) cancelled/); assert.match(r.stderr, /customer not removed.*account is untouched/);
  assert.ok(calls.some((x) => x.method === 'DELETE' && x.path === '/v1/subscriptions/sub_1'));
  st.customerFail = false;
  r = await cli();
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Stripe customer removed/); assert.match(r.stdout, /account deleted/);
  assert.ok(calls.some((x) => x.method === 'DELETE' && x.path === '/v1/customers/cus_1'));
  d2.openDb(join(dir, 'data', 'mam.sqlite'));
});

// ---- the cap on open free trials (MAM_STRIPE_TRIAL_CAP) ----
const trialIds = [];
const fillTrials = async (n) => { for (let i = 0; i < n; i++) { const o = await addUser(); trialIds.push(o.id); db.run("INSERT INTO billing (user_id, status, updated_at) VALUES (:u, 'trialing', 1)", { u: o.id }); } };
test('trial cap 0 (default): never full, plain checkout gets the trial, wait is ignored', async () => {
  await fillTrials(3);
  assert.equal(B.billingBoot(u).full, false);
  const r = await checkout('US');
  assert.equal(r.status, 200); assert.equal(create()['subscription_data[trial_period_days]'], '14');
  assert.equal((await c('POST', `${API}/billing/wait`, {})).body.on, true);
  assert.equal(B.billingBoot(u).waiting, false);
});

test('trial cap reached: full in boot, plain checkout 409 bp_trials_full, now:true pays today and counts the free period as used, wait sets waiting', async () => {
  process.env.MAM_STRIPE_TRIAL_CAP = '2'; await fillTrials(1);
  assert.equal(B.billingBoot(u).full, false); // a place is free
  await fillTrials(1);
  assert.equal(B.openTrials(), 2);
  assert.deepEqual([B.billingBoot(u).full, B.billingBoot(u).waiting], [true, false]);
  const r = await checkout('US');
  assert.deepEqual([r.status, r.body.code], [409, 'bp_trials_full']);
  assert.equal(calls.filter((x) => x.path === '/v1/checkout/sessions').length, 0);
  const w = await c('POST', `${API}/billing/wait`, {}); const w2 = await c('POST', `${API}/billing/wait`, {});
  assert.equal(w.status, 200); assert.equal(w.body.on, true);
  assert.equal(B.billingBoot(u).waiting, true);
  const at = B.trialWaitAt(u.id); assert.ok(at > 0); assert.equal(w2.status, 200); assert.equal(B.trialWaitAt(u.id), at); // idempotent
  const n = await c('POST', `${API}/billing/checkout`, { now: true }, { headers: { 'cf-ipcountry': 'US' } });
  assert.equal(n.status, 200);
  const f = create();
  assert.equal('subscription_data[trial_period_days]' in f, false); assert.equal(f['subscription_data[metadata][mam_paid_now]'], '1');
  // the subscription arrives active: no trial, and the free period is used; the waiting mark is gone
  st.subs = [sub('active', { metadata: { mam_paid_now: '1' } })]; await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
  assert.equal(rowOf().had_trial, 1); assert.equal(B.trialWaitAt(u.id), 0);
});

test('trial cap: now:true while places are free is ignored (normal trial); a member who already had a trial is not affected; a place freeing turns full off', async () => {
  process.env.MAM_STRIPE_TRIAL_CAP = '1';
  const p = await c('POST', `${API}/billing/checkout`, { now: true }, { headers: { 'cf-ipcountry': 'US' } });
  assert.equal(p.status, 200); assert.equal(create()['subscription_data[trial_period_days]'], '14');
  await fillTrials(1);
  assert.equal(B.billingBoot(u).full, true);
  db.run('UPDATE billing SET had_trial = 1 WHERE user_id = :u', { u: u.id });
  assert.deepEqual([B.billingBoot(u).full, B.billingBoot(u).trial], [false, false]);
  assert.equal((await checkout('US')).status, 200); assert.equal('subscription_data[trial_period_days]' in create(), false);
  db.run('UPDATE billing SET had_trial = 0 WHERE user_id = :u', { u: u.id });
  assert.equal(B.billingBoot(u).full, true);
  db.run("UPDATE billing SET status = 'active' WHERE user_id = :t", { t: trialIds[trialIds.length - 1] }); // a trial ended: a place is free
  assert.equal(B.billingBoot(u).full, false);
  assert.equal((await checkout('US')).status, 200); assert.equal(create()['subscription_data[trial_period_days]'], '14');
});

// ---- MAM_STRIPE_MANAGED=home: sold in the home countries only (owner 2026-12-18) ----
const HOME = () => { process.env.MAM_STRIPE_MANAGED = 'home'; };
const stripeCalls = () => calls.length;
const pageIp = (() => { let n = 0; return () => `10.9.0.${++n}`; })();

test('home mode: the visitor IP only informs, checkout is never refused by it: every header (or none) gets a plain session', async () => {
  HOME();
  for (const cc of ['DE', 'US', '']) {
    calls.length = 0; db.run('DELETE FROM billing');
    assert.equal((await checkout(cc)).status, 200);
    const f = create();
    assert.equal(f.billing_address_collection, 'required'); assert.equal('managed_payments[enabled]' in f, false);
    assert.equal(rowOf().managed, 0);
  }
});

test('home mode: a paused member abroad resumes the same subscription', async () => {
  await subscribe('active'); HOME();
  st.subs = [sub('active', { pause_collection: { behavior: 'void' } })];
  await hook(event('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1' }));
  const r = await checkout('DE');
  assert.equal(r.status, 200); assert.match(r.body.url, /\?billing=done$/);
  assert.equal(rowOf().status, 'active');
});

test('home mode: a foreign billing country cancels, stores the country, does not set force_managed; boot says cardAway until a home card is stored', async () => {
  HOME();
  await checkout('US');
  st.subs = [sub('trialing')]; st.session = { id: 'cs_1', subscription: 'sub_1', customer: 'cus_1', customer_details: { address: { country: 'DE' } } };
  await hook(event('checkout.session.completed', { id: 'cs_1', customer: 'cus_1', client_reference_id: String(u.id) }));
  assert.ok(calls.some((x) => x.method === 'DELETE' && x.path === '/v1/subscriptions/sub_1'));
  let row = rowOf();
  assert.deepEqual([row.force_managed, row.status, row.country, row.had_trial], [0, 'canceled', 'DE', 0]);
  assert.equal(B.billingBoot(u).cardAway, true);
  assert.equal((await c('GET', `${API}/billing`)).body.cardAway, true);
  await checkout('US'); // clears itself when a later checkout stores a home country
  assert.equal(create().billing_address_collection, 'required');
  st.subs = [sub('trialing')]; st.session = { id: 'cs_2', subscription: 'sub_1', customer: 'cus_1', customer_details: { address: { country: 'US' } } };
  await hook(event('checkout.session.completed', { id: 'cs_2', customer: 'cus_1' }));
  assert.deepEqual([rowOf().country, B.billingBoot(u).cardAway, (await c('GET', `${API}/billing`)).body.cardAway], ['US', false, false]);
});

test('home mode: boot away follows the header; no header, a home country, other modes and billing off are not away', async () => {
  const req = (cc) => ({ headers: cc ? { 'cf-ipcountry': cc } : {} });
  HOME();
  assert.deepEqual([B.billingBoot(u, req('DE')).away, B.billingBoot(u, req('us')).away, B.billingBoot(u, req()).away, B.billingBoot(u).away], [true, false, false, false]);
  assert.deepEqual(B.billingBoot(u, req('DE')).home, ['US']);
  process.env.MAM_STRIPE_MANAGED = 'nonhome'; assert.equal(B.billingBoot(u, req('DE')).away, false);
  HOME(); delete process.env.MAM_STRIPE_PRICE; assert.equal(B.billingBoot(u, req('DE')).away, false);
});

test('home mode: the sign-up page shows the notice for a foreign visitor, not for a home visitor, a request a module exempts (signupExempt), another mode or billing off', async () => {
  const get = async (url, cc) => (await browser(app, pageIp())('GET', url, undefined, cc ? { 'cf-ipcountry': cc } : {})).text;
  HOME();
  assert.match(await get('/', 'DE'), /is available in the United States only for now: you need a card issued there\./);
  assert.doesNotMatch(await get('/', 'US'), /available in the United States only/);
  assert.doesNotMatch(await get('/'), /available in the United States only/);
  const { hooks } = await import('../../../server/lib/modules.js');
  hooks.on('signupExempt', (req) => req?.query?.pass === '1'); // stays for this process: only ever true for this query
  assert.doesNotMatch(await get('/?pass=1', 'DE'), /available in the United States only/);
  assert.match(await get('/?pass=2', 'DE'), /available in the United States only/);
  process.env.MAM_STRIPE_MANAGED = 'nonhome'; assert.doesNotMatch(await get('/', 'DE'), /available in the United States only/);
  HOME(); delete process.env.MAM_STRIPE_PRICE; assert.doesNotMatch(await get('/', 'DE'), /available in the United States only/);
});

// the card decides (home mode): billing country first, then the country that issued it
const completed = async (billing, issuer, o = {}) => {
  st.issuer = issuer; st.issueFail = !!o.fail; await checkout('US');
  st.subs = [sub('trialing')]; st.session = { id: 'cs_1', subscription: 'sub_1', customer: 'cus_1', customer_details: { address: { country: billing } } };
  await hook(event('checkout.session.completed', { id: 'cs_1', customer: 'cus_1', client_reference_id: String(u.id) }));
};
const cancelled = () => calls.some((x) => x.method === 'DELETE' && x.path === '/v1/subscriptions/sub_1');

test('home mode: a card issued abroad with a US billing address is cancelled; the issuing country is stored, cardAway, no force_managed', async () => {
  HOME(); await completed('US', 'DE');
  assert.ok(cancelled());
  const read = calls.find((x) => x.method === 'GET' && x.path === '/v1/subscriptions/sub_1');
  assert.equal(read.query['expand[]'], 'default_payment_method');
  const row = rowOf();
  assert.deepEqual([row.force_managed, row.status, row.country, row.had_trial], [0, 'canceled', 'DE', 0]);
  assert.equal(B.billingBoot(u).cardAway, true);
});

test('home mode: a US-issued card with a US address is kept; an unreadable issuing country is kept (fail open)', async () => {
  HOME(); await completed('US', 'US');
  assert.deepEqual([cancelled(), rowOf().status, rowOf().country], [false, 'trialing', 'US']);
  db.run('DELETE FROM billing'); calls.length = 0;
  for (const o of [{ issuer: undefined }, { issuer: 'DE', fail: true }]) {
    db.run('DELETE FROM billing'); calls.length = 0;
    await completed('US', o.issuer, o);
    assert.deepEqual([cancelled(), rowOf().status, B.billingBoot(u).cardAway], [false, 'trialing', false]);
  }
});

test('nonhome mode: no read of the issuing country', async () => {
  await completed('US', 'DE');
  assert.equal(calls.some((x) => x.method === 'GET' && x.path === '/v1/subscriptions/sub_1'), false);
  assert.equal(cancelled(), false);
});

/* ---- the gate re-reads a row whose end has passed; had_trial is never given back twice ---- */
const R = await import('../../../server/lib/ready.js');
const subsReads = () => calls.filter((x) => x.method === 'GET' && x.path === '/v1/subscriptions').length;
const ended = (ago) => { const t = Math.floor(Date.now() / 1000) - ago; db.run('UPDATE billing SET trial_end = :t, period_end = :t WHERE user_id = :u', { t, u: u.id }); calls.length = 0; };
const quiet = async (fn) => { const w = console.warn, lines = []; console.warn = (...a) => lines.push(a.join(' ')); try { await fn(lines); } finally { console.warn = w; } return lines; };

test('a row trialing whose trial_end was yesterday is re-read from Stripe; Stripe says canceled -> notReady answers bp_billing_required', async () => {
  await subscribe('trialing'); ended(86400);
  st.subs = [sub('canceled')]; // the event about the end never reached us
  const lines = await quiet(async () => {
    assert.equal(R.notReady(u), null); // the gate is synchronous: the stored status counts for this one call, the re-read runs behind it
    await B._rechecks();
    assert.equal(subsReads(), 1);
    assert.equal(rowOf().status, 'canceled');
    assert.equal(R.notReady(u).code, 'bp_billing_required');
    const r = await c('GET', `${API}/todo`);
    assert.deepEqual([r.status, r.body.code], [422, 'bp_billing_required']);
    assert.equal(subsReads(), 1); // a row that no longer passes is not re-read
  });
  assert.equal(lines.length, 1); assert.match(lines[0], /stored as trialing past its end; Stripe says canceled/);
  assert.ok(!lines[0].includes(KEY));
});

test('Stripe does not answer -> the member stays in, one line is logged, and Stripe is not asked again for 10 minutes', async (t) => {
  await subscribe('active'); ended(86400);
  st.subsFail = true;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const lines = await quiet(async () => {
    assert.equal(R.notReady(u), null); await B._rechecks();
    assert.equal(subsReads(), 1);
    assert.equal(rowOf().status, 'active');
    for (let i = 0; i < 5; i++) assert.equal(R.notReady(u), null);
    assert.notEqual((await c('GET', `${API}/todo`)).body?.code, 'bp_billing_required');
    await B._rechecks(); assert.equal(subsReads(), 1); // remembered: no second call
    t.mock.timers.tick(9 * 60 * 1000); R.notReady(u); await B._rechecks(); assert.equal(subsReads(), 1);
    t.mock.timers.tick(61 * 1000); // 10 minutes after the attempt: one more
    st.subsFail = false; st.subs = [sub('active')]; // Stripe is back and says the member pays (period_end far ahead)
    assert.equal(R.notReady(u), null); await B._rechecks();
    assert.equal(subsReads(), 2);
    assert.deepEqual([rowOf().status, rowOf().period_end], ['active', 2000000000]);
    t.mock.timers.tick(11 * 60 * 1000); R.notReady(u); await B._rechecks(); assert.equal(subsReads(), 2); // the end is ahead again: nothing to re-read
  });
  assert.equal(lines.length, 1); assert.match(lines[0], /re-read of user \d+ failed \(stripe 500[^)]*\), the stored status active is kept/);
});

test('a successful re-read is remembered too; an end less than an hour ago, an end ahead and an unknown end are not re-read', async (t) => {
  await subscribe('trialing');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  calls.length = 0; R.notReady(u); await B._rechecks(); assert.equal(subsReads(), 0); // ahead
  ended(3000); R.notReady(u); await B._rechecks(); assert.equal(subsReads(), 0); // 50 minutes ago: Stripe's own event is still on its way
  db.run('UPDATE billing SET trial_end = 0, period_end = 0'); R.notReady(u); await B._rechecks(); assert.equal(subsReads(), 0);
  ended(4000); st.subs = [sub('trialing', { trial_end: Math.floor(Date.now() / 1000) - 4000, current_period_end: Math.floor(Date.now() / 1000) - 4000 })]; // Stripe itself still says trialing
  R.notReady(u); R.notReady(u); await B._rechecks(); assert.equal(subsReads(), 1);
  R.notReady(u); await B._rechecks(); assert.equal(subsReads(), 1);
  assert.equal(R.notReady(u), null);
  assert.equal(B.billingBoot(u).need, false); assert.equal(subsReads(), 1); // BOOT asks the same gate
});

test('a member who had the free period before this checkout does not get it back when the checkout is cancelled for its country', async () => {
  for (const mode of ['nonhome', 'home']) {
    db.run('DELETE FROM billing'); db.run('DELETE FROM stripe_events'); calls.length = 0;
    process.env.MAM_STRIPE_MANAGED = mode;
    await subscribe('trialing'); assert.equal(rowOf().had_trial, 1, mode);
    st.subs = [sub('canceled')]; await hook(event('customer.subscription.deleted', { id: 'sub_1', customer: 'cus_1' })); // they cancel
    assert.deepEqual([rowOf().status, rowOf().had_trial], ['canceled', 1], mode);
    await checkout('US'); // again, this time with a card of another country
    let f = create();
    assert.equal(f['metadata[mam_had_trial]'], '1', mode); assert.equal('subscription_data[trial_period_days]' in f, false, mode);
    st.subs = [sub('active', { id: 'sub_2', created: 2 }), sub('canceled')];
    st.session = { id: 'cs_1', subscription: 'sub_2', customer: 'cus_1', metadata: { mam_had_trial: '1' }, customer_details: { address: { country: 'DE' } } };
    assert.equal((await hook(event('checkout.session.completed', { id: 'cs_1', customer: 'cus_1', client_reference_id: String(u.id) }))).status, 200);
    assert.ok(calls.some((x) => x.method === 'DELETE' && x.path === '/v1/subscriptions/sub_2'), mode);
    const row = rowOf();
    assert.deepEqual([row.status, row.country, row.had_trial, row.force_managed], ['canceled', 'DE', 1, mode === 'home' ? 0 : 1], mode);
    await checkout('US'); f = create(); // the home card next: no second free period
    assert.equal('subscription_data[trial_period_days]' in f, false, mode); assert.equal(f['metadata[mam_had_trial]'], '1', mode);
  }
});

test('a first checkout still gets the free period back, also when an earlier event of the same checkout already marked it used', async () => {
  await checkout('US');
  assert.equal('metadata[mam_had_trial]' in create(), false);
  st.subs = [sub('trialing')]; await hook(event('customer.subscription.created', { id: 'sub_1', customer: 'cus_1' })); // lands before checkout.session.completed
  assert.equal(rowOf().had_trial, 1);
  st.session = { id: 'cs_1', subscription: 'sub_1', customer: 'cus_1', metadata: {}, customer_details: { address: { country: 'DE' } } };
  await hook(event('checkout.session.completed', { id: 'cs_1', customer: 'cus_1', client_reference_id: String(u.id) }));
  assert.deepEqual([rowOf().status, rowOf().had_trial, rowOf().force_managed], ['canceled', 0, 1]);
  await checkout('US'); assert.equal(create()['subscription_data[trial_period_days]'], '14');
});
