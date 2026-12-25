---
name: journal-claw
description: The in-browser Claude Code terminals ("claw") of botjuicer — the ttyd serving chain behind an auth_request-gated proxy, stateless tmux-session discovery, the create-and-attach claw-attach design, ▶ start on the project pane, the WebSocket/ttyd facts, the stale-client build-chip trap, the ⟳/⟳+ checkpoint buttons, ⬆ upgrade/heal and model pinning, the mam-ops claw_* ops, the server/routes/claw*.js routes, the key bar. Use for any task touching claw, ttyd, claw-attach, the mam-ops claw_* ops, or the project pane terminal.
---

# journal-claw — in-browser Claude Code terminals

The project pane embeds a Claude Code tmux session as a live terminal served by **ttyd**. The public `CLAUDE.md` ("Claude access model") has the legal boundaries; `node-app` has the server (config, route index, gates), `journal-app` the SPA.

## Status in the product
- **LAN ssh hosts RETIRED 2026-11-04** (docs/design/portable-runtime.md P7): claw was written for a personal LAN deployment (tmux on an
  ssh-reachable host list, Windows dual-boot, Wake-on-LAN, the macOS keychain unlock, the `claw_stuck`/`claw_mem` sweeps, `MAM_CLAW_HOSTS`/`MAM_CLAW_UPSTREAM`).
  All of it is gone: the one host is the member's `sandbox`; start/kill/sessions run on the control plane. `projectBridge()` (`server/lib/bridge.js` -> `sandbox/bin/mam-ops`; the bash bridge was deleted 2026-11-11) serves the ops with no control-plane port (stop, sync, buffer, health,
  heal, model, upload, the project's files, transcribe, claude_usage); since 2026-11-05 all of them but transcribe (then on the developer's machine only) run IN the member's own
  sandbox through the exec channel (Bridge section below; `claude_usage` moved there 2026-11-05 evening - "Usage meter" below). Older paragraphs below that
  describe `claw_live`/`claw_stuck`/`claw_mem`/`claw_detach`/`claw_ttyd_restart`/dual-boot/keychain are history. `claw-attach` is vendored at `sandbox/bin/claw-attach` (`sandbox/tmux/claw.tmux.conf` beside it); the app only builds the
  ttyd URL. The remaining ops still assume that first deployment's world (parking `~/.claude/.credentials.json` in `claw_heal`).
- **Product target:** ONE sandbox container per member (a docker container, docs/design/portable-runtime.md: tmux + ttyd + UNMODIFIED Claude Code + the sandbox's own
  `~/.claude` from `sandbox/claude/` (checkpoint/pickup/newtask) + `claw-attach`, persistent volume, idle hibernation), reached through nginx
  `auth_request` -> `/claw/<user>`. The member signs in to Claude inside the sandbox through Anthropic's own flow; the control plane never reads,
  stores, or injects their credential and never pays for their usage. The host list is "this member's sandbox"; the former ssh layer is the per-sandbox exec channel.
- **Gates:** the sandbox-bound routes (`claw/start|stop|sync|buffer|health|heal|model|upload`, `claw/sandbox`, `projects/files|file*`) use `sandboxGate` (admin, or in member-login mode a
  member on host `sandbox`); `claw/sessions|kill|sandbox/stop`, `claude/usage` are `sandboxGate` too (every tier, 2026-11-17); `claw/sandbox/sweep` stays `bridgeGate` (admin: it sweeps every member); `transcribe` is `voiceGate` (admin, or a member in member-login mode, metered: journal-app skill "Voice") (admin, else 403 `bp_feature_off`), and
  `BOOT.features.bridge=false` still makes app.js skip the loaders (`bridgeOff()` (`app/account.js`)) - lift it with the SPA work, not here.
- **Browser-verified 2026-10-28 on the developer's machine**: the sandbox terminal renders in the iframe end to end. Two fixes
  from that run: `claw-attach` accepts `sandbox` (the app's virtual host name, `SANDBOX_HOST`) besides `local`/the hostname — before, the
  pane held with "This sandbox is not 'sandbox'" (image `20261028-2044-b3`); and the authz gate maps a no-`arg` `/claw/` request (ttyd's
  `token` fetch, the favicon) to the member's sandbox when one is configured, so the pane loads without a 403 console error. (`claw/stuck` and
  `claw/mem` were removed with the LAN hosts.)
- **Member-login chat in the image:** `mam-chatd` (`sandbox/bin/mam-chatd.mjs`, no deps, port 7682, started by `sandbox-entry` in a
  respawn loop beside ttyd; wire protocol in `docs/design/chat-member-login.md`) runs `bp-claude-bridge` with `BP_CHAT_AUTH=member`. The
  Docker context is `sandbox/` only, so `dev/sandbox-build.sh` STAGES the single-source chat files into the build context (never copy them into
  sandbox/): `journal-app/bin/bp-claude-bridge` → `/opt/mam/chat/bin/`, `journal-app/chat/CLAUDE.md` → `/opt/mam/chat/chat/`,
  `server/chat/mcp.js` → `/opt/mam/chat/mcp.js` plus a staged `package.json` `{"type":"module"}` (mcp.js is ESM). Probe it live from the docker host (the secret is in the container env):
  `docker exec <prefix>-sandbox-u<uid> sh -c 'curl -s -H "authorization: Bearer $MAM_CHATD_SECRET" localhost:7682/status'`.
- **Sandbox image (`sandbox/Dockerfile`):** debian bookworm-slim, apt `tmux git python3 util-linux openssh-client`, ttyd from the official GitHub
  release binary (`ARG TTYD_VERSION=1.7.7`, SHA256SUMS-verified; bookworm has no ttyd package), Node 22 (NodeSource) + `@anthropic-ai/claude-code`
  from npm (unmodified; `ARG CLAUDE_CODE_VERSION`; this copy is only the FALLBACK, the live CLI is the managed store behind the `/usr/local/bin/claude` shim — node-app skill "Claude Code store"; `CLAW_NO_UPDATE=1` so claw-attach never runs `claude update`), user
  `mam` uid 1000, home `/home/mam` = the member's persistent volume. Product-owned files live in the image: `claw-attach`, `mam-sync`, `sandbox-entry`
  → `/usr/local/bin`; `sandbox/claude` + the tmux conf → `/opt/mam/skel`. **`sandbox-entry` (PID 1)** reseeds `~/.claude/skills`,
  `~/.claude/CLAUDE.md` and the tmux conf on EVERY start (an image rebuild reaches every member at their next start), copies `settings.json` only when
  absent (member-owned after that), creates `~/repos` `~/projects`, sets git identity from `MAM_GIT_NAME`/`MAM_GIT_EMAIL`, then `exec ttyd -p 7681 -W
  --url-arg -t rendererType=dom claw-attach` (+ `-c $MAM_TTYD_CREDENTIAL`, P4: nginx injects the member's basic credential after
  auth_request; node-app skill "Security"). Caveat carried over: ttyd and tmux share the task,
  so the ttyd PTY-stall cure (restart ttyd, keep tmux) is "restart the container" for now — sessions die with it. Build: `dev/sandbox-build.sh`
  (node-app skill "Sandbox image"; on the build host over ssh → `mam-sandbox:latest`).
- **Sandbox runtime (`server/lib/runtime/`, docker; P2 2026-11-04, replaced ECS/Fargate):** node-app skill "Sandbox" has the backend.
  `configured()` (`MAM_RUNTIME=docker`) makes `clawHosts()` prepend the virtual host **`sandbox`**, the member's own container: `claw/start` on it →
  `clawLive.startSandbox` (ensure the container, remember `_mam_sandbox_session`, return name+cwd; RUNNING in well under a second from a cached
  image), `claw/kill` on it → stop (below), `GET claw/sandbox` (`{configured,status,address,id,host,reason,session,hibernated}`), `POST
  claw/sandbox/stop`, `POST claw/sandbox/sweep`. `sessionFor(project)` = name rule + cwd
  `/home/mam/projects/<fullPath>` (nested since W3; claw-attach `mkdir -p`s it and first moves a pre-W3 FLAT clone `~/projects/<basename>` of the SAME repo
  - origin url ends in `<fullPath>[.git]` - into place, once; the bridge's `clone_snippet` does the same before cloning. Moved rather than re-cloned: it keeps uncommitted work; a clone of a DIFFERENT repo with that basename is never touched).
- **Exec channel into the sandbox (HTTP to mam-chatd since P1, `server/lib/exec.js`):** `POST http://<container address>:7682/exec {script, timeout_s}` with the
  member's bearer secret (`MAM_CHATD_URL` overrides the base for dev/tests; shared `chatdBase()` in `lib/chatd.js`). The agent runs `sh -c script` as
  `mam` in $HOME, kills the process group on timeout (cap 120 s, default 20), caps output at 1 MiB, answers `{ok, code, out:[stdout lines], timed_out}`.
  `MAM_CHATD_SECRET` is ALWAYS in the container env. `execAvailable()` = sandbox runtime configured; an unreachable
  agent makes probes return null and 🛑 fall back to stopping the container (pre-exec behaviour: remembered session, sweep on last-seen). **Discovery** (`clawLive.liveForHosts`):
  `tmuxSessions` inside the RUNNING sandbox UNIONED with the session remembered at ▶ — claw-attach only creates it on the first ttyd connection, so the
  pane must still embed it before tmux knows it. **🛑** (`clawLive.killSandbox`): `kill-session -t "=NAME"` (exact match, the `-oc` twin survives —
  tested), forget the remembered session if it was that one. The container is NEVER stopped by 🛑: the sweeper's tier idle rule
  decides (node-app "Tiers"); only a missing exec channel / unreachable agent makes 🛑 stop the container, as the one lever left.
- **Idle hibernation (`server/lib/sweep.js`):** `startSweeper()` every `MAM_SANDBOX_SWEEP_S` (300; first run 60 s after boot). `decide()`:
  idle = now − newest of {tmux `session_activity` (with exec; no `claude-*` session = container start; attached-but-stale is still idle),
  `_mam_sandbox_seen`, `_mam_chat_seen`}. **A page in view is use:** `_mam_sandbox_seen` is touched (≤1 write/min) by the
  `claw/sandbox/attention` poll (5 s while the tab is visible, nothing while hidden),
  `GET claw/sandbox` and the authz gate - an open tab keeps the sandbox up; a closed/background one hibernates after
  the member's tier `idle` (low 30 / med 120 / high 480 / unlimited never; `MAM_SANDBOX_IDLE_MIN` set = a global override, 0 = never). A failed probe is `unknown` and NEVER stops. Hibernate = `stop(uid)`, forget the session,
  record `_mam_sandbox_hibernated` `{at, idle_min, sessions, session}` (the home volume persists). **What a sandbox stop loses vs keeps**
  (hibernation, 🛑, or a sandbox-image/host restart alike): LOST = the tmux sessions, their scrollback and every running `claude` process
  (an answer mid-stream is gone); KEPT = everything in `/home/mam` - the project clones, the steps files, and `~/.claude/projects/*/*.jsonl`,
  Claude Code's own transcripts, so a conversation comes back through Claude Code's resume picker in a new session on the same project.
  **Restart cover:** `cli.js sandbox restart` sets user kv `_mam_sandbox_updating` (`lib/sandbox.js markUpdating`, TTL 180 s)
  before the stop and clears it once the agent answers; `GET claw/sandbox/updating` (session-only, kv-only) reports it. SPA
  `watchUpdating(wrap, ifr)` (`app/term-watch.js`) checks each terminal frame once a second for ttyd's own "Reconnecting..." / "Press ⏎ to Reconnect" node,
  asks the route, and only when the restart is ours covers the pane (`.term-updating`, a thinking mascot + "Updating your workspace"),
  polls until the flag clears and reloads the frame itself. Any other disconnect keeps ttyd's own reconnect.
- **An ended terminal never stays on the page (after Stop the pane sat on a black terminal with `[exited]` and "Press ⏎ to
  Reconnect" until the next look at the tab).** Two causes, both fixed. (1) Server: `sandboxLive` unioned the session remembered at ▶ start
  (`_mam_sandbox_session`) into every list, so a session that ended INSIDE the workspace (compact-and-stop's Stop hook, `/exit`: no route of
  ours runs) stayed listed until another start or the idle sweep replaced the record, and `waitForClawGone` (`app/data.js`) waited on it. Now the record is
  marked `seen` = the identity of THIS RUN of the container when tmux shows the session (`tmuxSessions(...).run`: the scan's own first line
  `run:<kernel boot id>-<start tick of PID 1>`, no extra call); seen and absent from a successful scan OF THE SAME RUN = ended: not
  listed, record deleted. Another run (`cli.js sandbox restart`, `ensure` starting a stopped container, the sandbox host stopped and
  started, a host reboot: tmux is empty and `claw-attach` makes the session again on the page's first connection) or a run that could
  not be named NEVER ends it: it stands in as before and the mark is taken off (`restoreHibernated` strips it too). A product-store
  roll without a restart is the same run. A failed scan never ends anything. A session NO scan ever saw (ended inside the 15 s cache after ▶ start) is ended by proof of its terminal's connection: the gate stamps `att` on the record at the terminal's websocket (`clawAuthz` -> `noteAttach`), the start's own scan (or the first scan of a new run) stamps `run` + `since`; `att` later than `since`, a scan of the same run without the session, and `ATTACH_GRACE_MS` (10 s) since `att` = ended; without a connection in this run it stands in as before. (2) Page: the
  only repaint was the stop's own 5 s list poll behind a 15 s server cache, and it drew into the pane element of the view that started it
  (`box.isConnected`), so a view rebuilt meanwhile was never repainted. Now `watchUpdating(wrap, ifr, s)` (`app/term-watch.js`) also handles the not-our-restart
  case: ttyd's prompt in the frame -> `loadClaw(true, true)` (`app/data.js`) (`GET claw/sessions?fresh=1` busts the cache; quiet = no toast) -> session
  not in the list -> `paneSessionEnded(s)` (`app/term-embed.js`; finds `#bp-term` by its `data-claw` key, `renderProjectClaw` (`app/project.js`) on ITS parent = ▶ start, session
  controls off the bar) + toast "has ended". Still listed (dropped connection) or scan failed = ttyd's reconnect is left alone; asked
  every 2.5 s for 8 tries, then every 15 s, never while the tab is hidden (a listing wakes a hibernated workspace). `afterStopped` (`app/term-embed.js`) uses the
  same `paneSessionEnded`, and every list that arrives runs the waiting stops' checks (`clawGoneChecks` (`app/data.js`)), so the stop finishes on the
  watcher's list at once. Not covered by the watcher: a pane that claw-attach HOLDS open (stopped marker / out-of-date pane text, no
  overlay): the list poll handles that one. Suite: `bash dev/stop-e2e/run.sh` (claw routes + frame stubbed; no real tmux/ttyd).
  **Shell gems:** a rose gem per running shell command, after the agent gems. claw-attention writes `pid` = its nearest
- **A `working` state is a claim that needs evidence (2026-11-25).** A Stop hook can be lost (process killed, a
  turn cut off, a hook event after `/clear`: an idle session showed a busy mascot for 13 h). Two guards: (1) `claw-attention` never CREATES a state
  from `SubagentStart/Stop` when no state file exists (no turn is running); (2) `mam-chatd` `attention()` DROPS a state file (any state) and deletes it when the
  state's Claude `pid` is gone (a stopped/killed session fires no SessionEnd; it kept an 'answered' / 'needs you' SESSIONS card),
  and reports `idle` instead of `working` when nothing shows life for `WORK_QUIET_S` = 900 s (`no activity`): no hook event (`at`), no
  write to the session transcript (`tdir` minus `/subagents` + `.jsonl`), no subagent with a stamp or a fresh transcript, no Bash-tool shell under
  the pid. A long command or a long Agent call therefore stays `working`. `MAM_CHATD_WORK_QUIET_S` overrides the window (tests).
  ancestor process named `claude`; chatd `/attention` adds `shells` = that process's child Bash-tool shells (cmdline has
  `/.claude/shell-snapshots/`, foreground or background, any age (no minimum; one gem = one Bash tool CALL, however many commands it holds; gems mean "running now" - chosen over counting the calls of the last poll window, so a call that starts and ends between two polls never shows), one /proc scan per call; `MAM_CHATD_PROC` = a fake tree for
  tests); `GET minds` passes `shells`, `refreshHeat` (`app/minds.js`) appends that many `'shell'` entries to the gem list. Shells do NOT change the
  session's state (a background dev server must not hold a session "working"), and gems show only on a working SESSIONS card, so a
  background command left running after the turn ended has no gem. Minds is polled every 10 s: shorter work is never seen.
  The daemon picks the new code up only when it restarts idle after a roll (a minute or two under a busy session). Live probe of the
  whole chain from a terminal: `curl -H "Authorization: Bearer $MAM_CHATD_SECRET" http://127.0.0.1:$MAM_CHATD_PORT/attention`
  (never print the secret) while a subagent / a command runs.
  **Checkpoint loop:** claw-attention writes `doing: 'checkpoint'` when a prompt starts with `/checkpoint` (typed, or injected by
  the ⟳ / ⟳+ / 🛑 buttons) or the model calls the Skill tool with `checkpoint`; it stays through the turn's tool events and is dropped at
  Stop or the next prompt. chatd `/attention` and `GET minds` pass `doing` only for a working session; the SPA then sets the rig to
  `checkpoint` (plunger pressed, brain burst and gone) instead of `thinking`. **Hold:** the hook also keeps
  `ck` = the epoch the session was last in a checkpoint (it outlives Stop and the next prompt); chatd reports `doing: 'checkpoint'` for
  `CK_HOLD_S` = 3 s after it for an IDLE session only (a session working on the pickup drops it at once).
  **The sequence (2026-11-13: the press and the brain burst play once; the explosions repeat):** (1) a click on ⟳ / ⟳+ / 🛑 presses the plunger at
  once (`ckClicked` (`app/minds.js`): a local `doing` held until minds reports it natively - 5 s at least, up to 90 s while the session still works on the
  turn the command is queued behind - so the state is entered once and the press cannot replay; minds polls at 0.7 / 2.5 s); (2) the
  checkpoint rig (all `bpm-ck-*` in `mascot.js`): a 2.8 s PREP with the handle held up and pumped a
  little (`bpm-ck-plg0/ar0/al0`) and the big bolt buzzing on the head (`bpm-ck-bolts`), then the press and the burst at 3.1 s; the pink
  brain bursts ONCE and stays gone for the whole checkpoint (`bpm-ck-brain`, one-shot, `both` fill - never loop it); after the first
  explosion ONLY the small bits loop until the state is left: the big star flash (`bpm-ck-flash`)
  plays ONCE at 3.1 s, the handle is pushed ONCE and held down (arms, plunger and body squash end on `forwards`; no pump loop -
  both a repeating star and pumping arms were rejected), and two chunk sets (`.bpm-chunk`, `.bpm-chunk2`) on a 1 s loop half a
  period apart keep fresh chunks flying every 0.5 s (motion must continue: a still frame read as a hang). Per part the animation
  list is prep (2.32 s) -> press (.78 s, `forwards`); a later animation in the list wins once it starts. The
  numbers to tune: 2.32 s (prep length), .5 s (time between chunk sets; the chunk loop is twice that, its second set delayed by it). To check a change, pause
  the animations at exact times (`document.getAnimations()` -> `pause()` + `currentTime`) in the local rig page and screenshot;
  `--virtual-time-budget` alone does not land on a known animation time. A keyframe change is a `mascot.js` change: regenerate the
  maintenance page and run `npm test` BEFORE the build - journal-app skill); minds is polled every 2 s while any session checkpoints; (3) when
  `doing` ends (the /clear ran) `rigGo` (`app/minds.js`) calls `rig.regrow()` (class `bpm-regrow`: the brain regrown from nothing in 2 s) and restarts
  the heat clock, so the bolts build again from one as the pickup works. **The gap:** when the checkpoint turn stops the
  session is idle, and `/clear` fires SessionEnd, which REMOVES the attention file, so the session is absent from minds until the
  pickup's prompt; an idle / absent session has no panel card, so without a hold the card is destroyed and a new one comes back with no regrow.
  `ckApply` (`app/minds.js`) (`ckEnded`, `CK_REGROW_MS` (`app/minds.js`) = 6 s) keeps such a session in the result as `working` with no `doing` (`ckGrace`, a copy of its
  last entry when absent) so the SAME card goes checkpoint -> thinking and regrows; minds stays on the 2 s poll during the grace. The grace ends on its OWN timer (`ckTimer` -> `ckExpire` (`app/minds.js`) repaints `sessPanel.last`: a ghost entry `ckGhost` is dropped, an idle one goes back to idle), never only on the next poll answer: with no answer the card stayed on "working" for as long as the page lived. The pollers (`watchMinds` (`app/minds.js`), `watchTerminals` (`app/term-watch.js`), the Sessions page) call `api(..., POLL_MS)`: `api()`'s 5th argument is a time limit (AbortController), because a fetch that never settles leaves a poller's `busy` flag set for good. Tests: `test/lib/ckGrace.test.js` lifts those functions out of `app/minds.js` by text (`spaSource()`, `test/spa-src.js`) and runs them in a `vm` context. Both the SESSIONS panel and the 💻 Sessions page go through `rigGo`.
  Verified: a prompt QUEUED mid-turn (/clear, /pickup) fires UserPromptSubmit only when it runs, so it never cuts `doing` short.
  **A checkpointing card leads the SESSIONS panel, and it is there BEFORE the plunger plays:** `mindsActive` (`app/minds.js`) flags a session `ck`
  (`doing: 'checkpoint'` and not asking, or `ckGrace`) and sorts `ck` first, ahead of the asking / working / answered rank, from the click
  through the regrow grace. `renderSessionsPanel` (`app/minds.js`) puts every card in its place first and only then calls `rigGo` for each: moving a DOM
  node restarts its CSS animations, so a rig that entered `checkpoint` before the move would play the one-shot press in the old spot.
  A session that was idle at the click still has no card until minds reports it working; it then appears at the top.
  **`mindsActive` (`app/minds.js`) is the panel's only source:** it copies each minds session field by name into the card's `m`, so a new
  `GET minds` field the panel must read (`doing`, `shells`, ...) has to be added THERE too; a field left out is silently undefined
  (the plunger never played: the card fell back to `thinking`). The 💻 Sessions page reads the response itself (`doingOf` (`app/minds.js`)).
  **Debugging the chain:** the hook payload for a slash command is the raw text (`prompt: '/checkpoint clear'`); to see a payload for
  free, run `claude -p "<prompt>" --model bogus-model-x` in a scratch dir whose `.claude/settings.json` hook does `cat >> file` (the
  hook fires, the model call is refused). Such a run inside a claw tmux shares the session's attention key and its SessionEnd DELETES
  `~/.cache/claw-attention/<key>.json` (as /clear does), so `ck` in that file proves nothing after a clear or a test run.
  `/usr/local/bin/claw-attention` is the `mam-shim` link to the product store's current copy, so grep the store copy, not the link.
  **Subagent gems:** claw-attention keeps `models {agent_id: model}` beside `agents` - the Agent
  call's PreToolUse `tool_input.model` is queued in `pending` and bound first-in-first-out at SubagentStart ('' = no model named = the
  session's own); chatd `/attention` and `GET minds` pass `models` (one per running agent); `BPMascot.gems(list)` draws one cut gem per
  agent under the cloud: fable violet, opus amber, sonnet blue, haiku green, other pearl (thinking only). The row starts at the mascot's left and fills
  to the right; 8 fit, a longer list shows 6 gems, then one gem with "x<the rest>".
  **Product files are hot** (node-app "Product store"): claw-attach, claw-attention, mam-chatd, the skel and the packs
  run from the live store through `mam-shim`, so changing them needs an app roll only - never a sandbox restart.
  **Start again after a rename/move (2026-12-22):** `mam-ops project_relocate` closes the sessions in the moved folders with `stop_sessions_info` (marker, `#{pane_pid}` family collected, kill, then waits up to ~3 s for those processes: Claude saves `~/.claude.json` as it exits) and answers `closed: [{name, seat, rel, convo}]`, `convo` = the newest INTERACTIVE transcript (`"entrypoint":"cli"`; a scheduled `claude -p` run writes `sdk-cli`) of the cwd's key written since the session began. The server relays it as `closed` of the move answer (`takeClosed`, ids checked), and the page starts again ONLY a closed session of the shown seat in that exact folder, passing `convo` as `claw-attach`'s 6th arg (`claude --resume <id>`, only when `~/.claude/projects/*/<id>.jsonl` exists). A plain ▶ start is a NEW conversation by design (`/resume` lists the old ones). `claw-attach` makes a missing folder or revives a gone session ONLY for a NEW start id (`NEWSTART`); a start id counts as honored (`~/.cache/claw-stop/<session>.start`) only once the session EXISTS after the create (`PENDSID`: a reconnect during a minute-long create, or after a failed one, is still a start); a pane whose start id was honored before (`SEENSTART`), or a plain attach to a folder that is gone, holds with "out of date: reload the page". `~/.claude.json` is edited only through `cc_edit` (Claude Code 2.1.354 locks it with the directory `~/.claude.json.lock`, mkdir, stale after 10 s, and writes `.claude.json.tmp.<pid>.<hex>` + rename; we take the same lock, re-read under it, mkstemp in the same directory, fsync, replace on the real path).
  The live marker `~/.cache/claw-live/<session>` has an optional LINE 3: what the session was started inside (a resume id of the folder's own conversation; `continue` only in a marker an older version wrote). `stop_sessions_info` falls back to it when the session wrote no transcript since it began (readers of lines 1 and 2 use `sed -n 1p/2p`, unaffected). **Session restore (`claw-attach --restore`):** every session claw-attach creates leaves a live marker
  `~/.cache/claw-live/<session>` (cwd, model); the tmux `session-closed` hook in `claw.tmux.conf` removes it on any orderly end (🛑,
  `/exit`, kill-session - verified incl. the last session, when the server exits); a container stop kills the server without hooks, so
  the marker survives. `sandbox-entry` runs `claw-attach --restore` (≤20 s, log `~/.cache/claw-restore.log`) BEFORE ttyd serves: each
  marked session is recreated detached with `claude [--model m] --resume <the folder's OWN interactive conversation id>` (`mam-ops --restore-convo`; review fixes 2026-12-23: the marker's own line-3 id first, then the folder's own interactive conversation by id, `--continue` ONLY when the key holds transcripts no other folder really shares and not all are scheduled jobs' runs (as before), else a fresh session; a fresh
  `.stopped` marker or a missing cwd drops the marker instead). So after hibernation, an image update or a host reboot the SESSIONS panel
  shows the same sessions and each pane opens on its old conversation; only an answer that was mid-stream is lost.
  `test/chat/claw-restore.test.js` runs the real script against a private tmux server. **Moving a running sandbox to a new image = `node
  server/cli.js sandbox restart <email>` in the app container, nothing else** (preflight first; node-app "Deploy"). Never `docker stop` a
  sandbox by hand, and never restart the sandbox a session is running in without the operator's explicit go-ahead
  given in that turn, after saying the session will end: a stop whose start then fails locks the member out of every terminal with
  no way back from inside. A restart still costs unsent typing and a mid-stream answer, and sessions that were running BEFORE a
  container had markers are not restored (their transcripts are in `/resume`) - say so before one, and prefer the hot path.
  The restore's `claude --resume <id>` falls back to a fresh claude in the same session when it exits non-zero; the tmux conf sets
  `exit-empty off` so the hook also runs when the LAST session ends by itself (else its marker would stay and resurrect it).
  Tell a member exactly that when they ask whether "uncheckpointed sessions were lost". A redeploy of the app/proxy containers alone
  stops nothing in the sandbox. **Page-open restore:** the first
  listing a page makes (`GET claw/sessions` admin / `GET claw/sandbox` member) runs `clawLive.restoreHibernated`: wake the container,
  remember `record.session` again (the pane embeds it at once; the sessions themselves are already back - "Session restore" below),
  clear the record, wait ≤8 s for the agent. A member's own 🛑 never writes the record, so a sandbox
  stopped on purpose stays stopped. The SPA's `waitSandbox` (`app/data.js`) polls every 250 ms. **RUNNING (or the exec agent answering) does not mean ttyd listens**: sandbox-entry launches mam-chatd before ttyd, and on a cold host the embed can hit :7681 in the same second ttyd binds it → a 502 in the pane. `waitTtyd` (clawLive.js; `startSandbox` + `restoreHibernated`) waits for the port, bounded by `MAM_TTYD_WAIT_MS` (8 s). **Cold start (measured on the single-host site, low-tier limits):** create+start 0.9 s, mam-chatd answering 1.5 s after start, claude's first UI 0.3 s after launch, so tab-open → usable terminal ≈ 3 s; a warm sandbox saves only the first two. `claude update` never runs in the sandbox (`CLAW_NO_UPDATE=1` + `DISABLE_AUTOUPDATER=1` are image env) - the store manages versions. Keeping a sandbox warm is a MEMORY question (an idle claude ≈ 330 MB RSS; that host had 3.9 GB), which is why the idle limit is per tier. Reference: `node-app` "Sandbox, exec, idle sweep".
- **Live verification: `bash dev/docker-live.sh`** on the docker host, from the stack's `dev/` (node-app skill "Dev + test").
- The design below is what carries into the sandbox; the specifics of one installation were dropped from this file.
- **Attachments are a temp bucket by design:** 📎 takes any file (images downscaled, others as-is in chunks, capped by the member's tier `attach`: low 6 MB, med 25, high 100, unlimited none), saved in `~/.claw-uploads/` and pruned after ~7 days; the product-wide `keep-upload` skill (`sandbox/claude/skills/keep-upload/`, named in the sandbox CLAUDE.md) is what puts one into the project repo (copy, commit only that file, push).
- **Stop button + one stop modal:** `button.bp-cx-stop` sits beside the Compact split on BOTH seats and calls `bpStopSession(false)` (`app/term-embed.js`; seat 2: `true`, it has no checkpoint). `checkpointThenStop` (`app/term-embed.js`) is the one modal with every way to stop: OK = "Compact and stop", `bpAsk` (`app/ui.js`)'s second action (`altLabel` / `altDanger`, resolves `{ok:true, alt:true}`) = "Stop now", plus the close-tab rider. The icon is a plain red octagon (`.bp-stopsign`, no white bar: with one it read as the Compact plunger).
- **The context group is placed by FIT, not by a width (the rule for all our UI, written for members as the product skill `responsive-fit`; the icons-only step is kept):** `span.bp-cx` (meter, Compact split, seat 2's Merge needed, Stop) carries `data-fit` = `full` (icons + labels) | `icons` | `drawer`, the first that fits the top bar. `cxFit(g)` (`app/shell.js`) measures: every visible neighbour at its real width WITH `#bp-top-cx` hidden for the length of the measurement (a crowded bar squeezes them and the answer would then depend on the layout being judged = flip-flop), the bar's gaps and padding, the name at `TOP_NAME_FIT` (`app/shell.js`) 16px (at most 220px), and the group's width per layout on a hidden clone. `placeCx()` (`app/shell.js`) sets the attribute, moves the one node between `#bp-top-cx` and `#bp-left-cx` (first child of `.bp-left`, the ☰ panel), then `fitTopName()` (`app/shell.js`); it runs from the bar's ResizeObserver (`watchTopName` (`app/shell.js`)), at build, and when seat 2 mode flips. **The sum is only the first guess; the laid-out bar is the judge:** `cxFit` returns `{fit, usage}` and `placeCx` then APPLIES each layout for real, in the order labels + usage, icons + usage, labels, icons, drawer, and keeps the first in which the name is whole at 16px (a fifth more while the usage meter shows) and the bar does not overflow. Reason: in one Brave browser the sum came out about 45px short of the real layout (cause not found; headless Chromium does not show it), so a layout that "fits" cut the name. `fitTopName` likewise steps the font down while the name is still cut. **The plan-usage meter (`.bp-usage-mini-slot`) is the first thing to leave the bar** (class `bp-no-usage` on `.bp-top`; the same bars are in the side panel): the name's room comes before it and before the button labels. To test a fit change, imitate the skew (`.bp-top-cx > .bp-cx { padding-left: 45px }` reaches the real group, not the measuring clone) and scan several name lengths x widths for `scrollWidth > clientWidth` on `.bp-top-name-txt`. No `@media` width decides any of it. `renderRight` (`app/nav.js`) empties both slots; a press on a button in the panel closes the drawer. Stop = stop-sign svg (`.bp-stopsign`) + `span.bp-cx-stop-t`.
- **Context meter + Compact:** (the ▾ menu holds TWO rows: `Compact and pick up` first with a `default` tag (the same action as the button, shown so the member understands the choice; never drop it to shorten the menu), then `Compact and clear`; it is rebuilt at every open, `cxBuild` (`app/project.js`); a project with a seat 2 gets a head with one row per seat and its session's context % from the last attention poll (`clawForProject(proj, k)` (`app/term-attach.js`) + `bpCtxLast` (`app/term-watch.js`)), the pane's seat bold and the other faded; the top bar meter is repainted wherever `currentClawSession` (`app/term-embed.js`) changes, so a seat switch shows the new seat's figure at once; under the seat rows a repo line from `GET projects/seat-status?seat=N&fetch=1`. **With the pane on SEAT 2 the Context meter and Compact are hidden** (`.bp-cx[data-seat2]`, set by the context painter; the hotkey toasts) and a `Merge needed` label stands in while seat 2's clone has uncommitted changes or unpushed commits (`seat2Check` (`app/project.js`), at most every 15 s): seat 2 keeps all its work as local commits, `mam-sync` only commits there, nothing is pushed or pulled by itself (docs/design/second-seat.md "Seat 2 keeps its work local"; a `Stop` button beside it is the seat 2 session's stop, `bpStopSession(true)` (`app/term-embed.js`))) a project has ONE toolbar row, the top bar: its head (`.bp-head.bp-head-top`: issues, host, seat (only when the project has a seat 2), model, ⇄, ⬆) mounts in `#bp-top-proj` right of the name, and `#bp-top-cx`, just left of the username, holds the context meter (`.bp-cx-meter.bp-mt`: CONTEXT + reading, the 1M mark, a bar; `.bp-mt` = the shared top-bar gauge look, no button chrome, also worn by the plan-usage meter `#bp-usage-mini-slot` that sits just left of it; `bpCtxPaint` (`app/term-watch.js`) must run AFTER the meter is attached: it retires itself when its meter is not on the page) and the split button `.bp-cx-split`: **Compact** (`#bp-sync-clear`, the plunger mascot = rig state `checkpoint`, paused by `bp-mind-off`, plays on hover / focus; checkpoint + clear + pickup, (Ctrl/Cmd)+Shift+S) and a ▾ menu with ONE item, Compact and clear (checkpoint + clear, no pickup; the default and the stop items were ruled out of the menu). Stopping is the Stop button's modal (entry above); `bpStopSession(now)` is set by `embedTerminal` (`app/term-embed.js`). `renderRight` (`app/nav.js`) empties both slots. Class names are `bp-cx-*`: `.bp-ctx*` belongs to the project-context settings and clashed. Data: `claw-attention` measures `ctx` at every `Stop` (`context_used`: the last main-thread reply's `usage` in the transcript: input + cache read + cache write + output tokens; kept across other events, gone at `/clear` with the state file) and at `PostCompact` (manual `/compact`, auto and idle compaction; registered in the image's managed settings): ctx = the transcript's `system`/`compact_boundary` record's `compactMetadata.postTokens`, 0 (bar hidden, "not measured yet") when it has none or the transcript has not caught up within ~1 s; PostCompact never changes state / reason / stamp (not a turn) and creates no state file. A main-thread `compact_boundary` newer than the last reply always wins in `context_used`, so no event reports the pre-compaction number -> chatd `/attention` `sessions[].ctx` -> the page's 5 s `claw/sandbox/attention` poll -> `bpCtxPaint` (matched by tmux session name). Scale = `CTX_WINDOW` (`app/term-watch.js`) 1M (green, amber from 40%, red from 75%), the window `claw-attach` pins with `CLAUDE_CODE_AUTO_COMPACT_WINDOW=1000000` (it wins over the member's `/config`; Claude Code caps it at the model's own window, so on a model with a smaller window the bar under-reads).
- **No session, no context group:** `paintCtx` (`app/project.js`) sets `data-off` on `.bp-cx` while `currentClawSession` (`app/term-embed.js`) is null (CSS hides it, and the ☰ panel's slot
  with it) and calls `placeCx()` (`app/shell.js`) when that flips; nothing to measure, compact or stop is shown before a session runs. The seat-2 branch is unchanged.
- **Maximized pane names its project:** `.term-keys-name` (first in the terminal's key bar, `bp-ovf-keep`, at most half the bar) shows the project's
  display name only under `.bp-max`, where the top bar with the name is hidden.
- **Compaction is the member's, never Claude Code's own timing:** both launch lines (`claw-attach` `CLAUDE=` and the relaunch after a model change in `mam-ops`) carry `CLAUDE_CODE_AUTO_COMPACT_WINDOW=1000000` and `--settings '{"idleCompaction":false}'` (Claude Code otherwise compacts a session that sits idle, before the prompt cache expires, in the middle of a task the member walked away from). Passed on the command line because the member's own `~/.claude/settings.json` is theirs. A new launch flag must go into BOTH lines, and the tests that pin them (`test/sandbox/mam-ops.test.js`, `test/chat/claw-restore.test.js`). Applies to sessions started after the roll.
- **Bottom-bar model pickers, restart in settings:** the session-model select (`bpTermModel` (`app/models.js`), built by `mountProject` (`app/project.js`)) sits in the terminal key bar right of `.term-keys-sp`; the todo chat's `.chat-model` sits in `.chat-keys` (the `#bp-chat-model` head slot is gone, whatever older notes say). The top bar's ⬆ is gone: `askRestartSession` (`app/models.js`) runs from project ⚙ → SESSION (admin, or a stuck session) and from the login banner's "Restart session". The context meter's limit is the session's own `ctx_max` (claw-attention reads `CLAUDE_CODE_AUTO_COMPACT_WINDOW` from the session environment; 0 → the SPA's 1M default). It is not capped by a smaller model window.
- **Files stay in the project (`sandbox/claude/CLAUDE.md` "Files stay in the project"):** a session's hidden context confines it to the project clone: deliverables inside the project, throwaway files in `<project>/.mam/tmp/` (`.mam/` is git-excluded), outside only `~/.claude/`, `~/.claw-uploads/`, the managed tools and paths the project's own instructions or the member name. It is an INSTRUCTION (it overrides Claude Code's own "use the scratchpad" prompt), not an enforced boundary: nothing in the sandbox stops a write outside the project. Cause: a session left its output in the container's temp storage, where the file browser cannot show it.
- **Member-owned home (2026-11-05):** `sandbox-entry` refreshes only the PRODUCT's skill dirs (by name) and its `~/.claude/CLAUDE.md` each start; a member's own skills (e.g. symlinks into their clones) and `~/.claude/member.md` (imported by the product CLAUDE.md via `@~/.claude/member.md`) are never touched. Image: Node 24, `PATH` starts with `~/.local/bin` (user-level aws/terraform/npm-linked tools).

## Sessions + stateless discovery
- **Discovery** is `liveForHosts` (clawLive.js): the sandbox's tmux sessions (exec channel) UNIONED with the session remembered at ▶ start, cached 15 s
  per user; the client keeps the last list on a failed `claw/sessions` (one toast) instead of blanking it. **A scan that could not be made is not an
  empty list:** when `describe` throws or the tmux exec does not answer (an app roll, a busy host), `sandboxLive` returns `failed: true`, does not cache,
  and fills in the last good scan (user_kv `_mam_live_last` `{at, entries}`, used for 10 minutes; in the DB because a roll restarts the app). Without it a
  returning tab showed ▶ start over a running session until a refresh. A session stopped during such a failure can stay listed for a short while. (The LAN `claw_live` ssh scan, its miss
  caches and `claw/unreachable` were removed 2026-11-04.)
- **No registry.** Live tmux state is the single source of truth. Sessions live on the dedicated socket `tmux -L claw`, named `claude-<fullPath with / -> ->-<8hex
  sha1(abspath)>`. Single naming source: the `claw-name` rule (the retired `claw_start` called its helper) — the sandbox's `claw-attach`
  must keep the same rule. Never reintroduce a stored session list (a persisted registry once held corrupt rows that shadowed live sessions). **The tmux name is an internal key: the UI shows a session by its PROJECT's display name** (`claw/sessions` `label`, `GET minds` `name` = `lib/registry.js labelFor`: last folder + the project's `name_depth` parents; after the SESSIONS panel showed raw `claude-…-8hex` keys). `GET minds` lists only `claude-*` keys: the todo chat's own claude in the sandbox fires the same hook keyed by session_id, and those turns are already todo minds (a UUID 'needs you' card that led nowhere, 2026-11-08).
- `GET bp/v1/claw/sessions` -> `liveForHosts` for `clawHosts()` (= `sandbox`): `tmux -L claw ls -F "#{session_name}:#{session_path}:#{pane_current_command}"` over the exec channel.
  Cached 15 s per user; `claw/start` and `claw/kill` bust it.
- **Separator must be `:`** — tmux forbids it in names but sanitizes control chars (TAB -> `_`) in `-F` output, which once glued name+cwd into an
  invalid session name and caused a ttyd reconnect loop.
- **Probe via the exec channel even for the local host:** a web process under systemd may run with `PrivateTmp=yes`, so a local tmux probe sees a
  private `/tmp` without the socket and reports zero sessions. (Containers: the exec target, not the app container, owns the socket.)
- **HARD RULE — every tmux `-t` on the claw socket is exact-match.** Session commands (`has-session`, `attach-session`, `kill-session`,
  `list-clients`) take `-t =NAME`; pane commands (`capture-pane`, `display`, `send-keys`, `respawn-pane`) take `-t =NAME:`. tmux otherwise falls back
  to PREFIX match, so a name that is a prefix of another session (e.g. a `-oc` twin) silently hits the wrong one. **Quote it (`-t "=NAME"`) on any
  line run by a remote login shell** (zsh with EQUALS expands bare `=word`); bare `=NAME` is only safe inside `bash -c`/`bash -s`.
- A host/sandbox reboot kills its tmux sessions; discovery then finds nothing and the pane shows ▶ start. Expected.
- `claw/kill` (bridge `claw_kill`) refuses any session not matching `^claude-[A-Za-z0-9._-]+$`, flock-kills it (repo kept), busts the cache; the pane
  reverts to ▶ start (🛑 in the toolbar).
- **Each host runs its OWN session** for a project (same name, per-host socket). Switching the host dropdown
  embeds its session if one exists; otherwise it shows the placeholder (model pick + ▶ start) and launches NOTHING — ▶ is the only launcher
  (`claw/start` is create-or-attach). In the sandbox world this collapses to one host per member.

## Serving chain
```
browser --cookie--> reverse proxy /claw/ --auth_request--> app cookie gate /_claw_authz (200/403)
                                         \--> ttyd (WS upgrade) --per connection--> claw-attach <host> <session> <cwd> [model]
                                                                                      \--> tmux -L claw attach
```
- Gate: `GET /_claw_authz` (`server/lib/clawAuthz.js`; also `GET /journal/?bp_claw_authz=1`) returns 200 for an admin session (today), else 403. It is
  a cookie request on purpose (no CSRF header: iframe requests carry none); the REST `claw/authz` route is only an admin-session probe (`{ok:true}` /
  403), NOT what nginx uses.
- **Origin check (2026-12-13):** the gate answers 403 `bad origin` when the forwarded request carries an `Origin` header that is not the `MAM_BASE_URL` origin (the same comparison as the chat socket, so another website cannot open a member's terminal); a request without `Origin` is unaffected.
- **The hop to the member's sandbox (2026-10-26, verified; ported to Node 2026-10-27):** the 200 carries `X-Claw-Upstream: <ip>:7681` —
  `upstreamFor(uid, authzHost(req))`: the host is `?host=` on the gate or the first `?arg=` of the original request URI, which nginx passes as
  `X-Original-URI`. `sandbox` → the member's task IP from `describe()` (`MAM_SANDBOX_IP` 'private' default; 'public' while the app tier is outside the
  VPC), **403 until RUNNING**; anything else 403. `dev/nginx/default.conf`: `location = /_claw_authz`
  (internal, `proxy_pass` to the app, body off) and `location /claw/` (`auth_request`, `auth_request_set $claw_upstream
  $upstream_http_x_claw_upstream`, `rewrite ^/claw/(.*)$ /$1 break`, `proxy_pass http://$claw_upstream` — the rewrite is required: a variable
  proxy_pass does no prefix stripping — WS upgrade headers, 1 h timeouts, no buffering, `Cache-Control: no-store, private`). Verified with a local
  nginx + a gate stub: `/claw/` → ttyd's page from the sandbox, `/claw/ws` → 101 with `Sec-WebSocket-Protocol: tty`, unknown host → 403. The pane
  side: `waitSandbox()` (`app/data.js`) polls `claw/sandbox` after a ▶ start until RUNNING with an IP (3 min cap) before `embedTerminal` (`app/term-embed.js`), so ttyd is never
  embedded into the gate's 403. (The Fargate-era `app_ingress_cidrs` / `MAM_SANDBOX_IP` dev path is gone with the 2026-11-04 AWS teardown.)
- `MAM_CLAW_URL` (default `/claw/`; boot payload `claw_url`) is the public ttyd base. `clawUrl(s)` (`app/term-attach.js`) appends
  `?arg=<host>&arg=<session>&arg=<cwd>[&arg=<model>]`. The proxy must send `Cache-Control: no-store, private` so no CDN caches an authed terminal.
- **ttyd execs `claw-attach` per connection and RESPAWNS it on every exit** — a fast-failing attach is an infinite reconnect loop that reads as a
  browser fault. claw-attach must attach or create+attach and never fail when a session legitimately exists; on an unreachable target it should print
  the reason and wait for Enter instead of exiting. Diagnose from the ttyd log: exit code 255 = ssh/exec channel never reached the target, 1 = attach
  failed (session gone), a `killing process` line instead = the browser closed first. A page fetch per cycle = the app recreating the iframe;
  `token`+`ws` with no page fetch = ttyd's own client reconnecting.
- **ttyd renderer:** the unit passes `-t rendererType=dom` (no GPU-purgeable canvas). The PTY-READ STALL (ttyd 1.7.4: a lost writeable callback leaves
  one connection unread while pings keep it alive; whole process degrades with age) is fixed only by restarting ttyd; the restart must not kill tmux
  (ttyd's unit needs `KillMode=process`, or run tmux outside ttyd's cgroup). `claw/ttyd-restart` (`claw_ttyd_restart`) is the one-tap cure —
  specific to the retired LAN host (systemd unit `claw-ttyd`); re-do it for the sandbox's process supervisor.
- **Stock `ttyd.service` from the distro package can steal the port** at boot — mask it wherever you provision ttyd.

## WebSocket / proxy facts (measured; trust them, do not re-theorize)
**A probe must end by itself.** `ws-probe.py` treats `recv() == b''` (the peer closed the TCP connection with no WebSocket close frame, which ttyd/the edge does after a roll) as the end of the read, and `claw-probe.sh` runs it under `timeout 60`: a read loop that ignores EOF spins at 100% CPU for ever, and leaked probes once loaded the host for days. A probe that prints `SERVER CLOSED the connection (no close frame)` with OUTPUT BYTES > 0 is a pass.

Helper scripts next to this file: **`claw-probe.sh`** (THE first move when terminals misbehave: on the compose host it mints a throwaway
cookie session for a member inside the app container, runs `ws-probe.py` through the edge exactly as a browser would - token, `tty`
handshake, init, screen dump - destroys the session and shows ttyd's log; defaults = the first account (uid 1) and their newest claude-* session; the script holds no host: give `--host/--port/--app/--site`
or name a site file (`MAM_SITE_FILE=site/sites/<name>/site.env .claude/skills/journal-claw/claw-probe.sh`); also
`--uid/--session/--cwd/--sandbox`; its header says how to read each failure), `ws-probe.py` (the stdlib
ttyd WS client it drives: `--base http://host:port[/claw]` + `--cookie` via the edge or `--basic mam:<ttyd -c credential>` straight
at the sandbox's :7681 to bypass the gate, `--arg` repeated = claw-attach's argv host/session/cwd; an existing session name attaches
a 2nd tmux client for the probe's lifetime; exit 1 token refused / 2 no 101 / 3 no output), `ws-endpoint-lock-test.py`, `ws-cap-test.py`,
`h2-settings.py`, `osc52-probe.py` (see Copy below).
- A WebSocket cannot ride HTTP/2 through typical CDNs (no RFC 8441 `SETTINGS_ENABLE_CONNECT_PROTOCOL`; `h2-settings.py <host>` checks it) — each WS needs its
  own HTTP/1.1 connection. A curl WS probe over h2 gives a misleading 404: force `--http1.1` and send `Sec-WebSocket-Protocol: tty` or ttyd logs
  `adopted` but never `WS`.
- **There is NO 6-connection cap on WebSockets** (`ws-cap-test.py`). Do not build sharding, an SSE transport or a SharedWorker mux to get under a cap.
- **Chromium serialises WebSocket handshakes ONE AT A TIME PER IP ENDPOINT (`WebSocketEndpointLockManager`).** One handshake that hangs parks every
  later WS to that endpoint in that browser profile, and the queued ones are never put on the wire — so page+token return 200 but no `ws` line appears
  anywhere server-side, another browser profile works, and closing tabs "fixes" it. `ws-endpoint-lock-test.py` proves it. **Rule: nothing in the chain
  may let a WS upgrade hang.** The proxy terminal location needs a short `proxy_read_timeout` (the shipped configs use 1 h; ttyd runs `-P 30` = ping at 30 s, hangup at 37 s, so keep every proxy idle timeout well above 37 s). **The "Reconnecting..." drops (open) start in the browser, not in ttyd or the proxies**: the ttyd client reconnects (`/token` + `/ws`, no page fetch) while its old connection is still open server-side, often several tabs within the same second; no close arrives through the CDN / the reverse proxy in front of the app / Caddy (a proxy logs those sessions without a close), and ttyd's ping hangup reaps the orphan at 30k + 37 s. So "WS closed" counts and 37 s lifetimes measure the reaping, not the cause; the drop rate does not follow ttyd's `-P`, and a very long `-P` leaks the orphans as extra tmux clients. Count drops as `WS   /ws` lines with no page fetch. Evidence comes from the browser: read the `wsdrop` lines ("Disconnect recording" below) before forming another theory; suspects: the browser dropping sockets on a network-change event, the CDN's client leg. Do not test a theory by changing ttyd's ping again. The proxy also needs a short
  `proxy_connect_timeout` (5 s), and short timeouts on the `auth_request` subrequest too (a 24 h read timeout once let a wedged ttyd hold the lock for
  a day).
- `watchAttach(box, s)` (`app/term-attach.js`): if no tmux client attaches (via `claw/health`) it drops the iframe and offers "try again" — removing the iframe is
  the only way a page releases the lock. **It must be fail-safe: act only on a definitive negative (bridge answered `EXISTS=0/1` and still no attached
  client); an unanswered question is NOT a negative answer** (an earlier cut dropped healthy terminals on two ssh hiccups).
- **Triage rule: isolate to one machine FIRST.** If another browser/profile/machine renders the same session, or the raw ttyd URL fails outside the
  app, stop reading server/app code. Zero trace of the request on the server means the client is the only place left. Prove the server innocent in ~30
  s with `MAM_SITE_FILE=site/sites/<name>/site.env .claude/skills/journal-claw/claw-probe.sh` (TOKEN 200 + 101 + `started process` + a live screen dump = healthy chain).
- **Every terminal looping on "Reconnecting..." at once, right after an app roll = the edge's auth subrequest, not ttyd.** Signature: ttyd's log is
  all `HTTP /token` (hundreds a minute) with no `WS /ws`, the app log repeats `closed incoming websocket connection for path with no websocket
  handler` for `/_claw_authz?arg=…`, and `curl -H 'Upgrade: websocket' -H 'Connection: Upgrade' … http://localhost:<edge port>/claw/ws` WITHOUT a
  cookie answers 101 instead of 403. Cause class: something let the browser's Upgrade headers reach the app's websocket layer on the gate
  route - Caddy's `forward_auth` copies them (nginx's `auth_request` never did), and `@fastify/websocket` answers any upgrade on a route in
  its scope with a 101 + close. The rules that keep it fixed are the node-app skill's (index.js websocket scope; Caddyfile `header_up
  -Upgrade/-Connection` on the subrequest; the raw-socket test in `test/routes/index.test.js`). The sessions are untouched the whole time:
  tmux and the claude processes live in the sandbox, and the fix is an app roll (`--edge` when the Caddyfile changed) - never a sandbox restart.
  After the roll the ttyd clients in the open tabs may have given up (ttyd's log goes quiet): the member reloads the tab or presses try again.
- **`POST claw/sync` (`claw_sync` = `mam-sync` in the clone) has NO caller in the SPA**: the ⟳ buttons inject `/checkpoint` into the terminal and the session syncs itself. Exercise the op through the agent (`POST /ops`), never by asking the member to checkpoint.
- The 🩺 dialog shows no memory section (the host sweep went with the LAN hosts).
- `claw/health` (`claw_health`) reports session EXISTS plus attached clients with a growing `#{client_written}` (1 s double sample): session gone -> ▶
  start; no client -> reconnect; client streaming while the user sees blank -> client paint problem. `claw/mem`, `claw/detach` (detach specific client
  ttys, the safe fix for two differently-sized tabs; NEVER `resize-window`, it flips the session to manual size) and the 🩺 key-bar diagnostic
  (`tabTruth()` (`app/term-attach.js`) reads the same-origin iframe in one tick) feed it. `repaintTerminal()` (`app.js`) re-composites + refits the iframe on tab refocus.

## create-and-attach: `claw-attach`
- **ttyd's `claw-attach` creates AND attaches in ONE step.** The failed design split create (a headless start) from attach (ttyd later): claude was
  born detached, and a concurrent `tmux -L claw` command hit the still-starting server, declared the socket stale and unlinked it, stranding
  server+claude off-socket ("session not found", empty pane, reconnect loop). Every isolated test passed; only the real browser triggered it. Never
  split them again.
- claw-attach stays bash (ttyd execs it as the PTY process and it must `exec` into tmux). Shape: under a lock (`flock -o`, `-o` so the daemon does not
  inherit the fd and deadlock; flock optional on minimal images) run `bash -c 'tmux -L claw has-session -t =<session> || { claude update; tmux -L claw
  -f <conf> new-session -d -s <session> -c <cwd> "<CLAUDE_BASE>"; }'` then `exec tmux attach-session -t =<session>`.
- The `has-session` gate makes CREATE explicit so a fresh session is born on the latest CLI (`claude update` is the native installer and session-safe:
  running sessions keep their old binary). A plain reattach never updates and never disturbs the running claude. Everything best-effort (`|| true`) so
  a failed update still falls through to attach.
- claw-attach only CREATES when given a cwd, so a stale tab cannot spawn a wrong-dir session. The create path narrates progress into the pane
  ("creating one / updating claude first") — a silent 70 s update looked like a dead white box, the user navigated away, the WS closed, ttyd killed
  claw-attach and the session never got created. No apostrophes in that narration (it sits inside a single-quoted `bash -c`).
- The launch string runs UNMODIFIED Claude Code (`IS_SANDBOX=1 claude --permission-mode bypassPermissions`): no double quotes (wrapped as
  `"$CLAUDE"`), nothing sourced or injected — the member's own Claude login lives in the sandbox. Do not add `--remote-control`. `CLAW_NO_UPDATE=1`
  skips the create-time `claude update` (pinned image / offline).
- Optional 4th arg = model: `claude --model <m>` **only on create**, validated to `[A-Za-z0-9._-]`; a reattach ignores it.
- **Tear the iframe down BEFORE killing a session you intend to replace**: ttyd re-runs claw-attach on the client's reconnect and would re-create the
  session from the OLD iframe URL.

## The sign-in terminal is a login-only entry (2026-12-24)
- The session the page opens for a member with no Claude login (`claude-claude-login-<8 hex of sha1($HOME/projects/claude-login)>`,
  `server/lib/sandbox.js LOGIN_PROJECT`) is **never a session**. `claw-attach` decides by the session's NAME alone, before it reads
  anything of the home, and never creates or attaches a session of the `claw` server for it; folder, model, start id and a conversation
  to resume in the URL are not used. Every run (first, reconnect, after the login) comes back to the same entry.
- **What runs:** `claude auth login` (Claude Code's own sign-in command, unmodified, no flag, nothing typed for the member: a link, then
  "Paste code here"), as the one program of one pane: `claw-attach --login-pane`. It loops until a login exists (a sign-in that ends
  without one starts again with a new link, at most 10 times), then exits: pane, session and tmux server go with it, and the entry
  prints the one fixed line `Signed in to Claude. Go back to the page.` and stays on it (2 s poll; a sign-out, e.g. the plan gate's,
  leads to a new sign-in). A login that arrives another way while the command waits ends the command 10 s later. "A login exists" =
  `logged_in()` in the script, the same rule as mam-chatd's `loggedIn()` (the file, and `refreshTokenExpiresAt` not past).
- **No shell, no tmux command:** its own tmux server `tmux -L claw-login -f /dev/null` (no conf from the home, none from /etc); before
  the pane exists: every key table emptied (`unbind-key -a -T root|prefix|copy-mode|copy-mode-vi`), `prefix` and `prefix2` `None`, mouse
  off, `remain-on-exit off`, `default-shell /bin/sh`. Typed prefix keys arrive at the sign-in command as plain bytes. `exit-empty`
  (tmux's default) ends the server with the session. Nothing `exec`s a shell after the command; `hold` is `sleep 60`.
- **Nothing of the home is read by the entry:** PATH is `/usr/local/bin:/usr/bin:/bin`, `claude` is the file BESIDE the script
  (`$(dirname "$(readlink -f "$0")")/claude`: the product store or the image, both read-only for the member), `~/.config/mam/env.d` is
  NOT sourced, `BROWSER` is unset. An install whose workspaces need a proxy to reach Anthropic must set it in the container's
  environment: env.d does not reach the sign-in. What Claude Code itself reads in `~/.claude` during `auth login` is its own.
- The entry itself reads nothing of the home; the container start is not part of it.
- **Server:** `clawLive.closeLoginSession` -> `exec.js tmuxKillLogin` (one exec: the old full session of that name on `claw`, and
  `tmux -L claw-login kill-server`). The gates (`ready.js loginTerminalOnly`, `sweep.js notSetUp`, the start cap) are unchanged.
- **A workspace that was running at the roll:** an OPEN sign-in terminal of the older script stays what it was until the page or the
  sweep closes it (as before); the next run of the entry (a reload, a reconnect) ends that full session and its live marker and starts
  the sign-in command, so the member gets a NEW link (a code from the old link no longer fits). `--restore` drops a marker of that name.
- **The page (`app/claude.js`) did not change:** it reads the link out of the terminal and sends the code as a line; it types `/login`
  only at a Claude prompt, which this entry never shows (still used by a workspace on older scripts: `product disable`).
- Needs a Claude Code that has `claude auth login` (the managed store's and the image's have it). Tests: `test/sandbox/claw-login.test.js`
  (the real script on a pseudo-terminal, `test/sandbox/pty-run.py`). NOT proven: a real sign-in (the link's shape on the page, the code
  prompt); if the page finds no link in 30 s it shows the terminal, as before.

## ▶ start on the pane
- Host dropdown + model picker + ▶ -> `POST bp/v1/claw/start {project, host}` (host validated against `clawHosts()`, project against
  `^[A-Za-z0-9][A-Za-z0-9._/-]*$` after `canonicalPath`) -> `startSandbox` (clawLive.js): ensure the container, remember `_mam_sandbox_session`, return the name + cwd (`claw-name` rule; creates NO tmux session). The frontend then embeds ttyd and claw-attach creates+attaches. A ▶ start is a fresh
  conversation (`/resume` once attached).
- **Launch-on-model:** the picker value goes as the 4th ttyd arg (`clawUrl` (`app/term-attach.js`)), remembered per project in `localStorage` `bp_startmodel:<path>`. This is
  the RELIABLE way onto a non-default model — prefer it to switching a live session.
- Host resolves most-specific first: this tab's `sessionStorage` pin (`bp_host:<path>`) -> the shared `projects/active-host` (but a shared host with
  NO live session for the project loses to a host that has one — boot awaits `loadClaw` (`app/data.js`), so the cached sweep is real at resolve time) -> an existing
  session's host -> the first configured host. Without the per-tab pin two tabs on different hosts flip each other. **Every user-driven host adoption
  pins BOTH scopes via `pinProjectHost(path, host)` (`app/minds.js`)** (tab pin + the shared POST): the head dropdown change AND the Sessions-view row click; a
  tab-only pin leaves the shared host stale for the next fresh tab. `useHost` (`app/project.js`) appends a missing `<option>` so the dropdown never shows a host other
  than the embedded session's. (In the product the host list is the member's sandbox; the resolution order still holds.)
- **`renderProjectClaw` (`app/project.js`) embeds optimistically** from the cached `state.claw` (does not wait for the cross-host sweep), refreshing in the background
  (`adoptHost` (`app/project.js`)/`loadClaw` (`app/data.js`)) and re-rendering only if discovery changed. **`embedTerminal` (`app/term-embed.js`) is IDEMPOTENT** (`#bp-term` carries `data-claw = host+'
  '+name`): a repeat render of the same session keeps the iframe, because re-creating or re-parenting an iframe aborts ttyd's WS mid-handshake (blank
  terminal on switch, which masquerades as a server bug). **A "no session here" sweep must never tear down a terminal that is busy creating that very
  session** (a create can take a minute because of `claude update`).

## Second seat sessions (2026-11-27; docs/design/second-seat.md)
A project's second seat is a second full clone at `~/.local/share/mam/seats/2/<fullPath>`, so its session is just another `claude-*` tmux session: the name rule is untouched (a function of the absolute cwd), `claw-attach` and ttyd need nothing new, the tier `maxSessions` counts it. `claw/start` and `claw/sync` take `seat` (the server derives the cwd; 409 `bp_seat_off` without the flag). Mapping a live session back to its project: `projectFromCwd` also understands the seats root, `seatFromCwd(cwd)` gives 2; `claw/sessions` and `GET minds` carry `seat: 2` and the label `<project> · 2` (`labelFor(uid, project, 2)`). `seat_remove` kills the seat's session and touches `~/.cache/claw-stop/<session>.stopped` so a still-open pane cannot re-create it.

## Stale-client trap (build chip)
The SPA shell (PWA / app-mode window) keeps app.js in memory and may not re-fetch on reopen even though the page is
no-store; symptoms (wrong args, exit-1 chatter, "▶ start" for a live session) look exactly like server bugs.
`appVersion()` (newest mtime of app.js, its modules and the `css/` slices; `lib/spa.js`) rides in the boot payload, `recents` and the public no-store `bp/v1/app-version`;
`initVersionWatch()` (`app/shell.js`) shows a **build chip** (bottom-left, tap = hard reload) and, on a new server version, RELOADS THE TAB QUIETLY
as soon as nothing is unsaved (rule: a deployment is quiet - no "New version" chip, ever). Unsaved = a visible 💾 button
(`title="Save now (unsaved changes)"`: journal / todo body / ToDo.md) or a member-typed (`_bpTyped`, set by a capture `input`
listener), still non-empty textarea / text input; while unsaved it re-checks every 2 s. `sessionStorage bp_ver_reloaded` = one
reload per server version (no loop). Never test "any non-empty field": an open ToDo.md editor is always non-empty and would block every reload. **Rule: check the chip FIRST
when behavior makes no sense — stale JS looks like a server bug.** Flip side: the server reads app.js, the `app/*.js` modules and the `css/` slices from disk per request, so a
page load DURING a multi-edit refactor runs half-applied files.

## Toolbar, key bar, pane rules
- Project head is ONE row by horizontal scroll, not wrap (`.bp-head`, `overflow-x:auto`): title, host dropdown, model dropdown, then `bp-head-right`
  with **🛑 stop · ⟳ · ⟳+ · ⬆**. 🛑/⬆ render into slot spans that `embedTerminal` (`app/term-embed.js`) fills and `clearTermActions()` (`app/term-embed.js`) empties. A global `select{width:100%}`
  rule blows up bare selects; `.claw-host` overrides it.
- Terminal key bar `.term-keys` (bottom of `.term-wrap`): leading **🎤 Ask + ✏️ typer** (the mic's `shape` prepends any text already in the typer box —
  half-type, tap 🎤 to finish the thought; same rule as the chat mic), arrows, then ONE row with no popup (the `…` popup `.term-more` is gone): ALWAYS visible (`bp-ovf-keep`) 📎 attach · 📋 paste ·
  then SHOW-IF-POSSIBLE in this order 🔗 links (project terminals only; with a new-links counter badge) · ⧉ copy · 🩺 doctor · esc · tab · ^C (`bpOverflow` (`app/ui.js`) drops the tail into ⋯ first), then ⤢ (kept). The whole group hugs the right edge through ONE auto margin (`term-key-gap` on 📎); `.term-keys .td-max-btn` has `margin-left: 0`, because a second auto margin leaves ⤢ alone across a gap (that was rejected). Voice reuses the top-bar mic
  (`wireMic` (`app/voice.js`)), which in the inherited code posts to `bp/v1/transcribe` (whisper; the product moves this to Amazon Transcribe).
- **🔗 links + counter (2026-12-01):** the Amazon button row (its builder, the pills, their ✕, `amazon/hidden` / `amazon/hide` calls, the todo chat's row) and the screen-scraped link button / 🔗 list modal (its painter and the `claw/buffer` list; `extractUrls` (`app/claude.js`) stays for the Claude sign-in link) were REMOVED. Links now live in the project's Files panel as `links/<name>.url` files, captured server side from the sessions (`GET projects/links?project=` -> `{ok, added, paths}`; `added` = NEW link files that call wrote). In a todo chat an Amazon link is just the normal link in the message. The key bar keeps ONE `🔗` (`button.term-key.term-key-links`, same slot and overflow group as before, only when `s.project`) carrying `span.bp-link-badge` (accent pill, top-right corner, absolute so the width never changes; `99+` cap; hidden at 0). `pollLinks` (`app/term-embed.js`; in `embedTerminal` (`app/term-embed.js`)) calls `projects/links` once when the bar is built and every 20 s while the bar is on the page and the tab visible, with its own guard (one call at a time, a hung one is let go after 30 s; `api()`'s 4th argument is a retry flag, not fetch options); a failed call is silent. `added` is summed into localStorage `bp_links_new:<project path>`; when it is > 0 and the Files panel is open the panel reloads (`filesPanels[path].refresh()`, open folders + scroll kept) without clearing the counter. Pressing 🔗: counter to 0, `setPaneMax(split, '')` (`app/panes.js`) if the terminal is maximized, `setTodoSplitMode(split, 'split')` (`app/panes.js`) if the ToDo side is collapsed, then `filesPanels[path].reveal('links')` (opens the panel if closed, reloads, opens the `links` folder, scrolls it into view); with no Files panel on the page it toasts. `amazonLinkInfo` / `amazonIcon` (`app/files.js`) stay (the tree's link rows use them).
- The esc / tab / ^C / arrow keys are `term-key-touch`: hidden by CSS on `(hover: hover) and (pointer: fine)` devices (a keyboard has them), kept on touch. (The 🗂 Files key and its modal were removed 2026-11-27: files live in the ToDo side's Files panel, journal-app skill.)
- **✏️ typer** pastes a whole line into the terminal + Enter. `readTermInput(ifr)` (`app/terminal.js`) reads the current draft from claude's boxless prompt (draft between
  two full-width `─` rules, marker `❯` + NBSP; xterm `isWrapped` rows rejoin without newline; empty-placeholder text returns ''). Ctrl+U only kills
  the cursor's LINE in the multi-line editor.
- **⧉ copy / `claw/buffer`** (bridge `claw_buffer`): `capture-pane -p -J -S -5000` for the session, else the tmux paste buffer; Claude Code draws on the ALTERNATE screen, so tmux has NO scrollback for it (`history_size` 0): `claw_buffer` therefore prepends `claude_history()` = the newest transcript of the session's cwd as text (prompts, replies, one line per tool call; newest 400 KB) above a `current screen` rule; **⧉ ALWAYS opens that history in the text modal** (a highlight is already on the clipboard via OSC 52, so the old copy-the-selection-first path only repeated "copied"; the SPA no longer calls `?sel=1`); `claw_selection`
  returns a fresh (<90 s) selection and, if the pane is in copy-mode with a selection but no buffer (drag ended outside the pane), materializes it
  with `copy-selection`. Drag-to-copy relies on tmux `set -s set-clipboard on` (in `sandbox/tmux/claw.tmux.conf`) emitting OSC 52; xterm.js has no OSC
  52 handler, so `wireTermClipboard(ifr)` (`app/term-embed.js`) registers one and writes via the IFRAME's `navigator.clipboard` first (after a drag the iframe document
  holds focus; Chromium's writeText needs it). `showCopyFallback` (`app/ui.js`) / `showTermCapture` (`app/terminal.js`) are the modals; Esc closes both. `osc52-probe.py` verifies
  emission: `set-buffer` without `-w` never emits OSC 52 (false negative), an empty copy-mode selection makes no buffer, and a tmux attach from inside
  a claw session must unset `$TMUX`.
- **🔗 links:** ttyd's xterm has `linkHandler:null` and tmux only re-emits OSC 8 with the `hyperlinks` terminal-feature, so links in the pane are not
  clickable. 🔗 pulls `claw/buffer` and lists URLs (`extractUrls` (`app/claude.js`) re-joins claude's layout-wrapped URLs with a width guard, rstrips padded lines, trims
  trailing prose punctuation).
- **📎 upload into the project:** a project terminal sends `project` (`s.project`) with every upload; for one of the member's own projects the route adds `fullPath` and op `upload` writes `<project>/upload/<name>` (seat 1's clone, the one the Files tree shows; never pruned, git-added on every chunk) and that path is typed into the session. No project (todo chat), an unknown one or no clone yet = the temporary `~/.claw-uploads` as before.
- **📎 upload:** `POST bp/v1/claw/upload {host, name, data}` (host in `clawHosts()`, name `^[A-Za-z0-9._-]+$`, base64 body <= 14 MB; route body limit
  16 MiB) -> bridge `upload` writes `~/.claw-uploads/<name>` in the TARGET's `$HOME` (not `/tmp`: HOME is the same in every mount namespace), prunes
  >7 days, returns the real path so the session can read it. The UI pastes that path into the terminal.
- **Touch scroll** (`wireTermTouchScroll` (`app/term-embed.js`)): ttyd's xterm 4.x has no touch scroll, so finger drags become synthetic `wheel` events on `.xterm-screen`;
  **the wheel MUST carry the finger's clientX/clientY** (without coordinates xterm reports cell 1,1, which breaks any app with mouse tracking).
- **Pane focus rules** (`focusPane(split, dir)`, `focusedPane` (`app/panes.js`)): `'up'` = the ToDo/body editor, `'down'` = AI chat or the terminal; for the terminal,
  focus goes into the iframe's `.xterm-helper-textarea`. The terminal iframe counts as `'down'` (activeElement is the `<iframe>`). Pane-shortcut
  presses are step-wise: 1st = focus, 2nd (already focused) = maximize, the other direction = re-split + focus. Parent AND iframe capture the same
  shortcuts ((Ctrl/Cmd)+Shift+S = ⟳+).
- **Drag vs iframe:** see `journal-app` (`bp-dragging` on `<body>`); any new draggable over the terminal must set/clear it the same way.
- **Mobile layout:** fixed-layout wrappers use `overflow: hidden; overflow: clip;` — `clip` is not a scroll container, so a keyboard focus-reveal
  cannot wedge the top bar off-screen; `initViewportPin()` (`app.js`) zeroes stray scroll as a belt.

- **Mic cue (`wireMic` (`app/voice.js`)): the button shows "…" from the tap until the first audio buffer arrives, and only then "⏹ Listening".** A phone takes up to a second to open the microphone and words spoken in that gap are never recorded (the transcript then starts mid-sentence and whisper rewrites the fragment). The no-speech and pause timers start at the first buffer; no audio for 8 s after the tap gives up with a toast. `wireMic` has no automated test (needs a real microphone).
- **Phone-keyboard text: `journal-app/dashboard/term-input.js` (`BPTermInput`), armed by `armTermInput(ifr)` (`app/term-embed.js`) in `embedTerminal` (`app/term-embed.js`), touch devices only (`pointer: coarse`).** xterm.js guesses phone typing by comparing its hidden helper textarea before and after, and gets REPLACEMENTS wrong (autocorrect, a tapped suggestion): it re-sends the word or the whole line. Here every textarea change is sent as "backspace over what differs, then the new tail". Rules that keep it correct:
  - Listeners are CAPTURE listeners on the frame WINDOW and call `stopImmediatePropagation`: xterm's own listeners sit on the textarea, so only an ancestor's capture phase runs first.
  - Text keys, IME keydowns (keyCode 229), composition events, `beforeinput` and `input` are hidden from xterm; Enter, Tab, Esc, arrows, Ctrl chords and the key bar still go to xterm, and any such keydown, a paste or a blur resets the text model. Backspace is ours only while the textarea is non-empty.
  - Output goes through `term.input(data, true)` (present in ttyd 1.7.7's xterm), found with `xtermOf(ifr)` (`app/terminal.js`); re-armed on every iframe `load`.
  - It is a classic script inlined by `server/lib/spa.js` in its own `<script>` before app.js and counted in `appVersion`; a new dashboard script needs both, plus `dev/gate.sh`.
  - Tests: `test/lib/termInput.test.js` (the script run in a bare `vm` context against a model of the shell line). Headless Chromium over CDP does not reproduce a phone keyboard's replacement events; a real phone is the only end-to-end check.

## Checkpoint buttons (⟳ and ⟳+)
- Both **inject `/checkpoint clear`** into the running session (`runProjectSync`, `app/project.js`), then queue **`/clear`** ~1.5 s later; **⟳+ also queues
  `/pickup`** ~1.5 s after that. Both wipe the session's context (the checkpoint saves first); typing `/checkpoint` alone is the only keep-my-context
  path. Typed equivalents: `/checkpoint clear` + `/clear` = ⟳, then `/pickup` = ⟳+. Keyboard: (Ctrl/Cmd)+Shift+S presses ⟳+.
- **The `checkpoint` skill is the single source of the instruction; `pickup` is its companion** (both must be installed in the sandbox). The
  checkpoint stores the resume note with `mam-task resume set` and `/pickup` takes it with `mam-task resume take` (one note per task and seat, in the
  app; `resume.py` and the `> resume — ` item of a steps file were removed 2026-12-23). Never write a resume note by hand anywhere else.
- **Queue semantics (verified):** SLASH COMMANDS queued while a turn runs survive `/clear` and execute in order in the fresh session; PLAIN TEXT
  queued mid-turn is delivered INTO the running turn as a user message — so the handoff must be the `/pickup` slash command, never injected prompt
  text.
- **⟳ vs ⟳+ (multi-session):** several sessions may work one repo; ONE is the primary that takes resume tasks. ⟳ parks (resume item stays untaken), ⟳+
  is the primary (clear -> pickup takes every parked item).
- ⟳/⟳+ recycle the CONVERSATION, never the process: `/clear` is in-process, so the session keeps the CLI version it was born with. New context = ⟳/⟳+;
  new binary = ⬆ or 🛑+▶.
- **Skill-presence warn:** `/checkpoint` is a silent no-op where the skill is absent. The `claw_stuck` sweep piggybacks a per-host probe (`[ -f
  "$HOME/.claude/skills/checkpoint/SKILL.md" ]`) and returns a `noskill` host list (unreachable = unknown, NEVER flagged); `loadClawStuck` stores it
  and ⟳/⟳+ show a loud warning instead of silently doing nothing.
- **ToDo pane freshness:** the pane saves to disk BEFORE injecting (the checkpoint writes the file), then ONE standing adaptive poll owns freshness
  (the pane's reload from the file, 30 s idle / 6 s "hot" via `bpTodoHot` (`app/panes.js`) after a save or checkpoint press; hidden tabs skip; plus focus-adopt). With unsaved edits
  plus a disk change it nudges the autosave so the server 3-way merge runs while the divergence is small. A stale-base pane plus an add-task once
  produced a self-inflicted unmergeable conflict — keep these guards.
- `git add` (stage) then the sync command; never pre-commit by hand first — a clean tree makes git-sync no-op while looking successful (verify
  `origin/<branch>` advanced).

## 🛑 stop = checkpoint, then stop (Shift = stop now)
Two paths on the toolbar 🛑 (`stopBtn` in `app/term-embed.js`):
- **Default (Claude session with a terminal pane, host has the checkpoint skill):** `POST claw/stop` (admin) -> bridge `claw_stop` arms a flag
  `~/.cache/claw-stop/<session>` on the host (only for an existing `claude-*` session; nothing is killed) -> the pane saves ToDo edits (`bpTodoSave` (`app/panes.js`)),
  Ctrl-U clears the input line, then injects `/checkpoint stop` + Enter -> `waitForClawGone` (`app/data.js`) polls the session list (5 s, up to 30 min; the discovery
  cache adds ~25 s lag; the terminal's own end-watcher ends the wait at once, see "An ended terminal never stays on the page") and resets the pane to ▶ when the session is gone. The resume item is parked exactly as ⟳ leaves it. The START of the checkpoint is waited for with a limit (`checkpointTaken`, minds.js: 30 s for a sign in `GET minds` that the command was taken, i.e. `working` on an event after `UserPromptSubmit`, or `asking`): with none (a Claude that is not signed in) the page asks once, "Claude did not take the checkpoint command…", Stop immediately / Keep waiting, and never kills by itself.
- **Stop now** (`killNow` (`app/term-embed.js`) -> `claw/kill`): the modal's Stop now button (`{ok:true, alt:true}`), Shift on the modal's OK (`{ok:true, shift:true}`), OpenCode sessions, no terminal pane, or `hostLacksCheckpoint` (`app/models.js`).
- **Feedback + "Also close this browser tab":** the immediate-kill path shows a brief `bpWait` (`app/ui.js`) card (module-level helper: centered progress card, no
  backdrop, `set()` per stage, `done()`); the checkpoint-then-stop path shows its card ONLY when the close-tab box is checked (it carries the "Closing
  this tab…" state; otherwise the toast + spinning 🛑 are the whole feedback — a card sitting through a 30-min poll is noise). Both carry the
  `closeTabRider()` (`app/ui.js`) checkbox on the `bpAsk` (`app/ui.js`) modal (caption in its own shrinkable `.bp-ask-check-text` span, or it runs off the modal). After the
  session is gone the dashboard calls `window.close()`, which a browser honors ONLY for a tab a script opened (`window.opener`) or whose history is a
  single page; otherwise it silently stays, so `closeThisTab` (`app/ui.js`) removes the card and toasts "the browser kept this tab open" 400 ms later. The app is
  single-URL (view switches add no history), so closability is fixed at tab birth: bookmark / new-tab / PWA launch = closable (Chromium); a tab that
  ARRIVED here (login redirect, link, reused tab) is not; Firefox closes only script-opened tabs. `tabClosable()` (`app/ui.js`) tests that up front and the label
  says "the browser will refuse" (unchecked) when so. No page-JS workaround exists. `closeThisTab`/`tabClosable`/`closeTabRider`/`bpWait` are shared
  with the todo chat's 🛑 (`journal-chat`).
- **The kill happens host-side** in the Claude Code `Stop` hook `claw-stop-after-turn.sh` (`sandbox/claude/skills/ checkpoint/`, registered via
  `sandbox/claude/settings.json` `hooks.Stop`): `/exit` quits immediately even mid-turn, so a kill cannot be queued behind the checkpoint turn. The
  hook honors the flag only when the transcript's last user-TYPED line is `/checkpoint stop` (filtering `tool_result` and `"isMeta":true` user lines —
  miss the latter and 🛑 silently never ends the session); flags older than 45 min are discarded. It leaves `<session>.stopped` before killing;
  `claw-attach` (`sandbox/bin/`) honors that marker BY AGE (10 min) and never consumes it (a kill closes every attached pane, N panes = N respawns,
  and a one-shot marker let the second respawn re-create the session): while fresh and the session is gone it holds the pane in a 3 s poll instead of
  re-creating the session ttyd would otherwise respawn within seconds. Only an explicit ▶ start removes it: `clawUrl({start:true})` (`app/term-attach.js`) sends a 5th ttyd
  arg `start-<id>` (model `-` = no pin; a new id per ▶ press, remembered in `<session>.start` and honored ONCE: ttyd repeats the pane URL when the member presses Enter on "Press ⏎ to Reconnect", and a bare repeatable `start` re-created the session 20 s after a 🛑, inside the discovery lag, so `waitForClawGone` (`app/data.js`) never saw it gone and the close-tab card sat forever, 2026-12-14), validated by claw-attach (anything else ignored, never interpolated); a plain pane reload within 10 min of a 🛑
  therefore holds instead of resurrecting. The `hooks.Stop` registration is read at Claude Code start, so a session started before the sandbox context
  shipped only gets it at its next start (the default path then ends in the 30-min timeout toast — use Shift); the hook SCRIPT is executed by path on
  every turn end, so fixes to it reach running sessions at once.

## Terminal attention (`claw-attention` hook → mam-chatd `/attention` → mascot)
- **A subagent event after the turn's Stop keeps the state** (sessions waiting on the member showed "working"): background agents and Claude Code's own helper agents fire SubagentStart/SubagentStop AFTER Stop; while the file says idle/asking those events only update `agents`/`models`, never state, reason or `at`. Only UserPromptSubmit / PreToolUse / PostToolUse **of the main loop** mean working: a subagent's own tool calls fire PreToolUse/PostToolUse through the same hook with its `agent_id` set, and those are subagent events too (until 2026-12-23 they flipped an asking / idle session to `working` and wiped the question).
- **What Claude Code really fires for background agents** (measured 2026-12-23 on 2.1.357 with a logging hook in a scratch dir; hooks reference: SubagentStart "runs when Claude spawns a subagent ... and when Claude resumes a subagent", SubagentStop "fires when one of [Claude Code's internal agents] finishes too", Stop / SubagentStop carry `background_tasks`). (1) A background agent that ends its turn to wait for its OWN background command fires **SubagentStop**; when the command ends, or the session messages it (SendMessage), **SubagentStart fires again with the same id**. So start/stop pairs are per RUN, not per agent. (2) Claude Code's helper agents (prompt suggestions after every interactive turn, /btw) fire a SubagentStop with an id that never started. The hook used to take the LAST listed agent out for any unknown id, so every ended turn cost a running agent its entry: "waiting on you while 4 to 9 agents worked" (2026-12-23; the state file said `agents: []` beside live transcripts). A stop now removes ONLY the id it names. (3) Every tool call of a subagent arrives as PreToolUse/PostToolUse with `agent_id`; a background Bash call's PostToolUse has `tool_response.backgroundTaskId`. (4) `background_tasks` = `[{id, type: subagent|shell, status: running, ...}]`: at the main Stop it lists the running agents (a waiting one is NOT in it, its shell is); in an agent's own SubagentStop the agent itself is still listed. (5) A background agent reporting back fires UserPromptSubmit in the main session (a turn Claude Code starts itself), then Stop. To log payloads again: a scratch dir whose `.claude/settings.json` hooks do `jq -c ... >> file`, run with `env -u TMUX claude -p --input-format stream-json --output-format stream-json --verbose` and stdin held open (`(cat in.jsonl; sleep 60) |`): plain `-p` exits before a background agent reports; `-u TMUX` so the run does not share (and at SessionEnd delete) the calling session's state file.
- **Which agents are alive** (2026-12-23): the hook keeps `agents` (running), `stopped {id: epoch}` (last stop), `waiting {id: [shell task ids]}` + `wsince` (an agent that ended its turn while a background command IT started still runs: `bgsh {task id: agent id}` from its Bash PostToolUse, checked against the stop's `background_tasks`), and at the main Stop sets `agents` to Claude Code's own running list. A subagent's tool call puts it back in `agents`. chatd `liveAgents()` then decides, and **the transcript directory is the truth**: listed + a sign of life within 600 s (transcript write or start); OR not listed but its `agent-<id>.jsonl` under `tdir` was written within 600 s and more than 5 s after its last stop (a lost entry, a resumed agent: alive whatever the hooks said; worktree agents write to the same `<session>/subagents` dir, only `agent-*.jsonl` counts, not `.meta.json` / `model-calls`); OR waiting, while the session runs at least one Bash-tool shell and for at most `WAIT_MAX_S` = 1800 s (`MAM_CHATD_WAIT_MAX_S`; a dev server an agent left behind must not read as work for ever). Not covered: an agent waiting on a nested agent or a Monitor (it shows again when it resumes).
- **Asking AND working:** a session whose turn ended in a question while agents are alive stays `asking` (it does wait for the member, the ☰ badge counts it) and chatd sends the live count with it; the SESSIONS card then shows a second chip under "needs you": "3 agents working" (`.bp-sessp-bg`, working colour; `renderSessionsPanel` (`app/minds.js`)). An `asking` older than `ASK_STALE_S` is dropped only when no agent is alive; with live agents it reads `working` / `background agents`.
- `sandbox/bin/claw-attention` (python3, installed to `/usr/local/bin`) is a Claude Code hook for Notification, Stop, UserPromptSubmit,
  PreToolUse, PostToolUse, SubagentStart, SubagentStop, PostCompact (ctx only, see the context meter), SessionEnd. It writes `~/.cache/claw-attention/<key>.json` `{state:asking|working|idle, reason, at, cwd,
  agents:[agent_id…]}` (agents = the subagents running now: SubagentStart adds, a SubagentStop removes the agent it names - a background agent outlives the turn that started it, so UserPromptSubmit keeps the list and only forgets `pending`, and Stop follows `background_tasks` when the payload has it; `started {id: epoch}` + `tdir` (the session's `<transcript>/subagents` dir) let chatd `liveAgents()` drop an agent that died without a SubagentStop and see one the list lost: "Which agents are alive" above. chatd reports an `idle` session with a live agent as `working` / `background agents` (it resumes by itself; an `asking` one stays asking and carries the agent count: "Asking AND working"); updated under a
  flock so parallel subagent hooks never lose an update; the `.json.lock` is removed with its state file (hook SessionEnd, chatd's gone-pid drop) and chatd's `/attention` scan also deletes a lock older than 60 s that has no state file (2026-12-13); chatd `/attention` sends the COUNT, `GET minds` passes it as `agents`, the SESSIONS card's
  rig shows one model-coloured gem under the cloud per agent - `rig.gems(models)`; `test/chat/claw-attention.test.js` runs the hook); key =
  tmux session name (`$TMUX`) else the Claude session_id. Notification → asking; Stop → asking if the last assistant text in the transcript
  tail (200 KB) ends in "?" (same rule as `BPMascotTriggers.asksForInput`) else idle; Prompt/Pre/PostToolUse → working; SessionEnd → file
  deleted. No stdout, always exit 0. **`idle_prompt` notifications are ignored**: Claude Code sends that "still waiting" nudge ~60 s after EVERY
  turn, so counting it would hold the mascot in asking whenever a terminal sits idle; a turn ending in a question is caught by Stop.
- Claude Code with no login exits (`Not logged in · Please run /login`) before ANY hook fires, so the hook can only be proven end to end
  after a real login; without one, test the downstream by piping hook JSON into `claw-attention` via `docker exec`, then chatd `/status`.
- Registered in **managed settings** baked into the image (`sandbox/managed/managed-settings.json` → `/etc/claude-code/managed-settings.json`,
  the Linux managed path from the Claude Code docs; hooks merge with the member's own `~/.claude/settings.json`, whose Stop hook is untouched),
  so existing homes get it without a settings copy. Takes effect for sessions started after the image update.
- mam-chatd `GET /attention` lists the files (asking older than 6 h dropped); `/status` carries `asking`. Control plane
  `GET claw/sandbox/attention` (node-app) → SPA mascot `terminal()` (journal-app "Mascot").

## ⬆ upgrade, heal, model
- **Model read of a respawning pane** (ported 2026-10-31): `claw_model` trusts the pane's `--model` over the transcript while the process is younger than
  the last reply; during the launcher phase (`bash -l <launch file>`) it reads `--model` from that file or a child process. The UI re-reads the model
  at 4/12/30 s after a switch. The host `<select>` has `id="bp-claw-host"` (`.claw-host` is a shared style class; readers use the id) and is HIDDEN: the visible control is the seat selector (`#bp-seat-sel`), and session messages say `seat 1`/`seat 2` via `seatLabel(s)` (`app/term-attach.js`). ▶ never strands on
  'starting…': the post-start guard restores the button and toasts. Ctrl/Cmd+L, Alt+D and F6 typed inside the terminal iframe are passed to the browser URL bar (capture-phase `stopPropagation` on the iframe document, NO `preventDefault`: xterm never sees the key, the browser's default runs). A further browser key that a terminal swallows gets the same one-line rule there.
  Deep link `#project=<name>&ask=<prompt>` opens that project (from the member's own list); the hash is consumed. **A link only PROPOSES the prompt (any website can link there, and the session runs what it is given):** `deepLink` shows `bpConfirm(..., {deliberate: true})` with the project and the whole text (as text); nothing is started and `pendingAsk` is not set before the member's own click on "Send to Claude". `deliberate` (`app/ui.js bpAsk`): focus on Cancel, Enter never confirms, the button is dead for the first 0.9 s and until a text longer than the box was scrolled to its end. The confirmed prompt waits for its terminal for 2 minutes at most (`askFor`), then auto ▶ start and the typed prompt as before. Never add another path that sets `pendingAsk` from the address, a `postMessage` or storage. Pinned by the browser suite's phase `deeplink`.
- **⬆** POSTs `claw/heal` `{host, session, cwd, update:1}` (host in list, session `^claude-...`) -> bridge `claw_heal`: optional `claude update`
  (timeout 90 s where `timeout` exists), then `tmux respawn-pane -k` of the session's claude with `--continue`. The attached ttyd client stays; the
  conversation continues on the new CLI. Sandboxes never run `claude update` (`CLAW_NO_UPDATE=1`, `DISABLE_AUTOUPDATER=1`); the SPA
  sends `update:1` only for non-`sandbox` hosts. Upgrades come from the shared Claude Code store (the control plane installs a new version and flips
  `current`; running sessions are untouched, new claude processes use it). **Member ⬆ is hidden unless `stuck`** (then the amber `⬆ heal login`, a login
  repair, shows for everyone); the plain **admin ⬆ = respawn this pane on the current CLI** (`--continue`). Admins manage upgrades in the settings
  modal's Claude Code card. When `claw_stuck` flags the session the button shows amber `⬆ heal login`. `--continue` is stripped when the
  cwd has no transcript (`~/.claude/projects/<abs cwd with / and . -> ->/*.jsonl`): interactive `claude --continue` with no conversation EXITS 1 and
  the session dies with the pane (headless `-p` would start fresh, so a `-p` test wrongly exonerates it — test the TUI in a scratch tmux). `__OK__` is
  emitted only when `respawn-pane` actually succeeded.
- **Model pin ("Pin model on relaunch" select in ⬆'s confirm dialog, `bpAsk` (`app/ui.js`) `select:` rider):** `model:<id>` on the POST (the route validates by
  charset, incl. `[1m]` ids — no allowlist to maintain) -> bridge appends `--model '<id>'` (single-quoted: `[]` is a glob). **Why:** a tier can be
  gated for the TUI `/model` switch (stale process entitlements, server-side rollout waves, plan gates) while a session LAUNCHED on that model runs
  fine, so a pinned respawn is the one-click path through the gate. A typed `/model <id>` also saves as the host's default (rewrites
  `~/.claude/settings.json`) — another reason the dropdown uses a pinned respawn, not `/model` injection. "<model> unavailable" in a long-running
  session = entitlements frozen at process start: ⬆ respawn, then retry.
- A respawned/`--continue`d session KEEPS its old conversation's model; the settings default only applies to fresh sessions. Switching an ACTIVE
  session loses in-flight work (`respawn-pane -k`) but does not kill the session.
- **Model dropdown** (beside the host selector): READ = `GET bp/v1/claw/model` -> bridge `claw_model`: the last NON-sidechain assistant message's
  `model` in the newest transcript under `~/.claude/projects/<key>` (sidechains are helper calls, often haiku); falls back to the settings default.
  Known lag: a fresh session shows the previous conversation's model until its first reply. CHANGE = pinned respawn (`claw/heal` with `model`, no
  update). Verify which model a session is on from its TRANSCRIPT, not the pane (pane text can merely quote model names).
- **`claw-models.json`** (`journal-app/`) is the ONE model registry (`claude` list + an `open` list that is empty in the product); `server/lib/spa.js`
  feeds the boot payload (`BOOT.claw_models`) and the UI builds every dropdown (`BP_MODELS`, `decorateModelOptions` (`app/models.js`)) from it. `isFossSession` (`app/models.js`) hides
  ⬆/model/⟳ for open-model sessions (none in the product).
- **`claw_stuck`** (`GET claw/stuck`; the route caches 60 s per user, `?fresh=1` bypasses; the client calls it 2.5 s after a return + every 90 s —
  journal-app skill "Return-to-tab"): parallel `capture-pane` grep for `401 Invalid authentication|Please run /login| OAuth session expired|Failed to
  authenticate`, feeding the ⚠ badges and `term-login-banner` (`updateTermLoginBanner`). False positive: scrollback that merely QUOTES that text flags
  a healthy session — harmless, self-clears; check the pane before chasing it. Auth and credentials are the member's own inside the sandbox: product
  code must never read, push, park or "fix" a Claude credential (`CLAUDE.md`, "Claude access model"); the inherited heal step that parks an expired
  `.credentials.json` is behavior of the predecessor's fleet to remove in the sandbox port. Of the predecessor's code around the Claude sign-in only the usage watch `initUsageWatch` (`app/usage.js`) stays. (`claude/usage`: the usage meter bullets below.)
- **Disconnect recording (2026-11-20, for the open "Reconnecting..." drops):** `watchSocket(ifr, s)` (`app/term-watch.js`, beside `watchUpdating` (`app/term-watch.js`)) wraps the ttyd frame's `WebSocket` constructor (same-origin; a 15 ms poll for 20 s at creation and after each frame `pagehide` gets in before ttyd's first socket, `load` is the late net) and reports every socket close to `POST claw/wslog`, which prints one `wsdrop {json}` line per event on the app's stdout - read them with `docker logs <compose project>-app-1 2>&1 | grep wsdrop` on the compose host. Fields: `code`/`clean`/`reason`, `opened`, `age` (ms open), `idle` (ms since the last message), `msgs`, `hidden`/`hiddenFor`/`focus`, `online`, `net`+`netAgo` (last online/offline/connection-change event), `unload` (the frame or page was leaving: not a drop), `probe`+`probeMs` (a `GET /healthz` at that moment: `http200` = only the socket broke, `fail:` = the network did), `tab` (random per page), `sess`, `ua`. Remove it once the cause is known. Read the events together with the log of the reverse proxy in front of the app (save the `wsdrop` lines before an app roll: it recreates the container and loses them): the fields tell a peer close (`unload=false`, code 1006, `clean=false`, no error event, online, no network event, `/healthz` fine) from a network failure, and a proxy line that ends AFTER the browser saw the close points at the leg between the browser and the proxy. To isolate a CDN leg, point one browser's `/etc/hosts` at the reverse proxy directly and compare it with a browser that goes through the CDN.
- **Usage meter: OFF unless the site switches it on (`MAM_CLAUDE_USAGE=1`, `config.claudeUsage`, since 2026-12-24).** Off (the
  default of the code): the page draws no usage bars and no meter and never asks `claude/usage` (`BOOT.claudeUsage` false;
  `initUsageWatch` (`app/usage.js`) runs only `initLimitedOnly`), the route answers `{ available: false, why: 'site' }` without
  asking the workspace, and the op `claude_usage` of `mam-ops` returns the same without a request and without opening the login file.
  The setting reaches the op through the product bundle's `settings.env` (`WORKSPACE_SETTINGS` in `server/lib/productBundle.js`;
  `usage_setting()` in `mam-ops` takes the environment first, then `settings.env` beside `bin/`), so a workspace on the image copy
  (no product store) has it off.
- **What it does when on, plainly:** a tool in the member's own workspace (`claude_usage`) reads that member's Claude login token
  (`~/.claude/.credentials.json`, `claudeAiOauth.accessToken`, written by their own `/login`) in place and makes ONE request with it:
  `GET https://api.anthropic.com/api/oauth/usage`, an endpoint that is not part of a documented public API. Only the utilisation
  numbers leave the workspace; the file is never copied, pushed, parked or repaired by this op. The request's headers are
  `Authorization: Bearer <the token>`, `anthropic-version: 2023-06-01` and `anthropic-beta: oauth-2025-04-20` (the name of the API's
  sign-in-token feature, which a request with such a token has to carry), plus what Python's urllib adds by itself (`Host`,
  `Accept-Encoding: identity`, `Connection: close`, `User-Agent: Python-urllib/<version>`). **No request of ours may present itself
  as Claude Code or any other client, and nothing here sends a message to a model**: there is no second source and no fallback (the
  per-tier message probe was removed 2026-12-24).
- **A login the endpoint does not answer** (no `user:profile` scope: a `claude setup-token` login has `user:inference` only, an
  interactive `/login` has both): no request, the op returns `{ available: false, why: 'login' }`, the route passes it on (kept
  240 s, nothing stored), and the page shows nothing at all (`setNone`: no bars, no meter, no "n/a", no message; the model menu
  greys nothing).
- **The session environment** (`~/.config/mam/env.d/*.sh`, `docs/modules.md` "The session environment"): the pane's own shell sources
  every such file before the program starts (`$CLAUDE` in `claw-attach`, the launch of `mam-ops` `claw_heal`), and so does the chat
  bridge in member mode. Plain operator or member configuration (a proxy, a mirror, a locale); core writes none. `mam-chatd`'s
  `logged_in` is the member's login file alone (`~/.claude/.credentials.json`, its sign-in not ended).
- **The route** (`GET claude/usage [?fresh=1]`, `usage()` in `server/routes/claw.js`, `sandboxGate`): a member the Claude step is not asked of
  (`claudeOptional`, `docs/modules.md`) and who has no sign-in gets `{ available: false, why: 'login' }` without the workspace being asked. Else the op runs
  in the member's OWN workspace (`host: 'sandbox'`, the target from `req.user.id`; a stopped workspace is 409
  `mam_exec_not_running`, never woken for a meter: the reading kept in `bp_usage_last` is served with `stale: true, asleep: true`).
  ONE reading per member is kept for 240 s and shared by all tabs, a call in flight is shared, `fresh=1` passes only a reading older
  than 60 s, and when the endpoint answers 429 (`Claude usage is rate limited right now`) the last reading is served again with
  `stale: true` (same `fetched_at`).
- **The reading:** percent + ISO `resets_at`, normalised to the fraction + epoch `windows` map the page expects
  (`five_hour`/`seven_day` -> `5h`/`7d`, `seven_day_<model>` -> `7d_<model>`; `source: 'usage'`). **`limits[]` is where the
  model caps and THE active limit live** (the top-level `seven_day_<model>` fields stay null for them): `{kind:
  weekly_all|weekly_scoped, group: weekly|session, percent, severity, resets_at, scope: {model: {display_name}}|null, is_active}`;
  a model-scoped entry becomes that tier's `7d_oi`/`5h_oi` window, every tier (sonnet/opus/fable)
  gets the pool windows + its own caps with `representative` = its active limit, and a scoped `is_active` sets top-level
  `binding_tier` (the page headlines that tier's binding % as e.g. `F54%` and moves the ◂ off the pool bars). A null pool window
  (an account without a 5-hour window: `five_hour: null`) is an
  idle window flagged `absent: true`: the page draws NO bar for it (rule: never an n/a bar) and the modal skips it.
  A 401 = `Claude login needs a refresh - use a terminal session once` (the CLI refreshes the token; we never do); another code =
  `the usage endpoint answered <code>`. No login file = `no Claude login in your sandbox yet - run /login in a terminal`.
  `MAM_ANTHROPIC_API` in the workspace's environment overrides the API base: the offline test seam (`test/sandbox/mam-ops.test.js`
  and `test/lib/bridge-sandbox.test.js` run a fake API that records every request with its headers: zero requests when off, one
  `GET` when on, none for a login without the scope).
- **Who uses the numbers:** the bars, the top-bar meter and the usage card (`app/usage.js`), the model menu's "maxed" marks
  (`state.usageTiers` -> `decorateModelOptions` (`app/models.js`); no numbers = nothing greyed), the server's window anchors and
  the kept reading (`lib/usage.js`: nothing written without a reading). Nothing else: no cap, no model fallback, no checkpoint or
  compaction threshold and no workspace tool reads utilisation.

## Routes and gates
`server/routes/claw.js` (discovery/start/kill, the sandbox exec bridge ops, usage/transcribe) and `routes/claw-sandbox.js` (sandbox status/stop/sweep +
authz probe); the full route index with gates is in `node-app` "API gate + route index". Gates per route are in the Gates bullet above (`sandboxGate` vs `bridgeGate`; `claw/authz` is in-handler admin); app failures are 422, bad input 400, never 5xx. Hosts come only from `clawHosts()` (`lib/bridge.js`: the virtual
`sandbox` host once the runtime is configured; the LAN list was retired 2026-11-04); every route validates host against it and every session name
against `^claude-`; the bridge re-validates charsets before any value reaches a shell. Admin-only leftover: `transcribe` (whisper local to the developer's machine). `claude/usage` runs in the member's sandbox ("Usage meter" below) and is `sandboxGate` (members see their own usage since 2026-11-17).

## Bridge: `sandbox/bin/mam-ops` claw ops
- **Done (docs/design/bridge-port.md, step 4 built 2026-11-11):** `claw_buffer`, `claw_selection`, `claw_stop`, `claw_health`, `claw_model`, `claw_sync`, `claw_heal`, `upload`, `claude_usage` live ONLY in `sandbox/bin/mam-ops` (one `POST /ops` to mam-chatd, no bash/python on the app side); the bash bridge `bin/bp-project-bridge` is deleted, and the six `todo_*` steps-file ops went with the clean-up of 2026-12-23. `transcribe` is `server/lib/transcribe.js` (no sandbox). Change the logic in `mam-ops`.
- **Protocol:** `projectBridge(payload, uid)` (`server/lib/bridge.js`) validates host (`sandbox` only, else 400 `bp_claw_host`) and `fullPath` (`validProjectPath`, 400 `bp_bad`), derives `projectDir` (`sessionFor(fullPath).cwd`) and the target sandbox from the SESSION uid only, and sends `{op, args}` (no host, no token in the body) via `ops()` in `lib/exec.js`. mam-ops prints one JSON object (`{"ok":true,...}` / `{"ok":false,"error":...}`, always exit 0); `ok:false` is surfaced as HTTP 422 `bp_bridge_failed`. Todo ops wake a stopped sandbox and retry once; claw ops on a stopped sandbox are 409 `mam_exec_not_running`.
- **Version skew:** an agent without `/ops` (404) or a mam-ops that answers `unsupported` is retried 6 times (~12 s total) and then answers 422 `mam_ops_updating` ("Your workspace is updating. Try again in a few seconds.") - never a failed save. `MAM_OPS_RETRY_MS` (tests only) overrides the 2 s retry delay.
- **Ops:** see the list above; removed 2026-11-04 with the LAN hosts: `claw_start`, `claw_live`, `claw_kill`, `claw_detach`, `claw_ttyd_restart`, `claw_mem`, `claw_stuck`, `claw_kc_unlock`, `claw_boot_windows|linux`, `claw_wake`, `claw_host_state`, `claude_token_status|push`.
- **Tests:** `test/lib/bridge-sandbox.test.js` runs the REAL mam-ops behind a fake chatd in a temp HOME; `test/helpers.js` `fakeAgent({ops})` stubs `/ops` for the route tests; `dev/stubs/fake-sandbox.js` + `fake-ops.js` for the curl suites.
- **Auto-repair rule (general):** any auto-repair that destroys state must act only on a definitive negative.

## In-sandbox instructions
The instructions a pane session reads are `sandbox/claude/CLAUDE.md` (it becomes `~/.claude/CLAUDE.md` in every sandbox) and the
project's generated `.mam/context.md`. The inherited `journal-app/CLAW.md` was never read by any code and is gone (2026-12-23).

## Ctrl-Z wedges a claw pane (upstream 2026-10-20)
The pane runs `claude` directly (no shell, no job control), so SIGTSTP is discarded by the kernel while Claude Code
still prints "has been suspended", releases the terminal and waits for a SIGCONT that never comes (`fg` has no shell).
Recovery inside the sandbox: `tmux -L claw list-panes -a -F '#{session_name} #{pane_pid}'`, then `kill -CONT <pid>` —
the session redraws with the draft intact (anything typed meanwhile lands in the input box). Undo in the input box is
ctrl+shift+- (`chat:undo`; plain ctrl+- is the browser's zoom-out). A sandbox `keybindings.json` is not shipped yet.

## Login expiry + macOS keychain (REMOVED 2026-11-04)
The `claw_stuck` sweep (and with it the `#bp-login-exp` pill data), `claw/kc-unlock` and the macOS unlock button left with the LAN hosts; the SPA keeps the plain `/login` banner code, dormant without sweep data.

## Project context file (W4)
`<project dir>/.mam/context.md` is GENERATED (until then member-edited markdown from the project pane): `registry.contextMarkdown(uid, fullPath)` = display name, path + clone dir, clone remote, the site extension's `projectContext` lines (e.g. an extension that lists the hosts it manages), and the rule that build / deploy / access live in the repo's own CLAUDE.md. `registry.deliverContext(uid, fullPath)` writes it through the exec channel (base64, atomic mv), appends `.mam/` to the clone's `.git/info/exclude` (never committed), is idempotent and a no-op without a clone. Called on every `PUT projects/settings`, on `POST projects/registry`, and once per process after a `todo_read` of a registered project (the first read is what creates the clone). The sandbox's `sandbox/claude/CLAUDE.md` tells sessions to read it first.

## Connect Claude panel on a brand-new home (2026-11-13)
- A new home shows Claude Code's FIRST-RUN screens (text style, login method, "Press Enter to continue", trust folder) before any `❯`
  prompt, so `atPrompt` (`app/claude.js`) never fires and the panel sat on "Waiting for Claude…"; a phone has no arrows/Enter to answer them.
- `mountClaudeConnect` (`app/claude.js`; "absolutely as simple as possible, no extra buttons or instructions"): ONE button (Sign in
  with Claude, opens the popup) then ONE field (the code; a paste sends it, Enter for hand-typed). No copy-link / type-/login / paste /
  reopen buttons, no instructions. The terminal runs OFF-SCREEN (`.bp-connect-off`: fixed 900x520 at left -10000px, never display:none,
  so xterm keeps a real size and termAllText/injectTermText work); `autoAdvance` (`app/claude.js`) presses Enter on the first-run screens (last 25
  non-empty lines only, max 2 per kind, 2 s apart). The terminal + a ↑ ↓ ⏎ esc row are REVEALED only on a stall (30 s without a
  sign-in link, or 90 s after a code without a login). Do not add controls back to the happy path.
- The trust question's preselected answer is not stable across Claude Code versions (2.1.349 preselects "No, exit", where Enter makes
  Claude exit): `autoAdvance` (`app/claude.js`) reads the cursor row and sends ArrowDown before Enter when it is the No row. Any first-run screen is
  answered by what is ON it, never by a blind Enter.
- A code that was sent hides the button and the field at once and shows a moving "Connecting your Claude account…" (`.busy`): the
  login takes up to a minute, and an unchanged page reads as "nothing happened". Connected = the wizard part collapses to a green check
  (`acct.set('c', 'done', 'Connected')`), on a fresh connect and on a load that finds the member already connected.

- **F5 in a terminal reloads the page (2026-12-13):** same capture keydown, same pattern as Ctrl+L: `F5` (with Ctrl or Shift too, not Alt) is stopped before xterm WITHOUT preventDefault, so the browser reloads instead of tmux getting the F5 escape sequence. An F5 can no longer be sent to a terminal program from the keyboard.
- **Ctrl+V in a terminal pastes (2026-12-07):** xterm sends `^V` on Ctrl+V and cancels the key, so the browser never fired a paste event (measured on the live page with `.mam/tmp/paste-probe.mjs`: no paste before, the clipboard text after). `wireTermImagePaste` (`app/term-embed.js`)'s capture keydown now stops Ctrl+V (no Shift/Alt/Meta) from reaching xterm WITHOUT preventDefault: the browser's paste runs, an image goes to the upload path, text to xterm's own paste. A literal `^V` can no longer be typed from the keyboard.
- **Ctrl+Shift+Del in a terminal opens the browser's "clear browsing data"**: stopped before xterm, no preventDefault (the F5 pattern). A key the browser owns is passed through this way, one `if` per key in that capture handler.
- **Ctrl+Shift+V does the same as Ctrl+V** (the terminal iframe's keydown handler, before the Ctrl+V block: `preventDefault`, `stopPropagation`, `pasteClipboardToSession(ifr, s)` (`app/term-embed.js`), so an image is uploaded and text is pasted). No harness check covers it; not tried in a real browser yet.

- **Folder trust is pre-answered for a project we scaffold and for a directory a task takes as its folder** (`trust_folder` in mam-ops `project_create`; the op `project_trust`, called by `lib/projects.js adoptDirectory`; never for a cloned or adopted repository; not measured: whether a repository beneath a trusted directory then skips the question): `projects[<abs dir>].hasTrustDialogAccepted = true` in the member's existing `~/.claude.json` (never created by us; atomic replace; best effort). NOT for an adopted or cloned repo, a seat 2 clone, or any folder whose content is not ours: there Claude Code asks the member.

- **Stop follows the SHOWN terminal (2026-12-10).** The top bar's Stop said "No session is running" under a visible session right after a
  project switch: the global `bpStopSession` (`app/term-embed.js`) had been cleared (`clearTermActions` (`app/term-embed.js`)) while a terminal was on the page (which caller did it
  was not pinned down). Now the `#bp-term` element carries `_bpStop` / `_bpSession`; the Stop button uses the element's own function first,
  and `clearTermActions` restores the globals from a shown terminal instead of clearing them. A caller must REMOVE its terminal before
  calling `clearTermActions`.

- **A menu in the top bar takes the keyboard while it is open (`mnuTake` / `mnuGive` (`app/project.js`), Compact and Stop):** with the focus in the terminal iframe this page gets no keydown, so Escape would not close the menu and would go to the session, where it interrupts a working Claude. Opening moves the focus to the caret; closing hands it back to the iframe when the focus is still inside the split. Any new menu beside the terminal needs the same.
- **Stop is a split button (replaces the stop modal).** The button compacts and stops AT ONCE with no question
  (`bpStopSession({})` -> `checkpointThenStop` (`app/term-embed.js`)). Its caret opens a menu like Compact's (`stBuild` (`app/project.js`)): "Compact and stop" (default),
  "Stop immediately" (`{now: true}`: no question, works also while a compact-and-stop is running; session data is not compacted), and
  and a close-tab row that is ALWAYS there (hidden where the browser refuses, it was never seen): where `tabClosable()` (`app/ui.js`) a "Close this tab when the session has stopped" checkbox (CHECKED by default: so the Stop button also closes a closable tab; a change lasts for this page load only; the button's title then ends "and close this tab"), elsewhere a plain note `.bp-cx-noclose` "Close this tab: not possible here" with the reason (the tab came from another page / Firefox) and "Close it yourself after the stop". No modal, no workaround for the refusal. A session that cannot
  compact (seat 2, OpenCode, a host without the checkpoint skill: `bpStopSession.compact` false or `noCompact`) has only the immediate
  stop in the menu, and the button asks once before it ends the session.
