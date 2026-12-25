# Modules

The core is the product one person runs on one machine. Everything only a hosted or larger install wants is a **module**: a
directory the core loads when it is there and asks through **named hooks**. The core never imports a module by name, and it runs
with no module at all (`MAM_MODULES=none`, covered by `test/routes/modules-none.test.js`).

`server/lib/modules.js` is the only core file that knows where modules live. `server/lib/ext.js` re-exports from it (the site
extension of `docs/design/site-ext.md` is one kind of module).

## Which modules load

In this order:

1. **In-tree modules**: every directory of `server/modules/` that holds an `index.js`, sorted by name.
   `MAM_MODULES` chooses: unset, empty or `all` = every one (the default), `none` = none, or a comma list of directory names.
2. **`MAM_MODULE_DIRS`**: a colon-separated list of directories outside the tree, each with an `index.js`. The module's name is
   the directory's name.
3. **`MAM_EXT_DIR`**: the site extension as before: `server.js` with `register(app, ctx)` only, the ctx it always had
   (`gate, config, log, getSiteKv, setSiteKv, exec, dir`), an optional named export `projectContext(uid, path)`, and
   `dashboard/ext.js|ext.css` served to operators at `/ext/<file>` and listed in `BOOT.ext`.

**A module outside the tree in the compose stack.** A module of `MAM_MODULE_DIRS` may import core files by relative path when it
sits at `<checkout>/site/ext/<name>/` (three levels below the root, next to `server/`). The compose stacks (`deploy/compose`,
`dev/compose.yml`) keep that place in the container: `MAM_SITE_EXT_HOST` is the host directory that holds the site's private modules
(a checkout's `site/ext`), mounted read-only at `/app/site/ext` in the app and the mail gateway, and `MAM_MODULE_DIRS` names the ones
to load as container paths (`/app/site/ext/<name>[:...]`). Both are set in the compose `.env`, never in `app.env` (compose passes
`MAM_MODULE_DIRS` on and would override it). `dev/app-deploy.sh` (the script of the AWS recipe) ships the directory and writes both.
The image itself holds no `site/` file.

A module that loads is still **inert until its own env is set** (billing without the Stripe key does nothing). That is why the
default is `all`: a site needs no env change when a feature becomes a module.

In-tree modules are loaded synchronously at the first hook call, so the server, `cli.js`, the mail gateway and a unit test all
get the same hooks without awaiting a loader. They must not use top-level `await`. The directories of 2 and 3 are imported when
an app is built, and by `loadModules()` in `cli.js` and `mailgw.js`.

**When a module fails.** An in-tree module that cannot be imported stops the start (it is part of the build). A module outside
the tree that fails is logged and the app runs without it. A module may export `required` (a boolean, or a function read at that
moment): when it is true, a failing `setup` or `register` stops the start instead (the billing module says so once the Stripe key
is set: the paid site must not run without its gate).

## The shape of a module

```js
// <module>/index.js
export const required = () => false;          // optional

export function setup(ctx) {                  // once per PROCESS: hooks, cli commands, assets
  ctx.hooks.on('boot', (user) => ({ hello: true }));
}

export default async function register(app, ctx) {   // once per built app: routes
  app.get('/hello', async (req) => ({ uid: req.user.id }));              // inside /api/bp/v1: session + CSRF + JSON parser applied
  ctx.routes.open('/api/bp/v1/hello-open', async (o) => { /* ... */ });  // at the root, outside the gate: its own authentication
}
```

Either export may be left out. `register` runs again for every built app (a test process builds many): hooks, cli commands and
assets given inside `register` are taken at the first build only, so put them in `setup`.

`ctx`:

| Key | What |
|---|---|
| `name`, `dir` | the module's name and directory |
| `config`, `log` | the frozen core config; the app's logger (`console` in `setup`) |
| `gate` | a preHandler: the session user holds the perm `operator`, else 403 |
| `getSiteKv`, `setSiteKv`, `db` | `db` = `{ get, all, run, tx, getUserKv, setUserKv, delUserKv, getSiteKv, setSiteKv }` of `lib/db.js` |
| `exec.sshExec` | ssh with the extension key directory (`MAM_EXT_SSH_DIR`) |
| `hooks.on(name, fn, { order })` | answer a hook. `order` defaults to 500; lower runs first; ties run in the order of registration |
| `cli(name, fn, usage)` | a command of `node server/cli.js <name> ...`; `fn({ argv, args, flags, fail })` runs with the database open |
| `assets({ js, css, audience, when })` | the module's **page part**: files of `<dir>/dashboard/`; `audience` = `operator` (default), `admin` or `member`; `when(user)` (optional) = only while it answers true (it is also asked with `null`: could any member get it; that decides whether the part counts for the page's version). Listed in `BOOT.modules` and loaded by the page before it starts: "A module's page part" below |
| `routes.ungated(name)` | in `register`: a route name under `/api/bp/v1` that needs no session (see below) |
| `routes.open(prefix, plugin)` | in `register` only: a Fastify plugin mounted at the root scope with that prefix, outside the api gate and outside the websocket scope |

**Routes of the api scope without a session.** A route a module registers in `register` sits behind the gate like every other.
`ctx.routes.ungated('stripe/webhook')` lets a caller without a session reach that one path (the JSON parser and the error shapes of the
scope still apply): the route must authenticate by itself (a signature, a bearer token). A declared path stays declared for the life
of the process. Core's own list is the literal `OPEN` in `server/routes/core.js` (`app-version`, `claw/authz`): no module's path is in it.

**Migrations.** `<module>/migrations/NNN_*.sql` are applied by the runner of `lib/db.js` after the core ones and recorded as
`<module>:<file>`. Only for a module's NEW tables: the tables of the features that became modules (`billing`, ...) stay
in `server/db/migrations/`, and an applied migration is never rewritten.

## How core asks

```js
import { hooks } from './modules.js';
hooks.first(name, ...args)       // the first answer that is not undefined / null / false; undefined when nobody answers
hooks.all(name, ...args)         // every such answer, in order
hooks.merge(name, base, ...args) // the object answers assigned onto base; a key base already has keeps its place
await hooks.each(name, ...args)  // async, one after the other, each awaited; a rejection stops it and reaches the caller
await hooks.eachSafe(name, ...args) // the same, but a handler that throws is logged and the next one runs
hooks.has(name)                  // does anybody answer
```

With no module each returns its neutral value, so core has no "is billing there" test anywhere. A handler that throws is not
caught, except in `eachSafe`.

## The hooks

| Hook | Asked by | Answer | Answered by |
|---|---|---|---|
| `boot(user, req)` (merge) | `lib/spa.js` `bootPayload` | keys of BOOT. Core's neutral values: `billing: { on: false }`, `amazon: false`. (Core's own `legal: { terms, privacy }` says which of the two pages this site has: a link to one shows only then) | billing-stripe (`billing`), amazon (`amazon`) |
| `notReady(user)` (first) | `lib/ready.js` `notReady`, after two-step and the Claude check | `{ code, message }` of what is missing | billing-stripe (`bp_billing_required`, order 900: last) |
| `setupPaths()` (all) | `lib/ready.js` `setupRoute` | an array of route names under `/api/bp/v1` a member who is not set up may still call | billing-stripe |
| `signupHolds(uid)` (first) | `lib/ready.js` `freshSignup` | true when the account holds something a cancelled sign-up must not remove silently | billing-stripe (a card was added) |
| `claudeOptional(uid)` (first) | `lib/ready.js` `claudeMissing`, `claudeLoginNeeded`; `routes/claw-sandbox.js` `claudeStatus`; `routes/claw.js` `usage` | true: the Claude step is not asked of this member. They are set up without a Claude sign-in and without the plan check (`MAM_CLAUDE_PLANS`); while their workspace has no sign-in the answer of `claw/sandbox/claude` says `optional: true` and carries no plan fields (the page then never brings them to Connect Claude), and `claude/usage` answers `{ available: false, why: 'login' }` without asking the workspace. A sign-in they do have is treated as any member's. Core supplies no Claude to such a member: chat and terminals need a sign-in as everywhere | a site's own module (a site that lets some members use the parts of the app that need no Claude); none in the tree |
| `sessionStart(uid)` (eachSafe) | `lib/clawLive.js` before a terminal's program starts; `chat/remote.js` before a chat turn | nothing; the module prepares the member's workspace for the session (through `lib/exec.js`), for example a file of its own in the session environment (below). Must not throw | a site's own module |
| `billingExempt(user)` (first) | `modules/billing-stripe/billing.js` `billingExempt` (module to module) | true | a site's own module |
| `signupExempt(req)` (first) | `modules/billing-stripe/billing.js` `signupAway` (module to module) | true: this request signs up from anywhere, the `signupGate` notice is not shown | a site's own module |
| `signupGate(req)` (first) | `pages/login.js`, `pages/welcome.js` | `{ away: true, where }`: the sign-up page says the service is available in `where` only | billing-stripe |
| `accountRemoval.paidUntil(uid)` (first) | `lib/removeAccount.js` `paidUntil` | unix seconds: the end of the time already paid for. Nobody answers = removal is immediate | billing-stripe |
| `accountRemoval.schedule(uid)` (each) | `scheduleRemoval` | nothing; stop the renewal. A throw = nothing is marked | billing-stripe |
| `accountRemoval.keep(uid)` (each) | `keepAccount` | nothing; let it renew again | billing-stripe |
| `accountRemoval.due(uid)` (each, the first answer) | `sweepRemovals` | `{ staying, until }` while the subscription still runs: not removed today | billing-stripe |
| `accountRemoval.purge(uid, { say })` (each) | `removeAccount`; `cli.js delete-user` | nothing; remove what the module holds outside the database. `say(text)` reports a step; a throw (with `e.step` naming it) leaves the account untouched | billing-stripe (the subscription, then the customer) |
| `mailBackend(name, env, deps)` (first) | `lib/mailbackend.js` `createBackend` (any `MAM_MAIL_BACKEND` but `smtp` / `none`); `lib/mail.js` `sendMail` (any `MAM_ACCOUNT_MAIL` but `smtp` / `http-relay`) | a backend `{ name, enabled, why?, adminOnly?, send(mail, ctx), probe() }` for that name, else nothing. `adminOnly: true` = the gateway lets only a member with the `admin` permission send through it | a site's private module (none in the tree) |
| `mailHeaders(env, ctx)` (first) | `lib/mailbackend.js`, the smtp backend's `send` | headers for this send | mail-ses |
| `mailBlocked(uid)` (first) | `mailgw.js` | the marker `{ at, feedback, detail }` of a member whose mail is blocked | mail-ses |
| `adminMember(uid)` (merge) | `lib/toolsAdmin.js` `membersView` | fields of the member's row in the admin Members pane. Core's neutral value: `mailBlocked: null` | mail-ses |
| `adminMemberSet(uid, body)` (all) | `routes/admin.js` `memberSet`, after its own validation | nothing; store the module's fields of the body | mail-ses (`mail_blocked`) |
| `chatTool(name, uid, args)` (first) | `chat/tools.js` `amazonCartLink` (the chat tool `amazon_cart_link`) | the text the chat gets. A throw is the tool's error (an `ApiError` becomes the tool's 422). Nobody answers = the tool says it is not enabled | amazon (`amazon_cart_link`, while the tool is on for the member) |
| `legalValues()` (merge) | `pages/legal.js` `values` | `{ price, days }` for the `{price}` and `{days}` of a site's terms text. Core's neutral values: both empty | billing-stripe (the price label, the free days) |
| `transcriber()` (first) | `lib/transcribe.js` `transcribe`, after `MAM_WHISPER_URL` | `{ voice(wav) -> text }` | voice-aws |
| `hostPower(action, env, host)` (first) | `lib/runtime/host.js` (`cli.js` `sandbox host stop` through its `power`); `managed()` = `MAM_SANDBOX_HOST_INSTANCE` is set (host 1) or the host's row names an instance, and somebody answers | a promise of the new state; `action` = `start` or `stop`; `host` = `{id, instance, slot}`, the host to act on (`docs/design/autoscale.md`) | host-aws |
| `hostSlots(env)` (first) | `lib/autoscale.js` when a new member needs a host and none has room | `[{slot, dockerHost, net, size?}]`: the prepared places a further host can be made in | host-aws |
| `hostCreate(slot, env, token)` (first) | `lib/autoscale.js`, within the two limits | a promise of `{instance, dockerHost, net, size}`; `token` makes a repeated call harmless | host-aws |
| `hostRemove(host, env)` (first) | `lib/autoscale.js`, only with `MAM_SANDBOX_HOST_REMOVE=1` and only a host no member lives on | a promise of the new state; ends the machine and its disks | host-aws |
| `hostPrices(env)` (first) | `lib/autoscale.js` where the price settings are unset | `{hour: dollars or {size: dollars}, diskMonth: dollars}` | (none) |
| cli commands (`ctx.cli`) | `cli.js` | | billing-stripe (`trials`) |
| routes (`register`) | `routes/api.js` `registerModules`, `index.js` `mountOpenRoutes` | | billing-stripe (`billing`, `billing/checkout\|wait\|portal`, `stripe/webhook`), mail-ses (`ses/feedback`), amazon (`amazon`, and the open `/api/bp/v1/amazon/...` of the workspace helper) |
| `projectContext(uid, path)` | `lib/registry.js` `contextMarkdown` | lines for the generated `.mam/context.md`. A named export of the site extension's `server.js`, not a `hooks.on` hook yet | the site extension |

## A module's page part

The core page (`journal-app/dashboard/`) holds no screen of a module. A module that shows something brings its own files in
`<module>/dashboard/` and announces them in `setup` with `ctx.assets({ js: ['billing.js'], css: ['billing.css'], audience: 'member', when })`.

**Serving.** An announced file is served at `/app/m/<version>/x/<module>/<file>`, beside the page's own code (`/app/m/<version>/app.js`,
`/app/m/<version>/app/<name>.js`; `server/routes/spaModules.js`): to a signed-in member of the file's audience only (anybody else gets what
an unknown address gets), only the files that were announced, `private, immutable` under the current version and `no-store` under any
other. The version (`appVersion()` of `server/lib/spa.js`) counts the page parts too, so a changed part is a new build like any other
change of the page. `BOOT.modules` is the list of those addresses for this member (absent when there are none); `when(user)` false
leaves a part out of both the list and the route, so a site that has not configured billing serves none of its page code.
`BOOT.ext` is still the site extension's own list (`/ext/ext.js`, `/ext/ext.css`, operators only, classic scripts).

**Loading.** The shell links every `.css` part in its head (after the app's own sheet, before the theme, so a rule of a part wins over
an app rule of the same weight and nothing is drawn without it) and preloads every `.js` part. The page's entry imports the `.js`
parts with `import()` from `BOOT.modules` before it draws anything (`loadParts` in `app/shell.js`) and calls each part's `init(hooks)`;
a member with no part starts at once, as before. No build step and no list of files in the page's own code.

**A part is an ES module** that exports `init(hooks)`:

```js
// <module>/dashboard/hello.js
import { BOOT, BP, api, el, toast } from '../../app/core.js';   // the page's own core.js: the part is served two levels below the entry
export function init(h) {
  h.gate('bp_hello_required', function () { /* show the module's screen */ });
}
```

It may import from the page's modules by that relative address, which is the same module instance the page runs. The names it may
import are the `api` list of `dev/spa-split/manifest.json` (today of `core`: `BOOT`, `BP`, `api`, `el`, `toast`, `onReturn`; of `claude`: `needClaude`, which opens the Connect Claude step; of `shell`: `placeCx`, which lets the top bar fit itself after a part changed what is in it):
`fix.mjs` keeps `export` on them whatever the page itself uses, and `check.mjs` (rule 12) fails a part in this checkout that imports
anything else. Everything more comes through `hooks`, which is the contract.

**The hook surface** (`extHooks` in `app/shell.js`; the site extension's `window.BPExt.init(hooks)` gets the same object). Helpers:
`api(method, path, body)` (path below `/api/bp/v1/`), `el`, `toast`, `confirm(text, {okLabel, danger})`, `foldSection`, `onReturn(fn)`,
`topbarSlot`, `settingsPanel(label, key)`, `deepLink(project, ask)`, `accountOpen()`, and `wizard({ cls, build(node, { close(), shown() }), noCancel })`:
one page of the part's own in the first-run wizard's frame (the last dot, no Continue; `noCancel` hides Cancel).

The named hooks. Each is a function of `hooks` that takes the function that answers; the page asks through `extFirst` / `extAll`
(`app/core.js`) and shows nothing when nobody answers, so the page has no "is this module there" test:

| Hook | The page asks | The answer | Answered by |
|---|---|---|---|
| `onBoot(fn)` | once at the start, before the first screen (`app.js`) | nothing; handle a `?query` the module's own redirect came back with | billing-stripe (`?billing=done\|cancel`) |
| `gate(code, fn)` | when the server refuses a call with 422 and this code (`api` in `app/core.js`, `setupRefused` in `app/account.js`); the call stays open and the page reloads once set-up lands | nothing; `fn(code)` shows the module's screen | billing-stripe (`bp_billing_required`: the card page, or "Your subscription has ended.") |
| `wizardStep(fn)` | on the first-run wizard's last page (`app/account.js`) | the refusal code whose `gate` screen follows, while this member still has that step: the button says Continue, not Finish | billing-stripe (a card still to add) |
| `settingsSection(fn)` | each time Settings opens (`app/settings.js`); `fn({ group, row, block, once })` gets the builders of Settings | `{ id, name, lead, after, build(section), state(set) }` or nothing: a category after the one named `after`; `state(set)` says its word in the rail | billing-stripe (Subscription) |
| `accountRemovalNote(fn)` | for the "will be removed from our system" sentence (the wizard's Cancel; Delete account) | what of theirs the module holds, as words | billing-stripe (`payment information`) |
| `adminMemberColumns(fn)` | for every member line of the admin Members pane; `fn(member)` | `[{ text, tone }]`: pills on that line | nobody yet |
| `claudeConnect(fn)` | when the Connect Claude card is built (`app/claude.js`); `fn({ panel, optional, poll(), finish(), closed() })` adds its controls to `panel` (`optional` = the step is not asked of this member, who opened it themselves) | `{ done() }` or nothing; `done` runs when the card is connected | a site's own module |

## The session environment

Every file `~/.config/mam/env.d/*.sh` of a member's workspace is sourced by the shell that starts a session's program: a terminal
(`sandbox/bin/claw-attach`), a terminal that is brought back (`mam-ops` `claw_heal`), and a chat turn that runs in the workspace
(`journal-app/bin/bp-claude-bridge`, member mode). It is where an install puts what every session of a workspace should find in
its environment: a proxy (`HTTPS_PROXY`, `NO_PROXY`), a package mirror (`PIP_INDEX_URL`, `NPM_CONFIG_REGISTRY`), a locale, `TZ`,
an editor. The files are plain shell, read in name order; each is tried in a subshell first and a file that fails there is left out, so a broken file does not stop the session. A member may keep files of
their own there. A module writes one from its `sessionStart` hook with `exec(script, uid, timeoutS, stdin)` (`server/lib/exec.js`).
Core writes none and reads none: `mam-chatd` reports a workspace as signed in to Claude from the member's login file alone.

## The in-tree modules today

`billing-stripe`, `mail-ses`, `host-aws`, `voice-aws`, `amazon`. Each holds its own code; no thin wrapper is left.

What each holds (its tests are in `test/modules/<name>/`):

- `amazon`: `amazon.js` (the link, the member's config), `routes.js`.
- `voice-aws`: `awsTranscribe.js`.
- `billing-stripe`: `billing.js`, `routes.js`, `config.js` (every `MAM_STRIPE_*` setting; core's config holds none), and its page part
  `dashboard/billing.js` + `billing.css` (every billing screen of the page; announced only while billing is configured).
- `host-aws`: `awsEc2.js`.
- `mail-ses`: `feedback.js`, `headers.js`, `routes.js`.

A site's own module lives outside the tree and is loaded through `MAM_MODULE_DIRS`. It may answer any hook above (for example
`claudeOptional`, `sessionStart`, `billingExempt`, `signupExempt`, `setupPaths`, `mailBackend`, and with a page part `claudeConnect`),
add cli commands, routes and its own tables. None is published with this tree.

## Tests

`test/helpers.js` `withModules(list)` sets `MAM_MODULES` (`'all'`, `'none'` or an array of names), forgets what was loaded, and
returns the undo. `test/lib/modules.test.js` covers the loader and a module's whole ctx with **fixture modules only** (temporary
directories, loaded through the in-tree path with `_resetModules({ inTree })` and through `MAM_MODULE_DIRS`): it names no real
module. Each in-tree module pins what it registers in its own `test/modules/<name>/module.test.js`, next to the module's other
tests; a site's private module keeps its tests in its own directory under `site/` (`npm test` runs `test/**` and `site/**`, and
passes when there is no `site/`). The browser suite (`dev/cal-e2e/run.sh`) takes a module's checks of its page part from `<module>/e2e.mjs`: it loads a module of the overlay that brings that file and calls it at the marked places of the phases (`EXT` in `dev/cal-e2e/cal-e2e.mjs`, where the contract is written). `test/routes/modules-none.test.js` runs the app with no module,
`test/routes/mail-core.test.js` account mail through plain SMTP with no module.
