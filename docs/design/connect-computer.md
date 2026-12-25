# Connect a computer: three wizards (Windows, Mac, Linux) - requested 2026-11-21

Goal: any member gets a session doing work on their own Windows machine in the fewest, easiest steps possible.
Status: Download button + short code for a second PC BUILT 2026-11-23 (see "Download and second PC" at the end). BUILT and proven on live for Windows except the UI (2026-11-21, section "Built so far"): tunnel, pairing, installer, sandbox ssh config. Open: a real-browser run of the wizard, the UAC and no-sshd installer paths, bytes/day cap, New Project page 2, Mac/Linux.

## Three wizards, started from any project (decided 2026-11-21)
The entry point is the PROJECT (its ⚙ settings on the Manage-projects pane, where an operator's LAN hosts already live):
**Connect a Windows PC**, **Connect a Mac**, **Connect a Linux machine**. Each is the same two pages - copy one line, then a
live "waiting for your computer..." that turns to "Connected: <name>" by itself - and differs only in the line and where to paste it:

| Wizard | Paste into | The line | Asks for |
|---|---|---|---|
| Windows | Terminal (Admin) from a right-click on Start; NOT Win+R (Windows refused to start PowerShell from the Run box, 2026-12-17) | `powershell -c "irm https://<site>/c/<code>.ps1 \| iex"` | Yes on the UAC prompt |
| Mac | Terminal | `curl -fsSL https://<site>/c/<code>.sh \| sh` | the Mac password (sudo, to turn on Remote Login) |
| Linux | a terminal | `curl -fsSL https://<site>/c/<code>.sh \| sh` | the sudo password (to install/enable sshd when missing) |

A machine belongs to the MEMBER and is attached to the project the wizard ran from; a machine that is already connected is
offered as a one-click "use <name> for this project too" before any wizard. A page of the wizard may also ask where the
project lives on that machine (a folder), so the session starts in the right place.

## What the member does (target: two steps, no reading)
1. Project ⚙ → **Connect a Windows PC** (or Mac / Linux) → **Copy** (one line, valid 15 min, single use).
2. On that machine: paste, Enter, and answer its one permission prompt (table above).

The wizard then turns to "Connected: <PC name>" by itself. From then on every session knows the machine
(`.mam/context.md` lists it) and reaches it with plain `ssh <name>`; the member just asks for the work.
No account to create, no installer to download, no router or firewall setting, no key to copy by hand.

## Why this shape
- A session is Claude Code in the member's cloud sandbox. It already works on other machines over ssh (an operator's LAN hosts on a single-host install);
  ssh is what Claude Code handles best (commands, scp, port forwards). So the Windows side = Windows' own OpenSSH server.
- The machine sits behind home NAT and the sandbox behind netguard, so neither can dial the other. Both dial OUT to our
  HTTPS edge (the only thing the CDN in front of the site and the AWS security group admit) and the app pairs the two connections.
- We relay ciphertext only: ssh runs end to end between the sandbox and the PC; the key pair is generated in the sandbox and
  its private half never leaves it (same stance as the Claude credentials: nothing of the member's is collected or stored).

## Pieces
1. **Pairing** (`server/routes/connect.js`, new): `POST connect/code` -> one-time code (15 min) bound to the member;
   `GET /c/<code>.ps1` (public, the code is the secret) -> the installer script with the member's sandbox public key and a
   per-machine agent token baked in; `GET connect/machines`, `POST connect/remove`. Table `machines(uid, name, os, token_hash,
   created, last_seen)`.
2. **Relay** (`server/lib/relay.js`, new): two WebSocket endpoints under `/api/bp/v1/connect/`: `agent` (the PC, bearer = its
   agent token, one standing control socket + one data socket per ssh connection) and `dial` (the sandbox, bearer = a per-member
   credential in the sandbox env like `MAM_MAIL_CREDENTIAL`). The app pipes bytes between a dial and the agent data socket of
   the SAME member only. Ping every 25 s (a CDN such as Cloudflare drops an idle socket at 100 s). Caps per member: machines, concurrent
   tunnels, bytes/day.
3. **Windows installer + agent** (`connect/windows/install.ps1`, `agent.ps1`, served by 1): self-elevates (UAC); installs and
   starts the OpenSSH Server capability; writes the key to `C:\ProgramData\ssh\administrators_authorized_keys` with the right
   ACL; sets PowerShell as sshd's default shell; binds sshd to 127.0.0.1 only (no new LAN/Internet exposure, no firewall rule);
   installs `agent.ps1` as a scheduled task at boot (SYSTEM). The agent is PowerShell only (`System.Net.WebSockets.ClientWebSocket`,
   in Windows PowerShell 5.1 = every Windows 10/11): no binary to download, nothing for antivirus to quarantine.
   Uninstall = one line shown in Settings (removes task, key, and optionally sshd).
4. **Sandbox side** (`sandbox/bin/mam-connect`, new): the ssh ProxyCommand (stdin/stdout <-> the `dial` WebSocket) plus a
   generated `~/.ssh/config.d/mam` block per machine (`Host <name>`, `ProxyCommand mam-connect <id>`, the pinned host key
   the agent reported at pairing). The key pair is created on first use (`~/.ssh/id_mam_connect`).
3b. **Mac / Linux installer + agent** (`connect/unix/install.sh`): turns on the system sshd bound to 127.0.0.1 (macOS: Remote
   Login via `launchctl`; Linux: the distro's openssh-server, installed only when missing), adds the key to the user's
   `~/.ssh/authorized_keys` (the installing user, sudo as that user allows - no root key), and installs the agent as a launchd
   agent / systemd unit. OPEN: the agent itself - neither OS ships a WebSocket client (curl's is too new, python3 is not on a
   stock Mac), so this is one small static binary per OS/arch that we build and serve (and sign + notarize for macOS), or a
   python3 script where python3 exists. Decide after the Windows wizard works end to end.
5. **Session context**: `.mam/context.md` of each project the machine is attached to gains "Your computer <name> (Windows 11):
   `ssh <name>`, PowerShell, project folder <path>" (the line an operator's LAN hosts produce today); a Windows cheat-sheet skill ships in the sandbox (PowerShell quoting over ssh, scp paths, winget, WSL when present).
6. **SPA**: the three wizards on the project's ⚙ (one shared two-page component, per-OS text from the table), the attached
   machines listed there with remove / detach, live state from `connect/machines`. Build order: Windows, Linux, Mac.

## Risks / unknowns to prove first
- The open terminal "Reconnecting..." drops are on the browser <-> CDN edge leg; a relayed ssh may see the same resets.
  Prove with a long-running tunnel before building the UI; the agent must redial and `mam-connect` must fail fast.
- OpenSSH Server install on Windows Home / S mode / managed PCs (Add-WindowsCapability needs Windows Update reachable); fall
  back to the GitHub MSI only with the member's OK shown in the script output.
- PowerShell 5.1 WebSocket throughput (scp of large files) - measure; acceptable target = a few MB/s.
- The CDN's terms for relaying non-web traffic over WebSockets at volume (the bytes/day cap keeps it interactive-sized).
- A real Windows machine is needed for every step.

## Built so far (2026-11-21): the tunnel, risk first
- `server/lib/relay.js` (routes `/api/bp/v1/connect/agent|dial`, 404 unless `MAM_CONNECT=1`),
  `sandbox/bin/mam-connect` (the ProxyCommand; not yet in the sandbox image / product bundle: run it from a clone),
  `connect/windows/agent.ps1` (C# 5 pump through Add-Type, PowerShell 5.1), `node server/cli.js connect-cred <email> dial | agent <name>`,
  `test/lib/relay.test.js`. New sandboxes get `MAM_CONNECT_URL|CREDENTIAL|UID` when the relay is on.
- **Pairing (same day):** `server/lib/connect.js` + `server/routes/connect.js` + migration `009_connect.sql` (`machines`, `connect_codes`):
  `POST connect/code` -> `GET /c/<code>.ps1` (public; fills `connect/windows/install.ps1`, agent.ps1 embedded as base64) ->
  `POST connect/register?m=` (bearer = the machine token) -> `connect_sync`. The relay authenticates an agent by its machine token
  (`agent?m=<id>`), so one machine is revoked alone; 8 tunnels per member (close 4429); `machines` tier limit (5).
  mam-ops `connect_key` / `connect_sync` write `~/.ssh/id_mam_connect`, `~/.ssh/config.d/mam`, `~/.ssh/known_hosts_mam` and the
  `Include config.d/*` first line of `~/.ssh/config`. Proven: the one line run on a Windows 11 machine -> "Connected: <name>" ->
  plain `ssh <name>` from the sandbox in 0.7 s with the host key pinned.
- Still open: bytes/day cap; the dial credential is a per-member HMAC (not revocable alone); a sandbox started before `MAM_CONNECT=1`
  has no `MAM_CONNECT_*` env, so `mam-connect` says "needs a sandbox restart" there (an existing sandbox: restart it;
  until then `set -a; . ~/.config/mam/connect.env`); Windows user names outside `[A-Za-z0-9._ -]` (non-ASCII, DOMAIN\user)
  are refused at register = the installer fails at its last step for them; the UAC path (a non-elevated paste) and a PC with NO sshd
  (install + 127.0.0.1 bind + PowerShell default shell) have NOT been run yet: the test PC was driven from an elevated ssh session with
  its sshd already running. No one-time code can be made without the SPA (tested with a node snippet in the app container).
- **Measured through the CDN edge -> the reverse proxy in front of the app -> caddy -> app -> agent on a Windows 11 Pro machine (PowerShell 5.1.26100):**
  ssh command round trip 0.8 s; 40 MB up in 2.5 s and 40 MB down in 2.5 s (16 MB/s, byte-identical): the throughput risk is closed.
- **`scp` from the sandbox (OpenSSH 9.2) to a Windows sshd TRUNCATES A DOWNLOAD SILENTLY (204800 bytes, exit 0) in its default sftp
  mode - also on the LAN with no tunnel, and not from the developer's machine's OpenSSH 10.2.** `scp -O` (legacy protocol) and `ssh host "cmd /c type f" > f`
  are complete. The Windows cheat-sheet skill must say so (or the sandbox image must carry a newer client) before members copy files.
- A process started from a Windows ssh session SURVIVES the session: test runs of the agent had to be killed with `taskkill /F /T`.
- **A connected Windows PC then has** (undo: `C:\ProgramData\my-ai-mind\uninstall.ps1` as administrator): the scheduled task
  `my-ai-mind agent` (SYSTEM, at startup), `C:\ProgramData\my-ai-mind\` (agent.ps1, agent.token, agent.log, uninstall.ps1), and the
  workspace key `mam-connect` in `C:\ProgramData\ssh\administrators_authorized_keys` and `C:\Users\<user>\.ssh\authorized_keys`.
  On the test PC an sshd was already running on a non-default port: the installer leaves a RUNNING sshd's port, ListenAddress and
  default shell alone and only adds the key; "bind to 127.0.0.1" applies to an sshd the installer installs or starts.
- Soak 1: 11 minutes, one timestamp a minute, no drop; ended by our own app roll (a roll closes every tunnel: ssh sessions to a
  member's computer die on each deploy - the agent redials in 1 s, the session does not survive). Soak 2: 7 minutes, no drop, ended by the next roll (the agent redialled in 2 s). Soak 3: 12 minutes (21:26-21:36 UTC), no drop,
  ended by another roll. **Soak 4 (2026-11-22, 19:58-21:04 UTC): two single ssh sessions held 66 minutes each, one line a minute, no drop, exit 0 (agent.log: tunnel closed after 3961 s by the ssh side = our own exit): the edge-drop question is CLOSED for an hour-long session.** Before it, no soak had run longer than 12 minutes
  (in the sandbox: a loop writing one UTC timestamp a minute over `ssh <machine>`; relay: the app container's log, lines starting `connect: `;
  agent: `agent.log` on the PC).
- **A connected PC goes to SLEEP under an open session (found 2026-11-22).** The test PC "left the network" (2026-11-21) because
  Windows slept: Balanced plan, sleep after 30 idle minutes on AC, and an ssh session is not activity (System log, Kernel-Power 42/107;
  agent.log shows the control socket dying with the PC and redialling on wake). Fix in `agent.ps1`: a power request
  (`PowerCreateRequest` + `PowerRequestSystemRequired`, visible in `powercfg /requests`) held from the first open tunnel to the last
  close; with no tunnel the PC sleeps as its owner set it, and then it is unreachable until someone wakes it (the relay cannot:
  wake-on-LAN is a LAN broadcast). The COMPUTERS row says "asleep or off" for a computer that is not connected (2026-11-23).
- Waking a sleeping PC for tests: a magic packet for its MAC address sent FROM A LAN HOST; a packet from inside a sandbox container does not reach the LAN.
  ping is blocked by the Windows firewall: probe the sshd's port.
- Running PowerShell on the PC over ssh: always `-EncodedCommand` (base64 of UTF-16LE); nested quotes through ssh + cmd fail. To restart
  the agent from its own tunnel, detach first: `Invoke-CimMethod Win32_Process Create` with `cmd /c ... schtasks /End ... & schtasks /Run ...`.
- **UI (same day):** project ⚙ -> COMPUTERS (rows with use-for-this-project, state, Remove) + "Connect a Windows PC" (one dialog: the
  line, Copy, live Waiting -> Connected); `BOOT.connect`; per-project `machines` (migration 010) -> the `.mam/context.md` line. NOT yet
  tried in a real browser by anyone; page 2 of the New Project wizard (decision 5) is built (2026-11-22, below).

## Decisions (2026-11-21)
1. Control: full ADMINISTRATOR by default (the script says so before the permission prompt).
2. Relay: OUR OWN edge (this design), no third-party network.
3. Development machine: a Windows PC on the developer's LAN.
4. Plans: EVERY plan gets it (caps per plan on machines and traffic still apply as limits, not as a gate).
5. **New Project is a wizard that offers the three connections**: the left panel's "New Project" button (built 2026-11-21,
   today it opens the existing create/clone dialog) becomes page 1 = name / clone, page 2 = "Where will the work happen?"
   with this workspace (default) and the three connect wizards. Page 2 is added when the Windows wizard works end to end.
   **BUILT 2026-11-22 (connecting computers and syncing with an external repo are basic features, each offered as a button
   on the wizard):** same dialog; after create, page 2 "Where will the work happen?" with two optional buttons + Done. *Connect a
   computer* (only when `BOOT.connect`) opens the same `showConnectPC` as the COMPUTERS block and marks the machine used by the
   project. *Sync with an external repo* (hidden when page 1 cloned) is an inline step: address, access key, Test access, Link ->
   `POST projects/link` -> mam-ops `repo_link` (origin set, empty upstream gets the first push, an upstream with history is left
   alone, never forced). Project ⚙ CLONE REMOTE now goes through the same op. Not built: Mac/Linux connect, a pull/merge helper for
   an upstream with history. NOT tried: any of this in a real browser or against a real sandbox (unit tests with temp git repos and
   the fake agent, plus a scratch render of page 2 in three states).

## Download and second PC (as built, 2026-11-23)
- The dialog has a **Download** button beside Copy: `GET /c/<code>.cmd`, a small batch file (`powershell -NoProfile -ExecutionPolicy Bypass -Command "irm <site>/c/<code>.ps1 | iex"`, `pause` only on failure). Fetching it does not consume the code.
- Under the line: "On another PC? Open <host>/c and enter ABC-DEF". The short code is a 6 character alias (alphabet without 0/O/1/I/L, case, hyphen and space ignored) in the same `connect_codes` row (migration 013), same 15 minutes, single use. The public page `GET /c` resolves it through `GET /c/resolve?code=` (404 wrong or expired, 429 after 10 wrong tries per IP per 15 minutes) and shows the paste line and Download for the long code.
- Codes are never logged. No edge config change was needed.

## Mac and Linux (as built, 2026-12-05)
- `connect/unix/install.sh` (POSIX sh, served by `GET /c/<code>.sh` for mac and linux codes, agent.py embedded as base64 and decoded with python3) and `connect/unix/agent.py`
  (ONE python3 script, standard library only, 3.6+, hand-rolled RFC 6455 client over ssl + socket, same wire protocol as agent.ps1: `agent?m=<id>` control with
  `open <id>` / `hb`, `&data=<id>` binary pump to 127.0.0.1:<ssh port>, bearer token, redial 1 s doubling to 30 s, 70 s without a frame = lost).
- Installer: refuses other systems, needs python3 (macOS: command line tools), asks sudo once up front, leaves a RUNNING sshd untouched, switches on Remote Login (mac) or
  installs openssh-server only when missing (Linux; only an sshd it installs gets `ListenAddress 127.0.0.1`), key into the installing user's `~/.ssh/authorized_keys`,
  agent in `~/.local/share/my-ai-mind/` run AS THAT USER (systemd system unit `my-ai-mind-agent.service`; a user unit + linger without sudo; nohup with no systemd;
  macOS LaunchDaemon `com.my-ai-mind.agent` with `UserName`). Name = short hostname (mac: LocalHostName). `uninstall.sh` removes unit, folder and key line.
- Rename: `POST connect/rename { id, name }` (`renameMachine`): same slug and per-member de-dup as register, 422 empty, 404 not theirs; the agent's control socket is closed 4002 and
  redials under the new name, the sandbox ssh config (`connect_sync`) and the context.md of the projects holding the machine are refreshed (projects hold machine IDS).
- Windows names itself by the reverse DNS host name of its main IPv4 address (first label) when there is one, else COMPUTERNAME.
- NOT yet run for real on a Mac or a Linux box with sshd (only the agent against the relay, and the installer's no-sshd / nohup / uninstall paths with fakes).

## After the first outside test (2026-12: a laptop with Windows 10 and a Cygwin sshd, then Windows 11 reinstalled)
Five problems came back from one second laptop; what was built for each (NOT yet run on a Windows machine: none was connected when it was written):
- **Elevation.** The installer always elevated itself; on the fresh Windows 11 the member still got "Windows cannot access..." from a
  window that was not elevated (where it was first run is not known) and it worked from Terminal (Admin). Now: the elevated step is started
  by full path (`$PSHOME\powershell.exe`, working directory `%SystemRoot%`), and when Windows does not start it the message says the way
  that always works (right-click Start, Terminal (Admin), paste a NEW line: the code is used up). The dialog text is unchanged.
- **Which sshd.** Whatever LISTENS on port 22 decides, not the service name `sshd` (Cygwin's service is often `cygsshd`, or it runs with
  no service): it is used from its own folders or refused with a sentence that names its program. Windows' own server is never
  installed next to it.
- **End-to-end check.** `GET connect/check?m=<id>` (bearer = the machine token): the agent's control socket, then the member's WORKSPACE
  signs in (`mam-ops connect_probe`, `relay.checkMachine`). The installer prints the registered name and one of: connected (+ "Your
  workspace signed in to it"), installed but NOT CONNECTED, connected but the workspace could NOT sign in (+ ssh's reason + which sshd).
  The outer window says "Done" only on exit 0. A workspace that is not running is `signin: unknown`: nothing is started for the check.
- **A reinstalled PC.** The installer sends `hw` = sha256 of the firmware UUID (`Win32_ComputerSystemProduct.UUID`; junk ids are not
  sent). A first registration whose `hw` matches another machine of the same member, OS and kind takes that entry's NAME, its projects
  (`registry.replaceMachine`) and its model connections; the old row (and its agent token) is deleted and the installer says "it
  replaces this computer's earlier connection". Machines registered before this have no `hw`: their first reinstall still adds a
  second entry. Mac / Linux installers do not send `hw` yet.
- **The shell in context.md.** `machines.login_shell` (`cmd` | `powershell` | `unix` | '') + `env_empty` (migration 021): first what the
  installer saw (a Unix-style sshd = `unix`, else the registry's DefaultShell), then what the workspace's sign-in found
  (`echo mam-probe a=$0 b=%OS% c=$PSEdition`: cmd leaves `$0`, PowerShell fills `c=`, a Unix shell fills `a=`; then one echo of TEMP / TMP /
  USERPROFILE in that shell's syntax). The probe runs when an agent connects (at most every 10 minutes per machine, never waking a
  workspace) and from the installer's check; a change rewrites the context.md of the projects that use the machine. The Windows line
  now states the shell, WARNS when TEMP / TMP / USERPROFILE are empty in that session, and always carries the rule "print the resolved path
  before any delete, never build a path from a variable you have not checked".
- **Large transfers drop ("Broken pipe").** Measured 2026-12-10 from a workspace through a single-host install to a Linux test machine on the LAN
  (Python 3.14 agent), 600 MB per direction, checksummed: 3 of 6 transfers died after 1 to 19 s; the agent's own log named it each time
  (`relay side: BlockingIOError: [Errno 11]`). Cause: `connect/unix/agent.py` used ONE TLS socket with a timeout from two threads (one
  reads, one writes). Fixed: the socket is non-blocking and every call on it is serialized (`_recv_some` / `_send_all` + `select`). A
  local TLS stress run (200 MB each way at once) fails on the old code in 2 s and passes on the new one, also at 600 MB, byte-identical.
  **A computer connected before this keeps the old agent until its installer line is run again** (there is no agent self-update).
- Relay: a socket the relay PAUSED itself (back-pressure in `pipe`) could not deliver its pong and was open to the 25 s ping sweep; a
  paused socket is no longer terminated, and any data frame counts as life. Every relay line now also goes to `connect.log` next to the
  database (2 MB + one previous file; `MAM_CONNECT_LOG=0` turns it off): a roll replaces the container, and the console log with the
  record of the laptop's drops was gone when it was needed.
- The Windows agent (verified on the second laptop after its reinstall: Windows 11, OpenSSH, PowerShell), same day, read only: one 90 MB system file, then
  540 MB in ONE tunnel three times (`cmd /c type`), all byte-identical, 5 to 11 MB/s, no drop. So the laptop's drops are NOT reproduced
  on its present install; they happened on the Cygwin sshd (OpenSSH 7.7) install, whose logs are gone. An upload to a Windows PC of that
  size was not measured (it would write on the PC). Open if it comes back: read `connect.log` and the PC's `agent.log` first.
