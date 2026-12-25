---
name: newtask
description: Add or complete a step of the current project (a child task of the project, in the app) with the `mam-task` command: the ONLY way for a session to capture future work as a step or mark it done. Use for /newstep (the same skill is still called /newtask) and whenever the user asks to capture deferred work as a step, or to mark such a step done or archived.
---

# newtask (/newstep): capture and complete future work as steps of the project

The steps of a project are tasks in the app: the child tasks of the project's own task. A session reads and writes
them with the `mam-task` command, from any folder inside the project. This skill is called `/newstep` and still
`/newtask`: both names mean the same.

There is no steps file. A `ToDo.md` that is still in the repo is an old copy that nothing reads: never add a step to it
and never read steps from it.

## Add a step

    mam-task add "one-line step summary"
    mam-task add "one-line step summary" --notes "the detail a later session needs"
    mam-task add "one-line step summary" --notes - <<'NOTES'
    longer detail,
    several lines
    NOTES

It prints the new step with its number (`added #123 [ ] ...`). The member sees it in the app at once; there is no
commit and no push. Options: `--under <number>` makes it a part of another step, `--top` puts it first instead of
last, `--prompt` marks it as a prompt the member can send to a session with one click.

## See the steps

    mam-task list            the open steps, in order, as a tree
    mam-task list --all      finished and dropped ones too
    mam-task show <number>   one step with its notes and its parts

## Finish, drop or change a step

    mam-task done <number>                         the work is finished: it leaves the open list
    mam-task wontdo <number>                       decided not to do it: kept, out of the open list
    mam-task reopen <number>                       open again
    mam-task change <number> --title "..." --notes "..." --under <number|0>

When the work of a step is actually finished (landed, verified), say where it landed before you close it, so the step
keeps its trace: `mam-task change <number> --notes -` with the old notes plus a line such as
`done 2026-07-31: landed in commit abc123, verified on staging`, then `mam-task done <number>`.

## Rules

- One step per distinct piece of future work. The title is a self-contained summary (it doubles as the prompt a
  member can send); the detail goes in the notes.
- Before adding, look at `mam-task list`: do not add a step that is already there.
- Don't use this for work you're doing NOW, only for deferred work worth a future session. The checkpoint's resume
  note is separate (`mam-task resume set`, the `checkpoint` skill).
- Only finish a step whose work is truly DONE, never to tidy the list (the member prunes their own steps in the app).
- A step number is the task's number in the app: it never changes and is never reused.
- Exit codes: 0 done, 1 the app refused (the reason is printed), 2 not available here or this folder is not a project,
  3 nothing there or held by the other seat.
- A task that is not part of a project (a plain task, a day on the calendar) is not a step: `mam-calendar` reads and
  writes those.

## Two seats

If `.mam/context.md` has a "Two seats" section: before you start a step, claim it with `mam-task claim <number>` (exit 3 and `CLAIMED_BY=seat <n>` means the other seat holds it: pick another step). `mam-task unclaim <number>` gives it back; finishing a step releases it. `mam-task list` shows a claim as `⚑ seat <n>`. Skip the steps that carry the other seat's flag.
