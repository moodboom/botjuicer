# sandbox/claude: the global Claude context of a member's sandbox

This directory becomes `~/.claude/` inside every member's claw sandbox. It is the
product's own global Claude context: the rules, skills and hooks that every workspace starts with. It is maintained
here, in this repository, and shares nothing with the machine or the account of whoever runs the service.

`../bin/claw-attach` and `../tmux/claw.tmux.conf` belong to the same set (the table below).

| Path | Role in the sandbox |
|---|---|
| `CLAUDE.md` | global rules: the steps of a project (tasks in the app, read with `mam-task`), files stay in the project, timeouts, tool-fixing, a short cost rule, the managed tools |
| `skills/checkpoint/` | `/checkpoint` (the resume note is stored with `mam-task resume set`) + `claw-stop-after-turn.sh`, the Claude Code `Stop` hook behind the journal's 🛑 (kills the tmux session after the `/checkpoint stop` turn; leaves `~/.cache/claw-stop/<session>.stopped` for claw-attach) |
| `settings.json` | hooks ONLY (`hooks.Stop` → the script above); no model or TUI preference |
| `skills/pickup/` | `/pickup` → `mam-task resume take` |
| `skills/newtask/` (also called `/newstep`; `skills/newstep/` is a thin pointer skill) | a step is added, finished and claimed (second seat, docs/design/second-seat.md) with `mam-task`; the old steps-file scripts (`todo-add.py`, `todo-done.py`, `todo-claim.py`, `resume.py`, `todo-migrate.py`) were removed on 2026-12-23 |
| `skills/scheduled-jobs/` | `mam-schedule` instead of `crontab` (the app keeps the schedule and wakes the sandbox; registry tool `schedule`) |
| `skills/amazon/` | `mam-amazon`: a shopping list becomes one link that fills the member's Amazon cart (registry tool `amazon`) |
| `skills/keep-upload/` | puts an attached file (`~/.claw-uploads/`, a temporary bucket pruned after ~7 days) into the current project: copy, commit only that file, push |
| `../tools/frontend/` | pack for EVERY member (`# ALWAYS: 1`): the member's own Claude Code installs Anthropic's `frontend-design` plugin from the official marketplace (nothing vendored) |
| `skills/responsive-fit/` | the layout rule for any web page a session builds: draw the widest layout that FITS, measured, never a guessed pixel breakpoint |
| `../bin/claw-attach` | ttyd's create-and-attach entry point (per connection); honors the `.stopped` marker by age (10 min, never consumed) and holds the pane instead of resurrecting a just-stopped session; a 5th ttyd arg `start` (▶) clears it |
| `../bin/mam-sync` | `mam-sync` (bare, journal-safe): commit the already-staged files only (no file is special), pull --rebase --autostash, push — what the checkpoint skill ends with; `mam-sync "<message>"`: full sync of every tracked change |
| `../tmux/claw.tmux.conf` | the `tmux -L claw` conf (truecolor, OSC 8 links, OSC 52 clipboard, no status bar) |

Install layout in the sandbox image: this directory → `~/.claude/`; `../bin/*` → `~/.local/bin/` (on PATH; the native
Claude Code installer also lands there); `../tmux/claw.tmux.conf` → `~/.config/claw/claw.tmux.conf` (claw-attach also
honors `CLAW_TMUX_CONF`). Git identity (`user.name` / `user.email`) is set at provisioning from the member's profile —
every sandbox tool commits with it, none carries a hardcoded identity.

Not shipped on purpose: any personal `settings.json` preference (model, TUI, remote control: a member's settings are
theirs) and any skill for a private service of the operator.

## Rules for this directory
- **`mam-sync` is the one sync command** in the checkpoint `SKILL.md` (bare = journal-safe: staged files only; with a message = all tracked changes).
- **No credential for the app.** A sandbox holds none by design, so no script here creates a personal todo in the app;
  members do that in the app. (If it is ever wanted it is a `bp/v1` call with a sandbox-scoped token.)
- **No hardcoded git identity.** No script passes `-c user.name=… -c user.email=…`; commits use the sandbox's git
  config (GIT_AUTHOR_* env still overrides, as git itself allows).
- **`claw-attach` is local-only.** No host table, no ssh hop, no token injection into the environment, no nvm
  sourcing. One target: this sandbox (`<host>` must be `local` or the container's hostname; anything else holds the
  pane). The `.stopped` marker path matches the hook's; a missing session with no cwd holds the pane instead of exiting
  into a ttyd respawn loop. `CLAW_NO_UPDATE=1` skips the `claude update` on create.
- **checkpoint `SKILL.md`**: the skill ships in every sandbox; a session is started with ▶ start.
- **newtask `SKILL.md`**: names the bridge ops; no journal-todo section.
- **`CLAUDE.md`**: the rules EVERY member of an install gets as `~/.claude/CLAUDE.md`, written again at every workspace start
  (`mam-refresh-home`). Keep it to what any member's sessions need: where files go, timeouts, fix the tool, a short cost rule,
  the product's own helpers. No model names, no prices, no figures of another company's plans (they go stale), nothing of one
  person's way of working. An operator edits it for their install; a member's own rules go in `~/.claude/member.md`, which the
  file imports and the product never writes.
