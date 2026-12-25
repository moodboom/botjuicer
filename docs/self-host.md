# Self-hosting botjuicer

This guide describes what the repository can do today. Where a step does not exist yet, it says "not yet".
Nothing here has been run on a clean machine by someone other than the author. Expect to read the files named.

Names you will see: settings start with `MAM_`, helper programs in a workspace start with `mam-`, and the default
image and container names start with `mam`. They are identifiers; use them as written.

## 1. The parts

| Part | What it is |
|---|---|
| app | the Node service (`server/`): pages, API, SQLite database on a volume |
| dockerproxy | the same image, another entry point. The only service that holds the Docker socket. It forwards a checked subset of Docker calls for this stack's workspaces |
| netguard | the same image; firewall rules for the workspace networks (no mail ports, no private address ranges, an upload cap) |
| mailgw | the same image; the mail gateway for workspaces. Disabled unless a backend is set |
| nginx or caddy | the edge. It also proxies a terminal connection to the right workspace after the app has approved it |
| workspace | one container per member from the workspace image (`sandbox/Dockerfile`), with the member's home on a volume `<prefix>-home-u<id>`. Created by the app |

Two images: the app image (`Dockerfile`) and the workspace image (`sandbox/Dockerfile`). You build both. There are
no prebuilt images, because both contain Claude Code, which only Anthropic may distribute.

## 2. Requirements

- Linux with Docker and Docker Compose 2.20 or newer.
- git, bash. Node.js 24 when you run the tests or `deploy/build.sh`; `deploy/local/up.sh` uses the official node image
  when it is missing.
- Internet during the builds. The workspace image downloads Debian packages, Node, ttyd (from its GitHub releases,
  checksum-verified) and Claude Code (from npm).
- The group id of the Docker socket (`stat -c %g /var/run/docker.sock`): `deploy/local/up.sh` finds it itself, the
  deploy stack wants it in `.env`.
- An authenticator app for every account (see 6).

## 3. Two stacks

| Stack | Directory | Use | Address |
|---|---|---|---|
| local stack | `dev/`, started by `deploy/local/up.sh` | one machine; with one variable also the other devices of your network | `http://localhost:8180`, and `https://<name>` |
| deploy stack | `deploy/compose/` | a server with a public DNS name | `https://<your name>` |

## 4. The local stack: one command

```sh
deploy/local/up.sh
```

It builds the workspace image and its variants (`dev/sandbox-build.sh`), builds the app image from the checkout,
starts the stack of `dev/compose.yml` and waits until `/healthz` answers. Run it again after `git pull` to upgrade.
It has not been run on a clean machine by someone other than the author yet. `dev/turnkey-test.sh` is the test: it
installs a copy of the tree under names of its own, signs up through the page, sets up two-step, makes a task, starts
a workspace, probes its terminal, and removes everything again (`dev/turnkey-test.sh --help`).

What it chooses, and writes to `dev/.env` unless the file already has a line for it:

| Setting | Value | To change it |
|---|---|---|
| `COMPOSE_PROJECT_NAME` | `botjuicer` | set it in the environment of the first run, or in `dev/.env` |
| `MAM_DOCKER_GID` | the group of `/var/run/docker.sock` | the same |
| `MAM_HTTP_PORT` | `8180` | the same |
| `MAM_SANDBOX_IMAGE` | `mam-sandbox:latest` | the same |
| `MAM_SITE_PINS` | `../deploy/local/defaults.env` (`MAM_CHAT_AUTH=member`) | your own file of `KEY=value` lines, read before `dev/app.env` |

A value in the environment is used for that run; it never replaces a line that `dev/.env` already has.
`MAM_LOCAL_SKIP_SANDBOX=1` skips the workspace image on a later run. By hand, the same is:

```sh
dev/sandbox-build.sh                     # mam-sandbox:latest on this machine's Docker (and --variant browser)
cd dev
export MAM_DOCKER_GID=$(stat -c %g /var/run/docker.sock)
docker compose up -d --build
```

- `MAM_DOCKER_GID` can also go in `dev/.env`. A wrong value makes every workspace start fail (the Docker proxy
  cannot open the socket).
- The port is `MAM_HTTP_PORT` (default 8180). The stack sets `MAM_BASE_URL` to `http://localhost:<port>`. The
  address in the browser must be exactly that: cookies and the WebSocket origin check depend on it.
- `deploy/local/up.sh` publishes that port on `127.0.0.1` only (`MAM_HTTP_BIND` in `dev/.env`): the http address is
  for the browser on this machine. Other devices use `https://<name>` (below). A plain `docker compose up` without
  the script publishes it on every interface, as a stack behind a proxy of your own needs; the sign-up page then
  never shows a confirm link (5).
- App settings: create `dev/app.env` with `KEY=value` lines. `dev/app.env.example` lists the settings; every line in
  it is commented out and shows the default.
- Health check: `GET /healthz` answers `{"ok":true}`.

Without Docker, `npm ci && npm start` runs the app alone on `http://localhost:3000` with a database in `./data/`.
There are no workspaces then, so no terminals. With a `localhost` base address the app listens on `127.0.0.1`
only (`MAM_HOST` changes that).

## 5. The first account and the admin

1. Open the address and create the first account. **The first account made on an empty database is an admin**
   (`MAM_FIRST_ADMIN=0` turns that off; then `MAM_ADMIN_EMAILS=<email>[,<email>]`, which makes an account an admin
   when its address is confirmed, or
   `docker compose exec app node server/cli.js promote <email>` makes admins). Do it right after the first start: on
   an address others can reach, whoever signs up first is that admin.
2. Confirm the address.
   - A mail server is set (9): the link is mailed.
   - Nothing about mail is set, the base address is `localhost` and the browser is on the same machine: **the page
     shows the link itself.** Only then: the server looks at where the request itself came from (this machine, or
     the stack's edge when its port is published on `127.0.0.1`, which is what `deploy/local/up.sh` does), never at
     a header. To a browser anywhere else a page never shows it, because it would give an account on someone
     else's address to whoever typed it; the link is in the log then (next point).
   - Nothing about mail is set and the address is not `localhost`: the link is printed in the app's log as
     `MAIL-LINK: <url>` (`docker compose logs app | grep MAIL-LINK`), or mark the address verified from the command
     line: `docker compose exec app node server/cli.js verify <email>`.
3. **Sign-up closes with the first account.** `MAM_SIGNUP_OPEN` unset means: open while the database holds no
   account, closed from the first one on. `MAM_SIGNUP_OPEN=1` keeps it open for everyone, `0` closes it always. If
   the first sign-up went wrong (a mistyped address), remove it and start over:
   `docker compose exec app node server/cli.js delete-user <email> --yes`.

Other commands of `server/cli.js` (run it without arguments for the list): `demote`, `delete-user`, `tier`,
`perms`, `grant`, `revoke`, `tools`, `2fa off <email>`, `sandbox preflight`, `sandbox restart <email>`,
`claude status|upgrade|auto on|off`.

## 6. Two-step sign-in

`MAM_TWOSTEP_REQUIRED` is on by default: every account must set up an authenticator app, and the first-run pages do
not finish without it. `0` makes it optional. A member who lost their phone: `server/cli.js 2fa off <email>`.

## 7. Claude

- A terminal runs unmodified Claude Code in the member's workspace. The member signs in there with their own Claude
  subscription or API key. The app guides the login.
- The server does not ask for, store or relay those credentials. They stay in the member's home volume, in the login
  file Claude Code writes. By default the app's tools in the workspace never read the token in it: they look whether
  the file is there and read the date its sign-in ends, and the terminal repair moves an expired login file aside.
  `MAM_CLAUDE_PLANS` (admit some plans only) also reads the names of the plan and its rate tier.
- The usage bars are off by default. `MAM_CLAUDE_USAGE=1` switches them on: a tool in the member's own workspace then
  reads that member's Claude login token in place and asks Anthropic's usage endpoint with it, an endpoint that is not
  part of a documented public API. Nothing is stored or sent to the app but the utilisation numbers; the request names
  no client and no message is sent to a model for it. A login made with `claude setup-token` gets no bars (the endpoint
  does not answer it). Whether your install may switch this on is between you and Anthropic.
- `MAM_CHAT_AUTH=member`: the chat runs in the member's workspace on that same login. Recommended for a self-hosted
  install. Without it the chat runs on the server and needs the operator's own Anthropic API key
  (`ANTHROPIC_API_KEY` or `MAM_ANTHROPIC_KEY_FILE`), with a monthly spend cap per member (`MAM_CHAT_MONTHLY_USD`,
  default 5; 0 = no cap).
- `MAM_CLAUDE_PLANS`: a comma list of Claude plans a member's login must be on. Empty = any plan.
- The app keeps a shared copy of Claude Code for the workspaces and checks npm for a new version every
  `MAM_CLAUDE_CHECK_HOURS` (default 6). `server/cli.js claude status|upgrade|auto on|off` controls it.

Claude Code is Anthropic's software under Anthropic's terms. It is not part of this project.

## 8. https, and the http rule

**On a home or office network, without a public name:** `MAM_LOCAL_NAME=<name> deploy/local/up.sh` (optionally
`MAM_HTTPS_PORT`, default 443). `<name>` is the host name or address the other devices type; it must reach this
machine from them (your router's DNS, a hosts file, or the machine's address). The script adds a caddy container
(`deploy/local/https.yml`) that ends TLS with a certificate from its own certificate authority and passes
everything to the stack's nginx; the base address becomes `https://<name>`. Each device must trust that authority
once: `cd dev && docker compose exec caddy cat /data/caddy/pki/authorities/local/root.crt`, imported as a trusted
root. Keep the volume `caddy_data`, or every device has to trust a new root. The first account's confirm link is in
the log then (5), not on the page. This path has been rendered by `docker compose config` and not yet run.

**With a public DNS name:** the deploy stack below.

- Plain http works on `localhost` only. With any other http address in `MAM_BASE_URL` the server refuses to start.
  Over http a browser withholds the clipboard, the microphone and pasted images, and passwords cross the network
  in clear text.
- `MAM_ALLOW_HTTP=1` starts it anyway. Use it only if you accept those costs.
- An `https://` base address turns on Secure cookies.

The deploy stack with the `caddy` profile gets a certificate from Let's Encrypt,
so it needs a public DNS name that points at the server, and ports 80 and 443 reachable from the internet.

```sh
# on the server, in the checkout
deploy/build.sh                          # builds mam-app:<stamp> + :latest and the workspace images on this machine, local tags (needs git: committed files only)
cd deploy/compose
cp env.example .env                      # then edit .env
```

In `.env`:

```
COMPOSE_PROJECT_NAME=mam
COMPOSE_PROFILES=caddy
MAM_APP_IMAGE=mam-app:latest
MAM_SANDBOX_IMAGE=mam-sandbox:latest
MAM_DOCKER_GID=<the docker group id>
MAM_DOMAIN=<your DNS name>
```

Write `deploy/compose/app.env` (mode 600) with at least `MAM_BASE_URL=https://<your DNS name>`, then
`docker compose up -d` and continue at 5.

- `deploy/build.sh` builds from committed files only (`git archive HEAD`).
- The `nginx` profile is the other edge. It expects a certificate pair and a client-certificate CA in
  `deploy/compose/certs/` and is written for a server behind a CDN proxy. Read `deploy/compose/nginx.conf` and
  `deploy/compose/README.md` before you use it.
- Pick exactly one edge profile.

## 9. Mail

Two separate things.

**Account mail** (the verify link and the forgot-password link, nothing else):

- `MAM_SMTP_URL` sends them through your SMTP server. It is an `smtps://` address with the user name and the password
  in it, host and port 465. `MAM_MAIL_FROM` is the sender.
- Unset: nothing is sent, the link goes to the app's log (`MAIL-LINK:`).
- `MAM_MAIL_IP_HOUR` (default 10) and `MAM_MAIL_TO_HOUR` (default 3) limit mails per client address and per
  recipient per hour.

**Mail from workspaces** (the `mam-mail` helper, through the `mailgw` service):

- `MAM_MAIL_BACKEND=none` is the default: disabled.
- `MAM_MAIL_BACKEND=smtp` with `MAM_MAIL_SMTP_URL` (default: `MAM_SMTP_URL`) and `MAM_MAIL_GW_FROM` (the fixed
  sender; a member only sets Reply-To, to their verified address).
- A member has it through their tier (`med`, `high`, `unlimited`) or through a grant:
  `server/cli.js grant <email> tool_mail`.
- Limits: `MAM_MAIL_PROBATION_DAYS` (default 7: a younger account sends nothing unless it holds the grant),
  `MAM_MAIL_DAY_CAP` (site-wide sends per day, 0 = none).

## 10. Settings to change on a fresh install

No default names anybody's own site: a fresh install is called `botjuicer`, shows no support address and adds no tag to a
link. Set these in the app settings:

| Setting | Default | For your own install |
|---|---|---|
| `MAM_BRAND` | `botjuicer` | your name for the site: welcome and login pages, the legal pages, account mail, the name an authenticator app shows, the home-screen shortcut |
| `MAM_MAIL_FROM` | `botjuicer <noreply@localhost>` | your sender (a real address: the default is not deliverable) |
| `MAM_SUPPORT_EMAIL` | none: the places that would show it show nothing | your address (`{mail}` in `/terms/` and `/privacy/`, and a few messages) |
| `MAM_AMAZON_TAG` | none: a cart link carries no Associate tag | your own tag, if you have one |
| `MAM_WHISPER_DIR` | none: that voice backend is off | only if you run a transcription daemon that reads a spool directory; `MAM_WHISPER_URL` is the usual backend (11) |
| `MAM_CHAT_AUTH` | unset in the code; `deploy/local/up.sh` sets `member` (`deploy/local/defaults.env`) | `member` on the deploy stack too |
| `MAM_SEAL_KEY` | unset = a key file beside the database, with a warning | 64 hex characters; it seals stored tokens (the GitHub token) |

Defaults that already fit an install of your own, and what a site with many members sets instead:

| Setting | Default | A site with paying members |
|---|---|---|
| `MAM_TIER_DEFAULT` | unset = `unlimited` (no caps, a workspace never sleeps) | `low`, `med` or `high`, or your own tiers in `MAM_TIERS`. A name that is set but unknown falls back to `low` |
| `MAM_SIGNUP_OPEN` | unset = open until the first account exists, then closed | `1` |
| `MAM_FIRST_ADMIN` | `1`: the first account of an empty database is an admin | `0` with `MAM_ADMIN_EMAILS` |
| `MAM_TWOSTEP_REQUIRED` | `1`: every account needs an authenticator app (6) | leave it on |

The install ships no terms and no privacy text: `/terms/` and `/privacy/` answer 404 until `MAM_LEGAL_DIR` names a directory with
your own `terms.md` and `privacy.md`.

A member's tier: `server/cli.js tier <email> <name>`.

## 11. Optional parts

Each is off until its settings are present.

| Part | On when | Notes |
|---|---|---|
| Sign in with Google | `MAM_GOOGLE_CLIENT_ID` and `MAM_GOOGLE_CLIENT_SECRET` | redirect address to register: `<MAM_BASE_URL>/login/oauth/google/callback` |
| Sign in with Apple | `MAM_APPLE_CLIENT_ID`, `MAM_APPLE_TEAM_ID`, `MAM_APPLE_KEY_ID`, `MAM_APPLE_PRIVATE_KEY` (all four) | needs https; `<MAM_BASE_URL>/login/oauth/apple/callback` |
| GitHub | `MAM_GITHUB_CLIENT_ID`, `MAM_GITHUB_CLIENT_SECRET` | a member may connect GitHub; git works without it |
| Account mail | `MAM_SMTP_URL` | see 9 |
| Mail from workspaces | `MAM_MAIL_BACKEND=smtp` | see 9 |
| Voice input, on your server | `MAM_WHISPER_URL` and the compose profile `whisper` (deploy stack) | a whisper.cpp server; the model is downloaded once |
| Voice input, Amazon Transcribe | `MAM_TRANSCRIBE_REGION`, `MAM_TRANSCRIBE_KEY_ID`, `MAM_TRANSCRIBE_SECRET` | needs an AWS account |
| Subscription billing | `MAM_STRIPE_SECRET_KEY` and `MAM_STRIPE_PRICE` | needs a Stripe account; without both, nothing is gated |
| Database replication | compose profile `litestream` and `MAM_LITESTREAM_URL` (deploy stack) | see 12 |
| Disk quotas for homes | `MAM_SANDBOX_HOMES`, `MAM_SANDBOX_HOMES_DEVICE` | an XFS file system mounted with `prjquota`; unset = Docker volumes without a quota |
| Memory budget | `MAM_SANDBOX_MEM_BUDGET` | a workspace start past the budget is refused; unset = no gate |
| Workspaces on a second machine | `deploy/compose/remote-sandboxes.yml`, `sandboxhost.yml`, `MAM_DOCKER_TLS_*` | a recipe exists; not documented for a stranger yet |
| Site extension | `MAM_EXT_DIR` (compose: `MAM_EXT_DIR_HOST`) | your own server and page add-on for members with the `operator` permission |
| Connect a computer | `MAM_CONNECT=1` | a member installs a small agent on their own computer; the app relays ssh to it |
| Browser in workspaces | the image variant: `dev/sandbox-build.sh --variant browser` (`deploy/local/up.sh` builds it), the tiers `med`, `high`, `unlimited` or `grant <email> tool_browser` | Chromium, headless |

On by default, with a switch to turn it off:

| Part | Off with | Notes |
|---|---|---|
| Managed tools | `MAM_TOOLS_DISABLED=<names>` | a comma list of tool names from `server/lib/tools.json` |
| Web search server in every session | `MAM_PARALLEL_URL=off` | see "What every workspace does by default" below |

### What every workspace does by default

- **No permission prompts.** Every terminal and every scheduled prompt starts Claude Code with `--permission-mode
  bypassPermissions`; `~/.claude/settings.json` in the workspace answers Claude Code's warning about that mode, and its first-run
  screens (text style, colours) are marked as done, so a member lands at the prompt. Claude Code itself is the unmodified program.
  A session therefore does what it is told, by the member or by text it reads, without asking: the workspace container is the
  boundary (`SECURITY.md`). There is no setting for this today; the options are in `sandbox/bin/claw-attach`, `sandbox/bin/mam-ops`,
  `sandbox/claude/settings.json` and `sandbox/bin/mam-refresh-home`.
- **A third party's web search server.** `mam-refresh-home` adds the keyless search server of Parallel
  (`https://search.parallel.ai/mcp`) to every member's Claude Code once, and the chat gets the same server. Members' search queries
  and the addresses of the pages they ask for go to that company, from your server's address. Its free use is rate limited and
  meant for small, personal use, and its terms are its own: read them before you host other people. `MAM_PARALLEL_URL=off` in
  `app.env` adds no server (a member who already has it keeps it until `claude mcp remove parallel`); a URL names another MCP
  server. A member can always remove or add servers in their own Claude Code.
- **Free lookups.** `mam-lookup` (in every workspace, no key) asks public services from your server's address: Wikipedia, OpenAlex
  and Crossref, arXiv, PubMed, GDELT (news), Hacker News, Stack Exchange, GitHub search, Open Library, the Wayback Machine, and any
  feed or sitemap address a session gives it. The limits of these services are per address, so all your members share them. Each has
  its own terms of use. Places come from OpenStreetMap's Nominatim, whose usage policy asks that the application names itself, that
  whoever runs it has decided to use it, at most one request a second for the whole install, and attribution: the source is off until
  you set `MAM_LOOKUP_CONTACT` (an e-mail address or a page of your install; it is sent in the User-Agent of that source only).
- **The rules file.** Every member's `~/.claude/CLAUDE.md` is `sandbox/claude/CLAUDE.md`, written again at every workspace start.
  Edit it for your install; a member's own rules are in their `~/.claude/member.md`, which the product never writes.

The Terraform under `deploy/aws/` names no account, region or domain, but its defaults are the shape of the one deployment it was
written for, and it has not been applied to another account: `deploy/aws/README.md` ("How far this recipe goes").

## 12. Data and backups

- The database is one SQLite file, `/data/mam.sqlite`, on the app's `/data` volume (`app_data`).
- A member's files are in their home volume, `<prefix>-home-u<id>` (prefix `MAM_SANDBOX_PREFIX`, default `mam`), or
  under `MAM_SANDBOX_HOMES` when that is set.
- Database: the `litestream` profile of the deploy stack restores the database when the volume is empty and then
  replicates it to `MAM_LITESTREAM_URL` (an S3-compatible address, or `file:///replica/...`). Credentials go in
  `deploy/compose/litestream.env`.
- Homes: nothing in this repository backs them up. Use your own volume or file-system backup. Members who push
  their projects to a git remote have those projects there.

## 13. Upgrade

Local stack:

```sh
git pull
deploy/local/up.sh
```

Deploy stack:

```sh
git pull
deploy/build.sh
cd deploy/compose && docker compose up -d
```

- The database is migrated when the app starts. Back it up first.
- A running workspace keeps its image until it next starts. `server/cli.js sandbox restart <email>` restarts one
  (it checks first that the workspace can start again). A restart ends that member's open terminal sessions.
- The files under `sandbox/` that the app publishes to workspaces (helpers, skills) reach running workspaces when
  the app starts, without a workspace restart.
- Replacing the app container interrupts requests for a moment. `deploy/roll.sh` exists to do it with less
  interruption; it takes the host, the checkout there and the port from flags or a site file (`deploy/site-values.sh`) and assumes
  the checkout on the host follows a git remote.

## 14. Several stacks on one machine

Give each its own `COMPOSE_PROJECT_NAME`, `MAM_SANDBOX_PREFIX`, `MAM_SANDBOX_NETWORK`, `MAM_SANDBOX_NET` (the first
two octets of the workspace address range, default `172.29`; it must not overlap your own network) and published
ports (`MAM_HTTP_PORT`, `MAM_HTTPS_PORT`).

## 15. Tests

```sh
npm ci
npm run lint && npm test
npm run gate
```

`npm run gate` needs bash, python3 and free local ports. It does not need Docker.
