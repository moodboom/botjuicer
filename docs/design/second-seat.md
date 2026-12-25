# Second seat: two Claude Code sessions on one project

> Status: parts of this document are superseded: the steps are no longer lines of a ToDo.md but child tasks in the app, so claims and the resume note are `mam-task claim` / `mam-task resume set|take` (no `todo-claim.py`, `resume.py` or ToDo editor), the `projects` table is gone (migration 031; the flag is `task_dir.seat2`), and a renamed or moved project now takes both clones along (see `sandbox/bin/mam-task`, `server/lib/folderMove.js` and the node-app and journal-app skills).

## The goal
Two top-level Claude Code sessions ("seats") work on the SAME project in parallel and coordinate through the repo. Any project. Status: BUILT
2026-11-27 (this file is the plan and the as-built note; the as-built rules also live in the node-app, journal-app and journal-claw skills).

## The decided design
Seat 2 is a SECOND FULL CLONE of the project's repo at its own path in the SAME sandbox. The flag was `projects.seat2` (0|1, migration 014); since the `projects` table was removed (migration 031) it is `task_dir.seat2` (migration 027).

| What | Path (inside the member's sandbox) |
|---|---|
| Seat 1 = the project itself | `~/projects/<fullPath>` |
| Seat 2 | `~/.local/share/mam/seats/2/<fullPath>` (outside the projects root, so discovery never lists it as a project) |
| Hub (only for a project with NO remote) | `~/.local/share/mam/hubs/<fullPath>.git` (bare) |

The paths are derived in ONE helper per side: `seatDir()` / `hubDir()` in `server/lib/sandbox.js`, `seat_dir()` / `hub_dir()` in `sandbox/bin/mam-ops`.

### Rejected options, and why
- **A second container**: the sessions must see each other's results through git only, and cost a second sandbox for no gain.
- **A git worktree**: two worktrees cannot both be on `main`, and the task-file tooling tests `[ -d .git ]` (a worktree has a `.git` file).
- **A second tmux session in the same directory**: the tmux session name derives from the absolute path, Claude Code keeps its conversation per
  directory (`claude --continue`), and a shared working tree and index make two agents trip over each other.

### Creating and removing it
- `PUT projects/settings {project, seat2: true|false}` (session user, CSRF). On: seat 1's clone is made first if missing (the todo-read clone-on-first-use),
  then mam-ops `seat_create` clones origin into the seat path; a new clone that holds a `package-lock.json` gets `npm ci` started in the background (`seat_deps`, log in the clone's `.mam/tmp/npm-ci.log`); a project with no origin gets a bare hub (`git clone --bare` of seat 1) which becomes
  seat 1's `origin` (upstream set) and seat 2's. The registry remote stays empty then. Seat 1's local `user.name` / `user.email` are copied. The generated
  context is delivered to BOTH clones (`deliverContext`).
- A later real remote in project settings goes through the existing `repo_link` and then `seat_origin`, so both seats always share ONE origin. The hub is
  kept (it holds history).
- Off: mam-ops `seat_remove` REFUSES (HTTP 409 `bp_seat_busy`, with the count of uncommitted files and unpushed commits) while seat 2 has uncommitted
  changes or commits no remote-tracking ref holds; otherwise it kills the seat's tmux session, deletes the clone and the flag goes, seat 1's context is
  redelivered (and `.mam/seat` removed). `DELETE projects/registry` of a project with a seat applies the same rule first.
- Rename / transfer: at the time of writing the project's path was the registry key and nothing renamed a clone on disk (`projects/:id/edit|transfer` act on GitHub only).
  Since 2026-12-21 a task moved or renamed in the tree takes its folder along, the second seat's clone included (`server/lib/folderMove.js`, mam-ops `project_relocate`).

### Sessions
Every claw route that addresses a project takes an optional `seat` (1 default, 2): `claw/start`, `claw/sync`. The server computes the cwd (`sessionFor(project, seat)`;
seat 2 on a project without one is 409 `bp_seat_off`); a client never sends a path. The session NAME rule is untouched (a function of the absolute cwd), so
seat 2 gets its own name. A live session whose cwd is under the seats root maps back to its project (`projectFromCwd`) with `seat: 2` (`seatFromCwd`) in
`claw/sessions` and `GET minds`; its label is `<project> · 2` (`labelFor(uid, project, 2)`). A seat-2 session counts against the tier's `maxSessions` like any other.
Sessions, kill, stop, buffer, health, heal and model address a session by its name and cwd, so they need no seat.

### What the sessions know (context, not constraints)
With a seat 2, each clone's generated `.mam/context.md` gains a "Two seats" section (`contextMarkdown(uid, fullPath, seat)` in `server/lib/registry.js`) and
`.mam/seat` holds `1` or `2`. Without one the file is exactly as before. `sandbox/claude/CLAUDE.md` has a four-line "Second seat" section.

### Claiming work: `sandbox/claude/skills/newtask/todo-claim.py`
A claim is ONE continuation line directly under the item's first line, indented like the item's other continuation lines:

    - [ ] the task
      ⚑ seat 2 2026-11-27 14:05

`todo-claim.py "<match>"`: no `.mam/seat` prints `SINGLE_SEAT=1` (exit 0, nothing changed). Otherwise pull, then `CLAIMED_BY=seat <n>` (exit 3) when the other seat holds
the item, `ALREADY_YOURS=1`, or add the line, commit `ToDo: seat <n> claims <first words>` and push; `CLAIMED=<item line>` + `SYNCED=1|0`. A rejected push (the other seat was first)
drops the own claim commit, pulls and checks again, up to 3 attempts. `--release "<match>"` removes this seat's line (`RELEASED=` / `NOT_CLAIMED=1`). `todo-done.py` (and
the bridge's `todo_donetask`) strip the claim line when the item is completed.

### Checkpoint and pickup
With `.mam/seat`, `resume.py` writes `- [>] resume — [seat <n>] <text>` (legacy `> resume — [seat <n>] ...`), an insert replaces only this seat's earlier item, and `--take`
consumes only this seat's items; an UNTAGGED item belongs to seat 1. Without `.mam/seat` the behaviour is byte-for-byte the old one.

### SPA
Project settings has a SECOND SEAT row with one button (`Add a second seat` / `Remove the second seat`, confirm on remove, the server's refusal shown as a toast). A project with a
seat 2 gets a seat selector (`seat 1` / `seat 2`; it replaced the `sandbox` host dropdown and the former `1 | 2` switch) in the pane head, hidden on a one-seat plan (`BOOT.seats === 1`) unless a seat 2 already exists, with every member-facing session message worded through `seatLabel(s)` (remembered per project in localStorage `bp_seat:<path>`); the terminal, start, stop, checkpoint buttons, model picker, key bar and
link rows act on the embedded session. The ToDo editor, Files and schedule stay on seat 1. A seat-2 session is its own SESSIONS card, `<project> · 2`, and opens the pane on seat 2.

## What is deliberately NOT a product constraint (a hard rule)
No designated ports, no locks, no "only one may run X at a time", no per-seat quotas beyond the tier's session cap. Anything the two seats could fight over (ports, a shared
build directory, deploys) is for the PROJECT's own CLAUDE.md to rule on; the context section only says so.

## Known limits
- `mam-schedule` run from inside seat 2 says to run from a project under `~/projects` (jobs belong to the project and stay on seat 1).
- The journal's own done-toggle (`ptToggleDone`) does not strip a claim line; the sessions' tools do.
- Seat 2 is cloned from origin: seat 1's uncommitted work is not in it until it is committed and pushed.

## Plan limit
Seats per project come from the member's tier field `seats` (`server/lib/tiers.js`; `MAM_TIERS` can override): low 1, med 1, high 2, unlimited 0 = no limit. The product builds two seats today, so "no limit" means 2 until more are built. Enforced in `seatOn` (routes/projects.js: adding a seat is 403 `bp_seat_plan`) and in `seatOf` (routes/claw.js: starting seat 2). A member whose plan dropped below two keeps the seat so it can be removed, but cannot start it. `BOOT.seats` hides the SECOND SEAT settings row on a one-seat plan unless the project already has a second seat.

## Seat 2 keeps its work local (2026-12-08; replaces the merge tasks of 2026-12-07)
- No automatic branch per seat. Seat 2 is a clone of seat 1 on the same branch (mostly research that does not change the code) and holds ALL
  its work as local commits: nothing is pushed, pulled, merged or rebased by itself, and the task file is not synced to it either.
- `mam-sync` in a clone whose `.mam/seat` is 2 commits (both forms) and stops, exit 0. So a checkpoint and the task-file scripts commit
  there and nothing more. The generated context has one text per seat (`twoSeats`, server/lib/registry.js): seat 2 is told never to push,
  pull or rebase by itself and how to merge when the member asks; seat 1 keeps the shared-branch rules. The claim line is gone from both.
- The page, pane on seat 2: NO Context meter and NO Compact control (the hotkey answers with a toast). In their place nothing while the
  clone has no work of its own, a `Merge needed` label (hover: what is there) while it has uncommitted changes or commits its remote lacks
  (`GET projects/seat-status?seat=2`, op `seat_status`, no fetch, asked at most every 15 s from the context painter). The member resolves it.
- Seat 1's Compact menu still lists both seats with their context and has the repo line (`seat-status?seat=1&fetch=1`).
- Two information boxes with one text (`SEAT2_INFO`): `Add a second seat` asks first (Add / Cancel); the first time seat 2 is chosen in the
  seat selector for a project in a browser it is shown again with Okay (`seat2Intro`, localStorage `bp_seat2_seen:<path>`; `bpAsk` `noCancel`).
- A `Stop` button stands beside the label on seat 2 (`bp-cx-stop` -> `bpStopSession(true)`, the usual confirm): Stop now lived in the hidden menu.
- KNOWN GAPS: no context figure for seat 2 while it is in view; a captured link (links/*.url, staged) counts as a change, so research alone can raise the label;
  the label does not say when seat 2 is BEHIND the shared branch.
