// What the in-tree module `billing-stripe` registers when it loads (server/modules/billing-stripe/index.js): its hooks, its cli command and the route a member who is not set up may call.
// The loader itself is tested with fixture modules in test/lib/modules.test.js.
import { freshDb, load, withModules } from '../../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const M = await load('lib/modules.js');
const R = await load('lib/ready.js');

test('billing-stripe answers its hooks, adds its cli command and its set-up route, and nothing of it is there without the module', async () => {
  const undo = await withModules(['billing-stripe']);
  try {
    for (const h of ['boot', 'notReady', 'setupPaths', 'signupHolds', 'signupGate', 'accountRemoval.paidUntil', 'accountRemoval.schedule', 'accountRemoval.keep', 'accountRemoval.due', 'accountRemoval.purge', 'legalValues']) assert.equal(M.hooks.has(h), true, h);
    assert.deepEqual(Object.keys(M.cliCommands()), ['trials']);
    assert.equal(R.setupRoute('billing/checkout'), true);
    assert.deepEqual(M.hooks.merge('legalValues', { price: '', days: '' }), { price: '$20', days: 14 }); // the defaults, also with billing off
  } finally { undo(); }
  const none = await withModules('none');
  try {
    for (const h of ['boot', 'notReady', 'setupPaths', 'signupHolds', 'signupGate', 'accountRemoval.paidUntil', 'accountRemoval.schedule', 'accountRemoval.keep', 'accountRemoval.due', 'accountRemoval.purge', 'legalValues']) assert.equal(M.hooks.has(h), false, h);
    assert.deepEqual(Object.keys(M.cliCommands()), []);
    assert.equal(R.setupRoute('billing/checkout'), false);
  } finally { none(); }
});

// Billing on without the webhook secret is a gate that never hears of an ended subscription.
test('a Stripe key and price WITHOUT MAM_STRIPE_WEBHOOK_SECRET: the module refuses to load and, being required, the server refuses to start; with the secret, or with no key at all, it loads', async () => {
  const env = (o) => { for (const k of ['MAM_STRIPE_SECRET_KEY', 'MAM_STRIPE_PRICE', 'MAM_STRIPE_WEBHOOK_SECRET']) { if (o[k] === undefined) delete process.env[k]; else process.env[k] = o[k]; } };
  const loads = async () => { const undo = await withModules(['billing-stripe']); try { await M.loadModules(() => {}); return M.hooks.has('notReady'); } finally { undo(); } };
  try {
    env({ MAM_STRIPE_SECRET_KEY: 'sk_test_x', MAM_STRIPE_PRICE: 'price_1' });
    await assert.rejects(loads(), /billing-stripe is required and failed to load: .*MAM_STRIPE_WEBHOOK_SECRET is not/);
    const { buildApp } = await load('index.js');
    const undo = await withModules(['billing-stripe']);
    try { await assert.rejects(buildApp(), /MAM_STRIPE_WEBHOOK_SECRET is not/); } finally { undo(); }
    env({ MAM_STRIPE_SECRET_KEY: 'sk_test_x', MAM_STRIPE_PRICE: 'price_1', MAM_STRIPE_WEBHOOK_SECRET: '   ' }); // blank is not a secret
    await assert.rejects(loads(), /MAM_STRIPE_WEBHOOK_SECRET is not/);
    env({ MAM_STRIPE_SECRET_KEY: 'sk_test_x', MAM_STRIPE_PRICE: 'price_1', MAM_STRIPE_WEBHOOK_SECRET: 'whsec_x' });
    assert.equal(await loads(), true);
    env({}); // no key: billing is off, nothing to refuse
    assert.equal(await loads(), true);
    env({ MAM_STRIPE_SECRET_KEY: 'sk_test_x' }); // a key without a price: off as before
    assert.equal(await loads(), true);
  } finally { env({}); }
});
