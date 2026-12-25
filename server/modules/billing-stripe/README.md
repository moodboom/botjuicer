# billing-stripe

Subscription billing through Stripe: one plan, a free first period, the card taken at sign-up.

The module does nothing until `MAM_STRIPE_SECRET_KEY` and `MAM_STRIPE_PRICE` are set: no route answers, the gate never blocks.
Once they are set the module is `required`: the server does not start without it.

| File | What it holds |
|---|---|
| `index.js` | the hooks the core asks (`boot`, `notReady`, `setupPaths`, `signupHolds`, `signupGate`, `accountRemoval.*`), the cli command `trials`, the routes |
| `billing.js` | the Stripe calls (plain `fetch`), the `billing` and `stripe_events` tables, the webhook |
| `routes.js` | `billing`, `billing/checkout`, `billing/wait`, `billing/portal`, `stripe/webhook` under `/api/bp/v1` |
| `config.js` | the `MAM_STRIPE_*` settings (listed in `dev/app.env.example`) |
| `dashboard/billing.js`, `billing.css` | the page part (`docs/modules.md` "A module's page part"): the wizard's card page, "Your subscription has ended.", the return from checkout (`?billing=done\|cancel`), Settings > Subscription. Announced (`ctx.assets`, audience `member`) only while the two settings above are set, so the page of a site without billing holds none of it |

The tables stay in `server/db/migrations/023_billing.sql` (an applied migration is never moved). Tests: `test/modules/billing-stripe/`.
