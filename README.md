# botjuicer

A self-hosted workspace for tasks, a daily journal and projects, with Claude Code terminals in the browser.

Each member gets their own workspace: one Docker container with a home directory, git, tmux and Claude Code. The web
app shows the member's tasks and projects, opens terminals into the workspace, and keeps a chat beside each task.

Status: one command installs it on a machine with Docker; nobody but the author has run that yet. This file says what
works today and what does not. Read "What is ready and what is not"
before you start.

## What you get

- Tasks, events, projects and steps as one kind of item, in a tree. A calendar. A daily journal.
- Projects that are git repositories inside the member's workspace. GitHub can be connected; it is optional.
- Terminals in the browser (ttyd and tmux) that run Claude Code in the member's workspace.
- A chat per task.
- Scheduled jobs that wake the workspace and run a command or a prompt.
- Several members on one server. Every request is scoped to the signed-in member.
- An admin role, permissions per member, and resource tiers (memory, CPU, disk, idle time) per member.
- Optional parts, each off until its settings are present: sign-in with Google or Apple, mail from workspaces,
  voice input, subscription billing with Stripe, database replication, a second machine for the workspaces.

One Node service, SQLite, no build step. The front end is plain JavaScript with one vendored library (d3).

## How Claude access works

- A terminal runs unmodified Claude Code inside the member's own workspace.
- Each member signs in to Claude Code themselves, inside their workspace, with their own Claude subscription or their
  own API key. The app guides the login.
- The server does not ask for, store or relay a member's Claude credentials. They stay in the member's workspace
  home, in the login file Claude Code writes there. What the app's own tools inside that workspace read of this file:
  - By default, never the token. They look whether the file is there and read the date its sign-in ends, to show
    "connected" or to ask for a new sign-in; the terminal repair moves an expired login file aside.
  - `MAM_CLAUDE_PLANS` set (admit some Claude plans only): also the names of the plan and of its rate tier.
  - `MAM_CLAUDE_USAGE=1` (the usage bars; off by default): a tool in the member's own workspace reads that member's
    Claude login token in place and asks Anthropic's usage endpoint with it, an endpoint that is not part of a
    documented public API. Nothing is stored or sent to the app but the utilisation numbers. The request names no
    client, and no message is sent to a model for it. Whether your install may switch this on is between you and
    Anthropic.
- The chat has two modes. With `MAM_CHAT_AUTH=member` it runs in the member's workspace on the same login as the
  terminals. Without it, the chat runs on the server with the operator's own Anthropic API key (`ANTHROPIC_API_KEY`).
- Claude Code is Anthropic's software and is not part of this project. The image build installs it from npm. Your use
  of it is under Anthropic's terms, and so is each member's.

Do not share one Claude login among several people. Do not publish the images you build (see `NOTICE.md`).

## What every session does by default

An operator should know three things before giving anybody an account. `docs/self-host.md` section 11 has the details
and the switches.

- **Claude Code asks no permission.** Every terminal and every scheduled prompt starts Claude Code with
  `--permission-mode bypassPermissions`, and its first-run screens are answered for the member. Claude Code is the
  unmodified program, started with these options. A session can read, change and delete everything in the member's
  workspace, run any command there and use the network the workspace has, without asking. The workspace container is
  the boundary, not a prompt. This is not a setting today.
- **Web search goes to a third party.** Every member's Claude Code, and the chat, get the free keyless search server
  of Parallel (`https://search.parallel.ai/mcp`): search queries and the addresses of pages go to that company.
  `MAM_PARALLEL_URL=off` adds none; a URL names another server. Read that company's terms before you host other people.
- **Free lookups go to public services.** The tool `mam-lookup` in every workspace asks Wikipedia, OpenAlex, Crossref,
  arXiv, PubMed, GDELT, Hacker News, Stack Exchange, GitHub, Open Library and the Wayback Machine without a key, from
  your server's address. Places (OpenStreetMap Nominatim) work only after you set `MAM_LOOKUP_CONTACT`.

## Requirements

- A Linux machine with Docker and Docker Compose 2.20 or newer. Your user must be able to run `docker`.
- git and bash. Node.js 24 is used when it is installed (the tests need it); the install itself falls back to the
  official node image.
- Internet access during the image build.
- An authenticator app. Two-step sign-in is required for every account by default.
- For each member: a Claude subscription or an Anthropic API key of their own.

## Quick start (one machine, opened on that same machine)

One command builds both images from the checkout and starts the stack. `dev/turnkey-test.sh` proves it from a copy of
the public tree on a Docker host (install, first account, two-step, a workspace, removal); it has not yet been run by
someone other than the author on a machine of their own.

```sh
git clone <this repository> botjuicer
cd botjuicer
deploy/local/up.sh
```

It finds the group id of the Docker socket itself, writes its settings to `dev/.env`, and ends by printing the
address (`http://localhost:8180`). The first build takes several minutes. Then:

1. Open the address and create the first account. It becomes the admin, and sign-up closes after it.
2. Confirm the address: no mail server is configured, so on `localhost` the page shows the confirm link itself.
3. Set up two-step sign-in when the page asks for it.
4. Start a terminal in the app and sign in to Claude Code there.

The defaults fit an install of your own: no caps on a workspace, the chat on each member's own Claude login, sign-up
closed once the first account exists. Your own settings go in `dev/app.env` (copy lines from `dev/app.env.example`; the
file is git-ignored); run `deploy/local/up.sh` again after a change. Start with the site's name, the mail sender and a
mail server (`docs/self-host.md`, sections 9 and 10).

The full guide is `docs/self-host.md`.

## What is ready and what is not

Ready:

- **One command on one machine**: `deploy/local/up.sh` (above). Tested by `dev/turnkey-test.sh` on the author's Docker
  host only. The workspace image build and the docker group id are the likely weak points on another machine: a wrong
  `MAM_DOCKER_GID` makes every workspace start fail.
- **Defaults that name nobody.** A fresh install is called `botjuicer`, shows no support address, adds no tag to a link
  and ships no legal text: `/terms/` and `/privacy/` answer 404 until `MAM_LEGAL_DIR` names a directory with your own
  `terms.md` and `privacy.md`. `docs/self-host.md` section 10 lists what to set.
- **A second device.** Plain http is served on `localhost` only; the server refuses to start on any other http
  address. `MAM_LOCAL_NAME=<name> deploy/local/up.sh` adds https with a certificate authority of the install's own
  (each device must trust it once); `deploy/compose` does it with a public DNS name (see the guide).
- **Settings reference.** `dev/app.env.example` is the reference and `docs/configuration.md` is the same list as
  tables (generated: `node dev/make-config-doc.mjs`). A test fails when the code reads a setting the reference does
  not mention.
- **Build and roll scripts.** `dev/sandbox-build.sh`, `deploy/build.sh` and `deploy/roll.sh` name no host: they use
  this machine's Docker unless a flag, the environment or a site file (`deploy/site-values.sh`) names another.

Not ready:

- **The AWS recipe.** The Terraform under `deploy/aws/` and the `dev/` scripts that go with it name no account, region,
  domain or address, but they are one deployment's recipe: the variable defaults are that deployment's shape (two
  instances, the workspace host on), and nobody has applied it to another account. Read
  `deploy/aws/README.md` ("How far this recipe goes") before you try.
- **No release yet.** There are no versions and no upgrade notes beyond `docs/self-host.md` section 13.
- **Prebuilt images.** There are none and there will be none: they would contain Claude Code. You build them.

Security reports: see `SECURITY.md`.

## Development

```sh
npm ci
npm run lint && npm test     # Node 24
npm run gate                 # the above plus the shell and curl suites; needs bash, python3 and free ports
npm start                    # the app alone on http://localhost:3000, without workspaces
```

## Licence

MIT, see `LICENSE`. Third-party notices and the note on names and marks are in `NOTICE.md`.
