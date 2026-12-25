// The page part of billing-stripe (server/modules/billing-stripe/dashboard/): announced in BOOT.modules and served beside the SPA's own
// files only while billing is configured, to a signed-in member only; the shell links its stylesheet and preloads its script.
import { addUser, client, freshDb, makeApp, sessionFor, withModules } from '../../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
await freshDb();
const undo = await withModules(['billing-stripe']);
let app, c, anon;
before(async () => { app = await makeApp(); c = client(app, await sessionFor(await addUser())); anon = client(app, null); });
after(async () => { delete process.env.MAM_STRIPE_SECRET_KEY; delete process.env.MAM_STRIPE_PRICE; delete process.env.MAM_STRIPE_API; await app.close(); undo(); });
const bootOf = (r) => JSON.parse(/window\.BP_BOOT = (.*?);<\/script>/s.exec(r.text)[1]);
// a made-up key and an address nobody listens on: the module only has to count as configured
const on = () => Object.assign(process.env, Object.fromEntries([['MAM_STRIPE_SECRET_KEY', ['sk', 'test', 'PAGEPART'].join('_')], ['MAM_STRIPE_PRICE', 'price_1'], ['MAM_STRIPE_API', 'http://127.0.0.1:9']]));
const off = () => { delete process.env.MAM_STRIPE_SECRET_KEY; delete process.env.MAM_STRIPE_PRICE; };

test('billing not configured: the module is loaded but announces no page part, and none is served', async () => {
  off();
  const page = await c('GET', '/app/'), boot = bootOf(page);
  assert.equal('modules' in boot, false);
  assert.equal(boot.billing.on, false);
  assert.equal(page.text.includes('/x/billing-stripe/'), false);
  assert.notEqual((await c('GET', `/app/m/${boot.app_version}/x/billing-stripe/billing.js`)).status, 200);
});

test('billing configured: BOOT.modules lists the part under the SPA version, the shell links it, a member gets it, nobody else', async () => {
  on();
  const page = await c('GET', '/app/'), boot = bootOf(page), X = `/app/m/${boot.app_version}/x/billing-stripe`;
  assert.deepEqual(boot.modules, [`${X}/billing.js`, `${X}/billing.css`]);
  assert.equal(boot.billing.on, true);
  assert.ok(page.text.includes(`<link rel="stylesheet" href="${X}/billing.css">`));
  assert.ok(page.text.includes(`<link rel="modulepreload" href="${X}/billing.js">`));
  assert.ok(page.text.indexOf(`${X}/billing.css`) < page.text.indexOf('<body>'), 'the stylesheet is in the head');
  const js = await c('GET', `${X}/billing.js`);
  assert.deepEqual([js.status, js.headers['content-type'], js.headers['cache-control'], js.headers['x-content-type-options']], [200, 'text/javascript; charset=utf-8', 'private, max-age=31536000, immutable', 'nosniff']);
  assert.equal(js.text, readFileSync(new URL('../../../server/modules/billing-stripe/dashboard/billing.js', import.meta.url), 'utf8'));
  assert.ok(js.text.includes("BP + 'billing/checkout'") && js.text.includes('export function init(h)'));
  assert.ok(js.text.includes("from '../../app/core.js'"), 'it imports the page\'s own core by relative path');
  assert.equal((await c('GET', `/app/m/${boot.app_version}/app/core.js`)).status, 200); // which is this address
  const css = await c('GET', `${X}/billing.css`);
  assert.deepEqual([css.status, css.headers['content-type']], [200, 'text/css; charset=utf-8']);
  assert.equal((await c('GET', `/app/m/1/x/billing-stripe/billing.js`)).headers['cache-control'], 'no-store'); // another version in the path: never kept
  const unknown = await anon('GET', '/no/such/page');
  for (const f of ['billing.js', 'billing.css']) { const r = await anon('GET', `${X}/${f}`); assert.equal(r.status, unknown.status, f); assert.ok(!String(r.text || '').includes('billing/checkout')); }
  const gone = (await c('GET', '/no/such/page')).status;
  for (const f of ['index.js', 'billing.txt', '../index.js', '%2e%2e/index.js', 'sub/billing.js', 'billing.js/']) assert.equal((await c('GET', `${X}/${f}`)).status, gone, f); // only what was announced
  off();
});

test('the version covers the page part, and BOOT says which legal pages the site has', async () => {
  on();
  const SPA = await import('../../../server/lib/spa.js'), { statSync } = await import('node:fs');
  const t = Math.floor(statSync(new URL('../../../server/modules/billing-stripe/dashboard/billing.js', import.meta.url)).mtimeMs / 1000);
  assert.ok(Number(SPA.appVersion()) >= t);
  const boot = bootOf(await c('GET', '/app/'));
  assert.deepEqual(Object.keys(boot.legal).sort(), ['privacy', 'terms']);
  assert.equal(typeof boot.legal.terms, 'boolean');
  off();
});

// The page part itself, run in a vm with stand-ins for the page (it imports app/core.js, which node cannot load): Settings >
// Subscription follows the plan's state without a reload, and only its two texts change.
function pagePart(answers) {
  const src = readFileSync(new URL('../../../server/modules/billing-stripe/dashboard/billing.js', import.meta.url), 'utf8')
    .replace(/^import [^\n]*;\n/m, '').replace(/^export /gm, '');
  const node = () => ({ kids: [], appendChild(k) { this.kids.push(k); }, addEventListener() {}, focus() {}, style: {} });
  const body = node(), gets = [];
  const ctx = {
    BOOT: { billing: { on: true, exempt: false, trial: false, price: '$20' } }, BP: '/api/bp/v1/', toast() {}, setTimeout, URLSearchParams,
    el: (tag, cls, text) => Object.assign(node(), { tag, cls, textContent: text || '' }),
    api: (m, p) => { gets.push(`${m} ${p}`); return Promise.resolve(answers.shift()); },
    document: { body, querySelector: (q) => body.kids.find((k) => (k.cls || '').includes(q.slice(1))) || null },
    location: { search: '' }, history: {},
  };
  const init = new Script(src + '\n;init').runInNewContext(ctx);
  const got = { gate: {}, built: 0, row: [], rail: [], gets, body };
  const memo = {};
  const ui = { once: (k, f) => memo[k] || (memo[k] = f()), group: () => node(), row: () => { got.built++; return { ctl: node(), val: (t, tone) => got.row.push([t, tone || '']) }; } };
  init({ gate: (code, f) => { got.gate[code] = f; }, wizardStep() {}, accountRemovalNote() {}, onBoot() {}, settingsSection: (f) => { got.section = f(ui); } });
  return got;
}
const tick = () => new Promise((r) => setImmediate(r));

test('Settings > Subscription: the "Free until" line follows the ended plan without a reload, and nothing is built again', async () => {
  const T = 1798804800; // 1 January 2027, midday UTC (the page prints the member's own day)
  const g = pagePart([{ on: true, status: 'trialing', ok: true, trial_end: T, period_end: T }, { on: true, status: 'canceled', ok: false, trial_end: T, period_end: T }]);
  g.section.build({}); g.section.state((t, tone) => g.rail.push([t, tone || ''])); await tick();
  assert.deepEqual(g.gets, ['GET /api/bp/v1/billing']); // one read for the row and the rail line
  assert.deepEqual(g.row.at(-1), ['Free until 1 January', '']); assert.deepEqual(g.rail.at(-1), ['Free until 1 January', '']);
  g.gate.bp_billing_required(); await tick(); // a call was refused: the plan ended meanwhile (a cancel in the free period ends it at once)
  assert.equal(g.body.kids.length, 1); assert.match(g.body.kids[0].cls, /bp-billing-ov/); // the ended screen is up
  assert.deepEqual(g.gets, ['GET /api/bp/v1/billing', 'GET /api/bp/v1/billing']);
  assert.deepEqual(g.row.at(-1), ['Ended', '']); assert.deepEqual(g.rail.at(-1), ['Ended', '']);
  assert.equal(g.built, 1); // the same row, its text changed
  g.gate.bp_billing_required(); await tick();
  assert.equal(g.body.kids.length, 1); assert.equal(g.gets.length, 2); // the screen is already up: nothing more
});

test('the ended screen with Settings closed reads nothing; the other states keep their lines', async () => {
  const g = pagePart([]);
  g.gate.bp_billing_required(); await tick();
  assert.equal(g.body.kids.length, 1); assert.deepEqual(g.gets, []);
  const T = 1798804800, line = async (s) => { const p = pagePart([{ on: true, ok: ['trialing', 'active', 'past_due'].includes(s.status), trial_end: 0, period_end: T, ...s }]); p.section.build({}); await tick(); return p.row.at(-1); };
  assert.deepEqual(await line({ status: 'active' }), ['Renews 1 January', '']);
  assert.deepEqual(await line({ status: 'active', cancel_at_period_end: true }), ['Ends 1 January', '']);
  assert.deepEqual(await line({ status: 'past_due' }), ['Payment failed: update your card', 'bad']);
  assert.deepEqual(await line({ status: 'paused' }), ['Paused', '']);
  assert.deepEqual(await line({ status: '' }), ['', '']);
});
