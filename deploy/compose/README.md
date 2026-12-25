# deploy/compose

The all-in-one botjuicer stack on one Docker host (docs/design/portable-runtime.md P7). Image-based: build and push the images with
`deploy/build.sh`, point `MAM_APP_IMAGE` / `MAM_SANDBOX_IMAGE` at them.

**What runs:** `app` (Node control plane, SQLite on a volume), `dockerproxy` (sole holder of the Docker socket, internal network),
member sandboxes (created by the app on the `MAM_SANDBOX_NETWORK`, one container per member), plus profiles:

| profile | service | notes |
|---|---|---|
| `nginx` | nginx :443 | Cloudflare Origin CA cert in `certs/origin.pem` + `origin.key`; real client IP from Cloudflare ranges; answers only requests that show the zone's own client certificate (`certs/origin-pull-ca.pem`, `dev/origin-pull.sh`) |
| `caddy` | caddy :80/:443 | automatic TLS for `MAM_DOMAIN` (not behind Cloudflare's proxy) |
| `litestream` | `restore` + `litestream` | restore-on-empty, then replicate to `MAM_LITESTREAM_URL`; app waits for `restore` |

**Mail gateway:** the `mailgw` service (same image) is always up; `MAM_MAIL_BACKEND` (`smtp`, `ssh-relay`, default `none` = disabled) and its credentials are `MAM_MAIL_*` in `app.env`; members with `tool_mail` send through it from their sandbox (`mam-mail`). ssh-relay needs `MAM_MAIL_RELAY_SSH_DIR` (key + known_hosts) in `.env`.

Pick exactly one edge. Without `litestream` the app starts alone (no backup).

**First boot**
1. `cp env.example .env`, edit; write `app.env` (secrets, see `dev/app.env.example`; must include `MAM_BASE_URL`); for nginx add the cert pair.
2. `docker compose up -d`, open `https://<domain>/login/`, sign up, then promote yourself:
   `docker compose exec app node server/cli.js promote <email>`.

**Upgrade:** `docker compose pull && docker compose up -d` (member sandboxes pick up a new sandbox image when they next start).

**Disk:** `deploy/prune.sh` (run it in this directory on the Docker host; `--dry-run` prints what it would keep and remove, and why) removes
superseded images of this product and never touches a volume or another project's image; `deploy/roll.sh` runs it after every roll. Container
logs are capped at 5 x 10 MB per service. The app image declares no `VOLUME`: the compose file mounts `app_data` at `/data`; a bare `docker run`
of the image without `-v <volume>:/data` keeps its database in the container and loses it with it.

Multi-arch images need qemu binfmt on the build host (see `deploy/build.sh`). Needs Docker Compose >= 2.20.
