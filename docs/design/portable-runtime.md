# Portable runtime: Docker everywhere (2026-11-04)

## Goals
1. **Multi-user**: each user gets a dedicated container that manages their ToDos and projects through tmux sessions.
2. **A single-host install**: one person's own use runs in containers on one self-hosted machine (LAN).
3. **A hosted install**: one container per member on a cloud host, CPU/memory/storage sized by tier.
4. **1..n tmux sessions per project**; performance tests decide whether tiers cap the session count
   (e.g. a "small" tier limited to N sessions).
5. **Minds**: every todo and every tmux session is a "mind" in the UI, with an animated mascot. A todo with no chat
   running is a **resting** mind.
6. **Portability**: the same design on a self-hosted machine, AWS, and Azure/GCP if ever needed.

## Decision: plain Docker on VMs, one backend, everywhere
The sandbox is one OCI image wherever it runs. The app drives Docker Engine directly on one or more **sandbox hosts**
(one self-hosted machine; EC2 or any cloud VM for a hosted install). No ECS/Fargate, no EFS, no per-cloud backend.
Fargate (the earlier plan of 2026-10-05) is dropped: its strengths (scale to zero, microVM isolation, no hosts) are
replaced by idle hibernation of containers, gVisor, and a small host scheduler. It can return later as a second backend
behind the same interface if scale-to-zero or isolation ever justify it (P1 made that cheap).

Why: one code path on every host; ~1–3 s starts from a cached image (vs 30–90 s Fargate), so minds wake from rest fast;
real per-user storage quotas on the host filesystem (EFS has none); tier limits are plain docker flags; dense packing.
Running cost came out about even between Fargate and a few EC2 hosts at the expected load, so cost does not decide it; the trade is
ops work vs cold starts + no quotas + per-cloud code. Kubernetes rejected for now (a paid control plane on top, far more ops weight).

What we take on: capacity (hosts cost money idle: floor = one host), placement + moves across hosts, isolation (shared
kernel → gVisor), host failure (recover from snapshots/backups, no HA), Docker API security (root-equivalent), host patching.

## Assessment of the starting point (2026-11-04)
Portable already: the SPA (zero AWS), mail (SMTP), SQLite (+ Litestream on any S3-API/file target), env-only config, the
sandbox image, the nginx edge. AWS-coupled, all in the sandbox subsystem: ECS RunTask/Describe/Stop + EC2 ENI lookup
(`server/lib/sandbox.js`), EFS access point + task definition per member (`provision.js`), the `arn` / `{access_point,
task_def}` / `awsConfigured()` leaks; ttyd (7681) unauthenticated, trusting the AWS security group. The exec channel was
ECS Exec — **removed in P1**. The legacy LAN ssh bridge (`bridge.js`, `MAM_CLAW_UPSTREAM`, admin-only) was a third
ad-hoc backend: **retired 2026-11-04** (LAN host list, Windows/WoL, `MAM_CLAW_UPSTREAM`, the stuck/mem/detach/kc sweeps; `bridge.js` now runs the project/claw ops inside the member's own sandbox over this same exec channel (2026-11-05: `run_remote` in `bp-project-bridge`, chunked scripts + sliced output; `transcribe`/`claude_usage` remain on the developer's machine only), see the journal-claw skill).

## Design
1. **Runtime** `server/lib/runtime/`: `provision(uid)`, `ensure(uid)` → `{id, host, status, address}`, `describe`, `stop`,
   `running()`, with ONE docker backend: Engine API over `node:http` (unix socket for a local host, mutual-TLS TCP for remote
   hosts), no new dependency. Container `mam-sandbox-u<uid>`, home volume `mam-home-u<uid>`, internal network, reached by
   name/address. Neutral ids everywhere (no `arn`), `runtime.configured()`.
2. **Hosts + placement**: `MAM_SANDBOX_HOSTS` = list of {name, docker endpoint, capacity}. A member is assigned a host at
   provisioning (most free memory) and stays there (their home volume lives there); assignment in the DB. Moving a member =
   stop, copy volume, reassign (an admin CLI op). One host is the normal case for a long time.
3. **Tiers** `{memory, cpus, pids, storage, maxSessions, activeHours?}` per subscription, applied as docker flags +
   storage quota; **the app enforces `maxSessions` at session start** (never rely on the OOM killer, which kills a Claude
   session mid-work). Memory, not vCPU, is the binding resource (Claude Code ≈ 200–400 MB RSS per session, mostly waiting
   on the API). Storage minimum realistically 1–5 GB (node_modules, `~/.claude` transcripts, git history), not 100 MB.
4. **Storage quotas**: homes on an XFS filesystem with project quotas (one project per member directory, bind-mounted) —
   chosen in P3 by test (loop volumes do not work with Docker's local driver).
5. **Exec + chat through the in-sandbox agent** (`mam-chatd`, 7682, per-member bearer): `/exec`, `/turn`, `/status`,
   `/attention` (built). The agent's per-session state (asking/working/idle) drives each mind's mascot.
6. **Every sandbox port authenticated**: ttyd gets a per-member credential injected by nginx after auth_request; the
   network is defense in depth, not the boundary.
7. **Isolation**: non-root, cap-drop ALL, no-new-privileges, memory/cpu/pids limits, no host mounts except the member's
   home; `MAM_SANDBOX_RUNTIME=runsc` (gVisor) on hosts of a hosted install. The Docker API only via a restricted proxy (local) or
   mutual TLS (remote); never an open port. **Egress (as built):** a sandbox has the internet but no private networks / docker host;
   the `lan_access` permission puts it on the `<net>-lan` bridge instead (LAN yes, 169.254/16 never). Enforced by the compose
   `netguard` service (`server/netguard.js`, host iptables, chains `MAM-<PREFIX>` + `-IN`, kept on exit); node-app skill "Sandbox egress".
8. **Hibernation**: the idle sweep stops idle containers (state stays on the home volume); a resting mind's first chat
   wakes the container in seconds.
9. **Packaging**: `deploy/compose/` all-in-one (app + nginx, or Caddy auto-TLS when not behind Cloudflare; socket proxy;
   optional Litestream); images via `docker buildx` to any registry (`MAM_APP_IMAGE`, `MAM_SANDBOX_IMAGE`), multi-arch;
   secrets = an env file (wherever it comes from); `MAM_LITESTREAM_URL` any S3-compatible URL or path. AWS = Terraform
   for EC2 hosts + network + SES + backups only (`deploy/aws/`).

## Minds (UI)
A mind = a todo (resting until a chat runs) or a tmux session. Mascot states map from the agent: resting / idle / working /
asking. Many animated mascots on one page: one shared animation loop, pause off-screen (IntersectionObserver), honor
prefers-reduced-motion.

## Open questions
- Host scheduling details: capacity accounting, when to add a host, moving members.
- Host failure: snapshot/backup cadence and restore time objective.
- gVisor overhead on Claude Code + builds (measured in P-perf).
- The member's Claude plan may cap parallel sessions before our tier does (one Pro/Max login for all sessions) — say so
  in tier marketing.
- Storage quota mechanism (XFS project quotas vs loop volumes).

## Phases (one session + one gate each)
- **P1 (BUILT 2026-11-04)** exec through the agent (`/exec`); aws CLI + session-manager-plugin out of the app image.
- **P2 Docker runtime (BUILT 2026-11-04; verified end to end on a staging stack by `dev/docker-live.sh`)** `server/lib/runtime/` docker backend (local socket first), container + home volume lifecycle,
  hardening flags, neutral ids/marker (migrate rows), multi-arch sandbox image built on the build host; DELETE the ECS/EFS code,
  `@aws-sdk/*`, `dev/aws-live.js`. A staging stack on the build host.
  As built: stop = remove the container (the volume keeps the state), so each start applies the current image + limits; the address
  is the container IP on the shared network (no DNS needed in nginx). arm64 is dropped: every host is x86_64, so images build natively on
  the build host with `deploy/build.sh`; no qemu, no CodeBuild. All sandboxes
  share one bridge network, so isolating them from each other's ttyd is part of P4.
- **P3 Tiers + quotas (BUILT 2026-11-04)** tier model, docker limits, storage quota mechanism, app-enforced maxSessions.
  Chosen by test: **XFS project quotas** (homes = bind-mounted dirs on an XFS fs mounted prjquota; a one-shot helper container with
  CAP_SYS_ADMIN + CHOWN + the block device sets the quota; the member's df shows it). Rejected: loop volumes (Docker's local driver
  cannot loop-mount), ext4 project quota (needs a reformat), polling volume sizes (`/system/df` too slow). Tier numbers are placeholders
  for P-perf. Open: the one-time XFS setup on each host (on EC2: an EBS data volume formatted XFS; on a single-host install: the operator's call).
- **P4 Security (PARTLY BUILT 2026-11-04)** ttyd credential via nginx, socket proxy, remote hosts over mutual TLS, gVisor (ask before installing
  `runsc` on any host).
  Built + verified end to end on a staging stack (docker-live.sh 26/26): ttyd basic auth with a per-member credential derived from the chatd
  secret, injected by nginx after auth_request (a neighbour on the sandbox network gets 401); `server/dockerproxy.js` as the only
  holder of the Docker socket (allowlisted endpoints on this stack's names; create bodies must be exactly the sandbox or
  quota-helper shape). Open: mutual TLS to remote hosts (moved to P5 with MAM_SANDBOX_HOSTS); gVisor (tried on a remote sandbox host and switched off, docs/design/sandbox-host.md step 7; on a single-host install `runsc` is not
  installed - ask the operator first; then MAM_SANDBOX_RUNTIME=runsc, which the proxy already pins).
- **P5 Multi-host - WON'T DO:** one Docker host per deployment, scaled vertically (resize the box; one EC2 holds
  ~100+ active sessions at 32-64 GiB). Revisit only if one box cannot hold the members. Mutual TLS to remote docker hosts goes with it.
  The model stays ONE container per member with all their tmux sessions inside it (not one per session).
- **P-perf** measure memory/CPU per Claude session, builds, gVisor overhead, wake time; set tier limits.
  First numbers (a single-host install, small-tier flags): cold container → ttyd answering ≈ 0.3 s; the API-level wake (stop →
  claw/start → RUNNING) ≈ 0.3 s; an idle sandbox (ttyd + mam-chatd) ≈ 16 MiB. Still open: RSS per Claude session needs a LOGGED-IN
  session (without one `claude` exits in a detached tmux pane), so it waits for a Claude login in a staging sandbox.
- **P6 Minds UI (BUILT 2026-11-04)** todos + sessions as minds, resting state, per-mind mascot (shared loop, off-screen pause).
  As built: `GET minds` (node-app) + the SPA `🧠 minds` view (journal-app "Minds view"); one poll loop per view, cards keep their rig,
  off-screen cards pause their CSS animations. Open: each rig keeps its own blink timer (mascot.js is maintained in another repository);
  live `working`/session states need a logged-in Claude in a sandbox to see end to end (unit-tested server side).
- **P7 Packaging + deploy (BUILT 2026-11-04)** `deploy/compose` all-in-one (nginx|caddy profiles),
  registry-agnostic images (`deploy/build.sh`), EC2 as sandbox host.
  As built: `deploy/compose/` (compose.yml, nginx.conf, Caddyfile, litestream.yml, env.example, README) replaced `dev/compose.prod.yml` +
  `dev/nginx/prod.conf` + `dev/litestream.yml`; `dev/app-deploy.sh` ships it; `deploy/aws/app.tf` gained the XFS prjquota EBS homes volume
  (validated, not applied). Verified end to end on the build host under a throwaway compose project: `docker-live.sh` 27/27 via nginx and via caddy.
  The ECS / EFS infrastructure of the earlier plan was removed from the Terraform the same day; `infra/` renamed `deploy/aws/`. The LAN ssh bridge is retired.
  Open: multi-arch
  build (qemu binfmt on the build host, the operator's call), Caddy behind real DNS (untested with Let's Encrypt).

## Where it is developed
The build host (docker 27, x86_64, 4 cores / 3 GiB at the time — room for 1–2 sandboxes; heavier personal use needs a bigger host): a
SEPARATE compose project (dev/compose.yml, its own volume and port) is staging, beside a stack running deploy/compose since
2026-11-04. XFS homes are not set up there (only if
needed for parity; volume mode runs the same code path minus the quota, and the admin's account has unlimited_disk).
smtp4dev on the same host catches dev mail.

- **2026-11-11 note:** the bash project bridge (`journal-app/bin/bp-project-bridge`, `MAM_PROJECT_BRIDGE`) named above was deleted by bridge-port step 4; `bridge.js` now calls the sandbox's `mam-ops` directly (`docs/design/bridge-port.md`).
