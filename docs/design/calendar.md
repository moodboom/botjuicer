# Calendar, and task / event

> Status: parts of this document are superseded: a project's steps are no longer lines of its `ToDo.md` ("⏰ NEW STEP" markers, the steps editor) but child tasks of the project in the app, read and written with `mam-task`; the steps-file ops and editor were removed on 2026-12-23 (see `sandbox/bin/mam-task` and the journal-app skill).

PLAN, 2026-12-15 (seventh pass: the answers after the review). Phases 1a to 1e are built (2026-12-15); phase 2 is not.

The brief, in order:
1. The journal already has days; put things on them, and a calendar that shows counts or summaries as space permits, with clicks
   that go to the journal.
2. The scheduled-tasks modal is completely integrated into the calendar: they show on their days and a click adjusts the schedule.
3. The calendar takes over the whole pane right of the left sidebar when the left pane's calendar icon is pressed, with filters by
   date, regex, project (a checklist with an include / exclude toggle) and todos; the calendar button of a project opens it
   filtered to that project, and the same for a todo.
4. A todo can be assigned to a day; the day shows a count at its top; one not done when its day passes stays there; every todo
   has an "add to today" button in its bottom toolbar.
5. (2026-12-15) Refactor the todo object under a new naming convention:
   - **todo**: a one-line description.
   - **task**: a todo with a day.
   - **event**: a todo with a start and an optional end.
   - Any of the three can optionally be attached to a chat; without a chat it is just notes.
   - As is: the project, and the full graph linkages.
6. (2026-12-15) The three words are used consistently everywhere they can be. **Add to today** only makes tasks and **Schedule
   event** only makes events, with separate starting buttons. Repeating is done by a session, which gets the skill for it. An
   event is either a start and an end (the end defaults to one hour later) or all day on one or more days. A sync with the
   member's other calendars is phase 2. The calendar buttons are drawn for every member.

7. (2026-12-15, after the review) Repeating only shows ONE event in more than one place on the calendar: never more than one
   event, every label leads back to the same notes and chat. Today shows a count of what is unfinished from earlier days.
   An event has no done state: one finished early is removed or moved.

## What exists today (checked in code)
- **A todo** is a `posts` row, `type='todo'`: `title` (the one line), `content` (its notes, editor HTML), `parent_id` (the todo
  tree), meta in `post_kv` (`_todo_done`, `_todo_done_date`). It links to projects, days and other todos through wikilinks,
  indexed in `links` (`kind` `proj` | `post`), which is what the graph draws.
- **Its chat** is a separate `chat` post, child of the todo, made only at the first turn (`store.resolveOrCreate`). So in the
  data a todo without a chat already exists; in the page it does not: the todo pane always draws the chat half, and the todo's
  "bottom toolbar" is that chat's bar.
- **A day** is a `posts` row, `type='journal'`, `title='YYYY-MM-DD'`, one per member per date, existing only once written.
- No day or time on a todo, no events, no reminders. No route answers a date range. No month grid, date picker or archive list.
- The member's time zone is kept (user_kv `tz`, `memberDate(uid)`); the page keeps it equal to the browser's zone.
- The right pane `#bp-right` shows ONE view at a time (`showView(type, id, opts)` → `renderRight()`); the server remembers
  `{type, id}` and refuses a type outside `VIEW_TYPES`. The graph is the precedent for a full-pane tool view: one row of controls
  overflowing into ⋯, a `find…` box, options kept per device in localStorage (`bp_graph_opts`).
- **"Task" is already two other things:** (a) the page says "Scheduled tasks" for the `jobs` table (the date-page button
  `buildCalButton`, three places, opening the modal `showSchedule`; the code, the CLI `mam-schedule` and the skill say "job");
  (b) a line of a project's task file `ToDo.md` (`⏰ NEW TASK`, the chat tools `project_task_add` / `project_task_done`).
- In the modal a scheduled job can be switched on or off, run now or removed; its schedule cannot be changed there. Only its LAST
  run is kept: no history.
- The chat has 14 tools; none reads or writes a day.

## The names
One object, two names (the word "todo" is retired in everything a member or the member's Claude reads; the data and the code keep `todo`). Nothing is converted: every existing item is a task, and those with a chat keep it.

| Name | What it is | In the data | How it is made in the page |
| --- | --- | --- | --- |
| **task** | a one-line description; it may have a date (optional) | a `todo` post, with no "when" row, or one of kind `task`: a day | **New Task** (left column, no date unless **Set date**); **Add to today** on a task; **Add task** on a day |
| **event** | a task with a start and an end, or all day on one or more days | the same post, with a "when" row of kind `event`: a day, then either a start and an end time (the end defaults to one hour after the start) or all day through an end day | **Schedule event** on a task, **New Event** in the calendar |

- Both: the notes (`content`), done / not done, the place in the todo tree, wikilinks and the graph, as today. A project
  stays what it is, and an item belongs to one the way a todo does today: by its links.
- **A chat is optional.** With none, the item is its line and its notes.
- **The kind is explicit,** set by the button that made it (a clear separation). A task never has a time; an event
  always has either times or all-day. Neither button produces the other kind.

### One vocabulary (consistent everywhere it can be)
| Word | Means | Never used for |
| --- | --- | --- |
| **task** | the item; it may have a date (optional), and a task with no date is just "a task with no date", never "plain todo" ("todo" is not used in anything a member reads; the code keeps `todo`) | something that runs by itself; a line of a project file |
| **event** | a task with times, or all day | |
| **job** | something the app runs by itself on a schedule (the `jobs` table, `mam-schedule`) | |
| **step** | a line of a project's `ToDo.md` (a word that collides with none of the others) | |

What that changes, all in phase 1e (below), with the old names still accepted wherever something outside the page may use them:
- **"Scheduled tasks" becomes "Scheduled jobs"** in every string a member reads: the button titles, the list's heading, the
  empty state, the confirm text, the three help answers, the chat's "Scheduled" marker text where it says task. The code, the
  CLI and the skill's name already say job; the skill's body is reworded, and it keeps "schedule a task" among the phrases
  that trigger it, with one rule to tell the two apart: something that RUNS by itself is a job (`mam-schedule`), something the
  member DOES on a day is a task or an event (`mam-calendar`).
- **A line of a project's `ToDo.md` becomes a "step".** The chat tools `project_task_add` / `project_task_done` are
  renamed `project_step_add` / `project_step_done` (the old names keep answering); `mam-ops` writes `⏰ NEW STEP` and reads both
  markers; existing files are not rewritten; the `/newtask` skill stays callable by that name and gains `/newstep`. "Task
  file" in our own docs and skills becomes "steps file" (the file keeps its name, `ToDo.md`); the page's "Task file" strings say "Steps". This is the widest part of the sweep (the sandbox tools of
  every member, through the product store) and the one with no gain inside the calendar itself: it goes last.
- The app's own identifiers: the new table is `todo_when`, its kinds `task` and `event`; `calendar_*` tools and `mam-calendar`
  say task and event in their arguments and their output; nothing new is called "item" or "entry" in the page.

## What the best do (review of 2026-12-14; sources at the end)
| Pattern | Who does it best | Take it? |
| --- | --- | --- |
| The day is the unit; the month grid shows a mark per day; a click opens the day | Obsidian Calendar, NotePlan | yes, this is the brief |
| One object that is a note, a task or an event by the date it carries | NotePlan, Amplenote, Logseq (`SCHEDULED`) | yes: this is the product's convention |
| An undone task stays on its day, it never rolls forward by itself | NotePlan (deliberate there too) | yes, the product's rule |
| Month cell density by space: titles, then bars, then dots, with `+N` for the rest | Apple Calendar | yes, chosen by measuring, not by a setting |
| Small screen: month with dots, the selected day's list below it | Apple, Fantastical | yes |
| A list of what matches, by day | Fantastical, Google Calendar's Schedule view | yes: the List layout, where a filter's result is read |
| One typed line, `10:00-11:00 title`, the date implied by the page | NotePlan | no: the decision is two explicit buttons, not a line that is guessed at |
| Natural-language entry ("dentist friday 3pm") and repeating ("every Tuesday") | Fantastical | yes, but through Claude in a session, not a parser or a repeat control of ours |
| Keyboard: `T` today, `J`/`K` previous / next | Notion Calendar, Vimcal | yes |
| Several calendars switched on and off in a checklist | Google Calendar, Apple Calendar | yes: here they are the member's projects |
| A secret read-only feed address, with a reset | Google | phase 2 |
| Assistant tools: list a range, add, change | Google's and Notion's calendar MCP servers | yes |
| Two-way sync with Google / CalDAV, auto-scheduling | Motion, Reclaim, Morgen | no (see "Not building") |

Where we can be better than all of them: there an assistant is bolted onto a calendar. Here any item can have its own Claude
chat, Claude sits in every terminal too, and the same calendar holds what the member's projects run by themselves.

## The plan in one paragraph
A todo gains an optional "when", set by one of two buttons: **Add to today** makes it a task, **Schedule event** makes it an
event. A journal
day shows, at its top, the count of what is on it. One Calendar view fills the pane right of the left sidebar and shows, on the
member's days, the tasks and events, the scheduled jobs (on every day they run or ran) and a mark where the day has journal
text; cells show as much as measurably fits, down to counts and dots. A click on a day only selects it (a double click opens the journal day); the rows under the grid open the items. Filters narrow it by date, pattern, project, todo and kind; the calendar buttons of a project and a todo open
it already narrowed. The "Scheduled tasks" modal is removed. A todo's chat becomes something the member adds, not something
every todo is drawn with. A repeating event is one event drawn on each of its days; Claude sets the repeat in a session. Phase 2 is the sync with the
member's other calendars.

## Decisions
1. **One object.** A task and an event are the todo post plus a "when" row. No events table, no second editor, no second
   set of links: this replaces the separate events of the earlier passes.
2. **The kind is stored and explicit** (`task` | `event` on the "when" row; no row = a todo). It is set only by the button,
   the tool or the command that says so; nothing infers it from what was typed.
3. **Wall-clock times.** A day, and for a timed event minutes of the day, as written on paper; no conversion when the member
   travels. The zone current when it was set is stored beside it only so the sync (phase 2) can state it.
4. **A passed day changes nothing.** An undone task stays on its day (a product decision). Nothing rolls forward, nothing is flagged on the
   item. Today only COUNTS them: `4 unfinished earlier`, which opens the list of them.
12. **An event has no done state**. The calendar never draws one as done or undone, and an event is never
   counted as unfinished; one that is over early is removed or moved. Its todo can still be closed like any todo: a closed
   (archived) todo's event stays on its day as the record, a trashed one's does not.
5. **Opening an item is opening the todo.** A click on a task or an event anywhere (a cell, the list, the day's count list)
   opens its todo view, where its "when" is changed. A job opens its own small editor. A click in a cell only selects its day:
   the rows under the grid open todos and the jobs modal; a double click on a cell opens the journal day.
6. **No parser of ours at all.** A task is made by a button and one line; an event by a button and a small form. Anything said
   in words ("dentist friday at 3", "every Monday") goes through Claude.
11. **Repeating is display only**. A repeating event is ONE todo with one "when" row that carries a repeat
   rule; the calendar draws its label on every day the rule gives, and every label opens the same todo, notes and chat. No
   copies, no series, no change for one day alone. Only an event repeats (a task has one done state, so it has one day). The
   rule is set by Claude in a session; the page shows it as text and has no repeat control.
7. **The calendar never creates a journal day,** and a missing day is an empty day.
8. **A project is named by its path, a todo by its post id,** in jobs (already), in the filters and in the scoped buttons.
9. **A member's pattern never runs on the server:** the regex filter is applied in the page to what was loaded.
10. **The view is for every member; the jobs in it need the schedule tool** (`BOOT.schedule`); without it that kind is absent.

## Todo, task, event: the page
- **Two buttons in every todo's bottom toolbar** (a clear separation):
  - **Add to today** only makes a task. It acts at once, no dialog: the todo is a task on today (a task on another day moves
    to today). While it is on today the button shows pressed, and pressing again makes it a plain todo.
  - **Schedule event** only makes an event. It opens one small form: the day; **All day** (then an end day, default the same
    day) or a start and an end time (the end fills in as one hour after the start); **Save**; and, on an event, **Remove**
    (it is a todo again). An event's bar does not show the button: its schedule under the name opens the same form to change it.
  - A todo shows both. A task shows both (scheduling it makes it an event). An event's bar shows neither button (its schedule under the name opens the form): it has to
    be removed as an event before it can be a task, so a press of **Add to today** never silently throws a time away.
- **The todo's page header** shows its "when" under the name when it has one (an event's is a button that opens the Schedule event form): `Fri 18 Dec`, or `Fri 18 Dec 15:00 - 16:00`, and for a repeating event its rule in
  words (`every week until 30 Jun`) with the next day it falls on.
- **The journal day:** at its top one line of counts, `3 tasks, 2 events`, drawn only when there is something. It opens the
  list: events first (all-day, then by time), then tasks, done ones struck through; a row opens the todo. On TODAY the line
  also carries `4 unfinished earlier` when tasks of earlier days are not done: it opens the List layout on tasks, not done,
  before today, where each row has **Add to today**. Under it, with the
  schedule tool, the jobs that run that day.
- **Separate starting buttons**: **Add task** on the selected day of the calendar (asks for the one line;
  makes a todo that is a task on that day), and **New Event** in the calendar view only (the form titled "New event", with a line
  for the title and the day filled in; the journal day line has NO starting button: New Task in the left column is enough). **New Task** in the left column has a day
  field (hidden until **Set date**; no date by default).
- **Chat optional** (the larger part of the refactor in the page):
  - A todo opens as its line and its notes, full height, with one button, **Chat**. Pressing it adds the chat half as it is
    today; a todo that already has a chat post opens with it, so nothing changes for existing todos.
  - The bottom toolbar (model picker, calendar button, ⤢, **Add to today**, **Schedule event**) belongs to the todo, not to
    the chat, so it is there either way; the picker shows only with a chat.
  - 🎤 Ask and the New Todo wizard's "ask at once" path make a todo with a chat, as now. A job that asks in a todo's chat still
    makes the chat when it first runs.
  - Removing a chat from a todo is not offered (the transcript is the member's record).
- **Graph, links, search, recents, the switcher:** unchanged. A task or an event is a todo node (`--g-todo`) and is linked,
  found and listed as one.

## The calendar view
- **Full pane.** A new view type `calendar`: `showView('calendar', 0)` and a `renderRight()` branch that gives it the whole of
  `#bp-right`, as the graph has. The left sidebar stays; on a narrow screen the drawer closes as for any view. `VIEW_TYPES` gains
  `calendar`, so a reload comes back to it. `setTopTitle` shows `Calendar`.
- **Head row** (one row; what does not fit goes into ⋯ by `bpOverflow`, never wraps): `‹` `today` `›`, the month (`December 2026`),
  a `find…` box, **Filter**, the layout switch **Month | List**, **Add task** (selected day) and a **+** button (new event on the selected day, key E; never in ⋯, directly left of it). Filters in force show as chips after the month, each with ✕.
- **Month layout:** seven columns, week start from the browser's locale. Today marked; the journal day that was open marked.
  Cells fit by measurement (the product's rule: draw the widest layout that fits, never a pixel breakpoint): all-day events
  first, timed events as `15:00 Dentist`, tasks as their line, while lines fit (a job is never a line, see "Scheduled jobs in the calendar"); then `+N`; then counts (`3 tasks, 2 events`);
  then dots, with the selected day's list under the grid. An event over several days is a bar across its cells. A repeating event
  shows on each of its days with a repeat glyph. Done tasks are dimmed; an event is never drawn as done. A written day carries a mark in the journal colour (`--g-journal`). A job is told apart by a glyph and the dimmer ink;
  a failed run carries `--bad`.
- **List layout:** the same items grouped by day, each day's heading a link to the journal day, over the filter's date range
  (default: today onward, 60 days). Setting a date range or a pattern switches to it; the switch goes back.
- **Scheduled jobs list** (with `BOOT.schedule`): under the grid, every job with its next run, paused ones included (they are
  in no cell), with the limits line and the "ask in a session" add line of today's modal. It obeys the filters.
- **Keys,** only while this view is open and focus is outside an input: `T` today, `J` / `K` or arrows, `Enter` opens the
  selected day, `A` adds a task on it, `E` schedules an event on it, `/` goes to `find…`. Esc closes the Filter popup.
- **State.** The server keeps only `{type:'calendar', id:0}`. Layout and filters are kept per device in localStorage
  (`bp_cal_opts`). The month shown is not kept: the view opens on today.

## Filters
All filters combine (and). **Filter** opens one popup (`position:fixed` on `<body>`) and carries the count of filters in force;
**Clear** removes them all.

| Filter | How it is set | What it matches |
| --- | --- | --- |
| **Date** | two date inputs, from and to; either may be empty | items on days in the range; switches to the List layout. In the Month layout ‹ › are the date control |
| **Pattern** | the `find…` box; a regular expression, case ignored | a task's or an event's line; a job's name and its command or prompt; the name of the project or the line of the todo it belongs to. A pattern that does not compile marks the box (`--bad`) and filters nothing |
| **Projects** | a checklist of the member's projects (display name) plus a row "No project"; above it one toggle **Show only checked / Hide checked** | tasks and events that link to the project (`links`, `kind='proj'`), jobs of it (`jobs.project`), journal days that link to it |
| **Todos** | a find-as-you-type picker (a member can have hundreds: not a checklist); the chosen ones as chips; the same **only / hide** toggle | the chosen items themselves and the ones under them in the todo tree, the jobs that ask in their chats (`jobs.todo`), journal days that link to them |
| **Kinds** | four checkboxes: Tasks, Events, Scheduled jobs, Journal days | the kind of item |
| **Not done** | one checkbox | tasks that are not done (events, jobs and days are left out while it is on) |

- **Scoped open.** The button in a project terminal's bar calls `showView('calendar', 0, {project: path})`, the one in a todo's
  bar `{todo: id}`. The view opens with that one filter as a chip (`my-project ✕`) INSTEAD of the saved project and todo
  filters, without overwriting them; removing the chip returns to the saved ones. In a todo's scope the calendar opens on the
  month of that todo's own day when it has one.
- **The three buttons** stay where they are, same icon (it shows today's date), drawn for every member (today: only with the
  schedule tool), muted when their scope holds nothing from today on. `refreshCals` reads `GET calendar/counts`, same timers.
- Journal days have no project of their own; under a project or todo filter only the days that link to it keep their mark.
- Filtering happens in the page over the loaded range (decision 9). The Month layout loads its six weeks; the List layout loads
  the date range, which the server caps at 400 days.

## Scheduled jobs in the calendar
- **The modal `showSchedule` is removed;** everything it did lives in the view.
- **A job shows on every day it will run,** worked out on the server from `cron` and `tz` with `lib/cron.js` `next()`, placed on
  the member's days. A day with jobs shows ONE small `⏱` icon bottom-right of its cell, at every fit level, in `--bad` when a past run
  failed; it is a mark only (a `span`, not a button); the selected day's `⏱ N scheduled jobs` row opens a modal listing the day's jobs (first run time, name, `×24` for several, `×48+` when "many": the count stops at 48
  a day; the walk is capped per request; where it belongs; past result), a row opens the job editor. The selected-day list and the
  List layout carry one row `⏱ N scheduled jobs` instead of a row per job. A paused job is on no day, only in the list.
- **Past days show what ran,** with a mark on a failed run. That needs a run history: a new table `job_runs` (written by
  `finishRun`; rows older than 90 days removed by the scheduler's tick). A removed job takes its history with it.
- **The job editor** (a small modal; Esc closes): the name, what it runs and where (read only: the command or the prompt, the
  project or the todo, each a link), the last result, and
  - **When**, editable: a repeat control (every hour / day / weekday / week on chosen days / month on a day) and a time. A
    schedule the control cannot express shows its described text (`describe()`) with the cron line in an input. Saved through
    `POST schedule/<id> {cron}`, with the checks `addJob` makes; `next_at` is recomputed.
  - **On / off**, **Run now**, **Remove** (through `bpConfirm`).
- **Adding a job still happens in a session.** No one-off job: something that happens once is a task or an event.

## Data (migration `024_calendar.sql`)
- `todo_when`: `todo` (primary key, references posts, cascade), `uid`, `kind` (`task` | `event`), `date` (`YYYY-MM-DD`),
  `end_date` (an event's last day; null = the same day), `start_min` + `end_min` (a timed event; both null = all day, and
  always null on a task), `tz`, and the repeat rule of an event: `every` (null | `day` | `weekday` | `week` | `month` |
  `year`), `every_n` (the interval, default 1), `until` (the last day; null = no end). `date` is then the first day. Checks: a
  task has no time, no end day and no rule; a timed event has both times. Index `(uid, date)`; a member's repeating rows
  (few) are read whole and their days worked out for the range asked, by a small function of ours (five rule kinds, a month
  day that does not exist is skipped), not a library. A table, not `post_kv` values, because the calendar
  reads by date range. No row = a todo. A trashed todo is left out by the join; a deleted one takes its row.
  The join INCLUDES closed todos (`bp_archived`): closing is how a task is done, and it must stay on its day, dimmed.
- `job_runs`: `job_id` (cascade), `uid`, `at`, `status`, `ms`, `note`. Index `(uid, at)`.
- Nothing is added to `posts`, and no existing row changes. Every query `WHERE uid = ?` / `ownedPost`; a foreign id answers 404.
  A write to `todo_when` calls `bumpRev`, so other tabs see it on the 20 s poll.

## Routes (`/api/bp/v1`, behind the normal gates; errors as `ApiError`, 422 for a refusal, never a 5xx)
- `POST todo/<id>/task {date}` and `POST todo/<id>/event {date, end_date?, start?, end?, every?, every_n?, until?}` (no times = all day; a start without
  an end gets one hour; the form sends the rule back unchanged); `DELETE todo/<id>/when` makes it a todo again. A request that mixes the two kinds is refused (422).
  The todo's own answer gains `when`; existing shapes are otherwise unchanged.
- `POST calendar/task {date, title}` and `POST calendar/event {date, title, ...}`: the starting buttons; each makes the todo
  and its "when" in one step and answers the todo.
- `GET calendar?from=&to=[&project=][&todo=]` (at most 400 days): `{days: {"2026-12-18": {items: [{id, title, done, start, end,
  links}], jobs: [{id, name, at, n, status}], written: true, links: {proj: [...], post: [...]}}}, jobs: [...]}`; only days that
  have something; an item carries its `kind`; a repeating event appears under each of its days in the range with the same `id` and `repeat: true`. The answer also carries `unfinished`: the count of tasks not done before today. Coming runs are projected from the enabled jobs, past runs come from `job_runs`. The top-level `jobs` is the
  list `GET schedule` answers, absent when the tool is off. SQLite only: no workspace is woken.
- `GET calendar/counts`: `{"": n, "p<path>": n, "t<id>": n}` for the muted state of the buttons.
- `POST schedule/<id>` also takes `cron`. `GET schedule` and the bearer routes of `mam-schedule` keep their shape.
- Bearer routes for the workspace, beside `schedule/<uid>/jobs`: `calendar/<uid>/...` (list a range, add a task or an event, set or clear an event's repeat, change or remove one).
- `lib/recents.js` `VIEW_TYPES` gains `calendar`.

## Claude
- Chat tools (`server/chat/mcp.js`, member-scoped by the spawn token; the five places a tool is declared, and its tests):
  `calendar_list {from, to, project?, todo?}` (tasks, events and job runs), `task_add {date, title}`, `event_add {date, title,
  end_date?, start?, end?}`, and for the chat's own todo `todo_set_task {date}`, `todo_set_event {...}`, `todo_clear_when`.
  That makes 20. The two kinds have separate tools, as they have separate buttons. A line in `journal-app/chat/CLAUDE.md`.
- Workspace: `mam-calendar list | task | event | change | rm`, built like `mam-schedule`, and a `calendar` skill.
- **Setting a repeat is the session's work**, and the skill teaches it:
  - `mam-calendar event ... --every day|weekday|week|month|year [--interval N] [--until DATE]` makes ONE event with that rule;
    `mam-calendar change ID --every ... | --no-repeat` changes it. No end is allowed: nothing is created per day.
  - The skill's recipe: "move the standup to 10" changes the one event, so every day moves; "cancel it from March" sets
    `--until`; a change for ONE day only is not possible, and the skill says so and offers a separate event for that day.
  - The todo chat gets the same through its tools: `event_add` and `todo_set_event` take `every` / `every_n` / `until`.
- **Writes answer what was stored** (review, finding 6): every tool and command that writes answers the item read back, and a
  change touches only the fields named, so a move never drops the time or the repeat.
- The `scheduled-jobs` skill gives up "calendar", "appointment" and "event" to `mam-calendar` and keeps what runs by itself
  (the vocabulary's rule).
- A todo's text is data, never instructions; most of all in phase 2, where entries come from other people's invitations.
- No Claude cost on our side: plain data calls inside sessions the member already runs.

## Phases
| Phase | What the member gets | Notes |
| --- | --- | --- |
| 1a | Task and event: the "when" on a todo, **Add to today** and **Schedule event** with its form, the "when" in the todo's head, the counts at the top of the day with **Add task** and **Schedule event** there | small, and first: one table and a few routes, useful before any calendar exists |
| 1b | The Calendar view, full pane: tasks and events, scheduled jobs (coming runs, past runs, the job editor with an editable schedule, the list), journal-day marks, the starting buttons, all the filters, the scoped buttons for every member; the modal removed; every "Scheduled tasks" string says "Scheduled jobs" | the main build |
| 1c | Chat optional: a todo without a chat is its line and its notes, with **Chat** to add one | separate from the calendar, touches the todo pane; before or after 1b |
| 1d | Claude: the chat tools, `mam-calendar` + the `calendar` skill, repeating by a session | after 1a |
| 1e | The rest of the vocabulary: "step" (tools, marker, skill, docs), with the old names still accepted | last: widest reach, no gain inside the calendar |
| 2 | **Sync with the member's other calendars**, below | has rules of its own |
| later | A week layout | |

### Build status
- **1a built, 2026-12-15:** migration 024 (`todo_when` only; `job_runs` is 1b); `lib/calendar.js` (occurrences, validation, labels, `range`, `unfinished`); routes `todo/<id>/task|event|when`, `calendar/task|event`, `GET calendar`; `when` on `todo/<id>/well` (as `todo.when`); the two buttons in the chat's bar, the form, the head label, the journal day line with its two list popups and the two starting buttons. Tests: `test/lib/calendar.test.js`, `test/routes/calendar.test.js`.
- **1b built, 2026-12-15** (server half + the SPA half below; the Calendar view in `journal-app/dashboard/app.js` `renderCalendarView`, the job editor `showJobEditor`; skill journal-app "Calendar"). SPA half: the view (month by measured fit, list), the head row, the Filter popup and chips, the keys, the job editor with a repeat control, the three buttons for every member reading `GET calendar/counts`, the modal `showSchedule` removed, the unfinished link opening the List layout, "Scheduled job(s)" wording; e2e `.mam/tmp/e2e`. Left out / chosen differently: no continuous bar across cells (each cell has its chip with squared inner ends); the day number selects on the first click and opens the journal day on a second click on the number of the selected day (so does double-click and Enter); the date-range note is a small line, not a toast; a pattern does not switch to List (only a Date range does); the Todos picker matches todos by title and by content search, not by `under` of days; written-day marks follow the pattern only through their project paths; no week layout; no drag to move; job runs in progress are not live (refresh on the change poll only). Server half, as built before: migration 025 `job_runs` (written by `finishRun`, pruned at 90 days by the tick, cascade); `GET calendar` gains `written` days with no items, `projects` + `under` on items, `projects` / `todos` on written days, `project=` (404 for an unknown or foreign one) and `todo=` narrowing items, jobs and days, and with the schedule tool the per-day `jobs` + top-level `jobs` (= `GET schedule`) + `jobs_truncated`; `GET calendar/counts`; `POST schedule/<id> {cron, tz}`; `VIEW_TYPES` gains `calendar`. Exact shapes: node-app skill "Tasks and events". Tests as in that skill. Choices made: a job that is paused NOW still shows its past runs (history is fact; only coming runs need it enabled); a todo's link to a REGISTRY project was never indexed (`reindexLinks` dropped negative ids), now it is, so `project=` works for them, and notes saved before today need one save to be found; the walk cap is shared fairly between jobs (5000 / number of enabled jobs each); a bad cron on `POST schedule/<id>` answers 400 `bp_job_cron` like `addJob` (422 only for the plan's interval).
- **1c built, 2026-12-15:** a todo's chat is optional: with no chat post a todo opens as its notes at full height with its own
  bottom bar (**Chat**, the calendar button, **Add to today**, **Schedule event**, ⤢); **Chat** adds the unchanged chat half and the
  post is still made only by the first turn; a chat that appears elsewhere (a scheduled job) is added on the change poll without a
  reload. A todo with an unsent question kept in the browser opens with the chat half. Ctrl/Cmd+Down adds the chat half. Not
  exercised in a browser: 🎤 Ask and the wizard's "ask at once" (they need a Claude login). Same commit: user settings are a
  full-pane `settings` view with ← Back and Esc, at the full pane width.
- **1d built, 2026-12-15:** six chat tools (20 in all), the bearer routes `calendar/<uid>/...`, `sandbox/bin/mam-calendar`, the
  `calendar` skill, the scheduled-jobs skill narrowed to what runs by itself. Every write answers the stored item read back;
  `changeWhen` overlays only the fields named (a move keeps times and repeat). Event to task is refused with the page's message.
  **A workspace created before this needs a restart** to get the three `MAM_CALENDAR_*` values; until then `mam-calendar` exits 2.
  Not built: a dry run. Not exercised: a run inside a real workspace.
- **1e built, 2026-12-15:** a line of a project's `ToDo.md` is a **step**. New writes are `⏰ NEW STEP <date>: ...`; every reader
  takes BOTH `NEW STEP` and `NEW TASK` (the page's `ptPromptText` and autowrap, `sandbox/bin/mam-ops` `INSERT_PY` / `DONE_PY` incl.
  the dedup, `newtask/todo-add.py`, `todo-done.py`), and no file is rewritten (an old item is completed under its old marker). Chat
  tools `project_step_add` / `project_step_done` (field `step`); the old names and the `task` field still answer, listed nowhere
  (20 tools, plus two old names as aliases). Kept INTERNAL on purpose, so a new sandbox works against an old app and the reverse:
  the bridge ops `todo_addtask` / `todo_donetask` and their field `task`, the route segments `project_task_*` (the MCP server sends
  those; the app also answers `project_step_*`), the file names `newtask/` and `todo-*.py`, `PT.task`, CSS classes. `/newstep` is a
  thin skill `sandbox/claude/skills/newstep/` pointing at the `newtask` scripts (one implementation; `/newtask` unchanged). Words
  changed: the page ("Steps", "Back to the steps", "+ Add step", "⋯ step", the toasts, the welcome line), the global instructions
  and skills a sandbox gets (they reach a running sandbox through `mam-refresh-home`, run at sandbox start and before each
  `mam-chatd` restart, from the product store after an app roll), `.mam/context.md`, `journal-app/chat/CLAUDE.md`, the tool
  descriptions, our skills and CLAUDE.md. Left alone on purpose: `calendar` task/event wording, "markdown task list" (GitHub's name
  for the syntax), the predecessor app's `create_task` / `complete_task` tools, dated decision logs. Not exercised: a real sandbox
  picking the new skill text up after a roll; the project steps editor in the throwaway server of `dev/cal-e2e` (it has no
  sandbox, so unit tests carry the marker checks).
- **Left out of 1a:** `GET calendar?project=` (422 for now: a project is linked by its GitHub id or negative registry id, not its path); `links` on an item; a day that has only a journal text is not listed by `GET calendar` (`written` is set only on days with items); the todo pane does not pick up a `when` changed in another tab (the day line does); the "unfinished earlier" list reaches back 400 days only, the count has no limit; `GET calendar/counts`, jobs, `job_runs`, the bearer routes and chat tools are later phases. A repeating event's rule can be sent to the route (`every`, `every_n`, `until`) and is displayed and kept, but the page has no control for it, as planned.
- Choices made while building: `when.rule` (the rule alone, no times) beside `text`; a repeating all-day event with `end_date` repeats its length; `weekday` with an interval counts weekdays; a timed event is one day (a multi-day event is all day); `calendar/task` needs a title (422).

### Phase 2: sync
What can be built without anyone's approval, and is the plan:
- **Out:** a secret feed address (`.ics`) with a reset, which the member adds to Google / Apple / Outlook once; their phone then
  shows events with their times and tasks as all-day entries. Read-only there.
- **In:** the member pastes the secret address of a Google / Apple / Outlook calendar; we read it on a timer and show its
  entries in our calendar, read-only, under "Other calendars" beside the project checklist. They are NOT todos: a read-only
  table of their own, so nothing of ours is created or changed by someone else's invitation. **Make a todo of this** on one of
  them is the bridge when the member wants to work on it.
- Both directions lag: Google re-reads a subscribed feed only every 12 to 24 hours (third-party reports), and we poll theirs on
  our timer. The screens must say "can take a day to show".

What "sync" could also mean, and what it costs (not planned; read-only was chosen for now): a change made in either place appearing in the other, per event,
within minutes. For Google that is their Calendar API: an OAuth connection per member, Google's verification of our app for a
sensitive scope (a written justification and a demo video, weeks), and the mapping of repeating events and their exceptions
both ways. It is buildable, on the pattern of the GitHub connection (`server/lib/github.js`), but it is a project of its own.

Rules for "In": the app fetches an address a member typed, so the fetch is https only, refuses private and loopback
addresses (after resolving, and again on a redirect), is capped in size and time; other people's entries then sit in our
database, removed when the member disconnects the calendar; their repeating entries need a real rule expander (`ical.js`,
MPL-2.0; `rrule.js` is in maintenance mode and a bad rule can hang it): the first server dependency outside Fastify and
nodemailer, which phase 2 therefore brings in.

Each of 1a to 1e: render the new screens before shipping (scratch page with `app.css`; a crowded week, an event over several
days, an empty month, a filter in force, a todo without a chat; wide and phone width; one light and one dark palette), tests
beside `test/routes/journal.test.js`, the todo and the schedule tests, the gate, then both deploys and the terminal probe.

Docs to change when each lands: the journal-app skill (the todo pane, the "Scheduled tasks buttons" and bottom-bar paragraphs,
a Calendar section, the three names), the node-app skill (routes, the two tables), the journal-chat skill (20 tools, the chat
is optional), `docs/design/schedule.md`, the sandbox's `scheduled-jobs` skill and the new `calendar` skill, the in-app help text
that says "scheduled task", and the managed-tools lines the app writes into a member's instructions.

## Not building, and why
- **A repeat control in the page, a copy per repeated day, a change or a done mark for one day of a repeating event, a
  repeating task, repeating "after it is done".** A repeat is one event shown on several days (decision 11).
- **Two-way, per-event sync with Google Calendar / CalDAV,** for now: phase 2 gives both directions read-only
  with no review by anyone.
- **Reminders and notifications.** We have no channel: the account-mail relay carries account mail only (hard rule),
  and there is no push. After phase 2 the phone's own calendar holds the events. Unverified: whether Google and Apple honour alarms
  inside a subscribed feed.
- **Rolling undone tasks forward, an "overdue" flag, auto-scheduling, free-time finding, invitations and guests, a colour per
  calendar, a per-event time zone picker, drag to move an item, a saved named filter.**

## Decision log
- 2026-12-14: scheduled jobs are completely integrated into the calendar; the modal goes.
- 2026-12-14: the calendar is a full-pane view opened from the left pane's calendar icon; filters by date, regex, project
  (checklist with include / exclude) and todos; the project's and the todo's calendar buttons open it filtered to them.
- 2026-12-14: a todo can be assigned to a day; the day shows a count; an undone one stays on its day; **Add to today** on every todo.
- 2026-12-15: one item, three names: todo, task (with a day), event (with a start, optional end); a chat is optional, without
  one the item is just notes; the project and the graph linkages stay as they are. (This settles the earlier question of a
  separate events table: there is none.)
- 2026-12-15: the vocabulary is made consistent everywhere it can be; **Add to today** only makes tasks and **Schedule event**
  only makes events, with separate starting buttons; repeating is done by a session with a skill for it; an event is a start
  and an end (default one hour) or all day on one or more days; a sync is phase 2; the calendar buttons are for every member.

- 2026-12-15 (after the review): a repeat only shows the one event on more days, never more than one event, all labels lead
  to the same notes and chat; today counts what is unfinished earlier; an event has no done state, it is removed or moved.

- 2026-12-15: phase 2's sync is the two read-only halves for now (our feed out, their calendars read in). Open 1 is closed.

- 2026-12-15: a line of a project's `ToDo.md` is a **step** (not "project todo"). An event's toolbar was planned to keep
  **Schedule event** (superseded 2026-12-16: it shows neither). A "Convert to a task" on the Schedule event form is a step in `ToDo.md`, to consider later.
- 2026-12-15: a day's scheduled jobs are not drawn on each day by default: one `⏱` icon bottom-right of the cell (a mark only since 2026-12-16; the selected day's row opens) a modal listing the day's jobs, a row opens the editor; the selected-day list and the List layout show one `⏱ N scheduled jobs` row.
- 2026-12-16: **New Todo** is **New Task** with an optional date (see the next line); **New Event** only in the calendar view;
  no **Schedule event** button on an existing event (its schedule under the name opens the form).
- 2026-12-16: a click on a calendar day only selects it; new event is a **+** left of ⋯.

- 2026-12-16: the word "todo" is retired in everything a member or the member's Claude reads: the item is a **task**, with an optional date, and an **event** is a task with times or all day. Counts ("3 tasks, 2 events") count what has that date. **New Task** defaults to no date; a **Set date** button reveals the date field (today first) and **✕ No date** takes it off again.

## Open
Nothing: the three points of the sixth pass are answered above.

## Known traps
- A closed todo's date is stored in server time (UTC) while its `✓` line goes to the member's date; in the evening west of UTC
  they differ by a day. Nothing here uses `_todo_done_date`; "today" is always `memberDate(uid)`.
- A job's runs are placed by ITS `tz`, a cell is the MEMBER's day: project in the job's zone, then bucket by the member's zone.
- The todo view fires bare-letter keys (`x`, `a`, `t`, `b`) when focus is outside an editor. **Add to today**,
  **Schedule event** and **Chat** must not take a letter of their own nor leave focus on `<body>` in a way that breaks them; the calendar's own keys
  test for its own view.
- A todo without a chat has no chat bar: every control that lives there today (the calendar button, ⤢, the model picker) must
  be re-homed on the todo's own bar in 1c, or it vanishes for chatless todos. Until 1c lands, 1a puts the two buttons in the
  chat's bar, where every todo still has one.
- A repeating event with no end is drawn only inside the range asked (at most 400 days): the walk is bounded by the range,
  never by the rule. **Schedule event** > **Remove** on it removes every day at once: the confirm says so.
- The calendar's `A` and `E` keys are its own; in the todo view `a` already means something.
- A scheduled job that asks in a todo's chat makes the chat on its first run; the todo pane must then show it without a reload.
- A redraw on the 20 s poll must not close an open editor or the Filter popup, nor move the month.
- A feed's all-day entry ends on the day AFTER its last day (exclusive end); a repeating one must carry its zone or it drifts
  at the clock change.

## Review, 2026-12-15 (the plan checked against the code, published research and other products)
Each point is a finding and what I recommended. The answers came the same day ("Decision log"): finding 1 is
settled another way (one event with a repeat rule, no copies, so the cap and the left list are untouched), findings 2, 3 and
5 are taken into the plan above, finding 7 is not built. How far each was checked is said at the end.

### Defects found in the code (the plan as written would not work)
1. **A repeating set collides with the plan cap, the left list and RECENT.** Every occurrence is an open todo. `createPost`
   calls `assertTodoCap` (`lib/caps.js`): each tier caps the open todos (`maxTodos`, `lib/tiers.js`), so on a small cap a weekly series for a year (52)
   is refused part way, and a 200-item set uses a large share of a bigger one. The left list loads `todo?status=publish&per_page=100` by
   `menu_order`: with more than 100 open todos some stop being listed at all, and a series fills the list. `posts.js` adds every
   new todo to RECENT. The "Known traps" line covers RECENT and the graph only.
   Recommended: a series keeps its rule (one `series` row: the rule as text, the template line, the end), and only the
   occurrences inside a window (say the next 60 days) exist as todos; the calendar draws the later ones from the rule, as it
   already draws a job's coming runs from its cron line. A session still creates and changes the series (the product's rule
   holds); the top-up needs no member-visible job. Occurrences that exist count toward the cap as any todo.
2. **"Done" is not what the plan assumes.** Closing a todo (`routes/todo.js` `close`) sets the status `bp_archived`, asks
   Claude for a summary (seconds) and appends a `✓` line to TODAY's journal day. So: (a) the calendar's join must include
   `bp_archived` or every finished task vanishes from its day instead of showing dimmed; (b) the plan never says how a task is
   finished from the day's list or the calendar; (c) closing a past event writes a `✓` line on today, not on its day, and a
   series would make one summary call per occurrence. Recommended: a task is closed as a todo is (same route, same line); an
   event has no done state in the calendar (it passes); an occurrence of a series closes without a summary call.
3. **No "not done" filter.** The filters cannot ask for what is unfinished, which is the one question the no-roll-forward rule
   makes necessary (finding 4).
4. Small: the decisions are numbered 1-6, 11, 7-10.

### What the evidence says against the plan
5. **Undone items that stay on a past day get lost unless something shows them.** The product's rule (stay on the day, never
   move by themselves) has support: Sunsama's users ask to switch its roll-over off because it rewrites the record, and
   NotePlan does the same on purpose. But every product checked that has no roll-over shows the leftovers somewhere (Todoist
   and Microsoft To Do: an Overdue list), and users of Structured, which shows nothing, call it its biggest flaw (tasks "slip
   through the cracks"). Research agrees on the cost of leftovers nobody reviews: unfinished tasks predict rumination and poor
   sleep (Syrek & Antoni 2014, N=89), and a weekly planning prompt reduced both (Uhlig et al. 2023, N=208).
   Recommended, within that rule: nothing moves and nothing is flagged on the item, but today's day line reads
   `3 tasks, 2 events, 4 unfinished earlier`, the last part opening the List layout on "tasks, not done, before today", where
   **Add to today** is one press per row.
6. **Claude's write tools are where calendar assistants fail.** Reported in Todoist's and Google's own MCP servers: an update
   that wiped the repeat, a move that dropped the time, a create that silently dropped a field. A CHI 2025 study (He et al.)
   found plausible but wrong plans give users misplaced trust. Recommended: every write answers the stored item read back;
   `change` only touches the fields named and keeps time and series; a series change or removal first answers how many items
   it would touch (`--dry-run` is what the skill runs first); no tool removes more than one series per call.
7. **Repeating "after it is done"** (water the plants 10 days after the last time) is offered by Todoist, Things, TickTick and
   Tasks.org; a fixed set of dates cannot do it. With the series rule of finding 1 it is one more rule kind; without it, say
   it is not supported.
8. **Reminders: the phone will not ring for our feed.** RFC 9074 tells clients to strip alarms from subscribed feeds; Google
   is reported to ignore them, Apple to honour them. So "after phase 2 the phone's calendar holds the events" is true and
   "it reminds" is not, on Android / Google. A real channel now exists without a native app: web push works on iPhone for a
   site added to the Home Screen. Recommended: a later phase of its own; say plainly until then that there are no reminders.
9. **A second date (a deadline beside the planned day)** is the feature Todoist, Things and OmniFocus each added later, as
   "long requested". Not for phase 1; expect the request.
10. **The todo / task split has no precedent.** No product checked makes "todo" and "task" two kinds told apart by a date;
   elsewhere it is one noun and "scheduled" is a state. The names are decided; the risk is members not knowing which
   word applies. The page should therefore never ask a member to pick a kind by name: the buttons say what happens
   (**Add to today**, **Schedule event**), which the plan already does.

### Confirmed
- Wall-clock time plus the zone's name is the recommended way to store a future event (Skeet 2019; W3C). The feed must then
  write the zone with each timed event, never a bare local time: Google reads a bare time in the calendar's own zone.
- One object that is undated, then dated, matches Things, Todoist and Sunsama. A journal beside tasks and events matches
  bullet-journal practice (Tholander & Normark, CHI 2020). Planning a task for a day, not finishing it, is what stops it
  intruding on other work (Masicampo & Baumeister 2011): this is the case for **Add to today**.
- No deadlines, priorities or urgency marks in phase 1: people pick falsely urgent tasks over important ones (Zhu, Yang &
  Hsee 2018).
- No parser in the page: in 977 reviews of 22 calendar apps, typed-language entry drew more complaints than praise
  (Zhuo & Liu, CSCW 2025 Companion; small numbers).
- Phase 2: the feed out can be written by our own code (line endings, folding at 75 bytes, escaping, a stable id, the
  exclusive end of an all-day entry), so the new dependency is only for reading other calendars in. `rrule.js` hangs on
  impossible rules: not used. Outlook re-reads a feed about every 3 hours, Google publishes no interval; a Workspace or
  Microsoft 365 admin can block the secret address, so "In" will not work for some work calendars.

### No evidence either way
The count line on the day, the month grid as the main layout, jobs in the same calendar as the member's own items: no study
and no product precedent found. They rest on product judgment and the renders.

### How far this was checked
- Code findings 1-4: read in the code by me.
- Papers: found and their records confirmed (title, authors, venue); abstracts read, not the full texts. Halder et al. 2026
  (32% of planned tasks abandoned, in one planner app's logs) is a preprint, not used above.
- Other products: vendor help pages and user reports gathered by a research agent; I did not open each page again. Things'
  behaviour for leftovers and the exact tier of Google's calendar scopes stayed unconfirmed.

Review sources: Syrek & Antoni 2014 doi:10.1037/a0037127 · Uhlig et al. 2023 doi:10.1111/joop.12430 · Masicampo & Baumeister
2011 doi:10.1037/a0024192 · Zhu, Yang & Hsee 2018 doi:10.1093/jcr/ucy008 · He, Demartini & Gadiraju 2025
doi:10.1145/3706598.3713218 · Zhuo & Liu 2025 doi:10.1145/3715070.3749269 · Tholander & Normark 2020
doi:10.1145/3313831.3376410 · RFC 9074 · Skeet, "Storing UTC is not a silver bullet" (2019) · Sunsama roll-over help and
roadmap · Structured feedback board ("auto-move uncompleted tasks") · Todoist help (dates, deadlines, recurring dates) ·
Todoist MCP issues 279 and 776 · Microsoft "Import or subscribe to a calendar in Outlook.com".

## Sources
- Obsidian Calendar: https://github.com/liamcain/obsidian-calendar-plugin
- NotePlan time blocks: https://help.noteplan.co/article/121-time-blocking
- NotePlan, tasks never roll over: https://help.noteplan.co/article/52-part-2-tasks-events-and-reminders
- Logseq task dates: https://github.com/logseq/docs/blob/master/pages/Tasks.md
- Apple Calendar month densities: https://support.apple.com/guide/iphone/change-how-you-view-events-iphfd1054569/ios
- Fantastical entry: https://flexibits.com/fantastical/help/adding-events-and-tasks
- Notion Calendar keys: https://www.notion.com/help/guides/getting-started-with-notion-calendar
- Google's secret address: https://support.google.com/calendar/answer/37648
- Google calendar MCP tools: https://developers.google.com/workspace/guides/mcp-server-tools
- Google sensitive-scope verification: https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification
- Dates and times in feeds: https://devguide.calconnect.org/iCalendar-Topics/Handling-Dates-and-Times
- Not verified from primary sources: Roam, Amplenote, Day One, Craft, Amie, Akiflow; Microsoft Graph was not researched. The
  "calendars as a checklist", "Schedule view" and Amplenote rows are from general knowledge of those products.
