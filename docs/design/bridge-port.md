# Bridge port: project operations move into the sandbox

> Status: parts of this document are superseded: the six task-file ops (`todo_read` ... `todo_migrate`) and the ToDo.md editor they served were removed on 2026-12-23, since the steps of a project are child tasks in the app, read and written with `mam-task` (see `sandbox/bin/mam-ops` `GONE_OPS`, `sandbox/bin/mam-task` and the node-app skill).

**Decision:** replace `journal-app/bin/bp-project-bridge` with an installed program in the member sandbox that Node calls
directly through the agent. More rework is accepted for the better end state.

## Why

Today one project operation crosses six hops: Node spawns bash (`bp-project-bridge`), bash starts python3 (payload parse, the
HTTP client `run_remote`, `jstr`), python3 POSTs to mam-chatd `/exec`, and the agent decodes a base64 script into
`~/.cache/bp-run/<id>.sh` and runs it. Node also probes `exec('true')` before each op (`sandboxTarget` in `server/lib/bridge.js`).
The bash bridge is inherited from the predecessor app (a personal journal), where PHP needed `sudo` and ssh; in the product the only host is `sandbox`
and Node already calls the agent directly (`server/lib/exec.js`) for sessions, sweep, registry and logout.

Measured in a live sandbox (app side on the same machine, so no network between app and agent):

| Call | Time | Where it goes |
|---|---|---|
| direct `/exec` of one tmux command | 9 ms | the floor |
| `claw_buffer` through the bridge | 90 ms | ~80 ms plumbing: payload parse 12, `run_remote` 52 (python3 import 35), `jstr` 13, bash |
| `todo_read` through the bridge | 360 ms | `git fetch` 218 (network), plumbing ~75, the rest git + base64 |
| `claw_health` through the bridge | 1090 ms | a deliberate `sleep 1` between two `list-clients` samples |

The app container starts bash plus three or four python3 processes per operation. That is CPU on the small app box for every
poll of every open pane.

## Target

- **`sandbox/bin/mam-ops`**: one installed program holding the operations, delivered by the product store like the rest of
  `sandbox/bin` (an app roll, no image rebuild, no sandbox restart). JSON in on stdin, one JSON object out.
- **Node** (`projectBridge()` keeps its signature, so no route changes) sends `{op, args}` in ONE agent request and gets the JSON
  back. No bash, no python3, no script upload, no chunking, no temp files on the app side.
- **Tests** run `mam-ops` against a temp HOME + bare remote directly; the fake agent and the `/home/mam` path-rewriting bash shim
  in `test/lib/bridge-sandbox.test.js` go away.

## Status

- **Step 1 built 2026-11-10** (not rolled at that time): `sandbox/bin/mam-ops` (python3; `{op, args}` on stdin, one JSON object
  out, exit 0 always) with `claw_buffer`, `claw_selection`, `claw_stop`, `claw_health`, `claw_model`; the agent's `POST /ops`
  (`mam-chatd.mjs` `runOps`: the request on mam-ops's stdin, stdout back whole, 16 MiB body and output caps so task files and uploads
  need no chunking later); `ops()` in `server/lib/exec.js`; the `PORTED` set + dispatch in `projectBridge()`. A ported op skips the
  `exec('true')` probe and the bridge child entirely. Measured in a live sandbox: `mam-ops` `claw_buffer` 23 ms, `claw_model` 29 ms.
- **Why an agent route and not `/exec`:** `/exec` is `sh -c <script>` with no stdin, a 128 KiB argv cap and a 1 MiB body cap, which is
  what forced the chunking. `/ops` runs the `mam-ops` of the agent's OWN bundle version (`BUNDLE/bin/mam-ops`), so agent and ops never skew.
- **Version skew, as built:** `ops()` resolves `null` (-> the bash bridge, unchanged) when the agent answers 404 to `/ops` (an agent
  from before the roll), `mam_ops_unavailable`, or mam-ops's `{"ok":false,"unsupported":true}` for an op it does not know.
- **Tests:** `test/sandbox/mam-ops.test.js` (the program directly: temp HOME + a real tmux server on an isolated `TMUX_TMPDIR`),
  `test/chat/chatd.test.js` (`/ops` on the real agent), `test/lib/bridge-sandbox.test.js` (dispatch = one `/ops` request, the 404 fallback).
  The fakes of an OLD agent (`test/helpers.js` `fakeAgent`, `dev/stubs/fake-sandbox.js`) 404 `/ops`, so the route tests and curl suites
  exercise the fallback until step 4.
- **Step 2 built 2026-11-11** (not rolled): `claw_sync`, `claw_heal`, `upload`, `claude_usage` moved into `mam-ops` (python3 functions; heal's
  remote script lifted as the raw string `HEAL_SH` with the inputs as ENV, the usage program lifted as functions, the `MAM_ANTHROPIC_API` seam
  read from mam-ops's own env); `PORTED` gained the four, with per-op agent budgets (sync/upload 100 s, usage 60 s, heal 120 s). An op with a
  `fullPath` now sends `projectDir` (= `sessionFor(fullPath).cwd`, node-derived). `transcribe` is NOT a sandbox op: `server/lib/transcribe.js`
  (spool file -> TCP 127.0.0.1 whisper daemon -> one JSON line -> delete; `MAM_WHISPER_DIR`, `MAM_WHISPER_PORT`) replaces the bash op, no child
  process; the route calls it directly. Differences from the bash twins: `fullPath`/`projectDir` also refuse `.`/`..`/empty segments; an upload
  is one request (no chunking) and bad base64 is "upload failed: bad base64 data"; heal's result `host` is always `sandbox`. The only
  logger-traced ops (claw_sync/heal) are now ported, so the "token never reaches syslog" test asserts on the bash fallback (agent without /ops).
- **Step 3 built 2026-11-11** (not rolled): the six task-file ops `todo_read|write|addtask|donetask|archive|migrate` moved into `mam-ops`
  nearly verbatim: the remote bash is kept as raw-string scripts (`TODO_GIT_SH` = tmo/todo_lock/todo_resolve/todo_pull/todo_sync, `CLONE_SH`,
  one script per op) run with `bash -c` in `$HOME`; the inputs are ENV (`TODO_D`, `TODO_CLONE_URL`, `TODO_BASE`, the small task/explanation
  as base64 for the python programs) and the BIG payloads (task file content, archive todo + task text) are anonymous in-memory files
  (`os.memfd_create`, fds >= 10 because the lock is fd 9) read by the script with `cat <&"$TODO_FD_A"`, so a 2+ MiB task file needs no
  argv, env, chunking or named temp file. The three embedded python programs are the same text, fed to `python3 -c "$TODO_PY"` from an env
  var; the `TODO_*` output lines are parsed in python (the bash `sed`/`grep` post-processing). `PORTED` + `OP_TIMEOUT_S` (read 45, rest 55 =
  the bash `run_remote` budgets). The script gets its own session and is killed on mam-ops's internal timeout (40/50 s, under the agent's).
- **Waking, as built:** a todo op calls `ops()` FIRST (one request on a running sandbox). Only `mam_exec_not_running` or an unreached agent
  (`mam_exec_failed` that is not an agent answer / unparseable output) triggers `awaitAgent(uid, true)` (= the old `sandboxTarget(uid, true)`:
  `ensure()`, then poll `exec('true')` up to ~10 s) and ONE retry. Claw ops never wake (still 409). A `null` from `ops()` (old agent) goes to the
  bash twin as before.
- **Differences from the bash twins:** "on sandbox" instead of "on ${host}"; "missing fullPath" (no host arg); `fullPath`/`projectDir` also
  refuse `.`/`..`/empty segments; `cloneUrl` uses `validRemote` semantics exactly (the bash `valid_clone_url` let `https://github.com/o`
  through as an scp remote; a parity test now compares the two on a table), is also length-capped at 300, and goes to `git clone -- <url>`; it is validated in mam-ops (and the bash twin) but NOT in Node: the route
  tests feed an invalid fake clone URL to a fake bridge and expect the bridge's own answer, so a Node check would change their meaning; a task/explanation over ~75 KB is refused ("too long"); a
  reply is capped by the agent's 16 MiB output (JSON escapes non-ASCII, so a huge non-ASCII file hits it sooner than the bash chunking did).
- **Tests:** the todo tests moved to `test/sandbox/mam-ops.test.js` (direct: temp HOME, temp bare + clone, `~/.gitconfig` `insteadOf` for the
  clone-on-first-use); `test/lib/bridge-sandbox.test.js` runs them through `/ops` (one request per op, no `/exec`; the large file is now > 2 MiB)
  and keeps the bash twin covered (agent without `/ops`, large file chunked).
- **Step 4 built 2026-11-11 - the port is complete.** `journal-app/bin/bp-project-bridge`, `dev/stubs/fake-bridge.sh`, `MAM_PROJECT_BRIDGE`,
  `MAM_BRIDGE_SUDO_USER`, `MAM_BRIDGE_TIMEOUT_S`, the child-process path and the `PORTED` gate in `server/lib/bridge.js` are gone; every
  op the server sends (`grep "op: '" server`) is one `POST /ops` to `mam-ops`, the only copy of the bridge logic (and of the task insert
  logic beside the newtask skill's `todo-add.py` and `resume.py`). `projectBridge(payload, uid)` keeps its contract: `ok:false` -> 422
  `bp_bridge_failed`; bad host / no uid -> 400 `bp_claw_host`; bad path -> 400 `bp_bad`; a stopped sandbox -> 409 for claw ops, wake +
  one retry for todo ops. A hostless payload is now a 400 (none is left; `transcribe` is `lib/transcribe.js`).
- **Skew, as built:** when `ops()` resolves `null` (agent 404 on `/ops`, `mam_ops_unavailable`, or mam-ops answering `unsupported`),
  `projectBridge` retries 6 times at 2 s (~12 s; a running agent hot-restarts onto a new product version within ~10 s once idle), then
  throws 422 `mam_ops_updating` ("Your workspace is updating. Try again in a few seconds."): distinct, retryable, never a failed save.
  `MAM_OPS_RETRY_MS` overrides the delay and is TESTS ONLY (read at call time).
- **Tests after step 4:** the route tests stub the agent, not a bridge: `test/helpers.js` `fakeAgent({ops, opsStatus, opsRaw, opsUnsupported,
  opsSkew})` records `/ops` calls in `.opsCalls` ({op, args, timeout_s, auth}) and answers like mam-chatd; `dev/stubs/fake-ops.js` holds the
  realistic per-op replies shared by `dev/stubs/fake-sandbox.js` (curl suites) and `test/routes/projects.test.js`.
  `test/lib/bridge-sandbox.test.js` runs the real `mam-ops`.

## Order

1. `mam-ops` skeleton + the dispatch in `projectBridge()` (ported op -> agent, anything else -> the bash bridge as today), with
   the simplest ops first: `claw_buffer`, `claw_selection`, `claw_stop`, `claw_health`, `claw_model`.
2. `claw_sync`, `claw_heal`, `upload`, `claude_usage`, `transcribe` (built; transcribe became a Node module, see Status).
3. The task-file ops last, moved nearly verbatim because they carry the git sync contract (flock on `.git/bp-todo.lock`, blob-id
   base guard, 3-way merge, pathspec commit + push): `todo_read`, `todo_write`, `todo_addtask`, `todo_donetask`, `todo_archive`,
   `todo_migrate`. The existing tests are the acceptance bar; port each test with its op.
4. (Done 2026-11-11.) Delete `bp-project-bridge`, `MAM_PROJECT_BRIDGE`, `MAM_BRIDGE_SUDO_USER`, `dev/stubs/fake-bridge.sh` and the bridge's `bash -n`
   line in `dev/gate.sh`. Nine of its 23 ops are never called by the server and are not ported: `provision_seed`, `relocate`,
   `transfer`, `group_transfer`, `delete_project`, `delete_group`, `remove_bare` (the predecessor's self-hosted GitLab topology) and anything else
   `grep "op: '" server` does not list.

## Rules for the port

- **Tenancy is unchanged:** the target sandbox comes from the session uid only (`sandboxTarget(uid)`), `projectDir` from
  `sessionFor(fullPath)`; request input never names a sandbox or an absolute path. Validation (`validProjectPath`, the clone-URL
  rules that must match `validRemote()` in `server/lib/registry.js`) stays on the Node side AND in `mam-ops`.
- **Version skew:** during a roll the app is new a few seconds before a running sandbox picks up the new store version. An op the
  sandbox's `mam-ops` does not know must come back as a distinct error the app retries (or falls back to the bash bridge for,
  while it still exists), never as a failed save.
- **The exec token** stays out of argv, logs and error text (the test `the exec token never reaches syslog` moves with the ops).
- **The task insert logic** exists in three places today (the newtask skill's `todo-add.py`, the bridge's embedded twin,
  `resume.py` anchors; KEEP IN SYNC comments in each). `mam-ops` becomes the bridge's copy; do not add a fourth.
- **Language:** the remote halves are bash + python3 today and are proven; lift them into `mam-ops` first, restructure later.

## Not fixed by the port (product decisions, not started)

- `todo_read` fetches from git on every editor poll (30 s idle, 6 s for 3 min after a save). Throttling the fetch would make an
  idle read ~40 ms, at the price of other hosts' edits appearing later.
- `claw_health` sleeps one second by design. Removing it means sampling inside the agent.
