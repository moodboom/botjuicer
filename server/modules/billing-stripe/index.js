// billing-stripe: subscription billing through Stripe (README.md). Inert until MAM_STRIPE_SECRET_KEY + MAM_STRIPE_PRICE are set.
// The whole of it lives here: billing.js (the Stripe calls and the table), routes.js, config.js (the MAM_STRIPE_* settings); core holds
// no Stripe code and asks through the hooks below (docs/modules.md lists them).
import { config } from './config.js';
import { billingBoot, billingMissing, billingOn, cancelFor, everSubscribed, forgetCustomer, openTrials, rowOf, setRenewal, signupAway, syncBilling, trialsFull } from './billing.js';
import { billingRoutes } from './routes.js';

// A site that has set the Stripe key must not start without its payment gate.
export const required = () => billingOn();

const RUNNING = ['active', 'trialing', 'past_due'];
const now = () => Math.floor(Date.now() / 1000);
const step = async (what, fn) => { try { return await fn(); } catch (e) { try { e.step = what; } catch { /* a frozen error keeps its own text */ } throw e; } };

// Billing without the webhook secret is a gate that never learns of an ended subscription: Stripe's events (a cancelled trial, a failed
// card) are refused with 503, and the status stored at checkout would count for ever. The server
// refuses to start instead (this module is `required` while the key and the price are set, so a setup() that throws stops the start).
export const WEBHOOK_MISSING = 'MAM_STRIPE_SECRET_KEY and MAM_STRIPE_PRICE are set but MAM_STRIPE_WEBHOOK_SECRET is not: the payment gate would never hear of a cancelled or unpaid subscription. Set the signing secret of the Stripe webhook endpoint (https://<site>/api/bp/v1/stripe/webhook), or take the Stripe key out to run without billing.';

export function setup(ctx) {
  if (billingOn() && !config.stripeWebhookSecret) throw new Error(WEBHOOK_MISSING);
  const on = ctx.hooks.on;
  on('boot', (user, req) => ({ billing: billingBoot(user, req) }));
  // the page part (dashboard/): every billing screen of the page. Announced only while billing is configured, so a site without it
  // serves none of this code.
  ctx.assets({ js: ['billing.js'], css: ['billing.css'], audience: 'member', when: () => billingOn() });
  // LAST: no card is asked of somebody an earlier check would refuse
  on('notReady', (user) => (billingMissing(user) ? { code: 'bp_billing_required', message: 'Start your subscription first.' } : undefined), { order: 900 });
  on('setupPaths', () => ['billing', 'billing/checkout', 'billing/wait', 'billing/portal']);
  on('signupHolds', (uid) => everSubscribed(uid));
  on('signupGate', (req) => (signupAway(req)
    ? { away: true, where: config.stripeHomeCountries.join('') === 'US' ? 'the United States' : config.stripeHomeCountries.join(', ') } : undefined));
  // the end of the time this member has paid for (unix seconds): only an `active` subscription with its period still running
  on('accountRemoval.paidUntil', (uid) => { const r = billingOn() ? rowOf(uid) : null; return r && r.status === 'active' && r.period_end > now() ? r.period_end : undefined; });
  on('accountRemoval.schedule', (uid) => setRenewal(uid, false)); // throws when Stripe refuses: nothing is marked then
  on('accountRemoval.keep', async (uid) => { if (billingOn() && rowOf(uid)?.subscription_id) await setRenewal(uid, true); });
  // the subscription is re-read from Stripe: one that still runs keeps the account (staying = it renews again, until = its period end)
  on('accountRemoval.due', async (uid) => {
    const r = billingOn() ? await syncBilling(uid) : null;
    return r && RUNNING.includes(r.status) ? { staying: !r.cancel_at_period_end, until: r.period_end } : undefined;
  });
  // the subscription, then the customer (their copy of the email and the saved card): no payment data is left behind
  on('accountRemoval.purge', async (uid, { say = () => {} } = {}) => {
    const n = await step('Stripe subscription not cancelled', () => cancelFor(uid));
    if (n) say(`${n} Stripe subscription(s) cancelled`);
    if (await step('Stripe customer not removed', () => forgetCustomer(uid))) say('Stripe customer removed');
  });
  // {price} and {days} of the site's terms page (pages/legal.js), also while billing is off: the text names them either way
  on('legalValues', () => ({ price: config.stripePriceLabel, days: config.stripeTrialDays }));
  ctx.cli('trials', () => {
    console.log(`cap ${config.stripeTrialCap || 'none'}, open trials ${openTrials()}${trialsFull() ? ' (FULL)' : ''}`);
    const w = ctx.db.all("SELECT u.email, k.value FROM user_kv k JOIN users u ON u.id = k.user_id WHERE k.key = '_mam_trial_wait' ORDER BY CAST(k.value AS INTEGER)");
    for (const r of w) console.log(`  waiting: ${r.email}  since ${new Date(Number(r.value) * 1000).toISOString().slice(0, 10)}`);
    if (!w.length) console.log('  nobody is waiting');
  }, 'trials   (the free-trial cap, open trials, members waiting for a place)');
}

// billing, billing/checkout|wait|portal and stripe/webhook (no session: the Stripe-Signature is the authentication)
export default async function register(app, ctx) {
  ctx.routes.ungated('stripe/webhook');
  await app.register(billingRoutes);
}
