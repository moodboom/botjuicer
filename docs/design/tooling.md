# Tooling: managed tools for sandboxes and the control plane

Status: PLAN; **T1-T5 BUILT 2026-11-06** (node-app skill "Tools (T1)", "Members mail on AWS + feedback (T5)"); the AWS apply + DNS are the operator's. Companion to `docs/design/portable-runtime.md` (the
sandbox runtime it plugs into) and the node-app skill "Sandbox, exec, idle sweep" / "Sandbox egress" (as built).

## The need
- A single-host install run by one person needs that person's tooling inside the sandbox: headless Chromium (to drive the
  SPA headless, their own projects), a way to send mail, and
  more over time (aws/terraform CLIs, gh, python libs, …).
- Members of a hosted install will want a generic version of the same tools.
- The admin of the site must be able to turn tools on and off per member, and every tool reachable by a member must be
  hardened against abuse (spam, scraping floods, mining, lateral movement, cost blow-ups).

## Three kinds of tool (decide the kind first, then everything else follows)
| Kind | What | Where it runs | Examples |
|---|---|---|---|
| **image** | a system package baked into a sandbox image VARIANT (root-installed, versioned, rebuilt by `dev/sandbox-build.sh`) | inside the member's container, under their tier limits + netguard | Chromium + Playwright deps, gh, ripgrep, build-essential, aws/terraform |
| **pack** | user-level installs into the member's HOME (`~/.local`, a venv, npm globals), applied once by `sandbox-entry` when enabled | inside the container; counts against the storage quota | playwright-core npm, python libs, the operator's own scripts |
| **gateway** | a shared service on the sandbox network the sandbox talks to over an authenticated API; the sandbox never holds the credential or the daemon | a compose service next to the app (same image as `netguard`/`dockerproxy`, or a dedicated one) | **mail** (an SMTP provider, or an ssh mail relay of the operator: `MAM_ACCOUNT_MAIL=ssh-relay`, supplied by a site module), later maybe a shared browser service |

Rule of thumb: **anything whose identity or reputation is OURS is a gateway** (sending mail as our domain); **anything that is
just CPU inside the member's box is an image variant** (Chromium). Chromium inside the sandbox is already bounded by the
tier (CPU, memory, pids, disk) and netguard (no private nets, no metadata service), so a browser gateway buys little and
costs a lot; it stays a later option (see "Open").

## 1. The registry: one file, one truth
`server/lib/tools.json` (read by the app; `dev/sandbox-build.sh` stages a copy into the sandbox image as `/opt/mam/tools.json`,
and the product bundle carries it):
```json
{ "browser": { "kind": "image", "variant": "browser", "desc": "headless Chromium + Playwright", "perm": "tool_browser",
               "tiers": ["med", "high", "unlimited"], "env": { "PLAYWRIGHT_BROWSERS_PATH": "/opt/pw", "MAM_TOOL_BROWSER": "1" } },
  "mail":    { "kind": "gateway", "desc": "send email through the site's mail gateway", "perm": "tool_mail",
               "tiers": ["med", "high", "unlimited"], "env": { "MAM_MAIL_URL": "http://mailgw:7690" },
               "limits": { "per_day": 50, "recipients": 5, "attach_mb": 10 } },
  "devtools": { "kind": "pack", "desc": "gh, ripgrep, jq, python venv", "perm": "tool_devtools", "tiers": ["low","med","high","unlimited"] } }
```
- `perm` is added to the closed set in `server/lib/perms.js` (`tool_<name>`), so grant / revoke / audit (`granted_by`) ride the
  existing `grantPerm` / `revokePerm` path and the admin UI that lists perms. A tier's `tiers` list = the tool is ON by default
  for that tier; a perm grants it outside the tier; a future `tool_<name>_off` revocation perm is NOT needed — the admin
  changes the tier or the registry instead (keep the set closed and small).
- **Effective tools** for a member = `toolsOf(uid)` in a new `server/lib/tools.js` (tier defaults ∪ granted perms), minus
  `MAM_TOOLS_DISABLED` (the site-wide kill switch, comma list). Exposed in `GET claw/sandbox` (`tools: [...]`) for the UI and
  in the admin members view.

## 2. Image variants (Chromium first)
- `sandbox/Dockerfile` becomes multi-stage: `FROM debian … AS base` (today's image), `FROM base AS browser` adding
  `chromium` (Debian's package: fonts, libs, ~400 MB) + `npx playwright install-deps`-equivalent packages, `PLAYWRIGHT_BROWSERS_PATH`
  pointing at a root-owned install so members never download browsers into their quota. `dev/sandbox-build.sh --variant browser`
  builds `--target browser`, tags `mam-sandbox-browser:latest` + `:<stamp>` (same stamp as base); `deploy/build.sh` builds base +
  every variant the registry names.
- `runtime/docker.js` `createBody(uid)`: `Image = imageFor(uid)` = `MAM_SANDBOX_IMAGE` with `-<variant>` of the HIGHEST variant the
  member's tools need (variants are a chain: base ⊂ browser ⊂ …; one image per member, no combinatorics), plus the tools' `env`.
  `dockerproxy.js` `checkCreate`: `body.Image` ∈ {base image} ∪ {base + `-<variant>` for each registry variant}; `Env` keys from the
  registry allowlisted (today the Env is fixed; keep it allowlisted, never free-form).
- Applies at the next start (stop removes the container; same as a tier change). The sandbox's `claude --version` chip logic
  (journal-claw "stale-client trap") is unaffected; the build chip shows the variant stamp.
- Chromium under `CapDrop ALL` + `no-new-privileges` has no SUID/userns sandbox of its own → it must run `--no-sandbox`; the
  CONTAINER is the boundary (that is the whole point of the runtime). The in-sandbox `mam-browser` helper (sandbox/bin) wraps
  `chromium --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage` and prints the Playwright `executablePath`, so the
  recipe in node-app "Headless SPA drive" becomes a one-liner inside the sandbox instead of an install on the developer's machine (which is
  the session host, not an install target).

## 3. Packs (home-level tools)
- `sandbox/tools/<pack>/install.sh`, run by `sandbox-entry` on start when the pack is enabled and `~/.config/mam/tools/<pack>.ok`
  is older than the pack's version stamp (idempotent, logged to `~/.config/mam/tools/<pack>.log`, never blocks the entry past a
  timeout: a failed pack = a warning line in the pane, the shell still starts). Root-less by construction (`~/.local`, venvs).
- Packs are for cheap user-level things; anything needing apt is an image variant. Storage counts against the quota — the
  registry's `desc` states the size.

- **`webmcp` (BUILT 2026-12-05): web browsing for sessions.** Microsoft's Playwright MCP server on the sandbox's Chromium, switched on
  by the `browser` tool itself (no permission of its own). As built: the node-app skill, "Web browsing for sessions". Search engines
  refuse a headless browser, so finding pages stays with Claude Code's own web search.

- **`firecrawl` (BUILT 2026-12-05, member's own account): web search and scraping for sessions.** Every member may connect THEIR OWN
  firecrawl.dev account (project settings, WEB SEARCH after EMAIL); we never pay, so there is no tool, tier or grant. **The member path is
  Firecrawl's hosted MCP server with a sign-in** (`claude mcp add --transport http firecrawl https://mcp.firecrawl.dev/v2/mcp-oauth`, then
  `claude mcp login firecrawl`): the helper runs the login in a detached tmux session (it needs a terminal), hands the member the authorize URL,
  and takes back the address their browser ends on (`http://localhost:<port>/callback?code=...`, a page that cannot load) which it pastes into
  that session. The URL and the pasted address only pass through the app and the helper: nothing stored, logged or written. **The key path stays as
  the CLI** `mam-firecrawl setup` (one free `GET /v2/team/credit-usage` check, `~/.config/mam/firecrawl.json` 0600): only it needs the pack
  `sandbox/tools/firecrawl` (pinned `firecrawl-mcp` 3.42.0, `npm ci`), which is **on demand, not a default pack** (`# ONDEMAND: 1` lets
  `mam-tools install firecrawl` run without a MAM_TOOL_PACKS entry; a default pack would cost ~40 MB per member who never connects). Skill
  `web-search`. As built: the node-app skill, "Firecrawl". **NOT proven:** a real sign-in end to end, the paste step against real Claude Code
  (tested with a fake `claude` under real tmux), the hosted server's tool names (`mcp__firecrawl__*` in a new session).

## 4. The mail gateway (`mailgw`)
Why a gateway: the sender identity is the site's; the credential must never
be inside a member container; every send must be capped and audited.
- **Service**: compose service `mailgw` (the app image, `node server/mailgw.js`), on the restricted sandbox network only, port 7690,
  no published port. **Auth**: `Authorization: Bearer <HMAC-SHA256(chatd secret, 'mail:' + uid)>` — the same shape as the ttyd
  credential (lib/chatd.js), passed to the container as env `MAM_MAIL_CREDENTIAL`; the gateway recomputes it from the uid in the
  request path (`POST /send/<uid>`), so there is nothing to store and a neighbour on the bridge cannot send as someone else.
- **Backends** (`MAM_MAIL_BACKEND`): as built, `smtp` (any SMTP provider), `ssh-relay` (an ssh mail relay of the operator, supplied by a
  site module) and `none`. Rule carried over: automatic mail goes out from a dedicated automatic sender address, never from a person's own.
- **Policy, per request** (the hardening): the member holds `tool_mail` (checked live, so a revoke is immediate); per-member
  caps from the registry (`per_day`, `recipients`, `attach_mb`), counted in a `tool_events` table (uid, tool, at, meta json);
  From is FIXED by the backend (AWS: `members@<sending domain>` or `<handle>@members.<site domain>`, Reply-To = the member's
  verified address; the member never sets From or any raw header); recipients ≤ cap; text + light markdown→HTML only (a
  small markdown renderer in the gateway), no user-supplied HTML on AWS; attachment types + size capped; a global
  `MAM_MAIL_DAY_CAP`; SES bounce/complaint notifications (SNS → a loopback route) auto-revoke `tool_mail` and flag the member;
  new / unverified / unpaid accounts have `per_day` 0 (tool present, cap zero) until the admin or the billing state lifts it.
- **In-sandbox CLI**: `sandbox/bin/mam-mail` with the surface of the operator's existing mail command (`-s`, `-t`, `--md`, `--json`, `--dry-run`, `--status`,
  `-a`) so the operator's scripts run unchanged; exit codes 0/1/2. The todo chat's MCP
  tool set does NOT get a send-mail tool in v1 (a chat turn sending mail is a prompt-injection target); the terminal does.
- **Egress rule** (netguard): DROP tcp 25/465/587 from the restricted bridge, always — mail leaves only through the gateway.
  The lan network (operator only) keeps them.

**Relay rule.** The `ssh-relay` backend (an ssh mail relay of the operator, supplied by a site module) is admin-only on the gateway (a member without the `admin` permission is refused as "not enabled", regardless of tier, `tool_mail` or `unlimited_tools`; `mailpolicy.mailEnabled`) and it also carries ACCOUNT mail (verify + reset only, `MAM_ACCOUNT_MAIL`, `lib/mail.js`; a second deploy reaches it through `POST relay/account-mail` on the site that holds the relay). Members can never use it for mail of their own: member mail needs an SMTP provider of the site.

## 4b. Media transcription (app-served tool, 2026-11-12)
Kind: an **app-served tool** - no image variant, no pack, no gateway container, no permission and no registry entry: on for every member wherever the
deploy has a backend (`MAM_WHISPER_URL`, a whisper.cpp server; the AWS backend will be Amazon Transcribe, NOT built). The app owns the backend; a
member's sandbox only reaches the app's public base URL.
- Terminals: helper `mam-transcribe` (`sandbox/bin`, modelled on `mam-mail`: exit 2 = not available) + the global skill `transcribe`. Env in the create
  Env when the backend exists: `MAM_MEDIA_URL`, `MAM_MEDIA_CREDENTIAL` (HMAC of `media:<uid>`), `MAM_MEDIA_UID`; they appear after a sandbox restart.
- Todo chat (no shell, no skills): MCP tool `media_transcribe` (`server/chat/mcp.js` reads the file in the sandbox and posts it to the chat-tools route).
- Both end in `lib/media.js` `runTranscribe`: media basename, <= 25 MiB, one at a time per member, a daily minutes budget `MAM_MEDIA_DAILY_MIN` (default 120).
- Speech only, small model: the skill and the tool description tell the model to flag garbled text; translation into languages other than English is done by the model from the transcript.

## 5. Admin management
- **CLI** (`server/cli.js`): the existing `grant|revoke <email> tool_<name>` and `perms <email>` work unchanged once the perms
  are registered; add `tools` (the registry + per-tier defaults + a member's effective set), `tools usage <email>` (tool_events), `tools disable|enable <tool>` (writes the kill switch to user_kv `_mam_tools_disabled`
  so it needs no restart; `MAM_TOOLS_DISABLED` env is the boot-time default).
- **Admin UI** (settings modal, admin only, a "Members" pane): tier, perms, effective tools, tool usage counters, the kill
  switches, gateway health (`mailgw /health`: backend reachable, sends today, last error). Same look as the usage meters.
- **Member UI**: the project pane's key bar gets nothing new; `GET claw/sandbox` carries `tools`, and the sandbox's own
  Claude context (`sandbox/claude/CLAUDE.md`) lists the enabled tools with one line each (`mam-browser`, `mam-mail`) so the member's
  Claude Code knows what it can use — that is the whole point of making tools legible to the agent.
- **A single-host install of one person**: the mail backend of their choice; the operator's uid holds `admin`,
  `lan_access`, `tool_browser`, `tool_mail`, `tool_schedule`, `tool_amazon`, `tool_devtools`; no caps (`unlimited_*` style waiver `unlimited_tools` lifts the
  registry limits for a member).
- **AWS**: `MAM_MAIL_BACKEND=ses` with a members sending identity (DKIM, a separate configuration set so member mail never
  touches the product's signup-mail reputation); tiers carry the defaults from the registry; everything else identical —
  one codebase, one registry, two `.env`s (the portable-runtime principle).

## 6. Hardening checklist (AWS, member-reachable tools)
1. Default deny: no tool without a tier default or a grant; a revoke applies at the next start (image / pack) or immediately
   (gateway); the site-wide kill switch wins over everything.
2. Everything in-sandbox stays under the tier (CPU, memory, pids, disk) and netguard (no 10/8 172.16/12 192.168/16 100.64/10
   169.254/16, DNS only to the host resolvers). Chromium adds no new path out.
3. Add to netguard: SMTP ports dropped on the restricted bridge; a per-source `hashlimit` on NEW connections (anti-scrape /
   anti-flood) and a `tc` egress bandwidth ceiling per bridge — both P-perf items with the numbers decided by the perf tests,
   `plan(env)` stays pure and tested.
4. Gateways: on the sandbox network only, per-member HMAC credential, caps + audit per request, fixed sender identity, bounce /
   complaint feedback loop, zero cap for unverified / unpaid members, kill switch, health endpoint.
5. dockerproxy: image ∈ the registry's variant set, Env keys allowlisted, nothing else changes in the create shape (the policy
   stays "exactly the sandbox shape", just with a short list of images).
6. No secrets in any image or home: mail credentials live in the app's `.env` / Secrets Manager and are used only by
   `mailgw`; members get HMAC-derived credentials that are worthless off the sandbox network.
7. Terms: tools are for the member's own projects; the ToS names mail caps and the suspension rule; abuse = `tool_*` revoke +
   the account flag (admin UI).

## Phases (one session + one gate each)
- **T1 registry + perms + Chromium variant - BUILT 2026-11-06.** Deviations from the plan: the registry lives in `server/lib/tools.json` (the app
  image copies only server/; `dev/sandbox-build.sh` stages it into the sandbox context as `/opt/mam/tools.json`, no two-copy agreement test needed);
  the pure registry code is `lib/toolsRegistry.js`, the per-member API `lib/tools.js` (ESM cycle with perms.js); the kill switch is env-only
  (`MAM_TOOLS_DISABLED`; the kv switch moved to T4 with `tools disable|enable`); Chromium is Debian's `chromium` + fonts, so no `PLAYWRIGHT_BROWSERS_PATH`
  (`mam-browser --path` is the executablePath); dockerproxy now also allowlists the create Env (fixed keys + the registry's exact `KEY=VALUE` pairs),
  which it never checked before; the tool lines are in `sandbox/claude/CLAUDE.md` (`journal-app/CLAW.md`, which also carried one, was removed 2026-12-23).
  Acceptance in `dev/docker-live.sh` (managed tools block): `tool_browser` -> browser variant image + `mam-browser --check` through the exec channel;
  revoked -> base image, `--path` exits 2, no chromium. **Unblocks the operator's headless SPA checks inside their own sandbox.**
- **T2 operator mail v0** (BUILT 2026-11-06): no new code: the operator's sandbox (`lan_access`) relays its mail command to another machine over ssh with a dedicated key.
- **T3 mailgw - BUILT 2026-11-06** (node-app skill "Mail gateway (T3)"): service, per-member HMAC auth, caps + `tool_events`, `mam-mail`, netguard SMTP drop, admin CLI;
  acceptance in `dev/docker-live.sh` "mailgw:" block (cap hit, forged credential 401, send lands in smtp4dev, direct SMTP blocked). Deviations from the plan above: backends are
  `smtp` (SES / smtp4dev) and `ssh-relay` (a mail script run over ssh on another machine of the operator), plus `none`; no tunnel and no provider-named backends; mailgw sits on BOTH sandbox
  networks (a lan_access sandbox is on the lan bridge only) pinned at `.0.4`/`.16.4`, a third netguard infra address; it mounts the app's DB volume (it needs perms, the chatd secret and `tool_events`);
  the sandbox also gets `MAM_MAIL_UID` (the CLI needs the id for `/send/<uid>`); the kill switch is the global table `site_kv` row `tools_disabled` (migration 005, not user_kv `_mam_tools_disabled`),
  unioned with `MAM_TOOLS_DISABLED`; `per_day` counts since 00:00 UTC; `unlimited_tools` perm lifts the three per-member limits; `MAM_MAIL_TEST_PER_DAY` exists for acceptance only. Still open for T5: SES
  bounce/complaint auto-revoke, the unverified/unpaid zero-cap rule beyond "must have a verified email", the members sending identity. The operator's send through the relay needs the ssh key dir on a single-host install (operator step).
- **T4 admin Members pane + gateway health + packs - BUILT 2026-11-06** (node-app skill "Admin + packs (T4)"): `routes/admin.js` (members list/edit, tools view + site kill switch), the settings modal's MEMBERS pane,
  the `devtools` pack (`sandbox/tools/devtools/install.sh`, `sandbox-entry` background runner, `mam-tools`), acceptance in `dev/docker-live.sh` "packs:" / "admin:". Deviations: the shared logic lives in
  `lib/toolsAdmin.js` (CLI + routes); `MAM_TOOL_PACKS` is one merged comma-list env (dockerproxy validates the items against the registry's packs); mailgw got `GET /status/<uid>` so `mam-mail --status`
  reflects the site-wide switch; the base image gained `python3-venv` (the pack itself stays apt-free); the member UI line sits in the no-session project pane (there was no tier line to extend); gh/rg/jq sums are
  pinned from GitHub's asset digests (gh also from its checksums.txt); the sandbox status in the members table is a `describe()` per member (fine for dozens, revisit with the AWS fleet).
- **T5 AWS - BUILT 2026-11-06** (node-app skill "Members mail on AWS + feedback (T5)"): `deploy/aws/members_mail.tf` (count 0 until `members_mail_domain`; plan with defaults = no resource changes, only three empty outputs),
  `POST ses/feedback` (SNS signature + topic ARN, bounce/complaint -> revoke + `mail_blocked` marker + audit row), the 7-day probation cap, admin toggle, and the terms clause in `docs/design/terms-tools.md` (hardening items 4 and 7).
  Deviations: no terms page exists in the product yet, so the clause is a paste-ready file; the block is a user_kv marker (not a perm) because tier-default mail has no grant to revoke; feedback rows share `tool_events`
  (tool 'mail') but are excluded from every send counter; tier defaults unchanged (med+). A permanent bounce of ANY recipient suspends the member (as designed: the admin clears a typo case).
  The operator's remaining steps: pick the domain, `terraform apply`, DKIM/MX/SPF records in Cloudflare (`members_mail_dns_records`), SES production access for the identity, app.env (`MAM_MAIL_BACKEND=smtp`, `MAM_MAIL_GW_FROM`,
  `MAM_MAIL_SES_CONFIGURATION_SET`, `MAM_MAIL_FEEDBACK_TOPIC`), redeploy, apply again with `members_feedback_url`, paste the terms clause. Not testable from the developer's machine: a real SNS delivery (only the signature scheme with a generated key).

## Free research sources (mam-lookup, BUILT 2026-12-05)
- Every member gets `mam-lookup` (`sandbox/bin/mam-lookup`) and the `research` skill with no key, grant or setup: Wikipedia, OpenAlex/Crossref, arXiv,
  PubMed, GDELT news, Hacker News, Stack Exchange, GitHub search, Open Library, Nominatim, Wayback, RSS/Atom feeds and sitemaps. They are public
  per-IP limits shared with other members on the same egress address, so the helper caches an hour, spaces the strict ones (Nominatim, GDELT) and
  turns a refusal into exit 4 ("use another source"); it is the free baseline, Firecrawl (own key) stays the upgrade for dated/regional web search.
- Sites whose own search page loads in the headless browser (Wikipedia, GitHub, arXiv, MDN, Hacker News, OpenStreetMap, Internet Archive, Open
  Library) are listed in the skill; PubMed, Stack Overflow, npm and PyPI show a robot check there and are never worked around.

## Open
- A browser GATEWAY (shared Playwright server, `connect()` over ws) only if the perf tests show in-sandbox Chromium blows the
  small tier's memory; it would be the same registry kind as mail with a per-member context cap.
- Whether a pack may run `apt` through a root helper (like the quota helper): no for now — root in a member's home is exactly
  what the runtime avoids.
- Pricing: tools as tier features (med+) vs. add-ons; the registry's `tiers` field already expresses either.

## Claude Code upgrades
Managed outside the tool registry: a shared read-only store flipped by the control plane, admin-only UI, no session interrupted. Rules and routes: node-app skill "Claude Code store"; the member-facing ⬆ rule: journal-claw skill "⬆ upgrade, heal, model".
