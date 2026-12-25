// config.js (billing-stripe): the module's own settings, the MAM_STRIPE_* names of dev/app.env.example. The core config
// (server/lib/config.js) knows none of them. All are read per call (tests flip them). No secret key + price = billing OFF.
// `config` here is the core config plus these: `config.baseUrl` and the like answer as in core.
import { config as core } from '../../lib/config.js';

const stripe = {
  get stripeKey() { return String(process.env.MAM_STRIPE_SECRET_KEY || '').trim(); },
  get stripeWebhookSecret() { return String(process.env.MAM_STRIPE_WEBHOOK_SECRET || '').trim(); },
  get stripePrice() { return String(process.env.MAM_STRIPE_PRICE || '').trim(); },
  get stripeTrialDays() { const n = Number.parseInt(process.env.MAM_STRIPE_TRIAL_DAYS ?? '', 10); return Number.isInteger(n) && n >= 0 ? n : 14; }, // 2026-12-18: 14 days, was 30
  get stripeTrialCap() { const n = Number.parseInt(process.env.MAM_STRIPE_TRIAL_CAP ?? '', 10); return Number.isInteger(n) && n >= 0 ? n : 0; }, // most free trials open at once (2026-12-18), 0 = no cap
  get stripeManaged() { const m = String(process.env.MAM_STRIPE_MANAGED || '').trim().toLowerCase(); return m === 'all' || m === 'off' || m === 'home' ? m : 'nonhome'; },
  get stripeHomeCountries() { return String(process.env.MAM_STRIPE_HOME_COUNTRIES || 'US').toUpperCase().split(',').map((s) => s.trim()).filter(Boolean); },
  // the customer portal configuration for a member who is still in the free period (one that cancels AT ONCE): a cancel inside the free days
  // must not leave the rest of them open with no charge to come. Unset = the account's default portal for everybody.
  get stripePortalTrial() { const v = String(process.env.MAM_STRIPE_PORTAL_TRIAL || '').trim(); return /^bpc_[A-Za-z0-9]+$/.test(v) ? v : ''; },
  get stripePriceLabel() { return String(process.env.MAM_STRIPE_PRICE_LABEL || '').trim() || '$20'; },
  get stripeApi() { return String(process.env.MAM_STRIPE_API || 'https://api.stripe.com').trim().replace(/\/+$/, ''); },
};

export const config = Object.freeze(Object.create(core, Object.getOwnPropertyDescriptors(stripe)));
