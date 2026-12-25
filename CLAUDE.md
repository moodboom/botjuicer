# botjuicer

A multi-user AI journal / todo / project workspace with an in-browser Claude Code terminal per user, self-hosted on one Docker
host or run as a hosted service. Plain Node (ESM) server, a no-build SPA, one sandbox container per member.

**If `site/CLAUDE.md` exists (a checkout with the operator's private overlay `site/`), it is imported at the end of this file: its
rules (the operator's own sites, hosts, ship / roll / probe rules, hard rules of that operation) come FIRST wherever they say more
than this file. The overlay's skills (`site/skills/<name>/`, linked into `.claude/skills/`) are listed there.**

## Read first
- **`node-app`** skill — the as-built Node control plane: config/env, file map, data
  model, auth + CSRF, route index and gates, sandbox/chat, dev + test + deploy, known gaps. Read for ANY server-side task.
- **`journal-app`** skill — the SPA (`journal-app/dashboard/`), the task view and its steps, names and folders, project pane
  rules, wikilinks/graph/theming UI.
- **Site extensions** (`MAM_EXT_DIR`, perm `operator`; an operator's own tools, per-host): `docs/design/site-ext.md` + the node-app skill's "Site extensions".
- **`deploy/aws/`** is the Terraform recipe for a hosted install on AWS (every value a variable) and **`sandbox/`**
  the member sandbox image, built by `dev/sandbox-build.sh` (journal-claw skill "Sandbox image").
- **Scheduled jobs** (BUILT 2026-11-22): `docs/design/schedule.md` is the plan + build status; the as-built rules are the node-app skill's "Scheduled jobs" subsection (`server/lib/{cron,schedule}.js`, `sandbox/bin/mam-schedule`).
- **Bridge port** (done): the project/claw ops are `sandbox/bin/mam-ops`, called straight from Node (`server/lib/bridge.js`); the bash bridge is gone: `docs/design/bridge-port.md`.
- **Managed tools** (sandbox image variants, packs, the mail gateway, admin Members pane): `docs/design/tooling.md` is the plan + build
  status; the as-built rules are the node-app skill's "Tools" subsections. Grant with `node server/cli.js grant <email> tool_<name>`.
- **Sandbox host** (BUILT 2026-11-30): member sandboxes + homes can run on a second machine that holds no secrets (gVisor was tried and switched off: `sandbox_runtime`); the app stops it when idle and starts it on demand: `docs/design/sandbox-host.md` (the design, how it is built, a recipe, open points) + `deploy/aws/sandbox_host.tf`.
- **Email as a project option** (BUILT 2026-12-04, IMAP only, drafts only, nothing sends): `docs/design/email.md` + the node-app skill's "Email as a project option" (`sandbox/bin/mam-inbox`, `server/lib/inbox.js`; the password lives only in the member's workspace).
- **The app's address is `/app/`** (`/journal/` redirects); terms and privacy are `/terms/` and `/privacy/`: core ships no legal text, each site supplies its own files (rendered by `server/pages/legal.js` from `MAM_LEGAL_DIR`).
- **Payment** (BUILT 2026-12-13; an optional module, off wherever `MAM_STRIPE_SECRET_KEY` + `MAM_STRIPE_PRICE` are not set; card at sign-up; Stripe): `server/modules/billing-stripe/` + the node-app skill's "Payment (Stripe)".
- **One kind of item, the task**: todo / task / event / project / step are all
  tasks (steps = child tasks in the app, added and finished by sessions with `mam-task`). There is no steps file: the ToDo.md editor, its routes (`projects/todo*` answer 410 for
  one release), the `todo_*` ops and the `projects` table were removed on 2026-12-23.
- **Layers** (`docs/design/layering.md`): core / optional modules (`server/modules/<name>/`, `docs/modules.md`) / deploy recipes (`deploy/`) / an
  install's private overlay `site/` (its values in `site/sites/<site>/`, its own modules in `site/ext/`, its legal text; never public).
  Where a new file goes, first yes decides: (1) it holds or needs a value true of one install only (a host, an address, an account id, a
  domain, a person, a price) → `site/` (code is split: the logic public, the value from env or a site file); (2) it is about one operator's
  business → `site/`; (3) it is how to run the product on some infrastructure → `deploy/`, every value a variable; (4) the product is
  complete for one person on one machine without it and it needs a paid third-party account or a second machine → `server/modules/<name>/`;
  (5) otherwise core. Core runs with `server/modules/` and `site/` deleted (`dev/core-alone.sh`); no public file names a private value
  (`dev/public-check.sh --exported`; a read exception is a line of `dev/public-allow.txt`). Both checks fail `npm run gate`. `LICENSE` (MIT), `NOTICE.md`, `docs/self-host.md`.
- **The SPA is modules** (cut 2026-12-23): `journal-app/dashboard/app.js` is the entry, the code is in `journal-app/dashboard/app/*.js`, served
  to signed-in members under `/app/m/<version>/`; journal-app skill "The SPA's modules", tools `dev/spa-split/`, plan `docs/design/spa-modules.md`.
- **A fresh install's defaults + the one-command local install**: the code's defaults are a stranger's (first account =
  admin, sign-up then closed, tier unlimited, verify link on the page on localhost without mail); a site with members keeps its own in
  `site/sites/<site>/pins.env` (read before `app.env`). `deploy/local/up.sh` installs,
  `dev/turnkey-test.sh` proves it on a Docker host. Rules: node-app skill "A fresh install's defaults", guide `docs/self-host.md`.
- **Docker upkeep**: `deploy/prune.sh` runs after every successful roll.
- **Second seat** (BUILT 2026-11-27): two top-level sessions on one project, each in its own clone, coordinating through git: `docs/design/second-seat.md` (plan, paths, claim format, what is NOT a product constraint).
- **Sign-in** (wizard = the new-account path only, login page for returning members, Google / Apple / authenticator two-step): `docs/design/sign-in.md` + the node-app skill's auth section.
- **`journal-chat`** (todo chat) and **`journal-claw`** (in-browser terminals) — subsystem skills; each opens with a
  "Status in the product" section saying what is built and what is still open.

## Hard rules
- **Claude access model:** every member's terminals run on their OWN Claude account, always: UNMODIFIED Claude Code in the member's
  sandbox under the member's own Claude subscription or key. The todo chat runs on that same login with `MAM_CHAT_AUTH=member`, and without
  it on the operator's own Anthropic API key (`ANTHROPIC_API_KEY`, the local bridge), never on a Claude.ai login of the operator. The server never pays for, resells,
  intermediates, collects, relays or stores a user's Claude credentials: one guided login inside their own sandbox serves both chat and
  terminals (`docs/design/chat-member-login.md`). Nothing is branded "Claude Code". Whoever operates an install is responsible for using
  Claude within Anthropic's terms.
- **Tenancy:** one Node service, per-user scoping (not multisite). Every route goes through `ownedPost`/the session user;
  nothing global.
- **The SPA only calls `/api/bp/v1` (`BOOT.restRoot`); `/internal/` is loopback-only** (nginx 404s it). Git: a member's repos
  live in their own sandbox; GitHub is an OPTIONAL connected provider (`server/lib/github.js`); no hosted GitLab in the
  customer path.
- **No build step; plain ESM JavaScript server + own code; vendored d3 is the one frontend dep.** The SPA is ES modules the browser loads as they are
  (`journal-app/dashboard/app.js` + `app/*.js`; their import lines, `export` keywords and setters are written by `node dev/spa-split/fix.mjs`, never by
  hand; rules in the journal-app skill "The SPA's modules"). Before commit:
  node 24 (a member sandbox has it on PATH), `npm run lint && npm test` (or `npm run gate` = those + the public-tree and core-alone checks + `bash -n` the bridges and dev
  scripts + the four `dev/node-*.sh` curl suites + `node --check` on the SPA + `dev/spa-split/check.mjs`).
- **Plain http is for localhost only**: the server refuses to start on an http base address, the pages show a card instead (node-app skill, `MAM_ALLOW_HTTP`).
- Deploy is env-driven: `MAM_*` variables (documented in `dev/app.env.example`, as a table in `docs/configuration.md`); `npm start` for development, `deploy/compose` for a live
  single-host stack, `dev/compose.yml` for a staging stack; a feature may have a per-deploy backend chosen by env. Never test against a live site's data.
- Images are built by `deploy/build.sh` and put live ONLY by `deploy/roll.sh` (node-app skill "Deploy"). The two scripts and
  `dev/sandbox-build.sh` hold NO host, directory, port or registry: by hand they need `--site <name>` (or `MAM_SITE_FILE`), the values are in
  `site/sites/<name>/site.env`; `dev/ship.sh` is a stub that starts the overlay's ship chain (`site/ops/ship.sh`) when there is one. Changes under
  `sandbox/` reach running sandboxes through the product store with an app roll - a sandbox is restarted only via `cli.js sandbox restart`.
- Secrets live in the environment (an env file outside the repo), never here.

@site/CLAUDE.md
