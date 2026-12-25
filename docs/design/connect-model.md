# Connect a model: a member's own open model, on any project

Status: pieces 1-7 BUILT 2026-12-07 (server, sandbox, installers; see "Built so far"); piece 8 (SPA) BUILT the same day; live. Verified end to end on a real machine: a LAN test machine (Ollama, qwen3-coder:30b at 64k) connected from an admin's account, probe, forward, the model list delivered to the workspace by a Refresh, and a headless OpenCode turn through the generated config. A machine the member's own ssh config already routes (the operator's own LAN machines on a single-host install) is reached directly, not through the relay; `<name>-relay` is the relay entry. Not yet proven: a session started from a project's dropdown, the restricted-key installer mode on a real sshd, Windows model mode, a second test machine, a hosted install, a dropped tunnel under a running session. Requested 2026-12-07. First step of `docs/design/model-agnostic.md`. Everything the
predecessor app learned about open models is in a history note (in the operator's private overlay; cited below as "history"): read it before touching the harness side.

## What the member gets

The member's own ⚙ Settings gains a MODELS section with **Connect a model** (a model has member scope, so it is NOT in a project's settings nor in the New Project wizard, where it was first built). The member points it at a model
server they run themselves on their own network (Ollama, or any OpenAI-compatible server: LM Studio, llama.cpp, vLLM). Once
connected, each model that server offers is a choice in the model dropdown of EVERY project of that member. Every plan, both
deploys (flag `MAM_CONNECT=1`, the same one as computers).

## How it reaches a model on a home network

The same chain as Connect a computer (`docs/design/connect-computer.md`): the machine dials OUT to our relay, the sandbox dials
OUT to our relay, ssh runs end to end between them, the relay carries ciphertext only. The difference is what the sandbox's
key may do on that machine:

| | Connect a computer | Connect a model |
|---|---|---|
| key line in `authorized_keys` | plain (a shell) | `restrict,port-forwarding,permitopen="<host>:<port>"` : no shell, no files, one forward |
| what the sandbox runs | `ssh <name>` | `ssh -N -L 127.0.0.1:<local>:<host>:<port> <name>` |
| shown under | COMPUTERS | MODELS |

Two ways in, one page each:

1. **The model runs on a computer that is already connected**: pick the computer, confirm the address (default
   `localhost:11434`). No installer; the existing key already allows the forward.
2. **A new machine**: pick Windows / Mac / Linux, copy one line, paste it on the machine that runs the model (or any machine
   on the same network that can reach it), exactly like Connect a computer. The installer runs in model mode: the restricted
   key line above, and it asks nothing about a shell.

The address is `host:port` as seen FROM that machine (so `localhost:11434` for Ollama on the same box, `192.168.1.20:1234`
for LM Studio elsewhere on the LAN). Plain HTTP only; no API key in v1 (a LAN server has none).

## Pieces

1. **Data** (migration): `machines.shell` (1 = computer, 0 = model-only). New table `models_conn(id, uid, machine_id, name,
   target_host, target_port, runtime ('ollama'|'openai'), models_json, checked_at, created_at)`: one row per connected server;
   `models_json` = `[{id, ctx}]` as last discovered. `connect_codes` carries `purpose` ('computer'|'model') and the target.
2. **Routes** (`server/routes/connect.js`, all behind the existing `on` gate, member-scoped):
   - `POST connect/code { os, purpose:'model', target:'host:port' }` -> the same one-line installer, model mode.
   - `GET connect/models` -> `[{ id, name, machine, target, runtime, state:'connected'|'offline', models:[{id,ctx}] }]`.
   - `POST connect/model { machine_id, target }` -> way 1 above; creates the row and probes.
   - `POST connect/model/refresh { id }` -> re-discover the model list.
   - `POST connect/model/remove { id }` (a model-only machine is removed with its last model row).
3. **Installers** (`connect/unix/install.sh`, `connect/windows/install.ps1`): model mode = the restricted key line; everything
   else unchanged. An existing plain key line for the same key is left alone (a connected computer stays a computer).
4. **Sandbox** (`sandbox/bin/mam-model`, node, no deps):
   - `mam-model up <conn>`: make sure the forward is running (a detached `ssh -N -L` with `ExitOnForwardFailure`,
     `ServerAliveInterval 20`, restarted when it dies); local port = `21000 + conn id`; exit 0 when `127.0.0.1:<port>` answers.
   - `mam-model probe <conn>`: runtime + models. Ollama: `/api/tags`, and each model's serving context from `/api/ps` after a
     one-token load (history: `limit.context` MUST equal the serving context or prompts are cut silently; fall back to 32768).
     OpenAI-compatible: `/v1/models`, context 32768.
   - `mam-model sync`: write the OpenCode config from the member's connections (below). Called by `connect_sync`.
   - `mam-model install`: put OpenCode into `~/.opencode` at the version in `MAM_OPENCODE_VERSION` (first connect only).
5. **OpenCode config** (generated, never hand-edited: `~/.config/opencode/opencode.json`): one provider per connection, id
   `m<conn id>`, `npm: @ai-sdk/openai-compatible`, `baseURL: http://127.0.0.1:<port>/v1`, the model map with
   `limit.context` / `limit.output 8192`; `tools.skill:false`, `websearch` and `webfetch` off (they leave the sandbox for
   hosted services); a product `AGENTS.md` with the tool-first rule (history, trap 6). Launch env
   `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1`.
6. **Registry**: `BOOT.claw_models.open` becomes per member: the file's entries plus one per discovered model,
   `{ id:'m<conn>/<model id>', label:'<model> · <connection name>', host:<sandbox host>, runtime:'open' }`. Wire value
   `open:m<conn>/<model id>` (the `MODEL_PIN` charset gains `/`).
7. **Launch** (`sandbox/bin/claw-attach` + `mam-ops claw_heal`): a model starting with `open:` = `mam-model up <conn>`, then
   `opencode [--continue] --model 'm<conn>/<id>'` in the `-oc` twin session the SPA already names. tmux targets are always
   `=name` (history, trap 12). The old `ollama:` branch is replaced by this one.
8. **SPA**: MODELS block in the member's ⚙ Settings after CLAUDE (`modelsAccountBlock`) (name, models, live state, refresh, remove), the Connect a model pages, the
   dropdown entries from 6. The existing FOSS-session rules stay: stop + start across harnesses, ⟳ buttons hidden, no usage bar.

## Built so far (2026-12-07, pieces 1-7; nothing run against a real machine yet)

Migration `020_connect_model.sql`; `server/lib/connect.js` (`parseTarget`, `listModels`, `addModel`, `removeModel`, `probeModel`), `routes/connect.js`,
`lib/spa.js clawModels(uid)`, `sandbox/bin/mam-model`, mam-ops (`connect_sync` models, `model_probe`, `claw_heal`, `MODEL_SH`), `claw-attach`, both installers.
Tests: `test/routes/connect.test.js` (model section), `test/sandbox/mam-model.test.js`, `test/sandbox/mam-ops.test.js`, `test/routes/claw.test.js`.
Route shapes as planned, plus these additions only: `GET connect/models` rows also carry `machine_id` and `checked_at`; `POST connect/model` and `.../refresh`
answer `{ok, model, probe_error?}` (a failed probe is a 200 with `probe_error`, the row stays); registry entries also carry `ctx`.
Deviations and decisions:
- **No `_mam` marker key.** OpenCode's config schema may reject unknown top-level keys, so ownership of `opencode.json` / `AGENTS.md` is a sha256 sidecar
  (`~/.config/opencode/.<file>.sha256`): ours is replaced only while byte-identical to what we wrote; otherwise ours goes to `opencode.mam.json` (stderr says so).
  Launches export `OPENCODE_CONFIG` pointing at that side file when it exists (unverified that OpenCode merges it that way).
- Model ids are held to `[A-Za-z0-9._:/-]{1,100}`; others are dropped at probe time. `sanitizeModel` (claw route) now allows 160 characters.
- Model connections have their own cap (8) and do not count against `limits.machines`; a model-only machine is not a computer anywhere (list, context.md, project settings).
- A model-only machine can only reach its own address (way 1 on it is 422). A second model address on the same machine = run the installer again (unix merges targets into one restricted line; the Windows installer only appends a missing key, so a second address there is NOT handled).
- **A dropped tunnel under a running session (measured 2026-12-09, a test machine through the relay, headless OpenCode turn):** the tunnel was cut
  mid-turn for 15 s; OpenCode printed nothing in the gap, went on by itself once the port answered again and finished with exit 0. Nothing
  reopened the forward before (it was only started at session launch), so `mam-model up` now leaves a keeper (`mam-model keep <conn>`, detached,
  recorded as `keeper` in the state file): it checks every 3 s, reopens a dead forward (backing off to 60 s while the machine is away) and ends
  when the forward is stopped. Not yet seen: a real app roll under an interactive session, and a gap longer than 15 s.
- `mam-model up` also does a plain HTTP GET `/` through the forward so a stopped model server is reported at once (a forward accepts TCP even with nothing behind it).
- `ollama:` pins are now refused by `claw_heal` ("invalid model"). Old direct-Ollama sessions do not exist in the product.
- Not verified without a real machine: the restricted key against a real sshd (`AllowTcpForwarding` set to no by an admin would break it), `mam-model install` (real `npm install opencode-ai` and its bin link), OpenCode accepting the generated config and tool calls on a model, Windows installer model mode (no PowerShell here), a real Ollama's `/api/ps` `context_length`.

## Not in this step

- Getting in WITHOUT a Claude login (the entry gate, `docs/design/model-agnostic.md` phase 1): next, once this is proven.
- The todo chat and scheduled prompts on an open model.
- Web search for open-model sessions (our search MCP in the OpenCode config).
- An API key for a model server; a server reached by a public URL instead of the tunnel.

## Test plan (an admin's account, a single-host install then a hosted one)

- Test machine A (a Linux GPU machine, Ollama, qwen3-coder:30b at 64k): a new-machine connection.
- Test machine B (a second GPU machine with 32 GB of video memory): Ollama to be installed first; then the same.
- Each: appears under MODELS, lists its models, a session starts on it from two different projects, survives an agent
  restart, and remove takes it out of every dropdown.
