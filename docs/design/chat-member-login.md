# Todo chat on the member's own Claude login (design, 2026-10-30)

> Status: parts of this document are superseded: the sandboxes no longer run as ECS tasks with homes on EFS, but as containers on a sandbox host whose member homes are on a disk of that host, reached from the app over the VPC (see `docs/design/sandbox-host.md`).

**Decision (a HARD requirement):** the todo chat and the terminals both run on the member's own Claude
account, which may be a Pro or Max **login**, not only an API key. We never force an API key.

**Status:** this is the design as built.
- There is no per-member allowlist: the mode is selected for the whole stack.
- Every member's chat and terminals run on their own Claude login.
- Whoever operates an install is responsible for using Claude within Anthropic's terms.
- One rule stays regardless, because it is separate from the routing question and costs no friction: our control
  plane never collects, stores or relays the member's Claude credentials ("sign-in to a Claude account must complete
  through Anthropic's own flow"). The login is made and kept inside the member's own sandbox.

## Login UX: one guided sign-in, used by chat and every terminal

This matches the predecessor app's friction (open a link, approve, paste one code). The difference is that the code is
pasted into the member's own sandbox instead of our web form.

1. **Where it starts:** the first-run wizard's Connect Claude page (a small embedded terminal in the page). Being
   signed in to the app means being signed in to Claude: every page load re-checks, and when the
   login is not known to be there, the wizard comes back on that one page ("Reconnect Claude"). A chat auth error or a
   send while known signed out does the same, then resends. Project ▶ does not (that terminal's Claude logs in itself).
2. **The sandbox:** it is started automatically the moment the modal opens; the modal shows "starting your
   workspace…" while it boots.
3. **The login itself:** the sandbox runs Claude Code's own sign-in command, `claude auth login` (its default is the
   Claude account, Pro/Max), and nothing else: the sign-in terminal is a login-only entry of `sandbox/bin/claw-attach`,
   never a session, and it ends the moment a login exists (as built 2026-12-24; until then it was a Claude session in
   which the page typed `/login`).
   - The modal puts the sign-in URL on a big **Open Claude sign-in** button.
   - The member approves in the new tab and copies the code.
   - The modal's **Paste code** button types it into the terminal. It goes into the sandbox's terminal only, and our
     server stores nothing.
4. **Done:** the page sees the login is complete by checking for `~/.claude/.credentials.json` (presence only, never
   reading it), says "Connected", and moves on. The server remembers that yes/no (user_kv `_mam_claude_login`) so the
   page-load check works while the sandbox is stopped.
5. **Everything shares it:** the chat bridge and every tmux Claude session in that sandbox use the same
   `~/.claude`. That folder is on persistent storage (EFS), so it survives restarts.
6. **Re-login:** if the login expires, the next chat or terminal auth error reopens Connect Claude at step 3.
   Nothing else is asked.

## Principle: the chat runs inside the member's sandbox, as the member

Today the chat runs `bp-claude-bridge` on our server, on our key. In this mode the same bridge runs **inside the
member's own sandbox**:
- It runs the unmodified `claude` binary, under the Claude login the member made themselves with `/login` in their
  terminal (Anthropic's own flow).
- That credential lives only in their sandbox home (EFS `/home/mam/.claude`).
- The control plane never reads, copies, stores or relays it. The control plane only moves the chat text.

```
browser ──WS /blog/chat-ws──▶ control plane (server/chat/ws.js, unchanged contract, persists every turn)
                                  │ JSON lines (the bridge's existing persistent protocol)
                                  ▼
                        sandbox :7682  mam-chatd  ──spawns──▶ bp-claude-bridge ──▶ claude (member's login)
                                                                   │ MCP todo tools
                                  ◀── HTTPS /api/bp/v1/chat-tools/<tool>, X-MAM-Chat-Token ──┘
```

## Parts

1. **Sandbox image (sandbox/):**
   - Add `bp-claude-bridge`, `bp-journal-mcp.js`, and `mam-chatd`: a small Node WebSocket server on port 7682.
   - mam-chatd keeps one persistent bridge per chat, the same model as `server/chat/warm.js` today (idle reap,
     `--resume`).
   - It authenticates the control plane with a per-task secret, `MAM_CHATD_SECRET`. The secret is injected as a
     container env var at run-task and also kept, sealed, in user_kv `_mam_chatd_secret`.
   - The bridge gets a member-login mode, `BP_CHAT_AUTH=member`:
     - no `ANTHROPIC_API_KEY`;
     - `CLAUDE_CONFIG_DIR` set to the member's own `~/.claude`;
     - no `--max-budget-usd`.
   - It still runs `--strict-mcp-config` with only our todo tools, and keeps the chat's CLAUDE.md and tool set.
2. **Infra:**
   - A security-group rule admitting 7682 from `app_ingress_cidrs` (the same pattern as the ttyd rule on 7681).
   - Container port 7682 in the task definition.
3. **Control plane:**
   - `server/chat/warm.js` gets a remote transport, picked per member:
     - `MAM_CHAT_AUTH=member` plus an allowed account means a WS to `<task ip>:7682`;
     - otherwise the current local spawn.
   - `ws.js`, the durability model (record the question at turn start, persist the answer whatever happens to the
     browser socket) and the REST routes stay as they are.
4. **Todo tools from the sandbox:**
   - New route `/api/bp/v1/chat-tools/<tool>`: the same handlers as `/internal/chat/<tool>`, with the same per-spawn
     `X-MAM-Chat-Token` semantics (the token names the member and the todo; the model cannot name another).
   - It is public because the sandbox is not on loopback.
   - The token is short-lived and only valid for that chat spawn.
5. **Sandbox lifecycle:**
   - A chat send to a stopped sandbox starts it with the existing `claw/start`.
   - The pending bubble says "starting your workspace…" (a cold start takes about 60 s; warm turns about 1.5 s).
   - Chat activity marks the sandbox as seen, so the idle sweep does not stop it mid-conversation.
6. **Not signed in:**
   - The bridge's auth error already reaches the SPA's `AUTH_ERR` / `maybeLoginPrompt` path.
   - In member mode, that prompt says "Sign in to Claude in your terminal" and offers to open the terminal pane,
     where the member runs `/login`.
   - Both chat and terminal then use that one login.
7. **Usage:**
   - Our per-member caps and `_bp_chat_usage` metering do not apply; the usage is billed to the member's plan.
   - Keep the per-turn `usage` record for display only.

## mam-chatd wire protocol (pinned 2026-10-30, before the build)

HTTP + NDJSON instead of a WebSocket: the sandbox image has no npm deps, and Node 22 has `fetch` streaming but no WS
server. Every request carries `Authorization: Bearer <MAM_CHATD_SECRET>` (constant-time compare; missing secret = the
daemon refuses everything). Port `MAM_CHATD_PORT` (7682).

- `POST /turn` `{chat_id, text, spawn: {uid, todo_id, model, session_id, tools_url, token}}`
  - chatd keeps one resident `bp-claude-bridge` (`BP_CHAT_STREAM=1`, `BP_CHAT_AUTH=member`) per `chat_id`. It spawns one
    when none is running, or when `spawn.model` or `spawn.token` differ from the running one (the control plane mints
    a new token per spawn, so a token change means "respawn").
  - It writes the stream-json user message `{"type":"user","message":{"role":"user","content":text}}` to the bridge's stdin.
  - Response: `200 application/x-ndjson`, the bridge's stdout lines **verbatim**, ending after the first `"type":"result"`
    line. If the bridge exits first, the last line is `{"type":"exit","code":N,"stderr":"<tail ≤2000>"}`.
  - `409 {"error":"busy"}` while that chat has a turn in flight.
  - If the client aborts the request mid-turn, chatd kills that chat's bridge (state unknown).
- `POST /stop` `{chat_id}` → `{ok, was_running}`.
- `GET /status` → `{ok, logged_in, chats:[{chat_id, busy, model, pid}]}`. `logged_in` = `~/.claude/.credentials.json`
  exists (presence only, never read). This is also the Connect Claude panel's "done" probe.
- Idle reap: a bridge with no turn for `MAM_CHAT_IDLE_S` (900) is killed. The turn timeout lives in the control plane,
  which aborts the request (→ the kill above).
- MCP callback: chatd passes `spawn.tools_url` as `BP_CHAT_TOOLS` and `spawn.token` as `BP_CHAT_TOKEN`. server/chat/mcp.js
  posts to `${BP_CHAT_TOOLS}/<tool>` when set, else `${BP_CHAT_API}/internal/chat/<tool>` (the local transport, unchanged).
  The control plane sends `tools_url = <MAM_BASE_URL>/api/bp/v1/chat-tools`.
- Image layout: the build stages `journal-app/bin/bp-claude-bridge` → `/opt/mam/chat/bin/`, `journal-app/chat/CLAUDE.md`
  → `/opt/mam/chat/chat/CLAUDE.md`, `server/chat/mcp.js` → `/opt/mam/chat/mcp.js` (one source of truth: dev/sandbox-build.sh
  copies them into the zip; nothing is duplicated in sandbox/). `mam-chatd` itself lives in `sandbox/bin/`.
- Transport note: like ttyd on 7681, 7682 is reached over the task's IP from `app_ingress_cidrs`; the bearer secret
  is the auth (ttyd has none). TLS on that hop goes with the app tier moving into the VPC.

## Gate

None. `MAM_CHAT_AUTH=member` selects this mode for the whole stack; it is the default for the product.

## Build order

Built: steps 1-4 (gate green), deployed with `MAM_CHAT_AUTH=member`. Verified end to end on a hosted install (the sandbox image of
2026-10-30, which also carries the terminal-attention hook): chatd on a real task answers `/status` from the app tier over 7682, and a
turn runs the bridge in member mode with the MCP tools connected (with no login yet Claude answers `Not logged in · Please run /login`,
which matches the SPA's AUTH_ERR). Step 5: an admin's `/login` with a Max plan through the panel works, verified end to end on a
single-host install (2026-11-10): chatd `/status` reports `logged_in:true`; the chat transcripts under `~/.claude/projects/` show
answered turns over several days and a `todo_note_append` call; chatd's env holds no `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`; and a
turn ran after a sandbox restart the same day.
Still unobserved: the mascot sequence and `asking` in a real tab (the 2026-10-29 mascot task), and a full run by a non-admin
member with their own Claude account (sign-in → chat turn → todo tools).

1. Bridge member-login mode plus mam-chatd in the sandbox image; rebuild the image (dev/sandbox-build.sh).
2. Infra: port 7682 rule and container port (Terraform).
3. Control plane: remote transport in warm.js, the chat-tools route, the gate, and a "starting" state.
4. SPA: the Connect Claude panel, embedded in the wizard's mandatory Claude step (first run, every page load while not
   connected, and any chat auth error). Project ▶ does not open it.
5. Admin test on the first site:
   - `/login` with the admin's Max plan in the terminal;
   - a chat turn answered from the sandbox;
   - todo tools work;
   - the mascot goes thinking → aha → writing → idle;
   - the login survives a sandbox restart.
   - a terminal Claude waiting on a permission prompt puts the mascot in `asking` within ~5 s (claw-attention hook).
