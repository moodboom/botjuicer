---
name: newstep
description: Add or complete a step of the current project (a child task of the project, in the app) with the `mam-task` command. The same skill as /newtask (the old name still works): use for /newstep and whenever the user asks to capture deferred work as a step in the project, or to mark such a step done.
---

# newstep: the same skill as `newtask`

`/newstep` and `/newtask` are two names for ONE skill. Read `~/.claude/skills/newtask/SKILL.md` for the full rules, then:

    mam-task add "one-line step summary" [--notes "detail"]
    mam-task list
    mam-task done <number>
    mam-task claim <number>      # second seat only

The steps are tasks in the app, not lines of a file: never add a step to a `ToDo.md`.
