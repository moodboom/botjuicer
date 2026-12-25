// billing.js: Stripe subscription billing (README.md of this module). One plan, a free first month, the card taken at sign-up. Everything is
// OFF unless MAM_STRIPE_SECRET_KEY and MAM_STRIPE_PRICE are set (config read per call, so a test can flip it): then no route answers, the
// gate never blocks. Stripe is called with plain fetch (form-encoded, Bearer key); the key and the webhook secret are never logged, never in
// argv, never in a route answer or an error message. The row of a member (table billing) is only ever written from what Stripe says NOW:
// a webhook event only tells us WHICH member to re-read, the subscription is fetched fresh (event order is not trusted).
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { all, delUserKv, get, getUserKv, run, setUserKv } from '../../lib/db.js';
import { ApiError } from '../../lib/posts.js';
import { hasPerm, isAdmin } from '../../lib/perms.js';
import { hooks } from '../../lib/modules.js';

const STRIPE_VERSION = '2026-11-18.endive';
const PASSING = ['trialing', 'active', 'past_due']; // past_due: Stripe retries the card for some days, then cancels
const FALLBACK_PORTAL = 'https://app.link.com'; // where a Managed Payments subscription is managed when the portal call is refused
const journalUrl = () => `${config.baseUrl}/app/`; // where the SPA lives (spa.js journalUrl; not imported: spa.js imports this file for BOOT)
const now = () => Math.floor(Date.now() / 1000);

export const billingOn = () => !!(config.stripeKey && config.stripePrice);
export const billingExempt = (user) => !!user && (isAdmin(user) || !!hooks.first('billingExempt', user) || hasPerm(user.id, 'billing_exempt'));
export const rowOf = (uid) => get('SELECT * FROM billing WHERE user_id = :u', { u: Number(uid) || 0 });
// Has this member ever had a subscription (a card added, the free month used)? A sign-up the wizard's Cancel may remove has not
// (ready.js freshSignup): from the card on, the way out is Settings, Delete account (2026-12-16).
export const everSubscribed = (uid) => { const r = rowOf(uid); return !!(r && (r.had_trial || r.subscription_id)); };
export const billingMissing = (user) => {
  if (!billingOn() || billingExempt(user)) return false;
  const r = rowOf(user.id);
  if (!PASSING.includes(r?.status || '')) return true;
  recheck(r);
  return false;
};

// A passing row whose own end is long past: Stripe's event about the end never arrived (the endpoint
// was down longer than Stripe retries, the secret was rotated). The stored status is then re-read from Stripe. The gate is synchronous
// (hooks.first('notReady') in lib/ready.js, called from the api gate, the terminal check, the chat socket, the mail gateway, the
// scheduler and the sweep), so the re-read runs in the BACKGROUND and counts from the member's NEXT request: no request ever waits
// for Stripe. At most one attempt per member per 10 minutes, whatever its outcome (kept in memory: a restart only allows one more).
// A Stripe that does not answer changes nothing: the stored status stays, the paying member stays in, one line is logged.
const STALE_AFTER = 3600, RECHECK_EVERY = 600, RECHECK_WAIT_MS = 10000;
const rechecked = new Map(); // uid -> unix seconds of the last attempt
const rechecking = new Set(); // the re-reads still running (tests wait for them: _rechecks)
const endOf = (r) => (r.status === 'trialing' ? r.trial_end || r.period_end : r.period_end) || 0;
function recheck(r) {
  const end = endOf(r), t = now(), uid = r.user_id;
  if (!end || end > t - STALE_AFTER || !r.customer_id) return;
  if (t - (rechecked.get(uid) || 0) < RECHECK_EVERY) return;
  if (rechecked.size > 5000) for (const [k, at] of rechecked) if (t - at >= RECHECK_EVERY) rechecked.delete(k);
  rechecked.set(uid, t);
  const p = syncBilling(uid, RECHECK_WAIT_MS).then((n) => { if (!PASSING.includes(n?.status || '')) console.warn(`billing: user ${uid} was stored as ${r.status} past its end; Stripe says ${n?.status || 'no subscription'}`); },
    (e) => { console.warn(`billing: re-read of user ${uid} failed (${e instanceof StripeError ? e.message : 'error'}), the stored status ${r.status} is kept`); })
    .finally(() => rechecking.delete(p));
  rechecking.add(p);
}
export const _rechecks = () => Promise.all([...rechecking]); // tests: the background re-reads have landed
export const _forgetRechecks = () => { rechecked.clear(); }; // tests

// The cap on open free trials (2026-12-18, config.stripeTrialCap, 0 = none): an open trial is a billing row whose stored status is
// `trialing`. The cap is checked when a Checkout Session is created; no lock, so a small overshoot under a race is accepted.
const WAIT_KEY = '_mam_trial_wait'; // user_kv: unix seconds the member asked to wait for a free place
export const openTrials = () => Number(get("SELECT COUNT(*) AS n FROM billing WHERE status = 'trialing'")?.n) || 0;
export const trialsFull = () => config.stripeTrialCap > 0 && openTrials() >= config.stripeTrialCap;
export const trialWaitAt = (uid) => Number(getUserKv(uid, WAIT_KEY, 0)) || 0;
// Would this member get the free period but for the cap, and is the cap reached?
const capped = (uid) => billingOn() && !rowOf(uid)?.had_trial && config.stripeTrialDays > 0 && trialsFull();

// What BOOT.billing carries: `trial` = the first month is still on offer, `exempt` = Settings shows no subscription block,
// `full` = all free places are taken (this member would get the free period), `waiting` = this member asked to wait for a place.
// `away` = this visitor's country cannot be sold to (mode home); `cardAway` = the card they last used had a foreign billing address; `home` = the countries we sell to.
export function billingBoot(user, req) {
  const on = billingOn();
  return { away: on && away(req), cardAway: on && cardAway(user.id), home: config.stripeHomeCountries, full: capped(user.id), waiting: on && !!trialWaitAt(user.id), on, price: config.stripePriceLabel, trialDays: config.stripeTrialDays, trial: on && !rowOf(user.id)?.had_trial, exempt: on && billingExempt(user), need: on && billingMissing(user), card: on && !!rowOf(user.id)?.subscription_id }; // card: a card is on file (a subscription exists) // need: the card page is still ahead of this member
}

/* ---- Stripe over fetch ---- */
export class StripeError extends Error {
  constructor(status, code) { super(`stripe ${status}${code ? ' ' + code : ''}`); this.status = status; this.stripeCode = code || ''; }
}
export const _deps = { fetch: (...a) => globalThis.fetch(...a) };

// params: a flat object whose keys are already Stripe form names ('line_items[0][price]'); null / undefined values are left out.
async function stripe(method, path, params = {}, { idem, wait } = {}) {
  const key = config.stripeKey;
  if (!key) throw new StripeError(0, 'off');
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) q.append(k, String(v));
  const inUrl = method === 'GET' || method === 'DELETE';
  const headers = { authorization: `Bearer ${key}`, 'stripe-version': STRIPE_VERSION };
  if (!inUrl) headers['content-type'] = 'application/x-www-form-urlencoded';
  if (idem) headers['idempotency-key'] = idem;
  let res;
  try {
    res = await _deps.fetch(`${config.stripeApi}${path}${inUrl && q.size ? '?' + q : ''}`, { method, headers, body: inUrl ? undefined : q.toString(), signal: AbortSignal.timeout(wait || 15000) });
  } catch { throw new StripeError(0, 'unreachable'); }
  let j = null;
  try { j = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new StripeError(res.status, j?.error?.code || j?.error?.type || '');
  return j || {};
}
const unavailable = () => new ApiError(502, 'bp_billing_unavailable', 'The payment service did not answer. Try again in a moment.');
const stripeOr502 = async (fn) => { try { return await fn(); } catch (e) { if (e instanceof StripeError) throw unavailable(); throw e; } };

/* ---- the member's row ---- */
function saveRow(uid, patch) {
  const cur = rowOf(uid) || {};
  const next = { customer_id: '', subscription_id: '', status: '', managed: 0, country: '', trial_end: 0, period_end: 0, cancel_at_period_end: 0, had_trial: 0, force_managed: 0, ...cur, ...patch, user_id: Number(uid), updated_at: now() };
  const cols = ['user_id', 'customer_id', 'subscription_id', 'status', 'managed', 'country', 'trial_end', 'period_end', 'cancel_at_period_end', 'had_trial', 'force_managed', 'updated_at'];
  run(`INSERT INTO billing (${cols.join(', ')}) VALUES (${cols.map((c) => ':' + c).join(', ')})
       ON CONFLICT (user_id) DO UPDATE SET ${cols.slice(1).map((c) => `${c} = excluded.${c}`).join(', ')}`, Object.fromEntries(cols.map((c) => [c, typeof next[c] === 'boolean' ? +next[c] : next[c]])));
  return rowOf(uid);
}

// The subscription that counts: a live one first (trialing, active, past_due), else any not yet over, else the newest.
const RANK = { trialing: 0, active: 0, past_due: 1, unpaid: 2, paused: 2, incomplete: 3, canceled: 5, incomplete_expired: 6 };
// Paused in the customer portal: Stripe keeps `status` (trialing / active) and only sets `pause_collection`, so nothing is charged. That is
// unpaid to us: the status we store is 'paused' (not passing), and Subscribe resumes the same subscription (checkout).
const statusOf = (s) => (s.pause_collection ? 'paused' : s.status);
const pick = (subs) => [...subs].sort((a, b) => (RANK[statusOf(a)] ?? 4) - (RANK[statusOf(b)] ?? 4) || (b.created || 0) - (a.created || 0))[0] || null;
const periodEnd = (s) => s.current_period_end || s.items?.data?.[0]?.current_period_end || 0;

// Re-read the member's subscription from Stripe and rewrite the row. -> the row (null: the member has no Stripe customer yet).
export async function syncBilling(uid, wait) { // wait: ms before the call to Stripe is given up (the gate's own re-read)
  const row = rowOf(uid);
  if (!row?.customer_id) return null;
  const r = await stripe('GET', '/v1/subscriptions', { customer: row.customer_id, status: 'all', limit: 10 }, { wait });
  const s = pick(Array.isArray(r.data) ? r.data : []);
  if (!s) return saveRow(uid, { subscription_id: '', status: '', trial_end: 0, period_end: 0, cancel_at_period_end: 0 });
  delUserKv(uid, WAIT_KEY); // they have a subscription now: no longer waiting
  return saveRow(uid, {
    subscription_id: s.id, status: statusOf(s), trial_end: s.trial_end || 0, period_end: periodEnd(s), cancel_at_period_end: s.cancel_at_period_end || s.cancel_at ? 1 : 0, // the customer portal cancels with `cancel_at` (seen 2026-12-16), not the flag
    // a plain checkout cancelled for its billing country (afterCheckout) did not use the free month
    had_trial: row.had_trial || s.metadata?.mam_paid_now === '1' || // paid today because the free places were full: the free period counts as used
       ((s.trial_end || s.status === 'trialing') && !((row.force_managed || foreignCard(row)) && s.status === 'canceled')) ? 1 : 0,
  });
}

// Account deletion: end every live subscription of the member at Stripe first (no refund logic: nothing is invoiced on cancel). Throws when
// Stripe refuses, so the caller can leave the account untouched. Off or no customer = nothing to do.
export async function cancelFor(uid) {
  const row = rowOf(uid);
  if (!billingOn() || !row?.customer_id) return 0;
  const r = await stripe('GET', '/v1/subscriptions', { customer: row.customer_id, status: 'all', limit: 100 });
  let n = 0;
  for (const s of r.data || []) {
    if (s.status === 'canceled' || s.status === 'incomplete_expired') continue;
    try { await stripe('DELETE', `/v1/subscriptions/${encodeURIComponent(s.id)}`, { invoice_now: 'false', prorate: 'false' }); n++; }
    catch (e) { if (!(e instanceof StripeError && e.status === 404)) throw e; }
  }
  return n;
}

// Stop (on = false) or resume the renewal of the member's subscription; the paid period itself is untouched. Used by the scheduled
// account removal (lib/removeAccount.js). Throws when Stripe refuses. -> the fresh row.
export async function setRenewal(uid, on) {
  const row = rowOf(uid);
  if (!row?.subscription_id) throw new ApiError(404, 'bp_billing_none', 'There is no subscription.');
  await stripe('POST', `/v1/subscriptions/${encodeURIComponent(row.subscription_id)}`, { cancel_at_period_end: on ? 'false' : 'true' });
  return syncBilling(uid);
}

// A cancelled sign-up (routes/account.js): after cancelFor, remove the CUSTOMER at Stripe too, which removes the email and the saved card
// they hold for us (2026-12-16: no payment data is left behind). Throws when Stripe refuses, so the account stays. -> true = removed.
export async function forgetCustomer(uid) {
  const row = rowOf(uid);
  if (!billingOn() || !row?.customer_id) return false;
  try { await stripe('DELETE', `/v1/customers/${encodeURIComponent(row.customer_id)}`); }
  catch (e) { if (!(e instanceof StripeError && e.status === 404)) throw e; }
  return true;
}

/* ---- checkout and portal ---- */
const countryOf = (req) => String(req.headers?.['cf-ipcountry'] || '').trim().toUpperCase();
// Through Managed Payments (Stripe is the seller)? A home country = plain Stripe; no header or another country = managed.
export function wantManaged(row, country) {
  const m = config.stripeManaged;
  if (m === 'home') return false; // home-countries-only: never managed, a foreign visitor is refused before checkout
  if (m === 'all') return true;
  if (m === 'off') return false;
  return !!row?.force_managed || !country || !config.stripeHomeCountries.includes(country);
}

// Mode `home` only: the visitor's country header is present and not a home country (no header = dev / tests / direct access = not away).
export function away(req) {
  const c = countryOf(req || {});
  return config.stripeManaged === 'home' && !!c && !config.stripeHomeCountries.includes(c);
}
// The public sign-up page's notice: billing on, mode home, a visitor from elsewhere, and no module that says this request signs up
// from anywhere (the hook `signupExempt`, module to module like `billingExempt`).
export const signupAway = (req) => billingOn() && away(req) && !hooks.first('signupExempt', req);
// Mode `home` only: the member's last card had a foreign billing address and they hold no passing subscription; a later home-country checkout clears it.
const foreignCard = (r) => config.stripeManaged === 'home' && !!r?.country && !config.stripeHomeCountries.includes(r.country);
export function cardAway(uid) {
  const r = rowOf(uid);
  return foreignCard(r) && !PASSING.includes(r.status || '');
}

export async function checkout(user, req) {
  const uid = user.id;
  let row = rowOf(uid);
  if (PASSING.includes(row?.status || '')) throw new ApiError(409, 'bp_billing_active', 'You already have a subscription.');
  const payNow = capped(uid) && !billingExempt(user);
  if (payNow && req?.body?.now !== true) throw new ApiError(409, 'bp_trials_full', 'All free trial places are taken right now.');
  return stripeOr502(async () => {
    if (row?.status === 'paused' && row.subscription_id) { // paused in the portal: take the pause off, no second subscription
      await stripe('POST', `/v1/subscriptions/${encodeURIComponent(row.subscription_id)}`, { pause_collection: '' });
      await syncBilling(uid);
      return { url: `${journalUrl()}?billing=done` };
    }
    if (!row?.customer_id) {
      const c = await stripe('POST', '/v1/customers', { email: user.email, 'metadata[uid]': uid }, { idem: `mam-customer-${uid}` });
      row = saveRow(uid, { customer_id: c.id });
    }
    const managed = wantManaged(row, countryOf(req));
    const p = {
      mode: 'subscription', customer: row.customer_id, 'line_items[0][price]': config.stripePrice, 'line_items[0][quantity]': 1,
      client_reference_id: uid, 'subscription_data[metadata][uid]': uid,
      success_url: `${journalUrl()}?billing=done`, cancel_url: `${journalUrl()}?billing=cancel`,
    };
    if (row.had_trial) p['metadata[mam_had_trial]'] = '1'; // the free period was used BEFORE this checkout: afterCheckout never gives it back
    if (payNow) p['subscription_data[metadata][mam_paid_now]'] = '1'; // no free period: sync marks it used (had_trial) like a normal first checkout
    else if (!row.had_trial && config.stripeTrialDays > 0) p['subscription_data[trial_period_days]'] = config.stripeTrialDays;
    if (managed) p['managed_payments[enabled]'] = 'true'; else p.billing_address_collection = 'required';
    const s = await stripe('POST', '/v1/checkout/sessions', p, { idem: `mam-checkout-${uid}-${randomUUID()}` });
    saveRow(uid, { managed: managed ? 1 : 0 });
    return { url: s.url };
  });
}

export async function portal(user) {
  const row = rowOf(user.id);
  if (!row?.customer_id) throw new ApiError(404, 'bp_billing_none', 'There is no subscription to manage.');
  try {
    const p = { customer: row.customer_id, return_url: journalUrl() };
    if (row.status === 'trialing' && config.stripePortalTrial) p.configuration = config.stripePortalTrial; // in the free period a cancel ends the plan at once (config.js)
    const s = await stripe('POST', '/v1/billing_portal/sessions', p);
    if (s.url) return { url: s.url };
  } catch (e) { if (!(e instanceof StripeError)) throw e; }
  return { url: FALLBACK_PORTAL };
}

// POST billing/wait: the member asks to wait for a free place (only while the cap holds for them). Idempotent. No mail, ever.
export function waitForPlace(user) {
  if (capped(user.id) && !trialWaitAt(user.id)) setUserKv(user.id, WAIT_KEY, now());
  return billingState(user);
}

export function billingState(user) {
  if (!billingOn()) return { on: false };
  const r = rowOf(user.id), exempt = billingExempt(user);
  return {
    on: true, exempt, status: r?.status || '', ok: exempt || PASSING.includes(r?.status || ''), trial_end: r?.trial_end || 0,
    period_end: r?.period_end || 0, cancel_at_period_end: !!r?.cancel_at_period_end, managed: !!r?.managed, cardAway: cardAway(user.id),
  };
}

/* ---- webhook ---- */
// Stripe-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body" with the endpoint secret>[,v1=...]; 5 minutes of tolerance.
export function verifySignature(raw, header, secret, at = now()) {
  if (!secret || typeof header !== 'string') return false;
  const parts = header.split(',').map((x) => x.trim().split('='));
  const t = Number(parts.find((p) => p[0] === 't')?.[1]);
  if (!Number.isInteger(t) || Math.abs(at - t) > 300) return false;
  const want = createHmac('sha256', secret).update(`${t}.`).update(raw).digest();
  return parts.some(([k, v]) => {
    if (k !== 'v1' || !/^[0-9a-f]{64}$/i.test(v || '')) return false;
    return timingSafeEqual(want, Buffer.from(v, 'hex'));
  });
}

const EVENTS = new Set(['checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted']);
const userExists = (id) => !!get('SELECT 1 AS x FROM users WHERE id = :id', { id });
function uidFor(obj) {
  const byCustomer = obj.customer ? get('SELECT user_id FROM billing WHERE customer_id = :c', { c: String(obj.customer) }) : null;
  if (byCustomer) return byCustomer.user_id;
  const m = Number(obj.client_reference_id || obj.metadata?.uid);
  return Number.isInteger(m) && m > 0 && userExists(m) ? m : 0;
}

// -> { status, body } for the route. A bad signature is 400; an unknown customer or type is 200 and ignored; a Stripe failure while
// re-reading is 500 (Stripe retries, and the event id is only recorded once handled).
export async function handleWebhook(raw, header) {
  const secret = config.stripeWebhookSecret;
  if (!secret) return { status: 503, body: { ok: false } };
  if (!verifySignature(raw, header, secret)) return { status: 400, body: { ok: false } };
  let ev;
  try { ev = JSON.parse(raw.toString('utf8')); } catch { return { status: 400, body: { ok: false } }; }
  if (!ev || typeof ev.id !== 'string' || !ev.id) return { status: 400, body: { ok: false } };
  if (get('SELECT 1 AS x FROM stripe_events WHERE id = :id', { id: ev.id })) return { status: 200, body: { ok: true, duplicate: true } };
  if (billingOn() && EVENTS.has(ev.type) && ev.data?.object) {
    const obj = ev.data.object, uid = uidFor(obj);
    if (uid) {
      try {
        if (obj.customer && !rowOf(uid)?.customer_id) saveRow(uid, { customer_id: String(obj.customer) });
        if (ev.type === 'checkout.session.completed') await afterCheckout(uid, obj);
        await syncBilling(uid);
      } catch (e) { if (e instanceof StripeError) return { status: 500, body: { ok: false } }; throw e; }
    }
  }
  run('INSERT OR IGNORE INTO stripe_events (id, type, received_at) VALUES (:id, :t, :n)', { id: ev.id, t: String(ev.type || '').slice(0, 80), n: now() });
  run('DELETE FROM stripe_events WHERE received_at < :old', { old: now() - 30 * 86400 });
  return { status: 200, body: { ok: true } };
}

// A PLAIN session whose billing country is not a home country (the visitor's header said home, the card says otherwise): we would be
// the seller with no tax set up for that country. Cancel at once (still in its trial, nothing charged), mark the member force_managed and
// give the free month back (unless it was used before this checkout): their next checkout is managed.
async function afterCheckout(uid, evObj) {
  const row = rowOf(uid);
  if (!row || row.managed || !['nonhome', 'home'].includes(config.stripeManaged)) return;
  const s = evObj.id ? await stripe('GET', `/v1/checkout/sessions/${encodeURIComponent(evObj.id)}`) : evObj;
  const country = String(s.customer_details?.address?.country || '').toUpperCase();
  const sub = typeof s.subscription === 'string' ? s.subscription : s.subscription?.id;
  const home = (c) => config.stripeHomeCountries.includes(c);
  let bad = country && !home(country) ? country : '';
  // Mode home: the visitor's IP only informs, the CARD decides: its billing country above, the country that ISSUED it here. Unreadable = unknown = kept (fail open).
  if (!bad && config.stripeManaged === 'home' && sub) {
    let issued = '';
    try { const r = await stripe('GET', `/v1/subscriptions/${encodeURIComponent(sub)}`, { 'expand[]': 'default_payment_method' }); issued = String(r.default_payment_method?.card?.country || '').toUpperCase(); } catch { /* unknown */ }
    if (!issued) console.warn(`billing: card issuing country unknown for user ${uid}, kept`);
    else if (!home(issued)) bad = issued;
  }
  if (bad || country) saveRow(uid, { country: bad || country });
  if (!bad) return;
  if (sub) { try { await stripe('DELETE', `/v1/subscriptions/${encodeURIComponent(sub)}`, { invoice_now: 'false', prorate: 'false' }); } catch (e) { if (!(e instanceof StripeError && e.status === 404)) throw e; } }
  // The free month is given back only when THIS checkout was the one that carried it. A member who had used it before (the session's
  // own metadata, written by checkout() and read back from Stripe, not the row: an earlier event of this same checkout may already
  // have set had_trial) keeps had_trial = 1, or a foreign card would buy a second free period.
  const before = s.metadata?.mam_had_trial === '1' ? {} : { had_trial: 0 };
  saveRow(uid, config.stripeManaged === 'home' ? before : { force_managed: 1, ...before }); // home: no managed checkout exists, the member just sees cardAway
}

export const _all = () => all('SELECT * FROM billing'); // tests
