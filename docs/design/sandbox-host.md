# Sandbox host: member workspaces on their own machine

Members run arbitrary code in their workspaces. On a single machine those containers share the host with the app, the database and the
instance role that can read every secret of the deployment (the SSM parameters under its prefix, `MAM_SSM_PREFIX`). A container escape
(shared kernel, runc) is then a total loss. The AWS deploy therefore splits into two machines, as cheaply as possible, so growth is not
"more money". This reverses the "one Docker host per deployment" half of docs/design/portable-runtime.md P5 for the AWS deploy only, and
for security, not scale: still ONE sandbox host, just not the app's. A single-host install stays one machine.

Starting point (node-app skill "Subscriber sandbox isolation"): a sandbox has no capabilities, no docker socket, cannot reach the
metadata service, the host, the VPC or another member. What remains is the kernel.

## Shape

| | A = app host (`mam-app`) | B = sandbox host (`mam-sandbox-host`) |
|---|---|---|
| Runs | edge, app, mail gateway, litestream, SQLite | member sandboxes, dockerproxy, netguard, nothing else |
| Role | secrets, DB replica, image registry, mail | pull our images + be managed. No secret, no bucket, no parameter |
| Reachable from | the CDN on :443 | A only (security group), nothing from the internet |
| Size | small (`app_instance_type`, 2 GB is enough) | sized to the members (`sandbox_host_instance_type`) |
| State | the database | member homes (the XFS homes volume) |

An escape on B reaches: other members' homes on that box (the same blast radius a kernel escape has on one machine, minus everything of
ours), our two images (already inside every sandbox, plus the app image's server source: no secrets live in it), and a role that can do
nothing.

### B's role, exactly
- ECR: `GetAuthorizationToken`; pull on `mam-sandbox*` and `mam-app` (dockerproxy + netguard run from the app image until a slim host
  image exists: see Open).
- Session Manager, the minimum: `ssmmessages:*Channel`, `ec2messages:*`, `ssm:UpdateInstanceInformation`. NOT the managed
  `AmazonSSMManagedInstanceCore` policy: that one carries `ssm:GetParameter(s)`, i.e. the secrets.
- IMDSv2, hop limit 1: a container on B cannot reach even this role. (A needs hop limit 2 for the app container; B has no such need.)

### Network
- Same VPC, public subnet, auto-assigned public IP for the members' own internet egress (no NAT gateway). The security group admits
  NOTHING from the internet.
- A reaches B on the docker proxy port (2376, mutual TLS) and on the sandboxes' ttyd / chatd (7681-7682).
- B's sandboxes live in their OWN address range (`sandbox_host_net`, default `172.30`, = `MAM_SANDBOX_NET` on B): A's app and edge sit on
  A's own 172.29 bridges, so the same range on B could never be reached from them. A VPC route sends B's range to B's interface (source /
  destination check off on B), so the app and the edge keep dialing `sandbox-ip:port` and `clawAuthz` / `chat/remote.js` do not change.
- netguard on B lets only A's private address (`MAM_NETGUARD_APP_HOSTS`) open ttyd / chatd from outside the machine.
- A sandbox reaches the app only through the public site (media, schedule and chat tools use `MAM_BASE_URL`): no private path from B to
  A is opened. Sandbox -> A's private address is dropped by netguard (private ranges) and by A's security group.

## Cost
Price in a burstable instance family is proportional to memory, and workspaces are what use memory, so a member costs the same on either
layout. The split adds one small machine (A) and one public IPv4. Stopping B while no workspace runs is the saving: a stopped instance
costs only its disks, and the price is a cold start for the first member in.

## How it is built
1. **B exists**: `deploy/aws/sandbox_host.tf` behind `sandbox_host_enabled`: role, security group, instance (docker, xfsprogs, compose
   plugin), outputs (`sandbox_host_instance_id`, `sandbox_host_private_ip`, `sandbox_host_net`).
2. **The app drives B's Docker over mutual TLS.** B runs `deploy/compose/sandboxhost.yml` (dockerproxy on B's private address, netguard,
   the two sandbox bridges). `dev/sandbox-host-certs.sh` makes our own CA, a server pair for B (`MAM_DOCKERPROXY_TLS_*`) and a client pair
   for the app (`MAM_DOCKER_TLS_*`); the app sets `MAM_DOCKER_HOST=https://<B>:2376`. `server/lib/runtime/engine.js` speaks to an
   endpoint, not a socket.
3. **Reaching sandboxes across hosts**: the VPC route for B's range, the security-group rules A -> B, netguard's app-host exemption
   (Network above).
4. **Homes on B**: the terraform switch `homes_on_sandbox_host` attaches the XFS homes volume to B instead of A.
   `dev/sandbox-host-deploy.sh` mounts the volume labelled `mam-homes` at /srv/mam-homes with prjquota and writes `MAM_SANDBOX_HOMES*`,
   so the proxy runs in homes mode (one quota directory per member, created through the quota helper over the docker API). Without the
   volume B runs in named-volume mode (one docker volume per member home). The homes device is `LABEL=mam-homes` on both sides (the
   proxy resolves `/dev/disk/by-label` per call), and docker on B waits for the homes mount. Snapshots follow the volume's `Snapshot` tag.
   `homes_rehearsal_snapshot` attaches a copy made from a snapshot to B, to prove homes mode on real data without taking it from anyone.
5. **The stores on B**: the Claude Code store and the product store (which carries `sandbox/` changes) are volumes the app writes on its
   own host. With `MAM_STORE_MIRROR=1` (`server/lib/storeMirror.js`) the app mirrors both onto B's volume through a store helper (a
   container on the base image, root with no capability, on the sandbox network, holding only that volume): Claude Code is installed ON
   B, the product bundle travels as archive arguments. It syncs at boot, after every local change, periodically while failed, and each
   time B comes up; it never starts B.
6. **A's shape with remote sandboxes**: `deploy/compose/remote-sandboxes.yml`, layered over `compose.yml`, points the app at B, mounts
   the client pair from `./docker-tls` and turns the mirror on. A's own dockerproxy and netguard sit behind a never-selected profile
   (`local-sandboxes`): nothing on A holds the docker socket. A's two sandbox bridges stay, empty: the app, the edge and the mail
   gateway keep their fixed addresses on them.
7. **Stop/start B on demand**: `server/lib/runtime/host.js` + `server/modules/host-aws/awsEc2.js` (on when `MAM_SANDBOX_HOST_INSTANCE`
   is set). A look (`describe`, `running`) never starts B and answers "nothing runs" while it is down; `ensure` / `provision` /
   `preflight` start it and wait `MAM_SANDBOX_HOST_WAIT_S`; anyone else gets "Your workspace is starting... try again shortly". The
   sweeper stops B after `MAM_SANDBOX_HOST_IDLE_MIN` with no sandbox and no call in flight. "Up" = the docker proxy answers, so an IAM
   user that can only start and stop that one instance is enough (`sandbox_host_power_managed`; its key goes to SSM for the app).
   `cli.js sandbox host [start|stop]` does it by hand. An open page keeps its workspace, and so B, awake.
8. **gVisor: tried, off by default.** The terraform switch `sandbox_runtime` (`""` = runc, `runsc` = gVisor) is read by both deploy
   scripts into `MAM_SANDBOX_RUNTIME`; `dev/sandbox-host-deploy.sh` then installs a pinned gVisor release, registers the docker
   runtime by a daemon reload and writes a resolver file (`MAM_SANDBOX_RESOLV`: gVisor's network stack cannot reach Docker's embedded
   DNS); under `runsc` the process cap is doubled (the cgroup counts host tasks). With the switch off the deploy removes all of it. It
   was switched off because a large slowdown of file-heavy work was measured. Under gVisor, a sandbox that passes its memory or process
   cap ends as a whole instead of losing one process. Proxy, netguard and the helpers always run on runc.
9. **User-namespace remapping**: terraform `sandbox_userns_remap` (default true). `dev/sandbox-host-deploy.sh` sets the daemon's
   `"userns-remap": "default"` only while no workspace runs (old containers and images are removed first: the remapped daemon has its own
   data root and pulls again), so uid N inside a workspace is uid SHIFT+N on the host and an escape lands as an unprivileged user. It
   shifts the file uids of every home under /srv/mam-homes to `1000+SHIFT` (marker file `/srv/mam-homes/.mam-id-shift`; a volume
   restored from a snapshot carries its old marker, so the next deploy shifts it) and passes `MAM_SANDBOX_ID_SHIFT` to both sides. The
   quota helper runs with `UsernsMode: host` (quotactl and a real chown need real root) and chowns a new home to `1000+SHIFT`; the proxy
   demands that and refuses `UsernsMode` on sandboxes and the store helper. dockerproxy and netguard run with `userns_mode: host`. A
   single-host install leaves `MAM_SANDBOX_ID_SHIFT` unset.

## Recipe
This sequence has been run on ONE deployment only; it is untested anywhere else. Read each file's header before running it.
1. **Account and Terraform**: follow `deploy/aws/README.md` (backend file, `terraform.tfvars`, `terraform init / plan / apply`).
   `deploy/aws/sandbox_host.tf` holds the switches: `sandbox_host_enabled`, `sandbox_host_instance_type`, `sandbox_host_net`,
   `homes_on_sandbox_host`, `sandbox_host_power_managed`, `sandbox_runtime`, `sandbox_userns_remap`, `homes_rehearsal_snapshot`;
   `deploy/aws/variables.tf` holds `app_instance_type`. Override them in `terraform.tfvars`.
2. **Images**: `deploy/build.sh --registry <account>.dkr.ecr.<region>.amazonaws.com --push` (the app image and the sandbox images).
3. **Deploy**: `dev/app-deploy.sh`. With `homes_on_sandbox_host` on it first runs `dev/sandbox-host-deploy.sh` (B gets the same image:
   its proxy's policy must match what the app sends; a stopped B is started), reads B's homes device and id shift from that run, writes
   the app's client pair from SSM into `/opt/mam/docker-tls`, ships `remote-sandboxes.yml` and pulls no sandbox image on A. Both
   scripts take their AWS profile and region from `dev/aws-site.sh`, the rest from `terraform output`.
   `dev/sandbox-host-deploy.sh` makes the certificates with `dev/sandbox-host-certs.sh` on first use and stores the client pair as
   SSM parameters `certs/dockerhost-*`.
4. **Prove**: `dev/sandbox-host-prove.sh` runs the app's real runtime against B from a throwaway container on A (preflight, provision,
   start, stop, refused calls, no or a wrong certificate), checks the sandbox on B (restricted bridge, internet, no proxy port, no
   metadata service, quota in homes mode, store mirror) and that the proxy port does not answer from the internet.
5. **Settings** (`dev/app.env.example`; on AWS rendered from SSM by `dev/app-deploy.sh`): `MAM_DOCKER_HOST` + `MAM_DOCKER_TLS_*`,
   `MAM_SANDBOX_NET`, `MAM_SANDBOX_HOMES` + `MAM_SANDBOX_HOMES_DEVICE`, `MAM_STORE_MIRROR`, `MAM_NETGUARD_APP_HOSTS`,
   `MAM_SANDBOX_RUNTIME` / `MAM_SANDBOX_RESOLV`, `MAM_SANDBOX_ID_SHIFT`, and for the power module `MAM_SANDBOX_HOST_INSTANCE`,
   `_REGION`, `_KEY_ID`, `_SECRET`, `_IDLE_MIN`, `_WAIT_S`.
6. **Moving existing homes from A to B** is a maintenance window: app stopped, sandboxes stopped, homes unmounted on A, terraform
   moves the volume, deploy, preflight for every member. The operator's cut-over script for this is not published. Detach only from a
   stopped machine or after an unmount. Run `dev/sandbox-host-deploy.sh` after ANY change of what is attached to B: its `.env` keeps
   the last mode, and a proxy in the wrong mode refuses every create.

## Open
- A slim image for dockerproxy + netguard so B never pulls the app image (server source).
- Mail from a sandbox on AWS (the gateway lives on A at a bridge address): when members get a mail tool there, the gateway needs a
  path from B (public URL + credential, like media and schedule).
- Scheduled jobs wake a sandbox and so also wake B: count that against the saving.
- An open page keeps the host awake for good: one forgotten tab costs the host's full price.
- A start of B through the page-open path has not been observed on a live site yet. The idle stop came earlier than the configured
  window once (unexplained).
- During a deploy that changes the runtime, B's proxy already pins the new one while A's app still sends the old one: a sandbox start
  in that window is refused once. A B that dies while the app believes it up costs the first call the engine timeout.
- Not tested under gVisor: a real Claude turn and a browser-tool (Chromium) sandbox.
- B is one machine: its loss is every member's workspace until it is rebuilt from the homes snapshot.
