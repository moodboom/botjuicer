---
name: journal-chat
description: The todo AI chat as built in the Node service — the in-process WebSocket (server/chat/), the warm per-chat bp-claude-bridge process, one-shot mode, the REST routes, the never-lose-a-question durability model, compaction, the loopback-token MCP tools (14, `lookup` local), monthly caps, and the SPA chat UI rules. Use for any task touching the todo chat, server/chat/*, bp-claude-bridge, or the chat routes. Read `node-app` (server) and `journal-app` (SPA) first.
---

# journal-chat — the todo AI chat

One chat = one `chat` post (type `chat`), child of a `todo` post. Claude answers questions about THAT todo, can append to its
notes and work its link graph, and can search the web.

## Status in the product (read first)
- **Member-login chat is BUILT and the product default (`MAM_CHAT_AUTH=member`):** the chat runs on
  the member's own Claude login (Pro/Max or key), the same login their terminals use (a HARD requirement).
  - Design + chatd wire protocol: `docs/design/chat-member-login.md`. The bridge runs inside the member's sandbox under `mam-chatd`
    (port 7682, HTTP + NDJSON, per-member bearer secret sealed in user_kv `_mam_chatd_secret` and injected as container env); the todo
    tools call back to `/api/bp/v1/chat-tools/<tool>` with the per-spawn token. Control-plane side: `server/chat/remote.js`
    behind warm.js's unchanged API (node-app "Member-login chat"); image side: journal-claw "Member-login chat in the image".
  - Bridge member mode (`BP_CHAT_AUTH=member`): no API key, `CLAUDE_CONFIG_DIR=$HOME/.claude` (the member's login), no
    `--max-budget-usd`; still `--restricted` + `--strict-mcp-config` with only our tools. Caps and `_bp_chat_usage` metering are skipped.
    The workspace's session environment (`~/.config/mam/env.d/*.sh`, `docs/modules.md`) is sourced before claude starts, as in a terminal;
    `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY` of the caller never reach it (`test/chat/bridge-env.test.js`).
  - Sign-in ("logged in to the app = logged in to Claude"): the wizard's **Connect Claude** page embeds the
    sign-in panel (`mountClaudeConnect` (`app/claude.js`): sandbox terminal, session `claude-login` (`sandbox.LOGIN_PROJECT`: plumbing, closed SERVER-side once `GET claw/sandbox/claude` reports logged in - `clawLive.closeLoginSession` kills the tmux session once per login (kv `_mam_login_closed`, cleared by a new login start or sign-out) and drops its `bp_project_hosts`/remembered-session entries; never recorded as a project host, never listed in claw/sessions, minds or the session cap); Type /login + Paste code buttons that type into the
    iframe's xterm; polls `claw/sandbox/claude` for a live `logged_in`). The first-run wizard advances itself once connected. On every
    page load after the wizard is done, `pollClaude` (`app/claude.js`) reads `logged_in` (live) else `last_known` (user_kv `_mam_claude_login`, the last
    yes/no the server saw, so a stopped sandbox still answers); anything but a known yes → `needClaude()` (`app/claude.js`) = the wizard re-opened on
    only that page ("Reconnect Claude"). The step is MANDATORY: first run, Next is locked on it ("Connect Claude to
    continue") until connected; the re-entry has no Later and ignores Esc; a small "log out" link is the only other exit. A chat auth error or a send while known signed out also
    calls `needClaude(resend)`. The sign-in URL is dead in the xterm (no link handler; the TUI hard-wraps it), so the panel scans the
    iframe's xterm buffer every 1 s (`termAllText` (`app/terminal.js`) + `extractUrls` (`app/claude.js`), Anthropic `…oauth…` hosts only, newest wins) and lifts it into the
    panel. The panel is ONE action at a time under the terminal (the first cut was "too busy"): it types `/login` itself when
    Claude's idle prompt shows (a `❯` row under a ─ rule; NOT a `❯ 1.` menu cursor), then **Open Claude sign-in ↗** (window.open as a
    520x720 popup WINDOW, not a tab; blocked → plain tab), then **Paste code** (clipboard, else a code box). `copy link`, `type /login`
    (after 8 s with no URL) and `open sign-in again` are small text links. NOT project ▶ (the terminal's Claude does its own login there). The login code never touches our server.
  - **Log out of Claude is separate from the app's Log out** (reversing an earlier coupling: the app sign-out
    protects the app while sandbox sessions keep running). Both live in ⚙ Settings (the header log-out link is gone): ACCOUNT → Log out
    (app only); CLAUDE → Log out of Claude, which first GETs `claw/sandbox/claude/sessions` (`claudeSessions`: exec `tmuxSessions`
    claude-* panes whose command is not a bare shell, minus the `claude-login` session, joined with the claw-attention
    working|asking|idle state, + chatd's busy chat turns; `exact:false` = exec failed, attention files only, may be stale) and shows a
    red `.bp-claude-warn` listing them before the danger confirm. POST `claw/sandbox/claude/logout` → `lib/claudeLogout.js`: user_kv
    `_mam_claude_logout` + `_mam_claude_login` false, then exec deletes `/home/mam/.claude/.credentials.json` and pkills
    `bp-claude-bridge`; a stopped sandbox keeps it pending (`{pending:true}`), flushed by the status route / chat `prepare()`. Running
    terminal Claude processes keep their in-memory token until it next refreshes (not killed).
    (The old standalone modal sat at z-index 200, UNDER the wizard's 300 — why it moved into the page.)
  - With no login the CLI answers `Not logged in · Please run /login`, which the SPA's `AUTH_ERR` (`app/chat.js`) matches.
  - No gate. API-key-only was rejected. Our server never collects,
    stores or relays the member's Claude token.
  - Members (non-admin) use all of this in member-login mode: `sandboxGate` opens their OWN sandbox (claw/start host `sandbox`,
    GET claw/sandbox, the ttyd gate) and the SPA lets them send chat (node-app "member-login mode"). A Max plan sign-in via the panel
    was verified end to end.
  - The our-key local bridge below remains the `MAM_CHAT_AUTH`-unset path.
- **Built (B5, 2026-10-28): the old `bp-chat-ws` daemon is merged into the app** (`server/chat/`, file map in `node-app`).
  There are NO secret-gated routes: begin/ask/persist are internal calls (`turn.js`), the daemon secret is gone, and a turn acts
  for the cookie-session member. The bridge runs on OUR API key per member (`bin/bp-claude-bridge`, below); every turn's `usage`
  is recorded to user_kv `_bp_chat_usage` (lifetime + monthly buckets) and `MAM_CHAT_MONTHLY_USD` (default 5, 0 = off) refuses a
  turn over the cap (WS `error` frame `code:'bp_chat_cap'`; blocking route 429).
- **MCP = `server/chat/mcp.js`**, the tools (20 now, see below; originally seven): four todo-scoped (`todo_note_append`, `todo_set_parent`, `todo_links`, `todo_find`) and three member-scoped project tools (`project_list`, `project_step_add {fullPath, step}`, `project_step_done {fullPath, step, explanation}` (a step = a child task of the project's task; the OLD names `project_task_add` / `project_task_done` and the old `task` field still answer - an alias in `ROUTE`/`routes/internal.js`, not listed, so Claude sees 20 tools and not 22; on the wire the body field stays `task` and the route segment stays `project_task_*`, so a new sandbox works against an old app and the reverse); claude sees
  them as `mcp__bp_journal__*`). It holds no DB access: each call is a loopback `POST /internal/chat/<tool>` with the per-spawn
  token (`BP_CHAT_API` + `BP_CHAT_TOKEN`); `routes/internal.js` refuses any non-loopback peer or `X-Forwarded-For`, and derives
  member + todo from the token (registered at spawn, revoked at exit) — the model can never name another todo or member. The project
  tools (`chat/tools.js` projectList/projectStepAdd/projectStepDone) read and write the TASK ROWS through `lib/taskTree.js` (`rootFor(uid, path)`,
  `addStep` with `top`, `listSteps`, `changeStep(..., {state:'done'})`); no bridge op is called and no workspace is woken (the old `todo_addtask` /
  `todo_donetask` ops in `mam-ops` were removed with the clean-up of 2026-12-23). `fullPath` is any `validProjectPath`; `projectPath(uid, v)`
  resolves a SHORT name to the one project whose path ends in `/<name>`, names the candidates back when several match, and never guesses; a path
  that is not one of the member's projects is a 422. add answers `Added step <id> to <path>: <title>`. done takes the step's NUMBER (task id) or text
  matched (case and whitespace insensitive substring) against the titles of the project's OPEN steps; none or several matches = 422 listing the
  candidates with their numbers; the explanation is appended to the step's notes as `Done: ...`; a step already done answers `Already done`. `project_list` = `memberProjects()` = the registry + GitHub tree (`projectsTree`), never `claude-login`; the started-session map `bp_project_hosts` is only the fallback for a member with neither, because it keeps stale keys (a bare repo name with no clone and no remote got listed and confused the model). The unused WordPress-era
  `journal-app/bin/bp-journal-mcp(.js)` was deleted (`bp-claude-bridge` defaults `MCP_SERVER` to `server/chat/mcp.js`; the app and
  mam-chatd always set `BP_MCP_SERVER`). `mcp.js` and `journal-app/chat/CLAUDE.md` ride the product bundle (`server/lib/productBundle.js`: `chat/mcp.js`, `chat/chat/CLAUDE.md`), so a change reaches running sandboxes with an app roll (no image rebuild); a warm chat keeps its spawn-time tool list.
- **Client-side gate:** `BOOT.features.bridge` = admin, or any member in member-login mode (`lib/spa.js`); `send()` in `renderChat` (`app/chat.js`)
  short-circuits with `BRIDGE_OFF_MSG` (`app/account.js`) only when it is false and `BOOT.memberChat` is not set (a member on a deploy without
  member-login) — the chat routes/WS themselves are member-gated. The our-key mode (`MAM_CHAT_AUTH` unset) is for the operator only
  (node-app "Known gaps / follow-ups": it runs Claude on the app host); the SPA does not handle `m.code === 'bp_chat_cap'` (only `m.error`
  text shows), and that mode has run only against a fake key (`dev/chat-probe.js`, `node-app` "Chat").

## Data model (`server/chat/store.js`, `server/lib/posts.js`)
- `todo` post: its NOTES are the post body. A todo ITEM is not a project; a PROJECT is a task with a folder, its steps are child tasks (a `ToDo.md` left in a repo is an old copy).
- `chat` post: `parent_id` = the todo, status `private`, title `Chat — <todo title>`. post_kv: `_bp_chat_transcript` (displayed
  history `[{role, content, ts}]`, `getTranscript/setTranscript`), `_bp_chat_session` (resumable claude session id),
  `_bp_chat_summary` (compaction seed), `_bp_chat_summary_n` (transcript turns that summary covers; set by compact).
  **A session-less turn carries the stored turns** (`store.carried()`, 2026-11-12): after the preamble and summary, `prompt()` adds
  the transcript turns nothing else carries - all of them without a summary, those after `_bp_chat_summary_n` with one, none for a
  summary without a count (imported from WordPress) - minus the question being asked; newest win, 24000 chars in all, 4000 per turn.
  This is what gives an imported chat or one whose session file died its history back.
- Ownership: every id goes through `ownedPost(uid, id, 'todo'|'chat')` (404 if not yours); `resolveOrCreate` 400s a chat that is
  not a child of the todo. Helpers: `prompt()` (turn text incl. summary seed; a resumed session gets the raw message),
  `sanitizeModel()` (sonnet|opus|haiku|fable), `preamble()` (first-turn context), `tryLock/unlock` (in-process Set: one turn per chat).

## REST routes + WebSocket (all session-gated; `routes/chat.js`, `chat/ws.js`)
| Route | Purpose |
|---|---|
| `GET chat/<id>` | chat post JSON (the `adminPostLink` (`app/links.js`) fallback) |
| `POST todo/<id>/chat` | blocking one-shot via `oneshot.js` (latent; the SPA streams over the WS); 429 `bp_chat_cap`, 409 `bp_chat_busy` |
| `POST todo/<id>/chat/compact` | haiku summary -> `_bp_chat_summary`, clear `_bp_chat_session`, stop the warm process; takes the lock; 400 when < 2 turns |
| WS `/blog/chat-ws` (+ `/chat-ws`) | streaming: below |

- Browser opens `wss://<host>/blog/chat-ws` (hardcoded in `app/chat.js`; nginx has a dedicated upgrade location with 1 h timeouts).
  Upgrade needs the cookie session (close **4401**) and `Origin` == `MAM_BASE_URL` origin (**4403**). WSS only: NO POST fallback, NO polling. 8 s open timer.
- Client -> server: `{type:'send', todo_id, chat_id, message, model, resume}`; `{type:'warm', todo_id, chat_id, model}` (pre-warm
  while typing, EXISTING chats only) -> `warmed`; `{type:'stop', todo_id, chat_id}` (drop the warm process) -> `stopped {chat_id,
  was_warm}`, or `busy` while a turn streams (nothing killed).
- Server -> client: `start {chat_id}`, `delta {text}` (painted via `paintMd` (`app/chat.js`)), `busy`, `error {text,error,code?}` (`app/chat.js` reads
  `m.error`), `done {text, chat_id}`, plus `ping` every 25 s (`MAM_CHAT_PING_S`; an idle proxy cuts a WS at ~100 s).
- A turn = `begin` -> `ask` -> write to claude -> stream -> `persist`, killed after `MAM_CHAT_TURN_S` (180). Probe with a real `ws`
  client (a raw `curl` upgrade hangs even when healthy); a probe of a live deploy runs inside the app container (throwaway todo +
  session row, the socket needs the `mam_sess` cookie AND `Origin` = the base URL's origin; all removed after).

## Warm per-chat process (`server/chat/warm.js`)
**Turn timeouts (2026-11-29; measured: a Fable web-research turn was killed at exactly 180 s while working, and the reopened pane re-ran
the trailing question from scratch, so the todo looked stuck for ever):** `MAM_CHAT_TURN_S` (180) is a SILENCE limit, re-armed by every
stream line (`e.turn.alive()` in `onLine`); `MAM_CHAT_TURN_MAX_S` (1800) caps the whole turn. A caller's own `ms` (a scheduled job's)
stays one fixed limit. `runTurn(chatId, text, onDelta, ms, onTool)`: `onTool(name)` fires per `tool_use` block; `ws.js toolLabel()` turns
it into a `status` frame ('Searching the web…', 'Reading a web page…'; never the raw tool name), replayed to a reconnecting pane
(`t.doing`). The SPA shows a status under the text so far (`.msg-doing`), or as the pending bubble while no text has arrived.
**An app roll aborts a turn in flight** (chatd logs `abort`): the question stays trailing and re-runs when the todo is reopened.
**Question queue (SPA, 2026-11-29):** Send never locks. A question sent while a reply is on its way becomes a dimmed `.msg.user.queued`
bubble (kept below the live turn, `qTail()` (`app/chat.js`)), sent in order when the reply is done (`done(true)` -> `qNext` (`app/chat.js`)); a failed turn sends nothing
behind it (see "After a failed turn" below). The queue survives a reload in localStorage `bp_chat_queue:<todo id>` (`restoreQueue`).
The server still runs ONE turn per chat (`busy`): the queue is client-side only. Browser test: `dev/chat-queue-e2e.mjs`.
One resident `bp-claude-bridge` (persistent mode) per chat: turn 1 cold (~10 s), later ~1.5 s; idle reap `MAM_CHAT_IDLE_S` (900); a later
message re-warms via `--resume` from `_bp_chat_session`. Allowlisted spawn env; bridge/CLAUDE.md changes reach a chat at its next spawn.

## bp-claude-bridge (journal-app/bin/bp-claude-bridge)
Bash wrapper; the ONE place for claude's flags, auth, tenancy, hardening and model policy. Both modes share one
`COMMON=()` flag array. Config/usage errors come back as `{"is_error":true,"result":"…"}` (exit 0) in one-shot mode and
as a stderr line + exit 1 in persistent mode. `warm.js` fails the turn in flight with that stderr tail as the reason, so it settles on the process's `close` (stdio drained, capped at 250 ms after `exit` for a grandchild that holds the pipes), never on `exit` alone: `exit` can come before the last stderr bytes and the reason is then lost ("exited (code 1)").
- **Auth (ours only):** `ANTHROPIC_API_KEY` from env, else `BP_ANTHROPIC_KEY_FILE` (default
  `${MAM_SECRETS_DIR:-~/.config/my-ai-mind}/anthropic.key`); none → error. `CLAUDE_CODE_OAUTH_TOKEN` is unset,
  `CLAUDE_CONFIG_DIR` is the member's credential-less dir, `--restricted` ignores settings files (no apiKeyHelper/hooks).
  `--bare` is NOT used: in claude 2.1.310 it strips the tool set to Bash/Edit/Read and WebSearch/WebFetch vanish even when
  `--tools` names them (probed 2026-10-25). `DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.
- **Tenancy:** member id = `BP_CHAT_UID` env, else the one-shot payload's `user_id` (digits, required). State lives under
  `BP_CHAT_ROOT` (default `${XDG_STATE_HOME:-~/.local/state}/my-ai-mind/chat`) as `u<uid>/{work (cwd), claude
  (CLAUDE_CONFIG_DIR → sessions, --resume), uploads (Read-allowed; override BP_UPLOADS_DIR), mcp.json}`. **Member mode reads
  `~/.claw-uploads` instead of `u<uid>/uploads`** (unless `BP_UPLOADS_DIR` is set): that is where the SPA's attach / paste lands
  (`claw/upload` -> mam-ops `upload`), and the chat's `Read` is confined to that one folder, so any other default refuses every attachment. `mcp.json` is
  rewritten every spawn: ONLY `bp_journal` (`--mcp-config … --strict-mcp-config`), env `BP_CHAT_UID`, `BP_CHAT_TODO_ID`,
  `PATH`, `HOME`, and (in the product) `BP_CHAT_API`/`BP_CHAT_TOKEN`; `BP_MCP_SERVER` overrides the MCP server path (`server/chat/mcp.js`).
- **One-shot** (default): stdin = one JSON `{message, session_id, model, stream, user_id}`; `claude -p --output-format
  json` (or `stream-json --verbose --include-partial-messages` when `stream` is truthy); prompt over stdin; `timeout 180`;
  default model `sonnet`; `session_id` UUID-validated, else ignored. Used by `server/chat/oneshot.js` (compaction, blocking route).
- **Persistent** (`BP_CHAT_STREAM=1`): env `BP_CHAT_MODEL` (default `haiku`), `BP_CHAT_SESSION` (UUID-checked →
  `--resume`); `exec claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages`;
  stdin is the app's user-message stream, claude stays resident.
- **Hardening:** `--restricted --tools Read,WebSearch,WebFetch` (no code-running tools exist at all) + `--allowed-tools
  WebSearch WebFetch Read(<uploads>/**) mcp__bp_journal__*` (headless has no permission prompt; a blanket `Read` stays
  blocked; `--add-dir <uploads>` when it is outside cwd) + `--max-budget-usd ${BP_CHAT_MAX_USD:-0.50}` per turn. Message
  is never shell-interpolated and goes via stdin (variadic-flag trap: a trailing prompt arg would be swallowed).
- **Models:** always pinned. Aliases `haiku|sonnet|opus|fable` → `BP_MODEL_*` env, defaults `claude-haiku-5-5`,
  `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-fable-5-1`; a `claude-*` id passes through; anything else → the mode's
  default. `store.sanitizeModel` still allowlists the four aliases; the chat picker is hardcoded in `app/chat.js`
  and `journal-app/claw-models.json` feeds only the TERMINAL dropdowns.
- **Chat context:** `journal-app/chat/CLAUDE.md` is passed as `--append-system-prompt` (cwd holds no CLAUDE.md; the old
  symlink is gone), so an edit reaches a chat at its next spawn/re-warm. It is the chat's standing user-facing context
  (wikilinks, hierarchy, tool routing); keep dev detail out of it and do not fork it into the preamble.
- **Headless probe (no spend):** `ANTHROPIC_API_KEY=sk-ant-api03-fake node dev/chat-probe.js` — the init event lists `model`, `tools`, `mcp_servers[].status`; the result is "Invalid API key".

## Never lose a question (durability model)
1. `turn.ask` runs BEFORE writing to claude: the question is stored as a TRAILING USER TURN. A trailing user turn
   with no assistant turn IS the "unanswered" marker; the transcript is the truth (localStorage `bp_chat_pending:<todo>`
   is only a same-device net for the typed-but-not-yet-recorded instant).
2. The turn belongs to the chat: it keeps running after the browser disconnects and persists regardless.
3. On reopen, the client auto-resumes a trailing unanswered turn via `send(resumeText)` (streamed to done, no polling).
4. `turn.ask` arbitrates the race: same question already trailing -> `{run:true,pending:true}` (no duplicate); `resume:true`
   and that question already answered -> `{run:false, answer}` (hand back the stored reply); otherwise append + `{run:true}`.
   A still-running turn: `ws.js` attaches the reconnecting socket and replays accumulated text.
- **Client gotcha:** `send(resumeText)` treats ONLY a string as a resume (`typeof === 'string'`). Never
  `addEventListener('click', send)` (passes the event -> empty message -> `bad request`); wrap: `function(){ send(); }`.
- **Never clear the input until delivery is confirmed**; on failure restore the text (see `journal-app`).
- **After a failed turn (2026-12-23): the log shows what the transcript holds, the box holds what never got there.** A question the server
  RECORDED (its `start` frame came, or it was a resumed one) keeps its bubble and gets a `.chat-retry-row` "Not answered. Ask again"
  (`showRetry` (`app/chat.js`); the button is `send(msg)`, a resume: `turn.ask` finds it trailing, nothing is asked twice); it is NOT also put into the box
  (before, the box got it only when empty: with text typed meanwhile the question vanished from the page and came back on reopen). A question
  that never reached the server, and every QUEUED one (`qDrain` (`app/chat.js`)), returns to the box in the order asked, in front of what is typed
  (`backToBox` (`app/chat.js`)), and that box text survives a reload in localStorage `bp_chat_box:<todo id>` (kept while `boxKept` (`app/chat.js`), dropped when sent or
  cleared; a `bp_chat_pending` or queue with no turn to wait behind becomes box text on open). A reload shows the same: the bubble from the
  transcript (re-asked by `resumeUnanswered`, as ever), the box from `bp_chat_box`. `renderTodoView` (`app/taskview.js`) mounts the chat for a `bp_chat_box` too.

## Scheduled turns (2026-11-23; docs/design/schedule.md, node-app "Scheduled jobs")
`ws.js scheduledTurn(uid, todoId, {name, prompt, ms})` is the scheduler's way into the chat: the todo's FIRST chat (`store.findChat`; created when none), `turn.begin` + `tryLock` (busy = `skipped`) + `turn.ask(..., {scheduled: name})` (the stored user turn gets `scheduled: <name>`; the SPA labels it "Scheduled: <name>" above the question, `.msg-sched`), then the SAME `execute` as a typed question with an empty subscriber set (no socket needed; a tab that opens meanwhile re-attaches like to any live turn) and the job's timeout as the turn's `ms`. `execute` now RETURNS `{ok, text, stage, timedOut, stopped}`; the socket path ignores it. A failed run removes its trailing question (`turn.unask`): the todo pane re-asks a trailing question on open (rule 3 above) and must not re-run a scheduled prompt as the member's own. Works in member-login mode and in local-bridge mode (cap + usage as for any turn); `store.markScheduled` lets `schedule_add` refuse. Test: `test/chat/scheduled.test.js` (fake bridge).

## Dead-session self-heal (`ws.js execute`)
A stored `_bp_chat_session` can point at a session file the CLI already deleted; `--resume` then returns `result` with
`is_error:true` ("No conversation found"). `is_error` results never adopt `session_id` or persist an empty answer. This
case gets ONE automatic fresh restart (`turn.begin {fresh:true}`, respawn, re-write the SAME turn, no re-ask); any other error
-> `error` frame + stderr log, question stays a trailing unanswered turn.

## 🛑 stop / ⟳ recycle (todo head, right slot `#bp-chat-acts`; project-head parity)
`renderTodoView` (`app/taskview.js`) builds the slot; `renderChat` (`app/chat.js`) fills it. The model picker (`.chat-model`) is in the chat's bottom key bar
(`.chat-keys`), first of its right-hand group, never in the head. **⟳ = compact:** `POST todo/<id>/chat/compact` makes a
fresh haiku summary (folds in any existing `_bp_chat_summary`) -> `_bp_chat_summary`, deletes `_bp_chat_session` (next
turn = small session seeded by `store.prompt`; history stays) and drops the warm process server-side (the SPA also sends `{type:'stop'}` over a throwaway chat-ws socket, harmless:
`stopped {was_warm:false}`). No confirm. (Ctrl/Cmd)+Shift+S on a todo presses it (`bpRecyclePlus` (`app/project.js`) falls back to
`#bp-chat-recycle`). **🛑 = compact, then stop** (modal; Shift on the icon or on OK = stop now, no compact; a 1-turn
chat skips the "nothing to compact" 400 and just stops), with the same "Also close this browser tab" rider as the
project 🛑 (`closeTabRider` (`app/ui.js`), rules in `journal-claw`). Both flows show the `bpWait` (`app/ui.js`) card (centered, no backdrop): a long
chat's compact is a 1-2 min haiku turn and the spinning head button is invisible on mobile. No ⟳+ / ⬆ analog for a
chat. The summary is a bridge one-shot on our key.

## Todo MCP tools (`server/chat/mcp.js` -> `tools.js`)
Bound to the current todo by the spawn token. `todo_note_append`: appends to THIS todo's body (blank line = `<p>`, newline = `<br>`,
HTML-escaped; `[[Exact Title]]` / `[[YYYY-MM-DD]]` become `bp-wikilink` anchors when exactly one title matches, else plain text and
the tool says so). `todo_set_title {title}` (2026-11-21: plain text, trailing punctuation cut, 120 cap; the preamble's "Answer at once" line tells the model to treat every message as a question, never ask for a rephrase, and FIRST call it when the title is a keyword run or the whole question - how a 🎤 Ask gets a real title; the SPA reloads the todo list on every `done`), `todo_set_parent {parent}` (exact title or id; `''|none|0|clear` clears; `checkParent` guard), `todo_links {}`,
`todo_find {query}`. The preamble (`store.preamble`) says "this is a todo ITEM, not a project; use `todo_note_append`, not
`todo_read/todo_write/create_task/complete_task`" and is REQUIRED on a fresh session (a bare CLAUDE.md does not make the model call
the tools). `media_transcribe {path, language?, translate?}`: the chat cannot hear and has no shell or skills, so this tool is its
transcription door. The MCP server (inside the member's sandbox) reads the file itself (media extension, <= 100 MB = the transport ceiling; the member's tier `media` cap is the app's, 413 `bp_media_size`) and posts the bytes
to the tool route; `lib/media.js runTranscribe` does the rest (node-app `MAM_WHISPER_URL` row). Translation into anything but English
is the model translating the transcript. `schedule_list` / `schedule_add {name, cron, prompt, tz?}` / `schedule_remove {name}` (2026-11-23): scheduled PROMPTS of THIS todo (member + todo from the token; validation, plan limits and the 4000-char prompt cap are `lib/schedule.js addJob`, one code path; the tools need the `schedule` tool on for the member). `schedule_add` is refused inside a scheduled turn (`store.isScheduledTurn(chatId)`). The model is told in the tool descriptions and `journal-app/chat/CLAUDE.md` ("Scheduled prompts of this todo"). A warm chat keeps its spawn-time tool list and flags: a new tool or bridge flag reaches an
The calendar tools (2026-12-15, calendar phase 1d; docs/design/calendar.md "Claude", node-app "Tasks and events"): `calendar_list {from, to, project?, todo?}` (member-scoped; compact text, FIRST LINE `today: <the member's day>`, then `range`, the unfinished count, and per day `event HH:MM-HH:MM (repeats)` / `event all day` / `task [done]` lines with `#id title` and the job runs when the schedule tool is on; at most 400 days (the server's 422 message), a day with more than 30 entries is cut with `...and N more`), `task_add {date, title}`, `event_add {date, title, end_date?, start?, end?, every?, every_n?, until?}` (a NEW todo, through `lib/calendar.js addWithWhen`: the page's own path, tier cap, recents, atomic), and for the chat's OWN todo `todo_set_task {date}`, `todo_set_event {date?, end_date?, start?, end?, all_day?, every?, every_n?, until?, no_repeat?}` (`changeWhen` with kind event: ONLY the named fields change, so a move keeps times and repeat and a time change keeps the day; a plain todo needs a date), `todo_clear_when {}` (a plain todo again; the todo stays). Every write answers `Added|Set|Cleared #id "title": <what>` plus the stored item as JSON (read back). Event to task is refused with the page's message. Day fields also take `today|tomorrow|+N`. Implemented in `chat/tools.js` (`calendarList`, `taskAdd`, ...), routed in `routes/internal.js TOOLS`, declared in `mcp.js` (the `VOCAB` line is in every description), listed in `journal-app/chat/CLAUDE.md` ("The calendar"); tests in `test/chat/mcp.test.js`.
`lookup {source, query, n?, since?, until?, lang?, page?}` (2026-12-05; node-app "Free research sources"): the free keyless research sources for the chat (no Bash). It is the one tool that runs LOCALLY in the sandbox, not through the app: `mcp.js` runs `mam-lookup` with `execFile` (no shell; argv only from validated fields, the query after `--` so it is never read as a flag; wiki `page` = `--page=<title>`), 45 s timeout, 1 MB buffer, output cut at 12000 chars; exit 4 returns the helper's own refusal line, exit 5/timeout "did not answer", a missing helper (a chat outside a sandbox) is an `isError` "Lookup is not available here.". The chat prompt (`journal-app/chat/CLAUDE.md`) says when to prefer it over WebSearch; `toolLabel` shows "Looking it up…". 14 tools in all.
`amazon_cart_link {items:[{asin, quantity?}]}` (2026-11-23; node-app "Amazon cart links"): member-scoped, returns ONE cart link built by `server/modules/amazon/amazon.js` (through the `chatTool` hook) with the member's marketplace and Associate tag (refused with 422 "not enabled" while the `amazon` tool is off; always listed). The description carries the boundaries (no Amazon login/payment, never order, member checks out) and the honesty rules (unverified prices/stock, confirm picks, check the cart), since the chat has no skills. An Amazon link in an answer is an ordinary link: the button row above the chat bar was removed on 2026-12-01 (journal-claw skill, "🔗 links + counter").
open chat only after ⟳ / the idle reap. `image_generate` is not ported. Test with `dev/stubs/fake-claude-bridge.sh` or `dev/chat-probe.js`.

## SPA chat UI rules (`renderChat` in `journal-app/dashboard/app/chat.js`)
- Model picker `.chat-model`: Sonnet / Opus / Haiku (default) / Fable; localStorage `bp_chat_model`, sent with every message.
- Enter sends; Ctrl/Cmd+Enter or Shift+Enter = newline; `enterkeyhint=send`. Key-bar (prev/next/esc/attach/copy/compact)
  sits above the on-screen keyboard with a safe-area pad. Keys fire on `pointerdown` + `preventDefault` (keeps the textarea focused),
  EXCEPT 📎 and 📋, which fire on `click`: a touch `pointerdown` is not a user activation, so a phone silently refuses the file picker
  and the clipboard read from it. 📎 takes any file (`uploadFile` (`app/upload.js`): an image is downscaled, anything else goes as-is in 4 MiB chunks, capped by the tier's `attach` = `BOOT.attachMax`) and
  uploads to `BOOT.claw_hosts[0]` (the member's sandbox); never a literal host name.
- 🎤 Ask in the send row: `wireMic(btn, cta, { requestSubmit: function () { send(); } }, shape)` (`app/voice.js`; no form in chat) — `shape` prepends whatever is already typed in the send box to the transcript (read at transcription time; half-type a thought, tap 🎤 to finish it: the mic completes, never replaces); only when
  `getUserMedia` exists. Voice goes to the deploy's transcription backend (`lib/transcribe.js`, chosen by env; node-app skill).
- After each answer `renderChat` (`app/chat.js`) calls `onAnswered` = `refreshTodoBody` (`app/taskview.js`): adopt the re-fetched body into the RTE only if
  there are no unsaved edits. Body saves go to `bp/v1/todo/{id}/note` with `base` = `content_rev` (md5 of post_content);
  a stale base is refused 409 with the current content (no silent clobber by an AI append or another tab).
- **Cross-tab chat sync:** every transcript write (`ask` and `persist` in `chat/turn.js`) calls `bumpRev(uid)`, so the member's change
  revision moves and other tabs showing the chat rebuild their chat pane (`chatSync` (`app/data.js`) in `renderTodoView` (`app/taskview.js`): journal-app skill
  "Cross-tab sync"). A new transcript writer must bump too. The rebuild is a `renderChat` (`app/chat.js`), so its `resumeUnanswered` runs: a tab that
  syncs onto a trailing unanswered question re-drives it once (attaches to the running turn, or re-runs one that failed elsewhere).
  `renderChat` must stay safe to call again on the same pane: no document-level listeners, head slots cleared before they are filled.
- **Markdown:** answers render through `mdToHtml` (`app/chat.js`; dependency-free, escape-EVERYTHING-first; fences, headings, nested lists,
  quotes, tables, inline spans). Streaming deltas use `paintMd` (`app/chat.js`; auto-closes a dangling fence). Final render is
  `renderRichContent`/`appendAnswer` (`app/chat.js`): bare non-image URLs -> `chat-link-btn` row, bare image URLs -> `<img>`, skipping
  code and markdown link targets. No raw newlines between blocks (`.msg` is `pre-wrap`).
- **NEVER pass model output through `toHtml` (`app/editor.js`)** (it returns anything containing `<` as raw HTML: injection, and mangles
  `Vector<T>`); `toHtml` is for stored editor HTML, `mdToHtml` (`app/chat.js`) for model output. Hand-rolled on purpose (no frontend deps).
- `maybeLoginPrompt` (`app/chat.js`) shows a `chat-login-row` HINT (no button since 2026-10-20: headless claude cannot run `/login`,
  and the credential is the server's, never the member's) when an answer OR an `error` frame matches `AUTH_ERR` (`app/chat.js`)
  (`fail()` then says the server's login expired, not "chat error"). Product wording: "on our side, try again later";
  the operator reads the app log.

- **Model pin (checked against upstream bp-chat-ws fix, 2026-10-31):** a warm process is pinned to its spawn `--model`. `ws.js` respawns it when a send/warm
  names a different model (`warmInfo().model !== model` -> `spawnWarm`, which `stopWarm`s the old one first), and an old process's exit cannot clear the new
  slot (`killEntry` sets `dead` before `procs.delete`; `finish` only deletes when not dead). Test: `test/chat/ws.test.js` "a model change respawns". The error
  frame carries Claude's real error text; the SPA's `chatErrNote` (`app/chat.js`) turns a usage limit into an actionable toast.

- **Member cold start:** `GET claw/sandbox/claude` (page load) starts a connected member's stopped sandbox unawaited, so the first Ask finds it up; `prepare()` polls chatd every `MAM_CHATD_POLL_MS` (300) and ends with `status ''`, which resets the pending line (the SPA kept 'starting your workspace…' up for the whole turn before). Measured on a cloud host: container + chatd 1.1 s, Claude Code cold load 0.5 s; the turn itself is the rest (10-17 s for a first Ask in a new chat), so a pre-loaded container image buys nothing; whether a spare pre-spawned Claude process is worth building depends on the `init=` figure of the turn log.
- **Turn timing:** mam-chatd logs one line per turn, `turn chat=N spawned|warm init=..ms first_text=..ms tools=N done=..ms api=..ms model_turns=N` (ms from the request; init = Claude Code's system/init line). Read it with `docker logs -t mam-sandbox-u<uid> 2>&1 | grep ' turn '`.
- **A hot update of mam-chatd waits for every warm chat to be reaped** (`chats.size === 0`; warm chats live `MAM_CHAT_IDLE_S`, 900 s, after their last turn), so a member who just chatted keeps the old daemon for up to 15 minutes after an app roll. Check with `ps -eo etimes,args | grep mam-chatd` in the sandbox before reading new log lines.
