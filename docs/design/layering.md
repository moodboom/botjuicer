# Layering: core, optional modules, deploy recipes, and an install's private overlay

What is in this repository, where a new file goes, how core calls a feature it does not contain, and how the tree is checked.
`docs/modules.md` is the reference for writing a module (the loader, `ctx`, every hook with its call site); this document is the
map above it.

## The layers

| Layer | What | Where |
|---|---|---|
| **1. Core** | the product one person self-hosts on one Docker host: tasks, journal, projects, chat, terminals, the workspace runtime, sign-in, admin, tools, Connect, schedules, calendar, tiers as a mechanism | `server/` (without `server/modules/`), `journal-app/`, `sandbox/`, `connect/`, `test/` (without `test/modules/`), `Dockerfile`, `dev/` |
| **2. Optional modules** | code only a hosted or larger install wants; each is inert until its own settings are present, and core runs with the whole directory deleted | `server/modules/<name>/`, `test/modules/<name>/` |
| **3. Deploy recipes** | how to run it: the local one-command stack, the single-host compose stack, the AWS Terraform with every value a variable, build and roll scripts with no host built in | `deploy/` |
| **4. An install's overlay** | everything that is true of ONE install only: its values (hosts, addresses, account, domain), its own modules, its legal text, its ship chain, its operator's notes | `site/`, a directory of the checkout that is not part of this repository |

No feature of the product is closed: the first three layers are this repository. The overlay holds no code the product needs to
work. A checkout without `site/` is a complete product; `deploy/local/up.sh` installs it.

## Where a new file goes

Ask in this order; the first yes decides.

1. Does it contain or need a value that is true of one install only (a host name, an address, an account id, a domain, a person, a
   price)? Then the overlay. If it is code, split it: the logic goes to a public layer and reads the value from the environment or
   from the install's site file (`site/sites/<name>/site.env`, format: `deploy/site-values.sh`).
2. Is it about one operator's business (plans, costs, provider requests, screenshots of live data, diaries of an operation)? Then
   the overlay.
3. Is it how to run the product on some infrastructure? Then `deploy/`, generic, every value a variable.
4. Would the product still be complete for one person on one machine without it, and does it need a paid third-party account or a
   second machine? Then `server/modules/<name>/`.
5. Otherwise core.

## The overlay directory

`site/` sits in the checkout so that one working directory serves development and deploys. This repository ignores it. What an
install keeps there, by convention (none of it is required):

| Path | What |
|---|---|
| `site/sites/<name>/site.env` | the values of one site that the build, roll and deploy scripts read (`MAM_SITE_FILE`, or `--site <name>`) |
| `site/sites/<name>/pins.env` | settings that site keeps fixed, read before `app.env` (`docs/self-host.md`, "A fresh install's defaults" in the node-app skill) |
| `site/sites/<name>/legal/` | that site's `terms.md` and `privacy.md` (`MAM_LEGAL_DIR`) |
| `site/ext/<name>/` | a module of the install's own, loaded through `MAM_MODULE_DIRS` (`docs/modules.md`); its tests and its browser-suite checks (`e2e.mjs`) sit with it |
| `site/ops/ship.sh`, `site/ops/stage.sh` | the install's ship chain and its staging script; `dev/ship.sh` and `dev/stage.sh` are stubs that start them |
| `site/CLAUDE.md`, `site/skills/<name>/` | the operator's own rules and skills for coding sessions; the public `CLAUDE.md` imports the first when it is there |
| `site/denylist.txt`, `site/export-exclude.txt` | the strings and paths that must not be in a public export (below) |

The images contain no file of the overlay: an install's modules reach the app as a host directory mounted read-only and named by
`MAM_MODULE_DIRS`.

## The seams in code

One mechanism: `server/lib/modules.js`. It loads, in order, every directory under `server/modules/` (which ones: `MAM_MODULES` =
`all`, `none` or a list), then every directory in `MAM_MODULE_DIRS`, then the site extension `MAM_EXT_DIR`
(`docs/design/site-ext.md`). It is the only file that knows those places exist.

- A module is `index.js` with `setup(ctx)` and a default `register(app, ctx)`. Through `ctx` it answers hooks
  (`ctx.hooks.on(name, fn, { order })`), adds routes, cli commands (`ctx.cli`), page parts (`ctx.assets`) and its own migrations
  (`<module>/migrations/`, recorded as `<module>:<file>`; the core list is never rewritten).
- Core asks through `hooks.first(name, ...)` (the first answer), `hooks.all(name, ...)` (every answer) and `hooks.merge(name, base,
  ...)` (objects merged). With no module loaded each returns the neutral value, so core holds no "is billing there" test.
- A module that fails to load is logged and the app runs without it, unless the module says it is `required` (a site that has set a
  payment key must not start without its payment gate).
- The page has the same seam: a module's page part is an ES module that exports `init(hooks)` and answers the page's hooks
  (`docs/modules.md`, "A module's page part"). The core page holds no screen of a module.

The hook points today, by what they are for (the table with call sites and answers is in `docs/modules.md`):

| For | Hooks |
|---|---|
| What the page is told at its start | `boot` |
| Whether a member is set up, and what they may call before that | `notReady`, `setupPaths`, `claudeOptional`, `sessionStart` |
| Sign-up and payment | `signupGate`, `signupExempt`, `signupHolds`, `billingExempt`, `legalValues` |
| Removing an account | `accountRemoval.paidUntil`, `.schedule`, `.keep`, `.due`, `.purge` |
| Mail | `mailBackend`, `mailHeaders`, `mailBlocked` |
| Voice, and a workspace machine that is switched on and off | `transcriber`, `hostPower` |
| The admin pane, a chat tool of a module, a project's context | `adminMember`, `adminMemberSet`, `chatTool`, `projectContext` |

## The two checks, and the export

Both checks are part of `npm run gate`.

- **Core stands alone** (`dev/core-alone.sh`): no file outside `server/modules/` imports from it, and no public file imports from
  the overlay. The script checks the imports; only with `--run` does it copy the tree without `server/modules/`, `test/modules/` and `site/` and run lint and the tests there (the gate does not pass `--run` unless `MAM_GATE_CORE_RUN=1`).
- **The public tree is clean** (`dev/public-check.sh --exported`): no public file matches the generic secret shapes (provider keys,
  private key blocks, URLs with a password, ssh keys) or, where an overlay supplies one, its denylist (`site/denylist.txt`: the
  install's own host names, domains, addresses and names). A finding that was read and is an invented value is a line of
  `dev/public-allow.txt`. The check prints file names, counts and class names only, never a match.
- **The export** (`dev/public-export.sh <dir>`): `git archive HEAD` without `site/` and without the paths of
  `site/export-exclude.txt`, with the public `.gitignore` extended so that a checkout of the export never stages an overlay; then
  both checks run on the result. `dev/turnkey-test.sh` installs such an export on a Docker host and walks the first account through
  it, which is the proof that the public tree is whole.
- **Public documents cite public files** (`test/public-docs-paths.test.js`): a path a public document names must exist in the
  export, and a path under `site/` may only be one of the generic forms of the table above.
