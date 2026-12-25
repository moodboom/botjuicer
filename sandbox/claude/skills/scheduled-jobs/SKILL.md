---
name: scheduled-jobs
description: The ONE scheduler in this workspace, via the helper `mam-schedule`. Use whenever the member mentions a schedule, scheduled task, schedule a task, cron, cron job, timer, recurring or repeating work, "every day / week / month / weekday / hour / morning / night", "run it later" at a time, automating something to run by itself, or asks to see, change, pause or remove their scheduled tasks or read what a run printed. NEVER use crontab, at, a sleep loop, or Claude Code's own scheduling (the schedule and loop skills, CronCreate, cloud routines) here: they stop when the session or sandbox sleeps.
---

# scheduled-jobs - run a command or a Claude prompt on a schedule

**Job or calendar?** Something that RUNS by itself at a time (a command, a Claude prompt) is a job: `mam-schedule`, this skill. Something the member DOES on a day
(an appointment, a meeting, an event, a task with a day) goes on their calendar: `mam-calendar`, the `calendar` skill. "Schedule a task" for the machine to run = a job;
"put the dentist on Friday" = the calendar. The Calendar view shows both.

In this workspace NEVER use Claude Code's own scheduling features for the member's recurring work (the built-in `schedule` / `loop` skills, `CronCreate`,
cloud routines, `crontab`, `at`, sleep loops): they stop when the session or the sandbox sleeps. `mam-schedule` is the one scheduler here. The member sees
their jobs in the Calendar (the calendar button beside the search icon), under "Scheduled jobs".

The sandbox is stopped when nobody uses it, so a cron inside it would never fire. `mam-schedule` registers the job with the app: the app
keeps the schedule, wakes the sandbox when the job is due, runs the command here, and lets the sandbox sleep again.

1. Work from inside the project the job belongs to (`~/projects/<project>`). The command runs there, as `bash -lc`, with `MAM_JOB=<name>` set.
2. Add: `mam-schedule add <name> "<cron>" -- <command>`. The name is letters, digits, dot, dash, underscore (1 to 40). The cron is five fields
   `minute hour day-of-month month day-of-week` (`0 9 * * 1-5` = weekdays 09:00; `*/15 * * * *` = every 15 minutes; or `@hourly @daily @weekly @monthly`),
   read in the member's time zone (`--tz America/New_York` to override). Option: `--timeout <min>` (longest run).
   The command runs as `bash -lc`: a shell line with `&&`, pipes or `cd` goes in ONE quoted argument (`-- "cd site && make"`); several words keep their own quoting (`-- mam-lookup news "two words"`).
3. To have Claude do the work, add a PROMPT job: `mam-schedule add digest "0 7 * * *" --prompt "summarize yesterday's commits and write DIGEST.md"`
   (or `--prompt-file <path>` for a long or multi-line prompt, up to 4000 characters). Each run is `claude -p` in the project folder, under the member's own
   Claude login, with permissions pre-approved (nobody is there to answer a prompt), like a terminal session. The prompt is handed over as text, never as shell.
   **A prompt costs the member's Claude usage on every run. Prefer a COMMAND (or a script the command runs) whenever a script can do the job; use a prompt
   only when the work needs judgment, reading, or writing.** Do not schedule a prompt more often than it is worth.
   A prompt about a single task (not a project) is made from that task's chat: the member says "check this every Monday" there. You cannot make those from here.
4. A job that should report sends its own mail: end the command with `mam-mail` (it counts against the member's mail plan). Nothing is mailed automatically.
5. Look: `mam-schedule list` (this project; `--all` for every project, with the task prompts marked), `show <name>` (kind and prompt), `log <name> [-n N]` (the newest run's output). Change: `disable|enable <name>`,
   `rm <name>`, `run <name>` (once, now; it does not move the schedule).

Not supported: a ONE-OFF run ("at 9am tomorrow", "once, next Friday"). Say so. Offer a recurring job that fits (a cron for that hour, then `rm` it after it ran),
or `mam-schedule run <name>` for now.

Limits to know, and to tell the member when they matter:
- The plan caps how many jobs there are, how often one may run (a minimum gap) and how long a run may take; a refusal prints which and why. `mam-schedule --status` shows them.
- A run is cut off at its timeout. A job still running at its next due time is skipped, not doubled. If the app was down at the due time the run happens late (under 10 minutes) or not at all, never in a burst.
- Five errors or timeouts in a row disable the job (the reason shows in `list`); fix it, then `enable` it.
- Output is kept per run (the newest 20, 1 MB each) under `~/.mam/jobs/`. Secrets: a job can only read what is in the member's home; never put a secret in the command line (it is stored and listed).
- Exit 2 = the tool is not enabled for this member yet (the admin grants `tool_schedule`; a sandbox restart applies it).
