// routes.js (billing-stripe): Stripe subscription billing (billing.js), inside the api gate unless noted.
//   GET  billing           -> { on, exempt, status, ok, trial_end, period_end, cancel_at_period_end, managed } ({on:false} when billing is off); ?refresh=1 re-reads Stripe first
//   POST billing/checkout  -> { url } (Stripe Checkout); 409 bp_billing_active when already subscribed;
//                            body {now:true} while the trial cap is full = no free period; without it 409 bp_trials_full
//   POST billing/wait      -> the GET billing answer; stores that the member waits for a free trial place (only while the cap is full for them)
//   POST billing/portal    -> { url } (Billing Portal, or https://app.link.com when Stripe refuses)
//   POST stripe/webhook    OPEN (routes/core.js OPEN): no session, no CSRF; the Stripe-Signature over the RAW body is the authentication
// The three member routes are set-up routes (lib/ready.js SETUP): the billing gate must let them through. All are scoped to the session user.
import { ApiError } from '../../lib/posts.js';
import { billingOn, billingState, checkout, handleWebhook, portal, syncBilling, waitForPlace } from './billing.js';

const off = () => new ApiError(404, 'bp_billing_off', 'Billing is not on.');

export async function billingRoutes(app) {
  app.get('/billing', async (req) => {
    if (!billingOn()) return { on: false };
    if (req.query?.refresh) { try { await syncBilling(req.user.id); } catch { /* Stripe unreachable: answer from what we have */ } }
    return billingState(req.user);
  });
  app.post('/billing/checkout', async (req) => {
    if (!billingOn()) throw off();
    return checkout(req.user, req);
  });
  app.post('/billing/wait', async (req) => {
    if (!billingOn()) throw off();
    return waitForPlace(req.user);
  });
  app.post('/billing/portal', async (req) => {
    if (!billingOn()) throw off();
    return portal(req.user);
  });
  // its own plugin: the JSON parser here keeps the raw bytes (the signature is over them), without touching the routes above
  await app.register(async (w) => {
    w.removeContentTypeParser('application/json'); // the scope's tolerant JSON parser (routes/api.js): replaced in THIS plugin only
    w.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => done(null, body));
    w.post('/stripe/webhook', { bodyLimit: 512 * 1024 }, async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const r = await handleWebhook(raw, req.headers['stripe-signature']);
      return reply.code(r.status).send(r.body);
    });
  });
}
