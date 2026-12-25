---
name: pickup
description: Resume work from the resume note that /checkpoint left on the project: take the note (`mam-task resume take`) and execute its text as the task. Use when the user types /pickup, says "pick up where we left off" / "resume from the todo", or in a fresh session right after /clear. Companion to the `checkpoint` skill (the journal's ⟳+ flow injects this automatically after /clear).
---

# pickup: take the checkpoint's resume note and run it

The `checkpoint` skill ends by leaving a resume note on the project (status + the single next action), stored by the
app with `mam-task resume set`. This skill is the other half: in a fresh session, take that note and do it.

1. From inside the project (claw sessions start there), run:

   ```
   mam-task resume take
   ```

   Stdout is the resume prompt. The note is cleared by the same call, so it cannot be picked up twice. There is no
   file to edit and nothing to commit.

2. **Exit 3 = no resume note.** Say so briefly ("no resume note on this project"), then, so this is never a silent
   dead end, run `mam-task list` and name the first open step it prints as the likely starting point. Do NOT start it
   unasked; the user says go. If the list has no open step either, say the project has no open work.
   Exit 2 = `mam-task` is not available here or this folder is not a project: say what it printed.

3. Treat the printed text as the user's prompt. It reads `<status summary>. NEXT: <the single next action>.` Orient
   from the status (the checkpoint wrote all durable context into the project's `.claude/skills/*` / CLAUDE.md, so
   read the relevant skill first per the project's rules), then DO the next action.

4. **If the NEXT action says "pick the next open step" (or you otherwise look for work yourself):** `mam-task list`
   prints the open steps of this project in order; every line is open work. `mam-task show <number>` prints one step
   with its notes. Finished and dropped steps are not open work; they show only with `mam-task list --all`. A
   `ToDo.md` that is still in the repo is an old copy: do not read steps from it.

Do not run `/checkpoint` yourself afterward. The user (or the journal's ⟳/⟳+ buttons) checkpoints when this round of
work is done, leaving the next resume note.

## Two seats

If `.mam/context.md` has a "Two seats" section: `mam-task resume take` takes only the note of your seat (it knows the seat from the folder). Before you start the step a NEXT action points at, claim it: `mam-task claim <number>` (exit 3 and `CLAIMED_BY=seat <n>` means the other seat holds it: pick another). When asked to "pick the next open step", skip steps that `mam-task list` marks with the other seat's flag (`⚑ seat <n>`).
