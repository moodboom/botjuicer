-- Stripe subscription billing (lib/billing.js). No row = no subscription yet. `status` is Stripe's subscription status
-- ('' = none). managed = the checkout was made through Stripe Managed Payments; force_managed = a plain checkout turned out to have a
-- billing country outside MAM_STRIPE_HOME_COUNTRIES, so the next one must be managed; had_trial = the free first month was used once.
CREATE TABLE billing (
  user_id              INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  customer_id          TEXT NOT NULL DEFAULT '',
  subscription_id      TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL DEFAULT '',
  managed              INTEGER NOT NULL DEFAULT 0,
  country              TEXT NOT NULL DEFAULT '',
  trial_end            INTEGER NOT NULL DEFAULT 0,
  period_end           INTEGER NOT NULL DEFAULT 0,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  had_trial            INTEGER NOT NULL DEFAULT 0,
  force_managed        INTEGER NOT NULL DEFAULT 0,
  updated_at           INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX billing_customer ON billing (customer_id);
-- webhook event ids already handled (a repeat is answered 200 and ignored); rows older than 30 days are pruned
CREATE TABLE stripe_events (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  received_at  INTEGER NOT NULL
);
