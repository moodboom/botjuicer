# Configuration

<!-- GENERATED from dev/app.env.example by `node dev/make-config-doc.mjs`. Do not edit: change the template and run it again. -->

Every setting of the app is an environment variable. This page lists all of them, section by section, as `dev/app.env.example` does:
the name, its default (empty = not set), and what it does. Put the ones you change in your env file as `KEY=value` lines
(`docs/self-host.md` says which file an install reads).

## The server

| Setting | Default | What it does |
|---|---|---|
| `MAM_PORT` | `3000` | the port the app listens on |
| `MAM_HOST` |  | the address it binds. Not set = 127.0.0.1 when MAM_BASE_URL is localhost (this machine only), else 0.0.0.0; the container image sets 0.0.0.0 (its edge is another container) |
| `MAM_EDGE_BIND` |  | set by the compose stack, not by hand: the address its edge's port is published on (MAM_HTTP_BIND). 127.0.0.1 = a request that comes through the edge came from this machine (the sign-up page may show the confirm link) |
| `MAM_DB` | `./data/mam.sqlite` | the SQLite database file (the image sets /data/mam.sqlite) |
| `MAM_BASE_URL` | `http://localhost:3000` | the public address of the site, no trailing slash. https turns on Secure cookies; the chat WebSocket checks the Origin header against it; links in account mail start with it |
| `MAM_ALLOW_HTTP` |  | 1 = start although MAM_BASE_URL is http and not localhost. The app refuses otherwise: a browser gives a plain-http page no clipboard, microphone or image paste, and passwords would travel in clear text |
| `MAM_COOKIE_SECURE` |  | Secure flag of the session cookie; not set = on when MAM_BASE_URL is https |
| `MAM_TRUST_PROXY` | `0` | how many proxy hops to trust for the client address (1 = one nginx or caddy in front: the client is the last X-Forwarded-For entry); true / yes / on = every hop (spoofable); 0 / false / empty = none. Used by the login throttle and the mail caps. A direct peer on a workspace network (MAM_SANDBOX_NET) is never trusted |
| `MAM_CSP` | `enforce` | Content-Security-Policy on the pages: enforce \| report (Report-Only header, to try a change) \| off |
| `MAM_LOG_LEVEL` | `warn` | the server's log level (fatal, error, warn, info, debug, trace) |
| `MAM_SEAL_KEY` |  | 64 hex characters: the key that seals secrets at rest in the database (a member's GitHub token, per-member credentials). Not set = a key file is made beside the database, with a warning. Set it on a real install and keep it |
| `MAM_SECRETS` |  | `npm start` only: the KEY=value file read at start (default ~/.config/my-ai-mind/secrets.env); /dev/null = read none |

## Accounts and sign-in

| Setting | Default | What it does |
|---|---|---|
| `MAM_SIGNUP_OPEN` |  | not set = sign-up is open until the first account exists, then closed (a fresh install); 1 = open to anyone; 0 = closed |
| `MAM_FIRST_ADMIN` | `1` | the first account made on an empty database is an admin; 0 = only MAM_ADMIN_EMAILS and `node server/cli.js promote <email>` make admins |
| `MAM_ADMIN_EMAILS` |  | comma list: these addresses become admin once the address is confirmed (never at sign-up alone) |
| `MAM_TWOSTEP_REQUIRED` | `1` | an authenticator app is mandatory for every account; 0 = optional |
| `MAM_SIGNUP_DAY_CAP` | `0` | new accounts per rolling 24 hours, site-wide; 0 = no cap. Over it, sign-up says to come back tomorrow |
| `MAM_CLAUDE_PLANS` |  | comma list of Claude plans a member's own Claude login must be on (the login's subscriptionType, e.g. max); empty = any plan. Only read when MAM_CHAT_AUTH=member |
| `MAM_GOOGLE_CLIENT_ID` |  | Sign in with Google: OFF and its button hidden unless both Google values are set. Redirect address to register with Google: <MAM_BASE_URL>/login/oauth/google/callback |
| `MAM_GOOGLE_CLIENT_SECRET` |  | Sign in with Google: the client secret |
| `MAM_APPLE_CLIENT_ID` |  | Sign in with Apple: the Services ID (e.g. com.example.web). OFF unless all four Apple values are set. Redirect address to register: <MAM_BASE_URL>/login/oauth/apple/callback (Apple needs https) |
| `MAM_APPLE_TEAM_ID` |  | Sign in with Apple: the team id |
| `MAM_APPLE_KEY_ID` |  | Sign in with Apple: the key id |
| `MAM_APPLE_PRIVATE_KEY` |  | Sign in with Apple: the text of the .p8 file; write a newline as the two characters \n (one line) |

## Account mail

Registration verify and forgot-password, nothing else. With no backend at all the link is written to the log (the line MAIL-LINK),
and a site on localhost also shows it on the sign-up page, to a browser on the same machine only.

| Setting | Default | What it does |
|---|---|---|
| `MAM_ACCOUNT_MAIL` | `smtp` | smtp (MAM_SMTP_URL) \| http-relay (a site that cannot send posts to one that can) \| the name of a backend a module supplies (the mailBackend hook, docs/modules.md) |
| `MAM_SMTP_URL` |  | smtps://<user>:<password>@<host>:465 of your mail provider. Not set = links are logged, not sent |
| `MAM_MAIL_FROM` |  | the From of account mail, e.g. Example <noreply@example.com>. Not set = a noreply@localhost placeholder that no provider accepts |
| `MAM_MAIL_IP_HOUR` | `10` | account mails per client address per hour (sign-up refuses; resend and forgot-password skip silently) |
| `MAM_MAIL_TO_HOUR` | `3` | account mails per recipient address per hour |
| `MAM_ACCOUNT_RELAY_URL` |  | http-relay: the receiving site's https://<host>/api/bp/v1/relay/account-mail |
| `MAM_ACCOUNT_RELAY_TOKEN` |  | http-relay: the bearer token sent (at least 32 characters; the receiving side holds the same value) |

## Name, legal pages, the page files

| Setting | Default | What it does |
|---|---|---|
| `MAM_BRAND` |  | the site's name: the welcome page, the subject and text of account mail, and (lower case, hyphens) the home-screen shortcut name; also the legal pages, the two-step issuer, the generated project context, the Connect installers and agents, and (lower case, hyphens) the user agent of GitHub calls and of the computer agent. Not set = botjuicer |
| `MAM_SUPPORT_EMAIL` |  | the contact address /terms/ and /privacy/ and a few messages show, e.g. support@example.com. Not set = none shown |
| `MAM_LEGAL_DIR` |  | a directory with terms.md and privacy.md: YOUR wording for /terms/ and /privacy/ (format: server/pages/legal.js). Not set, or a file missing = that page answers 404: the product ships no legal text. In compose set MAM_LEGAL_DIR_HOST (the host directory) in .env instead |
| `MAM_DASHBOARD_DIR` |  | serve the page files from this directory instead of the image's copy, read per request (edit and reload, no build). In compose set MAM_SPA_DIR_HOST (a checkout's journal-app/dashboard) in .env instead |
| `MAM_SPA_INLINE` |  | 1 = put app.js inline in the page instead of loading it from /app/m/<version>/ (a way back when a proxy mishandles that path; it does nothing now that the page code is several modules) |
| `MAM_NATIVE_FOLDER_NAMES` |  | 1 = a task title in another script gives a folder in that script. LEAVE OFF: Claude Code keeps its history per folder under a key in which every non-ASCII character is a dash, so two such folders under one parent would share one history. Off (default) = such a title gives the folder `project`; accents and symbols are always transliterated (Café = cafe) |
| `MAM_MINDS_ANSWERED_MIN` | `30` | the Minds view: minutes an answered session (a reply that asks nothing) stays a card |
| `MAM_CLOSE_SUMMARY_S` | `40` | closing a task with a chat: seconds to wait for the summary before the title alone is logged |

## Modules and the site extension

What is optional is a module (docs/modules.md). The in-tree ones have their own sections below.

| Setting | Default | What it does |
|---|---|---|
| `MAM_MODULES` |  | which in-tree modules (server/modules/<name>) load: not set or `all` = every one, `none`, or a comma list of directory names |
| `MAM_MODULE_DIRS` |  | modules outside the tree: colon-separated directories, each with an index.js; read by the app, cli.js and the mail gateway. In compose set it in .env together with MAM_SITE_EXT_HOST (a host directory mounted at /app/site/ext; older name of the pair: MAM_MODULE_DIRS_HOST), not in app.env |
| `MAM_EXT_DIR` |  | a site extension: a directory with server.js and dashboard/ext.js\|css, shown to members with the `operator` permission. Not set = none. In compose set MAM_EXT_DIR_HOST (host path, mounted at /ext) in .env instead |
| `MAM_EXT_SSH_DIR` | `/ext-ssh` | the extension's ssh key directory (id_ed25519 mode 0600 + known_hosts); in compose a host path mounted there |

## GitHub (an optional connected provider)

| Setting | Default | What it does |
|---|---|---|
| `MAM_GITHUB_CLIENT_ID` |  | the OAuth app's client id; both values set = members can connect GitHub |
| `MAM_GITHUB_CLIENT_SECRET` |  | the OAuth app's client secret |
| `MAM_GITHUB_API` | `https://api.github.com` | API base (GitHub Enterprise, tests) |
| `MAM_GITHUB_OAUTH` | `https://github.com` | OAuth base |
| `MAM_GIT_CLONE_PROTO` | `ssh` | how a connected repository is cloned: ssh \| https |

## Workspaces: one Docker container per member

Not setting MAM_RUNTIME = no workspaces: the journal, tasks and calendar work, terminals and member-login chat do not.

| Setting | Default | What it does |
|---|---|---|
| `MAM_RUNTIME` |  | docker = each member gets a container (the sandbox image) with a home of their own |
| `MAM_DOCKER_HOST` | `unix:///var/run/docker.sock` | the Docker API: a socket, http://host:port (the socket proxy of the compose files), or https://host:2376 (the proxy on a separate workspace host; needs the three TLS files below) |
| `MAM_DOCKER_TLS_CA` |  | file: the CA that signed the proxy's certificate (https only) |
| `MAM_DOCKER_TLS_CERT` |  | file: the app's client certificate (https only) |
| `MAM_DOCKER_TLS_KEY` |  | file: the app's client key (https only) |
| `MAM_SANDBOX_IMAGE` | `mam-sandbox:latest` | the workspace image (dev/sandbox-build.sh builds it) |
| `MAM_SANDBOX_PREFIX` | `mam` | names: container <prefix>-sandbox-u<uid>, volume <prefix>-home-u<uid>, label mam.stack=<prefix>. Two stacks on one Docker host need two prefixes |
| `MAM_SANDBOX_NETWORK` | `mam-sandbox` | the Docker network the app and the edge share with the workspaces (compose creates it); `<name>-lan` is its twin for members with the lan_access permission |
| `MAM_SANDBOX_NET` | `172.29` | compose .env: the first two octets of this stack's address range (A.B.0.0/20 restricted, A.B.16.0/20 lan); one per stack on a host |
| `MAM_SANDBOX_RUNTIME` |  | the container runtime workspaces are created with: runsc = gVisor; not set = Docker's default |
| `MAM_SANDBOX_ID_SHIFT` |  | the Docker daemon remaps user namespaces: the first subordinate uid of its remap user; 0 or not set = no remapping |
| `MAM_SANDBOX_RESOLV` |  | a resolver file on the Docker host, mounted over /etc/resolv.conf in each workspace (needed with gVisor) |
| `MAM_SANDBOX_HOMES` |  | host path of an XFS file system mounted with prjquota: homes become <path>/<prefix>-u<uid> with the tier's storage as a hard quota. Not set = named volumes, no quota |
| `MAM_SANDBOX_HOMES_DEVICE` |  | that file system's block device (the quota helper needs it), e.g. /dev/loop0, or LABEL=<label> |
| `MAM_QUOTA_PROJECT_BASE` | `100000` | XFS project id = base + uid; give each stack on a shared file system its own base |
| `MAM_SANDBOX_SHARES` |  | network shares: comma list of names; each is a Docker volume <prefix>-share-<name> the operator made on the Docker host (e.g. local driver, type=cifs), mounted at /mnt/<name> for members with the `shares` permission. In compose set it in .env (the app and the Docker proxy both read it) |
| `MAM_TIER_DEFAULT` |  | a member's tier is the one set for them (`node server/cli.js tier <email> <name>`), else this. Not set = unlimited (an install without plans); a site with plans sets low, med, high or a name of MAM_TIERS; an unknown name = low |
| `MAM_TIERS` |  | JSON {name: {memory, cpus, pids, storage, maxSessions, idle, attach, media, maxTodos, maxProjects, seats}} overriding or adding to low \| med \| high \| unlimited. 0 = no limit / never hibernate; seats = seats per project |
| `MAM_TOOLS_DISABLED` |  | site-wide switch-off for managed tools: comma list of registry names (e.g. browser,devtools); beats tier defaults and grants; applies at the next workspace start |
| `MAM_SANDBOX_IDLE_MIN` |  | idle hibernation for everyone, in minutes (0 = never); not set = each member's tier decides |
| `MAM_SANDBOX_SWEEP_S` | `300` | how often idle workspaces are looked for, in seconds |
| `MAM_SANDBOX_MEM_BUDGET` |  | e.g. 6g: the memory the host may promise to RUNNING workspaces in all (sum of tier limits); a start past it is refused (mam_host_full). Not set = no gate |
| `MAM_SANDBOX_MEM_PER` |  | e.g. 450m: what one running workspace counts against the budget instead of its tier limit |
| `MAM_SANDBOX_START_PARALLEL` | `2` | workspaces that may boot at the same moment; the rest wait in line (nothing is refused) |
| `MAM_SANDBOX_START_SETTLE_MS` | `15000` | a start keeps its slot until the workspace's agent port answers, at most this long (0 = no wait) |
| `MAM_SESSION_MIN_FREE_MB` | `512` | a NEW terminal session is refused (503 mam_low_memory) with less than this free in the workspace or on its Docker host (memory + swap); 0 = off |
| `MAM_DESCRIBE_CACHE_MS` | `15000` | how long a container's described state is reused |
| `MAM_STORE_MIRROR` |  | 1 = the workspaces run on another machine than the app: mirror the Claude Code store and the product store onto it (deploy/compose/remote-sandboxes.yml sets it) |
| `MAM_CLAUDE_STORE` |  | the shared Claude Code store, a directory (compose sets /claude-store, volume <prefix>-claude). Not set = no managed upgrades: workspaces use the copy in the image |
| `MAM_CLAUDE_CHECK_HOURS` | `6` | how often the app looks for a new Claude Code release (first look 60 seconds after start) |
| `MAM_OPENCODE_VERSION` | `latest` | Connect a model: the opencode-ai npm version `mam-model install` puts into a member's home; pin one to stop a surprise release (read when a workspace is created) |
| `MAM_SANDBOX_HOSTS` |  | reserved and not read: the workspace hosts are rows of the database (docs/design/autoscale.md) |
| `MAM_SANDBOX_AUTOSCALE` |  | 1 = a pool of workspace hosts that follows demand (docs/design/autoscale.md): a new member is placed on the host with the most room, a stopped host is started, a host is made by the host module, within the two limits below. Not set = one host, as ever. Only the default: an admin switches it in Settings, This site (or `node server/cli.js autoscale on\|off`) |
| `MAM_SANDBOX_HOSTS_MAX` | `1` | the most workspace hosts the pool may have. Only the default: an admin changes it in Settings, This site (or `node server/cli.js autoscale hosts-max <n>`), stored in the database, in force at the next decision |
| `MAM_SANDBOX_SPEND_MAX` | `0` | dollars a month the workspace hosts may cost by the app's own estimate; 0 = no ceiling is set, and then the pool ADDS NOTHING (no host is made, no stopped host is woken for a new member). Only the default: an admin changes it in Settings, This site (or `node server/cli.js autoscale spend-max <dollars>`) |
| `MAM_SANDBOX_HOST_PRICE_HOUR` |  | dollars per hour a workspace host is up, for that estimate: a number, or size=price,size=price. Not set = the host module's price if it has one, else the estimate cannot be made and a ceiling adds no host |
| `MAM_SANDBOX_HOST_PRICE_DISK_MONTH` |  | dollars a month for one workspace host's disks, whether it is up or not |
| `MAM_SANDBOX_HOST_MEMBERS_MAX` | `0` | the most members placed on one workspace host (their homes share its disk); 0 = no limit |
| `MAM_SANDBOX_HOST_EMPTY_DAYS` | `7` | a host the pool made, with no member living on it for this many days, is reported for removal |
| `MAM_SANDBOX_HOST_REMOVE` |  | 1 = such a host is removed (its machine and disks end); not set = reported only |
| `MAM_SANDBOX_MOVE_KEEP_H` | `24` | hours the old home is kept on the host a member was moved away from (the move can be undone until then) |
| `MAM_SANDBOX_REBALANCE` |  | 1 = the rule that moves members off a host that refuses starts is on by default (it never runs with auto-scale off). Only the default: an admin changes it with `node server/cli.js autoscale rebalance on\|off`, stored in the database |
| `MAM_SANDBOX_MOVES_DAY` | `4` | the most members that rule moves in 24 hours. Only the default (`node server/cli.js autoscale moves-day <n>`) |

## Settings the workspace tools read

Settings of the APP (put them in app.env) that programs inside the workspaces use. The app writes the ones that are set into the
product files it gives every workspace (settings.env), so a change reaches running workspaces with the next start of the app, without
a workspace restart. A value is plain text without spaces, quotes, $, backtick or backslash. A workspace that runs on the copy inside
its image (no product store) does not see them and has the defaults.

| Setting | Default | What it does |
|---|---|---|
| `MAM_PARALLEL_URL` | `https://search.parallel.ai/mcp` | the web search server added to every member's Claude Code and to the chat: by default the free, keyless server of a third party (Parallel), so members' search queries and the pages they ask for go to that company. `off` = no search server is added (one that a member's Claude Code already has stays until they remove it); a URL = another MCP server |
| `MAM_LOOKUP_CONTACT` |  | mam-lookup, source `place` (OpenStreetMap Nominatim): an e-mail address or a page of this install, sent in that source's User-Agent as its usage policy asks. Not set = the place source answers "not set up on this install" |
| `MAM_CLAUDE_USAGE` | `1` | the Claude usage meter (usage bars in the sidebar and the top bar). Not set = off: no bars, and nothing reads a member's Claude login or asks Anthropic for it. With it on, a tool in the member's own workspace reads that member's Claude login token in place and asks Anthropic's usage endpoint with it (GET /api/oauth/usage, an endpoint that is not part of a documented public API; whether your install may call it is between you and Anthropic). Nothing is stored or sent to the app but the utilisation numbers. A login that endpoint does not answer (one made with `claude setup-token`) gets no bars. No message is ever sent to a model for this, and the request names no client |

## The Docker proxy (server/dockerproxy.js) and the network guard (server/netguard.js)

Two small services of the compose files, each with its own environment. The proxy is the only thing that touches the Docker
socket: it lets through the requests the app's runtime makes and nothing else. The guard writes the firewall rules that keep a
workspace away from the host, the LAN and the cloud metadata address.

| Setting | Default | What it does |
|---|---|---|
| `MAM_DOCKERPROXY_PORT` | `2375` | the proxy's port |
| `MAM_DOCKERPROXY_HOST` | `0.0.0.0` | the address it binds |
| `MAM_DOCKERPROXY_TLS_CA` |  | file: the CA a client certificate must come from. All three TLS files set = mutual TLS (a proxy on a workspace host of its own, deploy/compose/sandboxhost.yml; dev/sandbox-host-certs.sh makes the files); none = plain http on an internal network |
| `MAM_DOCKERPROXY_TLS_CERT` |  | file: the proxy's own certificate |
| `MAM_DOCKERPROXY_TLS_KEY` |  | file: the proxy's own key |
| `MAM_DEV_LABEL_DIR` | `/dev/disk/by-label` | where the proxy resolves MAM_SANDBOX_HOMES_DEVICE=LABEL=<label> (the compose file mounts the host's) |
| `MAM_NETGUARD_DNS` |  | compose .env: extra resolver addresses the workspaces may query on port 53, besides those in the host's resolv.conf |
| `MAM_NETGUARD_APP_HOSTS` |  | on a workspace host apart from the app: the app host's address(es), the only ones outside that machine that may open the workspaces' terminal and chat ports |
| `MAM_NETGUARD_INTERVAL_S` | `30` | how often the guard checks that its rules are still in place and first |
| `MAM_NET_UP_MBIT` | `20` | compose .env: upload cap per workspace toward non-private addresses, Mbit/s; 0 = no cap |

## Terminals

| Setting | Default | What it does |
|---|---|---|
| `MAM_CLAW_URL` | `/claw/` | the path the terminals are served under (the edge proxies it to the workspace's ttyd) |
| `MAM_TTYD_WAIT_MS` | `8000` | after a workspace start or wake: wait up to this long for its terminal server before the pane shows it; 0 = no wait |

## Chat

The chat of a task runs either on a key of yours (the local bridge) or, with MAM_CHAT_AUTH=member, inside the member's own
workspace on the member's own Claude login.

| Setting | Default | What it does |
|---|---|---|
| `MAM_CHAT_AUTH` |  | member = chat runs in the member's workspace through its agent (mam-chatd); not set = the local bridge |
| `ANTHROPIC_API_KEY` |  | local bridge: your Anthropic API key (or use the key file below) |
| `MAM_ANTHROPIC_KEY_FILE` |  | local bridge: a file holding the key |
| `MAM_CLAUDE_BRIDGE` |  | local bridge: the program started per chat (default journal-app/bin/bp-claude-bridge) |
| `MAM_SECRETS_DIR` |  | local bridge: passed through to the bridge process |
| `MAM_CHAT_ENV_PASS` |  | local bridge: extra environment variable names the bridge process may inherit (an allowlist otherwise) |
| `MAM_CHAT_MAX_USD` |  | local bridge: spend cap of one turn (not set = the bridge's default) |
| `MAM_CHAT_MONTHLY_USD` | `5` | per-member monthly spend cap on your key; 0 = unlimited |
| `MAM_CHAT_ROOT` |  | the directory chats run in (default <directory of MAM_DB>/chat) |
| `MAM_CHAT_TURN_S` | `180` | a turn silent (no output) for this long is stopped |
| `MAM_CHAT_TURN_MAX_S` | `1800` | the longest a busy turn may run in all |
| `MAM_CHAT_IDLE_S` | `900` | an idle warm chat process is ended after this long |
| `MAM_CHAT_ONESHOT_S` | `200` | timeout of a blocking one-shot question (compaction, the chat REST route) |
| `MAM_CHAT_PING_S` | `25` | WebSocket ping interval |
| `MAM_CHAT_TOOLS_URL` |  | the address the workspace agent calls the chat tools at (default <MAM_BASE_URL>/api/bp/v1/chat-tools) |
| `MAM_CHATD_PORT` | `7682` | the workspace agent's port |
| `MAM_CHATD_WAIT_S` | `120` | how long a chat turn waits for a cold workspace's agent |
| `MAM_CHATD_POLL_MS` | `300` | poll interval of that wait |
| `MAM_CHATD_URL` |  | tests: one fixed agent address (http://host:port) for every member, no workspace start |
| `MAM_CHATD_SECRET` |  | tests: one bearer secret for every member. In a real install each member has their own, sealed in the database, and the app hands it to that member's workspace under this name |
| `MAM_OPS_RETRY_MS` | `2000` | tests: the delay between retries while a workspace's agent restarts onto a new product version |

## Voice and media

| Setting | Default | What it does |
|---|---|---|
| `MAM_WHISPER_URL` |  | voice input: a whisper.cpp server, e.g. http://whisper:8080 (compose profile `whisper`). Not set = the spool-directory daemon below, or the voice-aws module when that is configured (this URL wins when both are) |
| `MAM_WHISPER_DIR` |  | voice input without a URL: the directory a local whisper daemon reads recordings from. Not set = that backend is off |
| `MAM_WHISPER_PORT` | `8763` | that daemon's port on 127.0.0.1 |
| `MAM_MEDIA_DAILY_MIN` | `120` | per-member daily budget of transcribed minutes for files (mam-transcribe, the chat's media tool); 0 = unlimited |

## The mail gateway for workspaces (server/mailgw.js, compose service `mailgw`)

Lets a member's session send mail (`mam-mail`) without holding any mail credential. Read by the mailgw service; the caps are read
by the app.

| Setting | Default | What it does |
|---|---|---|
| `MAM_MAIL_BACKEND` | `none` | smtp \| none \| the name of a backend a module supplies. none = sends answer 503. A backend may be admin-only: then only members with the admin permission may send |
| `MAM_MAIL_SMTP_URL` |  | backend smtp: the SMTP address (default MAM_SMTP_URL), e.g. smtps://... of your provider |
| `MAM_MAIL_GW_FROM` |  | backend smtp: the FIXED From of member mail (default MAM_MAIL_FROM); a member only sets Reply-To, and only to their own verified address |
| `MAM_MAILGW_PORT` | `7690` | the gateway's port |
| `MAM_MAILGW_HOST` | `0.0.0.0` | the address it binds |
| `MAM_MAIL_DAY_CAP` | `0` | accepted sends per UTC day across all members; 0 = no site cap |
| `MAM_MAIL_PROBATION_DAYS` | `7` | accounts younger than this send nothing unless they hold the tool_mail grant or unlimited_tools; 0 = no probation |
| `MAM_MAIL_TEST_PER_DAY` |  | acceptance tests only (dev/docker-live.sh): overrides the per-day number of the tool registry |

## Scheduled jobs and Connect a computer

| Setting | Default | What it does |
|---|---|---|
| `MAM_JOBS_CONCURRENT` | `2` | scheduled jobs: at most this many job starts per 30-second tick across the site (each may wake a workspace) |
| `MAM_CONNECT` |  | 1 = the Connect-a-computer relay is on (a member's own machine reachable from their workspace); not set = off, its routes answer 404 |
| `MAM_CONNECT_LOG` | `1` | 0 = do not keep the relay's lines in connect.log beside the database (kept by default: 2 MB and one previous file) |
| `MAM_CONNECT_PING_S` | `25` | the relay's WebSocket ping interval |

## Module billing-stripe (server/modules/billing-stripe)

Subscriptions through Stripe. No secret key or no price = billing is OFF and nothing is gated. The module's README has the set-up.

| Setting | Default | What it does |
|---|---|---|
| `MAM_STRIPE_SECRET_KEY` |  | a restricted key (Checkout Sessions, Customers, Subscriptions, Customer portal: write) |
| `MAM_STRIPE_WEBHOOK_SECRET` |  | the signing secret of the endpoint https://<site>/api/bp/v1/stripe/webhook. REQUIRED with the key and the price: the server refuses to start without it (the payment gate would never hear of a cancelled or unpaid subscription) |
| `MAM_STRIPE_PRICE` |  | the recurring Price id |
| `MAM_STRIPE_PRICE_LABEL` | `$20` | the price as the screens show it |
| `MAM_STRIPE_TRIAL_DAYS` | `14` | free days of a member's FIRST subscription only |
| `MAM_STRIPE_TRIAL_CAP` | `0` | most free trials open at once; 0 = no cap |
| `MAM_STRIPE_PORTAL_TRIAL` |  | id (bpc_...) of a Customer portal configuration that cancels at once: used for a member still in the free period, so a cancel there does not leave the rest of the free days open. Not set = the default portal for everybody |
| `MAM_STRIPE_MANAGED` | `nonhome` | Managed Payments (Stripe is the seller): nonhome = unless the visitor's country is a home country \| all \| off \| home (never managed, only home countries may buy) |
| `MAM_STRIPE_HOME_COUNTRIES` | `US` | comma list of ISO country codes sold through plain Stripe |
| `MAM_STRIPE_API` | `https://api.stripe.com` | API base; tests point it at a stand-in server |

## Module amazon (server/modules/amazon)

| Setting | Default | What it does |
|---|---|---|
| `MAM_AMAZON_TAG` |  | the Amazon Associates tag a cart link carries unless the member saved their own. Not set or empty = none |

## Module voice-aws (server/modules/voice-aws)

Voice input and file transcription through Amazon Transcribe. On when the region is set (and MAM_WHISPER_URL is not).

| Setting | Default | What it does |
|---|---|---|
| `MAM_TRANSCRIBE_REGION` |  | the AWS region, e.g. us-east-1 |
| `MAM_TRANSCRIBE_KEY_ID` |  | access key id of an IAM user that may only transcribe (deploy/aws/transcribe.tf makes one) |
| `MAM_TRANSCRIBE_SECRET` |  | its secret |
| `MAM_TRANSCRIBE_LANG` | `en-US` | one language code, or a comma list of two or more to let the service identify the language |
| `MAM_TRANSCRIBE_ENDPOINT` |  | tests: another origin for the service |

## Module host-aws (server/modules/host-aws)

With the workspaces on an EC2 machine of their own: the app stops that machine when no workspace runs and starts it on demand.

| Setting | Default | What it does |
|---|---|---|
| `MAM_SANDBOX_HOST_INSTANCE` |  | the instance id; not set = the module does nothing |
| `MAM_SANDBOX_HOST_REGION` |  | its region |
| `MAM_SANDBOX_HOST_KEY_ID` |  | access key id of an IAM user that may only start, stop and describe that instance |
| `MAM_SANDBOX_HOST_SECRET` |  | its secret |
| `MAM_SANDBOX_HOST_IDLE_MIN` | `10` | minutes without a running workspace before the machine is stopped |
| `MAM_SANDBOX_HOST_WAIT_S` | `50` | how long a request waits for the machine to come up |
| `MAM_SANDBOX_HOST_EC2_ENDPOINT` |  | tests: another origin for the EC2 API |
| `MAM_SANDBOX_HOST_TEMPLATE` |  | the pool (MAM_SANDBOX_AUTOSCALE): the id of the launch template further hosts are made from; not set = the module makes no host |
| `MAM_SANDBOX_HOST_SLOTS` |  | the places a further host can be made in, comma-separated name=eni-id=private-address=net (net = the first two octets of that host's workspace addresses); deploy/aws/sandbox_pool.tf prepares them |
| `MAM_SANDBOX_HOST_PROXY_PORT` | `2376` | the docker proxy's port on a host of the pool |

## Module mail-ses (server/modules/mail-ses)

Member mail through Amazon SES (the gateway's smtp backend) with bounce and complaint handling.

| Setting | Default | What it does |
|---|---|---|
| `MAM_MAIL_SES_CONFIGURATION_SET` |  | the SES configuration set for member mail: every send carries it and a tag with the member's id |
| `MAM_MAIL_FEEDBACK_TOPIC` |  | the SNS topic ARN allowed to post to /api/bp/v1/ses/feedback (a bounce or complaint suspends that member's mail); not set = the route refuses everything |

## Set by the app inside each workspace (never set these yourself)

The app hands every workspace its own values when it creates the container. They are listed so that each name the code reads has
a place here.

| Setting | Default | What it does |
|---|---|---|
| `MAM_GIT_NAME` |  | the member's display name, for git commits made in the workspace |
| `MAM_GIT_EMAIL` |  | the member's address, for git commits |
| `MAM_TTYD_CREDENTIAL` |  | the member's own terminal credential (the edge checks it) |
| `MAM_TOOL_PACKS` |  | the tool packs enabled for this member (`mam-tools` shows them) |
| `MAM_TOOL_BROWSER` |  | 1 in the browser variant of the workspace image |
| `MAM_JOB` |  | inside a scheduled job's run: the job's name |
| `MAM_MAIL_URL` |  | mam-mail: the gateway's address (the three mail names are set only while the mail tool is enabled) |
| `MAM_MAIL_CREDENTIAL` |  | mam-mail: the member's own credential |
| `MAM_MAIL_UID` |  | mam-mail: the member's id |
| `MAM_MEDIA_URL` |  | mam-transcribe: the app's address (set when the site has a transcription service) |
| `MAM_MEDIA_CREDENTIAL` |  | mam-transcribe: the member's own credential |
| `MAM_MEDIA_UID` |  | mam-transcribe: the member's id |
| `MAM_SCHEDULE_URL` |  | mam-schedule: the app's address (set while the schedule tool is enabled) |
| `MAM_SCHEDULE_CREDENTIAL` |  | mam-schedule: the member's own credential |
| `MAM_SCHEDULE_UID` |  | mam-schedule: the member's id |
| `MAM_CALENDAR_URL` |  | mam-calendar and mam-task: the app's address |
| `MAM_CALENDAR_CREDENTIAL` |  | mam-calendar and mam-task: the member's own credential |
| `MAM_CALENDAR_UID` |  | mam-calendar and mam-task: the member's id |
| `MAM_CONNECT_URL` |  | mam-connect: the relay's address (set when MAM_CONNECT is on) |
| `MAM_CONNECT_CREDENTIAL` |  | mam-connect: the member's own credential |
| `MAM_CONNECT_UID` |  | mam-connect: the member's id |
| `MAM_AMAZON_URL` |  | mam-amazon: the app's address (set while the amazon tool is enabled) |
| `MAM_AMAZON_CREDENTIAL` |  | mam-amazon: the member's own credential |
| `MAM_AMAZON_UID` |  | mam-amazon: the member's id |

## Read by the programs inside a workspace (sandbox/bin): paths and test switches

None of these is needed in an install: each has a working default, and most exist so that the tests can point a program at a
stand-in. They are environment variables of the workspace, not of the app.

| Setting | Default | What it does |
|---|---|---|
| `MAM_CHATD_HOST` | `0.0.0.0` | mam-chatd (the workspace agent): the address it binds |
| `MAM_CHATD_HOT_MS` | `10000` | mam-chatd: how often an installed agent looks for a new product version to restart onto |
| `MAM_CHATD_WORK_QUIET_S` | `900` | mam-chatd: a session with no sign of work for this long no longer counts as working |
| `MAM_CHATD_WAIT_MAX_S` | `1800` | mam-chatd: the longest a session may count as waiting on its own background command |
| `MAM_CHATD_PROC` | `/proc` | mam-chatd, tests: the process tree it scans |
| `MAM_OPS` |  | mam-chatd: the mam-ops program it runs (default: the one of the product version in use) |
| `MAM_PRODUCT_STORE` | `/opt/mam/claude/product` | mam-chatd, tests: where product versions are kept |
| `MAM_PRODUCT_IMAGE` | `/opt/mam/image` | mam-chatd, tests: the product copy the image carries |
| `MAM_SHIM_DIR` | `/usr/local/bin` | mam-refresh-home: where the image's command shims are |
| `MAM_ANTHROPIC_API` | `https://api.anthropic.com` | mam-ops, tests: the API base its Claude usage read calls |
| `MAM_TEST_RELOCATE_EXIT` |  | mam-ops, tests: end a folder move at a named point |
| `MAM_MODEL_KEEP_MS` | `3000` | mam-model: base delay of its keep-alive loop |
| `MAM_MODEL_BASE_PORT` | `21000` | mam-model: the forward to connection N listens on this port + N (tests give each run its own) |
| `MAM_CONNECT_BIN` |  | mam-model: the mam-connect program it uses (default: the one beside it) |
| `MAM_INBOX_CONFIG` |  | mam-inbox: the member's mail account file (default ~/.config/mam/inbox.json, mode 0600) |
| `MAM_INBOX_SSH` | `ssh` | mam-inbox, tests: the ssh program of its tunnel |
| `MAM_LOOKUP_BASE` |  | mam-lookup, tests: request every source at <base>/<source>/... |
| `MAM_FIRECRAWL_API` | `https://api.firecrawl.dev` | mam-firecrawl, tests: the API base |
| `MAM_FIRECRAWL_MCP_URL` |  | mam-firecrawl, tests: the hosted server's address |
| `MAM_FIRECRAWL_CONFIG` |  | mam-firecrawl: the member's key file |
| `MAM_FIRECRAWL_PACK` |  | mam-firecrawl: the pack folder (default ~/.local/share/mam/firecrawl) |
| `MAM_FIRECRAWL_SETTINGS` |  | mam-firecrawl: the Claude Code settings file it edits (default ~/.claude/settings.json) |
| `MAM_FIRECRAWL_TMUX_SOCKET` |  | mam-firecrawl, tests: a private tmux server name |
| `MAM_FIRECRAWL_URL_WAIT` |  | mam-firecrawl, tests: seconds to wait for the sign-in address |
| `MAM_FIRECRAWL_FINISH_WAIT` | `40` | mam-firecrawl, tests: seconds to wait for the sign-in to finish |
