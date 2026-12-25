---
name: checkpoint
description: Checkpoint the session and sync the repo — persist every non-obvious learning into the project's .claude/skills/* files, keep CLAUDE.md minimal, git add, then `mam-sync`. Use when the user types /checkpoint or says "checkpoint", "checkpoint and sync", or "checkpoint this session". Pass "clear" (/checkpoint clear) when the session will be cleared right after, or "stop" (/checkpoint stop) when the journal's 🛑 button ends the session right after — save extra thoroughly either way.
---

# checkpoint — save learnings + sync (typed form of the journal's ⟳ / ⟳+ buttons)

The journal's ⟳ / ⟳+ header buttons inject `/checkpoint clear` and queue `/clear`
(⟳ parks: its resume item waits for the primary session; ⟳+ also queues `/pickup`,
which drains every parked item). This file is the single place the checkpoint
instruction lives, so both buttons follow it. It ships in every member sandbox as
`~/.claude/skills/checkpoint/` (from the repo's `sandbox/claude/`).

Checkpoint this session. Review everything we did and persist every non-obvious
learning, decision, fix, and gotcha so nothing is lost. Put the detail into the
right `.claude/skills/*` files: review ALL of them, expand/refine each where this
session adds something, keep a clean separation of concerns (move misplaced
content to the skill it belongs in; split or merge skills if that is clearer),
and update in place without duplicating. Keep CLAUDE.md MINIMAL — it should
mostly point at the skills, with durable detail living in the skills, not in
CLAUDE.md. Then `git add` everything you changed and run a bare `mam-sync` to sync this
repo (commits what you staged, nothing else; pull
--rebase --autostash, push; it is on the sandbox PATH). Files you did not stage stay
in the working tree and are listed — `mam-sync "<message>"` is the full-repo sync.

Two rules for what gets written, so the skills stay rules rather than logs:

- **Write the rule, not the incident.** A learning goes in as the current rule
  with its reason; dates, incident references and "we used to…" narrative stay
  out. A date belongs in the text only when the date is itself the fact (a token
  expiry, a deadline).
- **Checkpointing is replace-and-prune, not append.** Supersede the old wording
  in place, and while you are in the file delete any claim the code now
  contradicts (a renamed flag, a path that moved, a number that changed).

## Conclusions outrank artifacts — and stale queued steps must be reconciled

Two related failure modes cause real re-dos:

- **A decision that changes the disposition of ALREADY-QUEUED work must EDIT
  or STRIKE that entry at checkpoint time**: open steps (`mam-task change`,
  `mam-task wontdo`), the resume note, and "open hazard/follow-up" notes in
  memory files. Appending new learnings is not enough: a resume note and an
  open step mechanically re-assert whatever is still formally open, so a stale
  step written before the discussion gets re-executed by the next session with
  the ruling stripped away. Before the final sync, sweep the session's
  discussion against every open step it touched and reconcile them.
- **Negative conclusions are the most-lost category** — "owner decided NOT to
  do X", "approach Y was rejected because Z". They produce no code, no fix,
  no next action, so a review of "what we did" skips them. Capture each one
  explicitly (a feedback memory or skill note, with the why), at the same
  priority as the fixes themselves. A checkpoint that saves what was built
  but not what was ruled out sets the next session up to rebuild the ruled-out
  thing.

## Always leave a resume note on the project

The steps of a project are tasks in the app (the child tasks of the project's own task), read and written with the
`mam-task` command from inside the project. There is no steps file: a `ToDo.md` that is still in the repo is an old copy
that nothing reads. Never edit it for this.

After the skills are saved and BEFORE the final `mam-sync` (both the plain and the `clear` flow), leave a SHORT resume
note so work continues seamlessly after a `/clear` or in a fresh session:

```
mam-task resume set - <<'NOTE'
<one-line status: where things stand right now>. NEXT: <the single next action>.
NOTE
```

Run it from inside the project (any folder of it). The note belongs to this project and this seat and replaces this
seat's earlier note. The app stores it at once: no commit, no push. It is not a step and is not in `mam-task list` (the
list only says that a note is waiting). Keep it to a few sentences: a status summary plus the single next action. This
is what makes `/clear` cheap: the fresh session re-reads almost nothing and picks up exactly here.

When the status points at follow-up work ("pick the next open step"), `mam-task list` is the list of open steps: every
line it prints is open work, in order. Finished and dropped steps show only with `--all`.

The companion **`pickup` skill** is the consumer: in the fresh session, `/pickup` runs `mam-task resume take` (it prints
the note and clears it) and then acts on it. The journal's ⟳+ button queues `/clear` + `/pickup` automatically; after
a manual `/clear`, type `/pickup`.

## If the argument is `clear` (the ⟳+ flow)

This session will be CLEARED immediately after the sync, so make absolutely sure
every bit of useful context is written into the skills/CLAUDE.md first — nothing
may depend on in-memory context after this.

Do NOT try to clear the session yourself — you cannot. The user queues `/clear`
as their next input (Claude Code holds it until this checkpoint turn finishes);
if they haven't, remind them to type `/clear` (then `/pickup` to auto-resume from
the note this checkpoint just left) when you're done. The ⟳+ button queues both.

## If the argument is `stop` (the journal's 🛑 "Checkpoint & stop")

Same thoroughness as `clear`: the session ENDS when this turn finishes. The
bridge has armed a flag file, and the `Stop` hook that ships with this skill
(`claw-stop-after-turn.sh`, registered in `~/.claude/settings.json`) kills the
tmux session as soon as the turn completes. Leave the resume item as usual — it
is parked, and the next ▶ start + `/pickup` continues from it. Do not remind
the user about `/clear` or `/pickup`, and do not end on a question: the end of
this turn is the exit.

## Two seats

If `.mam/context.md` has a "Two seats" section: the resume note is kept per seat (`mam-task` takes the seat from the folder it runs in), so the other seat's note stays. Commit what you staged, `git pull --rebase`, resolve any conflict keeping both sides' intent, then push (a bare `mam-sync` does the pull and push) as usual. Never force-push. **Seat 2 is the exception when its context says it keeps its work local:** commit only. `mam-sync` skips the pull and the push there, and you do not run them by hand; the member asks for the merge. The resume note is still saved: it lives in the app, not in the clone.
