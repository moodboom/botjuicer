# Site extensions + the operator kind (2026-11-06)

Some code belongs to ONE install only and must never exist on a shared site: for example, a page that shows the status of the operator's own machines on their LAN, or a button that reboots one of them. The personal journal this product was forked from had such chores; they live on the operator's own single-host instance, not in the product.

## Why a mount + a perm
- Code that ssh-es into the operator's LAN must not ship in the image (the Dockerfile copies only `server/` and `journal-app/`) nor be reachable by members. So it is a directory mounted at `MAM_EXT_DIR` on ONE host, and gated by a new perm `operator`, not by `admin` (admins of the shared site are not the person who runs the LAN).
- A perm (not a role) keeps one source of truth with the other waivers: `grant|revoke <email> operator`.

## The three kinds
- **member**: nothing extra. **admin** (`admin`): the admin Members pane, any-host terminals. **operator** (`operator`): the site extension (routes, assets, UI). Independent; the operator of a single-host install usually holds both.

## What lives where
- `server/lib/ext.js`: env, `operatorGate`, `sshExec`, loader, `/ext/<file>` static route, `BOOT.ext`. `loadExt` (`app/shell.js`): injects assets, `BPExt.init(hooks)` with the same hook surface a module's page part gets (`docs/modules.md` "A module's page part"); an extension's panel can be a section of ⚙ Settings via `hooks.settingsPanel`, and a small status chip can sit in the top bar.
- The extension directory (in the operator's private overlay, e.g. `site/ext/<name>/`; no extension is published with the product). A generic shape, for an extension that shows a status page of the operator's own machines: `server.js` (register its routes, behind `operatorGate`; it reads each machine's state with `sshExec`), `dashboard/ext.js|css` (the ⚙ Settings section and the chip), a non-secret config file (the machines' names and addresses), README (host setup).
- Secrets: only the ssh key dir on the host (`MAM_EXT_SSH_DIR`), never in the repo. AWS terraform and the shared site never set `MAM_EXT_*`.
