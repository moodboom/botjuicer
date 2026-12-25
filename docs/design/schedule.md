# Scheduled jobs: a job schedule for any project or todo

## The need
A project needed a cron schedule. Every member's project or todo must be able to configure and maintain a job
schedule, in every sandbox, on both deploys, with limits by subscription plan.

## Why not cron in the sandbox
A sandbox is hibernated when idle (the container is removed, the home stays) and recreated on wake: a cron daemon inside it does not
run while it sleeps and its crontab is not part of the home. So the SCHEDULE lives in the control plane and the JOB runs in the sandbox:
the app keeps the entries, wakes the sandbox when one is due, starts the command there, and lets the sandbox sleep again.

## Model
- Table `jobs` (migration 011): `id`, `uid`, `project` (registered project fullPath, required: the job's cwd is
  `/home/mam/projects/<project>`), `todo` (optional post id, a label that ties the job to a todo), `name` (unique per uid + project,
  `[A-Za-z0-9][A-Za-z0-9._-]{0,39}`), `cron` (5 fields), `tz` (IANA zone; default the member's user_kv `tz`, else UTC), `command`
  (one shell line, <= 2000 chars, run by `bash -lc` in the project directory), `enabled`, `timeout_min`, `next_at` (unix s, computed),
  `last_at`, `last_status` (`ok` | `fail` | `timeout` | `skipped` | `error`), `last_exit`, `last_ms`, `created_at`, `updated_at`.
- A job is a COMMAND. A Claude job is just a command (`claude -p "..."`): it runs unmodified Claude Code under the member's own login in
  their own sandbox, like a terminal; our server passes no credential.
- Cron dialect (own code, `server/lib/cron.js`, no dependency): 5 fields `min hour dom mon dow`; `*`, lists, ranges, steps, month and
  weekday names, `@hourly @daily @weekly @monthly`; day-of-month and day-of-week are OR-ed when both are restricted (classic cron).
  `next(expr, tz, afterMs)` walks wall-clock minutes in the zone (Intl.DateTimeFormat) so 09:00 stays 09:00 across DST; a time skipped
  by spring-forward does not fire, a repeated one fires once.

## Running a job
- Scheduler in the app (`server/lib/schedule.js`, started from `index.js` like the sweeper; unref'd timer every 30 s; no-op while the
  runtime is unconfigured). Each tick: jobs with `enabled` and `next_at <= now`, oldest first, at most `MAM_JOBS_CONCURRENT` (default 2)
  starts per tick across the site.
- Start = `ensure(uid)` (wakes a hibernated sandbox) -> mam-ops `job_start {id, name, project, command, timeout_min}` through the exec
  channel. `job_start` returns at once: it launches the command detached (`setsid`, `timeout <min>m bash -lc`, cwd = the project,
  env `MAM_JOB=<name>`), output to `~/.mam/jobs/<id>/<UTC stamp>.log` (the newest 20 logs are kept, each capped at 1 MiB), and writes
  `~/.mam/jobs/<id>/state.json` `{pid, started, ended?, exit?}` when it starts and when it ends.
- The same tick polls running jobs with mam-ops `job_state {ids}` and records `last_status` / `last_exit` / `last_ms`. Exit 124 = `timeout`.
- Overlap: a job whose previous run has not ended is not started again (`skipped`).
- Missed fires (the app was down or rolling): ONE catch-up run when the missed time is less than 10 minutes old, else the fire is
  dropped; `next_at` always moves to the next future time. Never a backlog.
- `next_at` is advanced BEFORE the start so a crash cannot loop a job.
- A sandbox that cannot start (no image, quota, docker error) -> `last_status = error` with the reason; the job stays enabled.
  Five consecutive `error`/`timeout` results disable the job (`enabled = 0`, reason kept) so a broken job does not wake a sandbox forever.

## Hibernation
- A running job is use: `sweep.decide` gets `jobRunning` and never stops a sandbox with a live job.
- A sandbox that was woken ONLY by the scheduler (no page seen, no chat turn, no tmux session since the wake) is stopped as soon as its
  last job ends, not after the tier's idle minutes: a nightly job costs minutes of sandbox time, not an idle window.

## Limits by plan (tier fields; 0 = no limit)
| tier field | What it caps |
|---|---|
| `jobs` | the number of jobs a member may hold |
| `jobMinInterval` | the minutes between two fires |
| `jobTimeout` | the minutes a run may take (with 0 = no limit, a default of 60 applies when the job names none) |

The values per tier are in `server/lib/tiers.js` (`MAM_TIERS` overrides them); the `unlimited` tier has 0 for all three.
`jobMinInterval` is checked at add/edit time on the cron expression (the shortest gap between two fires over the next 7 days).
The whole feature is the registry tool `schedule` (`kind: "app"`, perm `tool_schedule`, all tiers): the admin Members pane and the
site kill switch (`tools disable schedule`) work as for every tool; disabled = the scheduler skips that member's jobs.

## Member surface
- **`mam-schedule`** in the sandbox (node, `sandbox/bin/`, in the product bundle so running sandboxes get it with an app roll):
  `add <name> "<cron>" -- <command>` (project = the registered project of the cwd; `--todo <id>`, `--tz <zone>`, `--timeout <min>`),
  `list [--all] [--json]`, `show <name>`, `rm <name>`, `enable|disable <name>`, `run <name>` (now, once), `log <name> [-n N]`
  (reads `~/.mam/jobs/<id>/` locally), `--status` (enabled, limits, count). Exit 0 ok / 1 refused / 2 not available.
  It talks to the app at `$MAM_SCHEDULE_URL` with bearer `$MAM_SCHEDULE_CREDENTIAL` for `$MAM_SCHEDULE_UID` (the media / mail pattern:
  hex HMAC-SHA256(member's chatd secret, `schedule:<uid>`), recomputed per request, checked in onRequest).
- Routes (app, `/api/bp/v1/schedule/<uid>/...`, sandbox credential): `GET jobs`, `POST jobs`, `PATCH jobs/<id>`, `DELETE jobs/<id>`,
  `POST jobs/<id>/run`, `GET status`. Session routes for the SPA: `GET schedule?project=`, `POST schedule/<id>` `{enabled}`,
  `DELETE schedule/<id>`, `POST schedule/<id>/run` (S + CSRF, owner of the job only).
- SPA (superseded 2026-11-23: the project ⚙ SCHEDULE section is gone, the bottom-bar calendars replace it, see the last section): project ⚙ got a SCHEDULE section: one row per job (name, the cron in words, next run, last result, on/off, Run now, Remove).
  Jobs are created from a session (`mam-schedule add`, or by asking Claude): no cron form in v1.
- Skill `scheduled-jobs` in the sandbox's Claude config + one line in `sandbox/claude/CLAUDE.md`, so a session asked to "run this every
  morning" uses `mam-schedule` and never `crontab`.

## Mail from a job
A job that should report sends its own mail with `mam-mail` (the member's plan cap counts it). No automatic mail in v1.

## Mail limits by plan (same change set)
The mail gateway's caps move from the registry's one flat set to tier fields `mailPerDay`, `mailRecipients`, `mailAttach`
(low 0 / 5 / 10m: no mail unless granted; med 50 / 5 / 10m; high 500 / 20 / 25m; unlimited 0 = no limit, recipients ceiling 100).
`mailpolicy.decide` reads the member's tier; the registry `limits` stay as the fallback for a tier that names none; `unlimited_tools`
lifts them as before; `mam-mail --status` prints the member's own limits and today's count.

## Not in v1
A cron form in the SPA; job chaining; secrets management (a job reads the files in the member's home); runs while the member's
storage is full (the job fails like any command); a per-job mail-on-failure switch.

## Build status
BUILT 2026-11-22 (server, sandbox helper, tests and the SPA section). NOTHING here has run against a real sandbox or a real docker host: the scheduler, `job_start` / `job_state` and `mam-schedule` are covered by unit tests with injected effects, a real `mam-ops` runner in a temp HOME, and a real `mam-schedule` against a listening app with a fake exec agent.

Built as specified: `server/lib/cron.js`; migration `011_jobs.sql`; `server/lib/schedule.js` (CRUD, limits, tick, catch-up, overlap skip, advance-before-start, five-failure disable) started from `index.js` beside the sweeper; mam-ops `job_start` / `job_state`; `server/routes/schedule.js` (bearer + session routes); `scheduleCredential` + container env + dockerproxy allowlist; registry tool `schedule`; tier fields `jobs`, `jobMinInterval`, `jobTimeout`, `mailPerDay`, `mailRecipients`, `mailAttach` with `mailpolicy.capsFor` and the gateway `GET /status/<uid>` / `mam-mail --status` reporting the member's own limits; `sweep.decide` (`jobRunning`, `schedulerOnly`); `sandbox/bin/mam-schedule`, skill `scheduled-jobs`, the CLAUDE.md line; the SPA SCHEDULE section; `MAM_JOBS_CONCURRENT`.

Deviations and additions (each the smallest that keeps the member-facing behavior):
- **Registry kind `app`** (new, closed list) instead of following transcription, which has no registry entry and no permission. Chosen because the spec names `kind: "app"`, perm `tool_schedule`, the admin pane and the kill switch; `app` has no variant, no limits, no env pairs (the per-member env is added in `createBody`, allowed by KEY in dockerproxy like media).
- **Extra `jobs` columns** `running_at`, `fail_streak`, `last_note` (the spec's model had no place for the run in flight, the failure streak or the disable reason). `last_note` also carries the reason of the last error / timeout.
- **`mailPerDay` for low** is `null` (the tier names none), not 0: in this tier model 0 means "no limit", so a literal 0 would give a member with a `tool_mail` grant unlimited mail. A granted low member gets the registry `mail.limits` per_day (50); low recipients 5 and attach 10m as specified. `capsFor` takes the tier as a new `tier` argument; the registry limits stay the fallback.
- **Registry order** puts `schedule` before `devtools` (tools lists, admin pane, `cli.js tools` now show it).
- **A non-zero exit that is not a timeout (`fail`) breaks the error streak**: only `error` / `timeout` count toward the five (the spec says "consecutive error/timeout").
- **A disabled `schedule` tool leaves a member's due rows untouched** (no advance, no status); a later re-enable finds them stale and drops them (the 10-minute catch-up rule), so nothing piles up.
- **`job_state`** reports a run whose runner died without writing an end as `lost`; the app records it as `error` ("the run vanished"). A run still marked running 5 minutes past its own timeout with no answer is closed as `error` so a dead sandbox can never keep a member awake.
- **`job_start`** refuses with a plain message when `~/projects/<project>` does not exist in the sandbox yet (a registered project that was never cloned there).
- **Scheduler-only stop** is also run right after a job end (`sweepOne`) and after a failed scheduler start, not only on the 5-minute sweep timer; it writes no hibernation record (nothing to restore). It needs the exec channel (the tmux probe) to be sure no session exists; without it the idle rule applies as before.
- **`mam-schedule`** resolves the project server-side: it sends the cwd under `~/projects` and the app picks the longest registered project containing it (`resolveProject`); `list` outside a project lists every job. `log` also prints the log file name on stderr.
- **Project delete** removes the project's jobs in `registry.deleteEntry` (SQL), not by a call into schedule.js (import cycle).
- `cron.describe()` (the cron "in words") is server-side and rides on every job as `words`; the SPA shows it with the raw cron as a fallback.

Not built / not verified: anything against a real sandbox (the in-sandbox runner under mam-chatd's /ops, `timeout`/`bash -lc` on the real image, a real wake + run + hibernate cycle); the AWS deploy; the SPA beyond a static render of the section's markup (no live click-through); `docs/design/tooling.md` (not updated; this file and the node-app skill are the reference).

Live-deploy risks:
- Migration 011 runs from either process at boot (app and mailgw share the DB): the roll applies it once; it is additive.
- dockerproxy must roll WITH the app: a new app adds `MAM_SCHEDULE_*` to every sandbox create, and an old proxy refuses the whole create ("Env MAM_SCHEDULE_URL"), so no member could start a sandbox. Roll the proxy and the app in the same `roll.sh`.
- Version skew: a new app with an old sandbox product bundle gets `unsupported` for `job_start` (recorded as a skipped run with "being updated"); the product store publishes the new bundle on the app roll, so it clears itself. Running sandboxes have no `MAM_SCHEDULE_*` env until restarted (mam-schedule exits 2 "restart needed"); the scheduler itself does not need the env.
- The scheduler can wake sandboxes: `MAM_JOBS_CONCURRENT` bounds starts per 30 s tick; the plan caps bound jobs per member.

- **Verified end to end (a single-host install, 2026-11-22):** a `* * * * *` job added for the admin through the app fired at 21:06:21 UTC (21 s after the minute: the 30 s tick), ran in the project directory with `MAM_JOB` set, and the next tick recorded `ok`, exit 0. Timeout (exit 124) and exit-code capture were run by hand against mam-ops in the same sandbox. NOT yet observed live: a run that WAKES a hibernated sandbox and the stop after it (the admin's tier never hibernates: needs a test member), `mam-schedule` itself (the admin's sandbox predates `MAM_SCHEDULE_*`: after its next start), the SCHEDULE rows in the real page.

- **Calendar button (2026-11-22):** top bar 📅 (`BOOT.schedule`) opens a "Scheduled tasks" dialog: all the member's jobs by project (`GET schedule` without `project` now returns every job + `count`), how to add one, the plan's limits. The job row builder is shared with the project-settings section. `scheduled-jobs` skill description widened (calendar, cron, recurring, ...), one-offs stated as unsupported, Claude Code's own scheduling forbidden in the skill and `sandbox/claude/CLAUDE.md`; two FAQ entries. Not yet rolled or seen in a live browser (rendered in a scratch page against the real `app.css` only).

## Scheduled prompts and todo tasks (a task belongs to a project OR a todo)
A job has a TARGET and a KIND:
| target | kind | what a run is |
|---|---|---|
| project | `command` | as built: one shell line in the project folder |
| project | `prompt` | `claude -p "<prompt>"` in the project folder, through the same detached runner (log, timeout, exit code). Unmodified Claude Code under the member's OWN login in their own sandbox, exactly like a terminal session: our server passes no credential and no key. It is started with the same permission setup the member's terminal sessions get (claw-attach), because nobody is there to approve a tool call. |
| todo | `prompt` | ONE chat turn in that todo's chat, asked by the scheduler instead of the member: the question is the prompt, the answer lands in the todo's chat thread like any other turn (the member reads it there), the todo tools (read / add note / etc.) are available as in any turn. It runs on the member's own Claude login through the member-login chat path, and counts against the same chat caps. A todo has no `command` kind. |
- Model: `jobs` gets `kind` (`command` | `prompt`), `prompt` (<= 4000 chars, may be multi-line) and the target is EITHER `project` (non-empty) OR `todo` (post id) - never both; the earlier "todo as a label on a project job" is dropped. Names are unique per (uid, target). Migration 012 rebuilds the table (it is empty on both deploys except test rows).
- A todo run: status `ok` when the turn completed, `fail` when the model/login failed (the note says why, e.g. "sign in to Claude again"), `timeout` at the job's timeout, `skipped` when the todo's chat is busy with another turn. The turn is marked in the thread as scheduled ("Scheduled: <name>") so the member sees it was not typed by them.
- A todo that is done / archived: its jobs are disabled with the note "the todo is closed"; deleting the todo deletes its jobs.
- Creating: project jobs `mam-schedule add <name> "<cron>" --prompt "<text>"` (or `-- <command>` as before). Todo jobs are created from the todo's chat in plain words: the chat's tool set gets `schedule_list`, `schedule_add {name, cron, prompt, tz?}`, `schedule_remove {name}`, all scoped to THAT todo and the session member. Inside a SCHEDULED turn `schedule_add` is refused (a scheduled prompt must not multiply itself).
- Limits: prompt jobs count like any job (`jobs`, `jobMinInterval`, `jobTimeout`).
- UI: a calendar button (the same date-page icon as the one beside RECENT) in the BOTTOM toolbar of every project pane and every todo; it opens the same dialog as the RECENT one but filtered to the current project / todo, with NO project / todo headings; the "Add one" hint fits the target (project: ask a session / `mam-schedule`; todo: "Ask in this todo's chat, for example: check this every Monday at 9 and add a note"). The RECENT calendar keeps listing everything, todo jobs grouped under the todo's title.

### Build status: scheduled prompts and todo tasks (BUILT 2026-11-23; nothing has run a real Claude turn)
Built: migration `012_job_targets.sql` (kind, prompt, project XOR todo with CHECKs, todo FK ON DELETE CASCADE, per-target unique names); `lib/schedule.js` (kinds, targets, prompt validation, `listJobs({project|todo})`, `startTodoRun`, the lost-run close, `shape` with kind / target / prompt / title); mam-ops prompt jobs; `mam-schedule --prompt / --prompt-file`; `chat/ws.js scheduledTurn` + `store.findChat/markScheduled`, `turn.ask({scheduled})` / `turn.unask`, `warm.runTurn(..., ms)`; chat tools `schedule_list/add/remove`; the todo lifecycle in `posts.updatePost`; `GET schedule?todo=`; the SPA (one icon builder, three calendar buttons, filtered dialog, prompt rows, "Scheduled:" label, project SCHEDULE section removed); sandbox skill + CLAUDE.md lines; two FAQ entries; tests (`test/lib/schedule.test.js`, `test/routes/schedule.test.js`, `test/sandbox/mam-ops.test.js`, new `test/chat/scheduled.test.js`, `test/chat/mcp.test.js`).
Project prompt run, exactly: `timeout -k 15 <min>m claude -p --permission-mode bypassPermissions` with cwd the project, env `IS_SANDBOX=1`, `MAM_JOB=<name>`, `~/.local/bin` + `/usr/local/bin` ahead of PATH, the prompt written to STDIN. Same permission setup as claw-attach (`IS_SANDBOX=1 claude --permission-mode bypassPermissions`); no `--model` (the member's default); no `--continue` (each run is fresh). STDIN, not argv: a prompt that starts with `-` can never become a flag and nothing is shell-interpolated.
Todo run: `scheduledTurn` (see journal-chat skill). Modes: member-login chat (the turn runs in the member's sandbox on their own login; `warm.prepare` wakes it) and local-bridge chat (our API key, monthly cap + usage recording like any turn). There is no mode in which a server-started turn is impossible, so no `error`-for-mode path exists. Hard rule: in member-login mode nothing runs on our key (the member path is `warm.spawnRemote`, unchanged); a todo prompt on a deploy still in local-bridge mode spends that deploy's key exactly as a typed question does.
Deviations (each the smallest that keeps the member-facing behavior):
- **Todo trash deletes the jobs** (spec: "delete deletes", the app's delete is a trash). Restore from trash does not bring them back. A FORCED delete cascades by the FK.
- **A failed scheduled turn removes its own trailing question** (`turn.unask`), unlike a typed question (which stays trailing: never lose a question). Reason: the todo pane re-asks a trailing question when it opens, which would run the prompt as the member's own. The failure lives in the job's result note. A timeout kills the bridge process as for any turn.
- **The turn timeout is the job's timeout** (`runTurn` got an optional `ms`; a typed question keeps `MAM_CHAT_TURN_S`).
- **The model is the chat default** (haiku), not the member's last picker choice: the picker is browser-side localStorage.
- **Sandbox `POST /<uid>/jobs` refuses `todo`** (todo jobs are made from the todo's chat) and `--todo` is gone from `mam-schedule`.
- **A calendar button with nothing behind it is muted, never disabled**: `.bp-fold-cal.is-empty`, keyed by `data-sched` ('' = any job for RECENT, `p<path>`, `t<todo id>`). `refreshCals` counts ONE unfiltered `GET schedule` per key: when buttons are built, every 60 s while the tab is visible, when the dialog closes and when a chat turn ends (a chat can add a job). Not known yet = not muted.
- **No project bottom-bar button while a project has no running session** (that state has no key bar; the RECENT calendar still reaches the project's tasks, and the dialog can be opened from any running session).
- **Wake and sweep**: a todo run in a woken sandbox counts as chat use (`touchChat`), so the "scheduler-only" early stop does not apply after a todo prompt: the tier's idle minutes do.
- **Test accident, disclosed**: while writing the mam-ops tests one run (a "missing claude" case, since removed) let the host's real `/usr/local/bin/claude` be found on PATH with a temp HOME (no login); it exited 1 within a second, so no turn can have run. The remaining prompt tests only run the fake.
Not verified: any real `claude -p` run in a sandbox (flags are the claw-attach ones, the CLI's behaviour with `bypassPermissions` + stdin prompt is unconfirmed); a member-login scheduled turn end to end (the remote transport is covered by existing tests, the scheduled entry only against the fake bridge in local mode); the new tools in a LIVE member chat (a warm chat keeps its spawn-time tool list; the sandbox's mcp.js comes with the product bundle); the SPA beyond scratch renders (no click-through; the three buttons, the dialog and the label were rendered from the real functions + real app.css).
Live-roll risks: migration 012 rebuilds `jobs` (DROP + RENAME inside the migration transaction; existing rows copy as project/command, ids kept, the todo label is dropped); the app and mailgw share the DB, so either process applies it once. An OLD sandbox bundle (old mam-ops) refuses a project PROMPT job with "invalid command" (its validator knows no prompt): the run records an error and the job stays enabled until the bundle lands with the app roll. Old `mam-schedule` has no `--prompt`. A chat that is warm during the roll keeps the old tool list (no schedule tools) until ⟳ or the idle reap; the app's `/internal` + chat-tools routes know the new tools immediately. Running turns are unaffected; a todo run in flight when the app restarts is closed as `error` ("the app restarted while the prompt was running") by the next tick.

- **Scheduled prompts verified end to end (a single-host install, 2026-11-23):** (1) project prompt: `mam-schedule add prompt-probe ... --prompt "..."` + `run` in the admin's sandbox -> `claude -p --permission-mode bypassPermissions` with the prompt on stdin answered the expected text, `ok`, exit 0, 4 s, log readable with `mam-schedule log`. (2) todo prompt: a throwaway todo with a `* * * * *` job -> the app's own scheduler asked the turn 6 s after the minute, member-login mode, the transcript got the user turn with `scheduled: probe` and the assistant's answer, job `ok` in 1.2 s (warm chat); trashing the todo removed its job. Both probes were removed. NOT yet observed: a scheduled PROMPT on a hosted install, the calendar buttons clicked in the real page.
- **Verified end to end on a hosted AWS install (2026-11-23):** the member used for the probe had no project, so the probe made a throwaway one through `projectsCreate`, added a command job `59 * * * *` (that member's plan refused anything more frequent than hourly) 40 s before the minute; the app's own scheduler started it 7 s after the minute in the running sandbox, `ok`, exit 0, 1.0 s. Job, registry entry and folder were removed. Not covered: a wake from hibernation (the sandbox was running) and a prompt job there.
- **The chat tools verified end to end (a single-host install, 2026-11-23):** a throwaway todo and session for the admin, three turns over the real `/blog/chat-ws` (member-login mode, haiku): "Check this every Monday at 9am and add a short note" -> `schedule_add` made a prompt job `0 9 * * 1` (4.8 s); "What is scheduled for this todo?" -> `schedule_list` (1.6 s); "Remove that scheduled task." -> `schedule_remove`, no job left (1.4 s). Found there: the job was made in UTC, because the admin's account had no stored zone (the zone was only stored when the first-run wizard finished). Fixed the same day: `POST tz` + `BOOT.tz`, the SPA sends the browser's zone on any load where it differs.

## Run history and an editable schedule (2026-12-15, for the calendar: docs/design/calendar.md phase 1b, server half BUILT)
- **Run history:** table `job_runs` (migration 025): one row per finished run, written by `finishRun` (so by every path: a polled sandbox run, a todo turn, a failed start, a lost run): `job_id` (cascade: a removed job or member takes its rows), `uid`, `at` = when the run STARTED (unix seconds; the job's `running_at`, or the end minus its length when no run was in flight), `status` (`ok | fail | timeout | error | skipped`, exactly what `last_status` gets), `ms`, `note` (<= 300 chars). The scheduler's tick removes rows older than 90 days, at most once an hour (`schedule.js pruneRuns`). A tick that only skips a job (the previous run still going, the member not set up) writes no row: nothing ran. The calendar shows a day's runs as one entry per job (`GET calendar`, node-app skill "Tasks and events").
- **An editable schedule:** `POST schedule/<id> {cron?, tz?, enabled?}` (the session route; the bearer `PATCH` already took them). Same checks as `addJob` (`checkCron`: valid expression that fires, known zone, the plan's minimum interval), `next_at` recomputed from now, never a catch-up burst. The answer is the job as `GET schedule` shows it, with `words` (`describe()`).
