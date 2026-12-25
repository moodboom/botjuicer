# Bring your own AI: a model-agnostic plan

Status: PLAN, 2026-12-07. Nothing here is built. Decisions still open are in "Open decisions".

## Goal

Today a member cannot get in without a Claude subscription. The goal: a member gets in with ANY ONE of

- a Claude subscription or key (today's path, unchanged),
- a ChatGPT subscription or OpenAI key,
- a Gemini subscription or key,
- an open model the member runs themselves (Ollama, LM Studio, llama.cpp, vLLM, or any OpenAI-compatible endpoint).

A member may connect more than one and pick per session.

## The rule that carries over

The Claude access model generalizes to one rule for every provider:

1. The terminal runs the provider's OWN, UNMODIFIED program, signed in by the member through that program's own sign-in.
2. The credential stays in the member's sandbox. Our server never collects, stores or relays it.
3. We never pay for, resell or pool a member's usage.

Third-party programs (OpenCode and the like) are used ONLY where no subscription login is involved: open models and API keys. Reason: OpenAI's and Google's published terms put limits on subscription logins inside third-party tools (sources below).

## What the providers' published terms say (read 2026-12-07)

This is the author's reading of the vendors' published terms on the date of writing, not legal advice; read the terms yourself.

| Provider | Program in the terminal | Sign-in | What the cited page says |
|---|---|---|---|
| ChatGPT Plus / Pro / Business | Codex CLI (OpenAI's own) | `codex login --device-auth` (device code, made for remote machines, labelled beta; needs a switch in the member's ChatGPT security settings) | OpenAI documents sign-in on a remote machine; unattended automation "should use an API key" (https://developers.openai.com/codex/auth). |
| OpenAI API key | Codex CLI | key in the sandbox | Codex CLI signs in with an API key (https://developers.openai.com/codex/auth). |
| Gemini API key (AI Studio / Vertex) | Gemini CLI (Google's own) | key in the sandbox | Google's FAQ names this as the supported route (https://geminicli.com/docs/faq). |
| Google AI Pro / Ultra (consumer plan) | Antigravity CLI (`agy`) | Google sign-in, needs a browser | Google says wrapping `agy` in third-party apps "is not supported under consumer plans" (https://antigravity.google/terms). |
| Open model, member-run | OpenCode, or Claude Code / Codex pointed at the endpoint | none, or a bearer key | No provider account is involved (https://opencode.ai/docs/providers , https://docs.ollama.com/api/anthropic-compatibility). |

Consequences, as the author reads them:

- ChatGPT subscriptions have a documented sign-in path for a remote machine.
- Gemini is planned by API key only: for a Gemini SUBSCRIPTION the author found no route that Google's written terms support. This is the one place the goal as stated cannot be met without a decision (below).
- OpenCode can sign in with ChatGPT itself, but OpenAI's "Sign in with ChatGPT" terms require token storage to be "local and under the user's control, not in a remote or managed environment" (https://openai.com/policies/sign-in-with-chatgpt-terms/). So ChatGPT subscriptions go through Codex CLI, not OpenCode.

Sources read were mostly summaries; the primary pages must be read in full before each provider is built:
https://developers.openai.com/codex/auth ,
https://openai.com/policies/sign-in-with-chatgpt-terms/ ,
https://geminicli.com/docs/resources/tos-privacy/ ,
https://geminicli.com/docs/faq ,
https://antigravity.google/terms ,
https://opencode.ai/docs/providers ,
https://docs.ollama.com/api/anthropic-compatibility .

## Design: one seam, a provider adapter

Two words, kept apart everywhere:

- **Provider** = whose account or machine answers (claude, chatgpt, gemini, open).
- **Harness** = the program in the terminal (claude, codex, gemini, opencode).

One module per provider, `server/lib/providers/<id>.js` plus its sandbox half in `mam-ops`, with the same small interface. Everything Claude-specific today moves behind it; nothing else in the app names a provider.

| Adapter member | Claude today (where it lives now) | What the others supply |
|---|---|---|
| `status()` → connected? plan? | `claude_plan` op, `~/.claude/.credentials.json`, `mam-chatd loggedIn` | Codex: `~/.codex/auth.json`. Gemini: key present. Open: endpoint answers `/v1/models`. |
| `connect` (wizard step) | hidden `claude-login` terminal, `/login`, scraped URL, pasted code | Codex: device code + link shown. Gemini: key typed into the sandbox terminal. Open: endpoint URL (+ optional key), probed. |
| `disconnect` | `claudeLogout.js` | harness logout, or delete the key / endpoint. |
| `models()` | `claw-models.json` `claude` list | Codex and Gemini: a short fixed list. Open: discovered from the endpoint. |
| `launch(cwd, model, continue)` | `claw-attach` / `claw_heal` launch string | `codex`, `gemini`, `opencode` with their resume flags. |
| `turn(prompt)` headless | `claude -p --output-format stream-json` in `bp-claude-bridge` | `codex exec --json`, `opencode run`; `mam-chatd` maps each to our existing NDJSON events. |
| `usage()` (optional) | `claude_usage` | absent → no bar is drawn (never an empty or "n/a" bar). |
| `attention` (busy / needs you) | hooks in `managed-settings.json` → `claw-attention` | harness hooks where they exist; else a tmux pane-activity fallback. |
| `home()` (instructions, skills, MCP) | `sandbox/claude/` → `~/.claude/`, `claude mcp add` | same content written in each harness's own place (below). |
| `store` (the program itself) | `claudeStore.js` managed read-only store | same store, one directory per harness, fetched on first use so the image does not grow for members who never use it. |

### The entry gate

`ready.js` `claudeMissing` becomes `providerMissing`: a member is ready when AT LEAST ONE provider reports connected. The setup allowlist, the 422 "reconnect" page and every `notReady` caller stay as they are, keyed on the provider instead of on Claude.

- `MAM_PROVIDERS` (per deploy) lists which providers are offered. Default `claude`, so nothing changes until it is set.
- `MAM_CLAUDE_PLANS` keeps its meaning for the Claude adapter only.

### The wizard

"Sign in with Claude" becomes "Connect your AI": one row per offered provider, the member picks one, and only that provider's connect step is shown (one action at a time). More providers are added later from ⚙.

### Terminals

- The model dropdown already takes entries from a registry and already does stop + start across harnesses. The registry becomes per member: the union of `models()` of their connected providers.
- Session names keep the `claude-<path>-<sha8>` form (renaming is churn for no gain); the existing `-oc` twin generalizes to one suffix per harness, so a project can hold a Claude session and a Codex session side by side.
- The server's `harness` field already exists; it gains the new values.

### One home for every harness

- Instructions: ONE source text, written as `~/.claude/CLAUDE.md` for Claude Code and as `AGENTS.md` for Codex, OpenCode and Antigravity, which all read it. `.mam/context.md` is already plain markdown.
- Skills: the skills the product ships to a sandbox (checkpoint, pickup, newtask, research ...) are markdown plus scripts. Where a harness has its own skills folder they are copied there; where it has none, `AGENTS.md` lists them with their paths. To verify per harness before building.
- MCP (browser, search): each harness has its own registration command; the adapter runs it.
- ⟳ / ⟳+ : today they type Claude Code slash commands. They become adapter calls: "run the checkpoint procedure" as a plain prompt, and "new session" for `/clear`. Hidden for a harness until its adapter supplies them.

### Todo chat

The chat's store, tools (`server/chat/mcp.js`), caps and app-side compaction are already neutral. Only the runner is Claude. Each adapter supplies `turn()`; the chat model list comes from the member's providers instead of the hard-coded four. Until a provider has a runner, the chat is not shown to a member who has only that provider.

Cost metering exists only where the harness reports cost; elsewhere the monthly cap counts turns.

### Scheduled prompt jobs

`mam-schedule --prompt` runs the member's default provider's `turn()`. For a ChatGPT SUBSCRIPTION this is unattended use, which OpenAI says belongs on an API key: off for ChatGPT-plan logins until decided. Command jobs are unaffected.

### Reaching a member's own open model

Three ways, simplest first:

1. **A URL the member gives** (their own tunnel or reverse proxy, with a key). Works today from the sandbox with no new plumbing.
2. **Their connected computer.** "Connect your computer" already gives the sandbox an ssh path to the member's machine through our relay, ciphertext only. A port forward over that same path puts the model at `localhost` in the sandbox. Small addition to `mam-connect`; no new server protocol; the model never becomes reachable from the internet.
3. **Operator-local** (a model machine on the operator's own LAN, single-host install): a LAN URL in the deploy's own registry file, not in the product image.

Which harness for open models is a measured choice, not a guess: Claude Code works against Ollama's Anthropic-compatible API, which would keep every skill, hook and checkpoint button working unchanged; OpenCode is lighter on small models. Phase 0 runs both on a LAN test machine and picks one.

## Phases

| # | Step | Why in this order |
|---|---|---|
| 0 | A LAN test machine: Ollama + one model; compare OpenCode against Claude Code-on-Ollama; operator-only on a single-host install | Proves a second harness end to end on our own hardware and settles the open-model harness. |
| 1 | The adapter seam with Claude as the only adapter; `providerMissing`; no visible change | Pure refactor, covered by the existing gate. Everything after is additive. |
| 2 | Open models for members (URL, then the connected-computer forward); wizard "Connect your AI" | No provider terms involved; reuses phase 0. |
| 3 | ChatGPT through Codex CLI (device-code connect, launch, attention, home) | The largest new audience with a documented route. |
| 4 | Gemini by API key through Gemini CLI | The route Google's FAQ names; small audience until the plan question is settled. |
| 5 | Chat runner and scheduled prompts per provider; usage where a provider exposes it | Terminals first; the chat follows per provider. |
| 6 | Positioning: site and wizard say "bring your own AI"; CLAUDE.md hard rule restated per provider | After at least phases 2 and 3 are live. |

Each phase ships on a single-host install first, then on a hosted install, behind `MAM_PROVIDERS`.

## Open decisions

1. **Gemini subscriptions.** Recommended: offer Gemini by API key only, and say so plainly, until Google supports consumer plans in hosted tools. Alternative: run `agy` in the sandbox anyway and accept that Google calls it unsupported (the member's account carries the risk).
2. **API keys as an entry path** (Anthropic, OpenAI, Google keys, pay per use). Recommended: yes. Each vendor documents API keys for its own program, and it is the only Gemini route its FAQ names.
3. **Unattended ChatGPT-plan use** (scheduled prompts, and a chat that answers while the member is away). Recommended: off for plan logins, on for API keys, until OpenAI's page on it is read in full.
4. **The same plan whatever the provider.** Recommended: yes; the hosting side does not depend on the provider.
5. **Go-ahead for phase 0**: installing Ollama on the test machine as a system service.

## Not in this plan

- Hosting models ourselves for members, or selling usage. The rule above forbids it.
- A harness of our own. Every terminal stays someone else's unmodified program.
