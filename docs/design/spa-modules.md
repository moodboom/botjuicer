# Splitting the SPA into modules

> Status: parts of this document are superseded: the rollback modules `pt` and `steps-file` (the ToDo.md editor), `dev/pt-test.sh` and `test/lib/pt.test.js` were removed with the steps-file clean-up of 2026-12-23, since a project's steps are child tasks in the app (`app/steps.js`, `sandbox/bin/mam-task`); the modules as they are today are in the journal-app skill "The SPA's modules".

Status (2026-12-23): steps 0.3, 0.4 and 1 DONE in one commit (the cut: `prep.mjs`, then `split.mjs`; going through the core cut first gives
the same bytes, so it was not shipped as its own state; the cut is commit `ae33476e`). Wave A is merged (5.3) and wave B has run (5.4, with what is left). Step 0.1 BUILT (`dev/spa-split/`, see its README; `acorn` is the one devDependency, the scope analysis is
the tools' own, `check.mjs` is in the gate). Step 0.2 BUILT (the loading change; as decided by the maintainer the module files are
served ONLY to a signed-in member, `Cache-Control: private, max-age=31536000, immutable`, not public as 2.4 first proposed;
`MAM_SPA_INLINE=1` is the way back while app.js is one file). Differences from the plan below: the manifest places statements by
name, not by line (`dev/spa-split/manifest.json`); the dead modules are listed there and the entry imports every other module;
`prep.mjs` is the hand edit of 3.1; `port.mjs` is 5.6 (the branch must first merge the commit before the cut). All line numbers are `journal-app/dashboard/app.js` at commit `1b9c21e`
(14,652 lines, 1,037,721 bytes); they shift with every edit, so each range is also named by its first and last declaration.
The numbers and the table of 2.2 describe the cut. The code today (`check.mjs`, 2026-12-23 after wave B): 42 files (the entry + 41 in `app/`),
25 setters, 40 modules reached from the entry, `pt` + `steps-file` dead. What moved since the cut is listed under the table of 2.2.

## Summary

- **Target:** native ES modules, no build step. The entry stays `journal-app/dashboard/app.js` (in the end: imports + the boot
  section, about 160 lines); 34 area modules live in `journal-app/dashboard/app/` (41 files since wave B). The page loads
  `<script type="module" src="/app/m/<version>/app.js">`; every import is relative, so the version in the path busts the cache
  of all files at once. No import map.
- **The cut is done by a tool, not by hand, and not by agents racing on one file.** A 110-line prototype (appendix B) already
  splits the whole file into 35 modules from a table of line ranges. Result, measured: every file parses, no file has an
  undefined identifier, the graph links in V8, and the module page boots to the same DOM as today's page (75 nodes, 61 class
  sets, 0 errors, both pages against the same stub backend in headless Chromium). So the mechanical split is one commit by one
  agent. Parallel agents work after it, each on its own files.
- **Shared state:** `state` (an object, never reassigned) is exported from `core.js` and used as today. The 34 top-level
  variables that are assigned from another module (25 today, 3.2) keep their place and get a generated setter in the module that declares them
  (`set_autoStart(v)`); readers keep reading the bare name (an import is a live binding). `core.js` imports nothing; its one
  call back into the app goes through a small registry (`lateBound`).
- **Cycles between area modules are allowed** (46 module pairs call each other today). That is safe because the code keeps
  `function` declarations and `var`: both are created for the whole module graph before any module runs, exactly like
  hoisting in today's closure. Two rules make it safe and a checker enforces them (section 4).

## 1. What was measured

### 1.1 How the page loads today

- `server/lib/spa.js` `renderShell()` reads `app.css`, `mascot.js`, `mascot-triggers.js`, `welcome.js`, `term-input.js` and
  `app.js` from `config.dashboardDir` **on every request** and inlines them: one `<style>`, then four `<script nonce>` blocks.
  The shell is 1,314,625 bytes for a new member, sent `no-cache` on every page load (`server/routes/boot.js` `shell()`).
- Version: `appVersion()` = newest mtime (epoch seconds) of those six files, in `BOOT.app_version`, in `GET recents` and
  `GET app-version`. The client only compares it (`initVersionWatch`, `versionSeen`) and prints it as a date (`fmtVersion`): the
  build chip / stale-client logic. No service worker anywhere.
- CSP (`server/lib/csp.js`): `script-src 'self' 'nonce-…'`, `style-src 'self' 'unsafe-inline'`. Same-origin script files are
  already allowed (d3, extension scripts). `X-Content-Type-Options: nosniff` is set on everything.
- Static files: only `/app/vendor/*` (`@fastify/static`, one year, immutable, `?v=<mtime>`).
- Deploy: the image copies `journal-app/` whole (`Dockerfile`: `COPY journal-app ./journal-app`); a live-edit mount replaces
  the directory (`MAM_DASHBOARD_DIR`, `deploy/compose/compose.yml`). A new subdirectory needs no deploy change.
- A hosted site normally sits behind a CDN or reverse proxy that speaks HTTP/2 (h3 offered) and compresses (brotli). The app itself compresses nothing.
- `app.css` is also inlined whole by `server/pages/welcome.js` and `server/pages/legal.js`.

### 1.2 The structure of app.js

One IIFE. 672 top-level bindings: 502 function declarations, 170 variables. 49 `// ----` banners. Function nesting:
502 at depth 1, 486 at depth 2, 157 at depth 3. ES5 style throughout (9 `let`/`const`, 3 arrows, no classes, no
multi-line template literal, no `eval`, no `with`, no inline event handler).

The banners are not module boundaries: "appearance themes" also holds `state`, the mascot, the socket log and the checkpoint
button; "data loads" holds the model registry and account dialogs; "second seat" holds the file tree; "mic" holds `bpAsk`;
"Connect Claude" holds `embedTerminal`. The table in 2.2 cuts by content.

Largest functions: `renderShell` 1,134 (holds Settings and the wizard as inner functions), `projectFileTree` 578,
`renderCalendarView` 483, `showProjectSettings` 471, `renderTodoView` 463, `initUsageWatch` 453, `mountProject` 439,
`renderProjectTodo` 430, `renderChat` 402, `renderGraphView` 398, `embedTerminal` 296.

Used everywhere (references / banner sections that use it): `el` 1426 / 39, `api` 248 / 35, `BP` 244 / 35, `state` 292 / 30,
`toast` 233 / 29, `showView` 67 / 25, `BOOT` 149 / 20, `loadTodos` 32 / 15, `renderTodos` 22 / 13, `renderRecents` 29 / 12,
`bpOverflow` 12 / 12, `loadProjects` 22 / 11, `bpConfirm` 18 / 9, `bpAsk` 11 / 8. After those the curve drops fast: 425 of
the 672 bindings are referenced from a single section, 123 from two.

Densest cross-section traffic, apart from the helpers above: the project view into the model registry and the terminal code
(48 + 29 references), `renderShell` into the settings variables (50, 8 of them writes), Connect Claude into the terminal code
(49), the task view into the split panes (24).

### 1.3 What makes a mechanical split dangerous, and what the measurement says

| Hazard | Measured | Consequence |
|---|---|---|
| Functions used before their definition | Everywhere (502 declarations, free order) | Safe **as long as they stay `function` declarations**: ES modules create them for the whole graph before running anything, cycles included. Never turn one into `const f = …` during the split. |
| Top-level code that runs at load | 48 statements (listeners, `mascotSkinApply()`, `undoStore.load()`, `var BP_MODELS = buildModels()`, two IIFEs, the boot section) | Outside the boot section, none touches a binding of another area except core. No top-level code reads a top-level variable declared later. So load order between area modules does not matter; core first and boot last is enough. |
| Reassigned shared variables | 75 of 170 variables are reassigned; 34 of them from another module of the proposed layout, at 56 places (53 plain `x = …`, two `++`, one `--`) | An importer cannot assign. The owner gets a setter, the 56 places call it. Done by the tool. List in 3.2. |
| Calls in both directions between areas | 272 module-to-module edges, 46 mutual pairs in the proposed layout | Allowed (first row). `core.js` must stay out of every cycle: today `api()` calls `setupRefused` (account). One registry entry fixes it. |
| A `return` at the top level | One, line 20 (the "This address is not secure" card) | Illegal in a module. Becomes a `throw` after the card is drawn (3.1). |
| Inner functions that hide a second file inside a function | `renderShell`: 17 inner functions and two assigned functions (`settingsDraw = function…` 281 lines, `wizardImpl = function…` 186 lines), lines 5808-6763 | Measured: none of them uses a local of `renderShell`, only each other. They can be lifted out unchanged. Not done by the tool; work item A3. |
| `window.*` globals, inline handlers | The app sets only `window.__atFirstMs`, `__atMoveMs`, `__atUndone` (read by the browser suite). It reads `BP_BOOT`, `BPMascot`, `BPMascotTriggers`, `BPWelcome`, `BPTermInput`, `BPExt`, `d3`. No inline handler, no server page calls into app.js. | Nothing to change. The three classic scripts stay classic and inline; they run before a module script does. |
| Suites that call app functions in page scope | None. `dev/cal-e2e/cal-e2e.mjs` (628 evaluate calls) uses the DOM, `window.BP_BOOT`, a patched `window.fetch` and the three counters above. | The browser suite needs no change. It records `Runtime.exceptionThrown` and `console.error` per phase, which is what catches a broken module. |
| Files that cut text out of app.js | `test/lib/preview.test.js` (markers `preview-helpers begin/end`), `test/lib/wikilinks-reduced.test.js` (`WL-PURE-BEGIN/END`), `test/lib/taskState.test.js` (regex on `\tfunction taskState(`), `test/lib/ckGrace.test.js` (anchors `\tfunction ckApply(r) {`, `\tvar POLL_MS = `, `\t// Refresh BOOT.nonce`), `test/lib/shortcuts.test.js` (the `SHORTCUTS` lines), `test/pages/welcome.test.js` (static regex), `test/lib/spa.test.js` (version formula, inline order), `dev/pt-test.sh` (banner text and `^\t// Top pane: a plain-text editor`), `dev/gate.sh` (`node --check` file list) | All nine must change in the same commit as the cut (3.4). Comment-only mentions: `sandbox/bin/mam-ops`, `sandbox/claude/skills/checkpoint/resume.py`, `server/lib/taskState.js`, `server/lib/shortcuts.js`, the skills (journal-app 27 mentions, node-app 15, journal-claw 13, a design document of the unified task 14). |
| Dead code | 7 top-level functions have no reference (as measured; the steps-file ones were deleted with part 4 on 2026-12-23, so `renderProjectTodo` and `ptCycle` are in no file now): `renderProjectTodo` (430 lines), `pickProjectFolder`, `ptCycle`, `wireDrag`, `termSelection`, and the test twins `taskState`, `projectState`. The steps-file helpers (`pt*`, autowrap, 315 lines) are used only by `renderProjectTodo`. | 748 lines are the pre-cutover steps-file editor (the rollback, "part 4"). They move to two files that nothing imports, so the page no longer loads them. Deleting them stays the owner's part-4 decision. |

### 1.4 app.css

1,923 lines, 185,526 bytes, one rule per line, 9 banners, 18 `@media`. Rules were added in time order, not by area: for
example lines 1201-1440 mix the file tree, the new-project dialog, admin, connect and two-step sign-in. Cascade order
matters. So a split by area means moving rules, which can change which rule wins. A split into consecutive slices cannot.

**Done (A11, 2026-12-23):** 10 slices `css/10-base.css` … `css/90-all-tasks.css`, cut at the 9 banners (the file had grown to 1,929 lines, 186,034
bytes); the slices joined are byte-identical to the old file (sha256 `778965eb…7d23332` both), `app.css` is removed, `cssBundle()` falls back to an
`app.css` only in a dashboard directory that has no `css/` (an older tree under `MAM_DASHBOARD_DIR`, which is how `compare.sh` reads the commit before).

**Done (B4, 2026-12-23):** 17 slices by area (new: `12-chat`, `13-steps`, `14-usage`, `15-settings`, `25-sessions-terminals`, `32-project`, `34-files`);
645 rules moved as whole blocks, none changed; 67 dead rules were deleted afterwards. The joined bundle is no longer byte-identical to the old `app.css`.

## 2. Target layout and loading

### 2.1 Files

```
journal-app/dashboard/
  app.js                 the entry: imports + today's boot section (lines 14500-14652)
  app/core.js … usage.js the 34 modules of 2.2 (41 files since wave B: see under the table)
  css/NN-name.css        app.css in ordered slices (work item A11; 17 slices by area since B4)
  mascot.js mascot-triggers.js welcome.js welcome-page.js term-input.js vendor/   unchanged, still classic scripts
dev/spa-split/
  split.mjs              the one-time cut (appendix B), kept until every open branch is ported, then deleted
  fix.mjs                rewrites the import lines and the `export` keywords of app/*.js from what the code uses
  check.mjs              the static gate (section 4)
  manifest.json          appendix A
```

`app.js` stays where it is so the roughly 85 mentions in skills and docs stay true ("app.js boots the app") and a revert of the cut
needs no server change.

### 2.2 The modules

Lines, functions, and what each needs are measured with the manifest of appendix A. "Imports" = names it takes from
non-core modules / from how many modules. "Exports" = names others take from it / how many modules take them. "W" = places
where it assigns a variable another module owns (these become setter calls).

| Module | Ranges (first .. last declaration) | Lines | Fns | Imports | Exports | W | Takes most from |
|---|---|---|---|---|---|---|---|
| `core` | 1-22 `BOOT`, insecure card; 102-123 `BP` .. `bpPendingSends` (holds `state`); 458-612 `maintBanner` .. `isNarrow` (`api`, `refreshNonce`, `goToLogin`, `toast`, `el`, `debounce`, `onReturn`, `preview`, `deferLoading`) | 199 | 12 | 0 (after 3.1) | 17 / 33 | 0 | nothing |
| `theme` | 23-101 `THEME_KEYS` .. theme media listener | 79 | 8 | 1 / 1 | 8 / 2 | 0 | nav |
| `minds` | 124-240 `bpMascotT` .. `refreshHeat`; 346-457 `ckClick` .. `quietTriggers`; 6944-7012 `foldSection`, `renderSessionsPanel`; 13175-13342 `projectForSession` .. `renderSessionsView` | 466 | 26 | 16 / 8 | 23 / 8 | 1 | models, terminal, claude |
| `ui` | 613-781 `outsideFrames` .. `wireResizer` (toolbar overflow, drawer); 4660-4828 `copyText` .. `closeTabRider` (`bpAsk`, `bpConfirm`, `bpPrompt`, `bpWait`) | 338 | 16 | 3 / 2 | 14 / 23 | 0 | shell, terminal |
| `editor` | 782-1036 `CLEAN_KEEP` .. `teardownEditors` | 255 | 14 | 9 / 4 | 10 / 7 | 0 | undo, links |
| `undo` | 1037-1629 `UNDO` .. `renderDiff` (undo, History, Compare) | 593 | 41 | 9 / 6 | 9 / 8 | 0 | data, tasks |
| `links` | 1630-2082 `wlQueryBefore` .. `buildLinksPanel` | 453 | 13 | 8 / 4 | 4 / 3 | 0 | data, tasks |
| `graph` | 2083-2500 `d3Promise` .. `renderGraphView` | 418 | 2 | 4 / 3 | 1 / 1 | 0 | shell |
| `data` | 2501-2550 `loadToday` .. `revSeen`; 2742-2786 `topNameSync` .. `waitForClawGone`; 3099-3100 `repoName`; 8030-8123 `loadArchived` .. `renderProjArchives` | 191 | 14 | 12 / 7 | 18 / 18 | 0 | shell, ui, account |
| `account` | 2551-2741 `bridgeOff` .. `githubLandingNotice`; later also `wizardImpl` out of `renderShell` (A3) | 191 (+193) | 14 | 14 / 8 | 12 / 9 | 2 | claude |
| `models` | 2787-3098 `currentClawSession` .. `loadClawModel` | 312 | 31 | 6 / 3 | 26 / 10 | 0 | terminal, minds |
| `terminal` | 241-345 `ttydLost` .. `watchUpdating`; 3101-3305 `bpTermSeat` .. `readTermInput`; 4126-4438 `buildTermKeys` .. `buildTermAttach`; 5042-5734 `showTermCapture` .. `runProjectSync` (`embedTerminal`) | 1316 | 49 | 46 / 13 | 26 / 16 | 4 | models, ui, panes |
| `files` | 3306-4125 `PV_IMAGE` .. `attachFilesPanel` (starts at the `preview-helpers begin` comment, 3303) | 820 | 19 | 11 / 5 | 4 / 6 | 0 | panes |
| `voice` | 4439-4659 `encodeWav16k` .. `voicePauseBlock` | 221 | 6 | 0 | 4 / 7 | 0 | nothing |
| `claude` | 4829-5041 `claudeLoggedIn` .. `amazonIcon` | 213 | 6 | 7 / 4 | 10 / 7 | 0 | terminal |
| `shell` | 5735-6914 `renderShell`, `renderToday`, `renderProjects` (the tool keeps `renderShell` whole: 1,180 lines); 7013-7259 `TODO_ICON` .. `pollRecents` | 1427, then 471 after A3 | 20 | 45 / 11 | 14 / 18 | 3 | minds, tasks, shortcuts |
| `settings` | 6915-6943 `settingsDraw` .. `stgBlock`; later 5808-6570 out of `renderShell` (A3) | 29 (+763) | 3 | 35 / 14 | 2 / 2 | 2 | shortcuts, theme, data |
| `tasks` | 7260-8029 `TG` .. `renderTodos`; 8124-8137 `contentSearch`; 8248-8271 `taskState`, `projectState`; 13957-13974 `dragId` .. `reorder` | 826 | 64 | 25 / 14 | 15 / 14 | 0 | shell, data |
| `nav` | 8138-8229 `viewTitle` .. `renderRight` (`showView`, `saveView`, `projectOfTask`) | 92 | 7 | 17 / 12 | 7 / 19 | 3 | every view |
| `shortcuts` | 8240-8247 `pressDay`; 8272-8330 `SHORTCUTS` .. `keyTitles` | 67 | 12 | 10 / 5 | 9 / 6 | 0 | calendar |
| `when` | 8230-8239 `CAL_DOW` .. `journalDayNav`; 8331-8606 `calModal` .. `buildDayLine` | 286 | 12 | 14 / 7 | 10 / 6 | 0 | calendar, data |
| `calendar` | 8607-9208 `CAL_OPTS_KEY` .. `renderCalendarView`; 13687-13956 `paintCals` .. `onHotkey` | 872 | 32 | 26 / 10 | 19 / 10 | 0 | shell, when |
| `journal` | 9209-9414 `shiftDate` .. `renderJournalEditor` | 206 | 3 | 25 / 10 | 2 / 3 | 3 | editor, undo |
| `taskview` | 9415-10127 `htmlToText` .. `renderTodoView`; 13490-13686 `createTodo` .. `showNewTodo` | 910 | 13 | 68 / 19 | 6 / 8 | 9 | panes, editor, data, when |
| `panes` | 10128-10349 `SPLIT_RATIO_KEY` .. `dragTodoSplit` | 222 | 13 | 3 / 2 | 16 / 9 | 0 | terminal |
| `chat` | 10350-10817 `renderChat` .. `appendAnswer` | 468 | 4 | 27 / 16 | 1 / 1 | 4 | ui, editor |
| `connect` | 10818-11023 `showIssuesModal` .. `showConnectModel` | 206 | 5 | 2 / 2 | 3 / 3 | 0 | models |
| `project-settings` | 11024-11497 `showProjectSettings` | 474 | 1 | 26 / 10 | 1 / 5 | 0 | data, models, ui |
| `project` | 11498-11937 `mountProject`; 13059-13174 `hostSelValue` .. `renderProjectClaw` | 556 | 4 | 42 / 8 | 4 / 4 | 11 | models, terminal |
| `pt` | 11938-12252 `PT_DIALECTS` .. autowrap (pure, no import at all) | 315 | 20 | 0 | 13 / 1 | 0 | nothing |
| `steps` | 12253-12625 `stepsSync` .. `renderSteps` | 373 | 2 | 7 / 6 | 2 / 2 | 0 | terminal |
| `steps-file` | 12626-13058 `renderProjectTodo` (unreferenced) | 433 | 1 | 26 / 6 | 0 | 3 | pt |
| `manage` | 13343-13489 `pmGroups` .. `pmMove` | 147 | 7 | 9 / 5 | 2 / 2 | 0 | ui, data |
| `usage` | 13975-14499 `fmtVersion` .. `initUsageWatch` | 525 | 3 | 7 / 4 | 2 / 1 | 2 | account, models |
| entry `app.js` | 14500-14652 boot | 154 | 5 | 27 / 9 | 0 | 0 | data, account, shell |

A range starts at the first comment line above its first declaration (the comment belongs to the code under it). The file
names `projset` and `stepsfile` in appendix A are the manifest keys of `project-settings.js` and `steps-file.js`.

**Since the cut (A3, B1, B2, B3; read from the code on 2026-12-23).** The table above is the cut; these top-level names are in another module now:

| Now in | Names (the module of the table in brackets) |
|---|---|
| `term-attach.js` (new, B2) | `bpTermSeat`, `bpSeatChanged`, `projHasSeat2`, `sessSeat`, `seatLabel`, `SEAT2_INFO`, `seat2Intro`, `paneSeat`, `setPaneSeat`, `clawForProject`, `clawUrl`, `startModelFor`, `rememberStartModel`, `tabTruth`, `showBlankDiag`, `watchAttach`, `attachFailed` (`terminal`) |
| `term-embed.js` (new, B2) | `embedTerminal`, `buildTermKeys`, `buildTermAttach`, `wireTermTouchScroll`, `readClipboardImage`, `sendImageToSession`, `pasteTextToSession`, `pasteClipboardToSession`, `wireTermImagePaste`, `wireTermClipboard`, `armTermInput` (`terminal`); `currentClawSession`, `bpStopSession`, `paneSessionEnded`, `clearTermActions` (`models`) |
| `term-watch.js` (new, B2) | `ttydLost`, `wsLog`, `wsLogSend`, `wsLogClose`, `wsHook`, `watchSocket`, `watchUpdating` (`terminal`); `CTX_WINDOW`, `bpCtxPaint`, `bpCtxLast`, `ctxTokens`, `bpTermWatch`, `watchTerminals` (`minds`) |
| `upload.js` (new, B2) | `downscaleImage`, `uploadImage`, `ATTACH_CHUNK`, `uploadRefusal`, `uploadFile` (`terminal`) |
| `terminal.js` (what stays) | `sendTermKey`, `xtermOf`, `termAllText`, `termSelection`, `readTermInput`, `deliverAsk`, `injectTermText`, `showTermCapture` |
| `links-pure.js` (new, B3) | `wlQueryBefore`, `wlFilter` (`links`) |
| `files-pure.js` (new, B3) | the `PV_*` and `FT_*` constants, `pvExt`, `pvKind`, `pvLooksText`, the 12 `ft*` functions (`files`) |
| `task-state.js` (new, B3) | `taskState`, `projectState` (`tasks`) |
| `settings.js` (A3) | `showSettings` and the Settings blocks that were inner functions of `renderShell`; `FAQ`, `showFaq` (`calendar`); `paSize`, `renderProjArchives` (`data`) |
| `account.js` (A3) | `wizardImpl` is assigned at the top level of the module (was inside `renderShell`) |
| `chat.js` | `bpPendingSends` (`core`); `mdToHtml`, `paintMd` (`editor`) |
| `claude.js` | `extractUrls` (`ui`) |
| `data.js` | `waitSandbox` (`project`); `contentSearch` (`tasks`) |
| `editor.js` | `htmlToText` (`taskview`) |
| `files.js` | `amazonLinkInfo`, `amazonIcon` (`claude`) |
| `journal.js` | `journalDayNav` (`when`) |
| `nav.js` | `calCleanup` (`calendar`); `deepLink`, `askFor` (`terminal`) |
| `project-settings.js` | `fillAccessKey` (`taskview`) |
| `project.js` | `showIssuesModal` (`connect`); `bpRecyclePlus`, `runProjectSync` (`terminal`) |
| `shell.js` | `TOP_NAME_FIT`, `cxFit`, `placeCx`, `closeDrawer`, `wireResizer` (`ui`); `fmtVersion`, `initVersionWatch` (`usage`); `extSettings`, `loadExt` (`terminal`) |
| `shortcuts.js` | `onHotkey` (`calendar`) |
| `tasks.js` | `setOrder`, `curTodo`, `toTop`, `toBottom`, `archiveTodo`, `afterOpenAgain`, `deleteTodo`, `closing`, `adoptDay`, `closeTodo` (`calendar`) |
| `ui.js` | `showCopyFallback` (`terminal`); `calModal` (`when`); `paMenu` (`data`); `foldSection` (`minds`) |
| `when.js` | `shiftDate` (`journal`) |

The list with one line per module is in the journal-app skill ("The SPA's modules"). `dev/spa-split/manifest.json`'s `modules` map still describes the
cut (`split.mjs` and `port.mjs` read it), so it places every name of this table in its old module and has no key for the seven new files (`lib.mjs` orders import lines by the map's key
order: a module without a key comes last).

### 2.3 Loading and cache busting

Decision: **a versioned path, relative imports, no import map.**

- The shell ends with `<script type="module" src="/app/m/<v>/app.js"></script>` where `<v>` = `appVersion()`. A module script
  runs after the document is parsed, which is after the three inline classic scripts, and before `DOMContentLoaded`. app.js
  has no `DOMContentLoaded` or `document.currentScript` use.
- `app.js` imports `./app/core.js`; a module imports `./tasks.js`. The browser resolves both under `/app/m/<v>/`, so one
  number in one tag versions every file.
- Why not an import map: it would let a deploy refetch only the changed files, but it needs a generated hash table inline in
  the shell and a rule for every importer. One megabyte (about 300 KB after brotli) refetched per deploy is not worth that.
- The shell also emits one `<link rel="modulepreload" href="/app/m/<v>/app/<name>.js">` per module file, so the browser
  fetches all files at once instead of level by level. Safari older than 17 ignores the tag; nothing depends on it.
- The version stays the newest mtime in epoch seconds (the build chip prints it as a date), now over every `.js` and `.css`
  file in `dashboardDir`, `dashboardDir/app` and `dashboardDir/css`.

### 2.4 The exact server changes

1. `server/lib/spa.js`
   - `moduleFiles()` and `cssFiles()` (planned as one `spaFiles()`): `readdirSync` of `app/` (`.js`) and of `css/` (`.css`),
     sorted. `appVersion()` = newest mtime over the fixed files of `dashboardDir` and those two lists.
   - `renderShell`: drop the `app.js` read and its `<script>` block; add the `modulepreload` links to the head and the module
     tag at the end of the body. The three classic inline scripts and `window.BP_BOOT` stay as they are.
   - `cssBundle()` (with A11): the `css/*.css` files joined in name order, used by `renderShell`, `pages/welcome.js` and
     `pages/legal.js` in place of their `app.css` reads.
2. `server/routes/boot.js`: `GET /app/m/:v/*`. The rest of the path must match `^(app\.js|app/[a-z0-9-]+\.js)$` (anything
   else 404, so no traversal and no other file of the directory); answer the file from `config.dashboardDir` as
   `text/javascript; charset=utf-8` (a module needs the right type, and `nosniff` is on). `Cache-Control`:
   `public, max-age=31536000, immutable` when `:v` equals `appVersion()`, else `no-store` with the current file. The second
   case is a tab that started loading during a deploy: it gets working code and nothing wrong is cached for a year.
   No session check: the code is not a secret (the MIT release is decided, `app.css` is already on the public pages), and a
   public answer lets a CDN serve it. **Open choice**: if the files must stay behind the login until the release,
   use `private` and the session gate; the price is that a CDN does not cache them.
3. `server/lib/csp.js`: no change. `nginx.conf` / `Caddyfile`: no change (`/app/` already goes to the app).
4. `dev/gate.sh`: `node --check` over `journal-app/dashboard/app.js journal-app/dashboard/app/*.js` plus
   `node dev/spa-split/check.mjs`. `package.json`: `acorn` and `eslint-scope` as devDependencies (the image builds with
   `npm ci --omit=dev`, so they never ship). This does not break "no build step": nothing is generated at deploy or at
   run time; the checker only reads.
5. Tests: `test/lib/spa.test.js` (version over the file list; the shell carries the module tag and no inline app code),
   one new route test (the path allow-list, the content type, both cache answers, 404 on `../`). `test/pages/hardening.test.js`
   already skips scripts with `src`.

## 3. The core cut and shared state

### 3.1 What is in core.js

Exactly the three ranges of the `core` row, without `bpPendingSends` (since wave B it is a plain variable of `chat.js`, its only user): `BOOT`, the insecure-context card, `BP`, `lateBound`, `pendingAsk`, `autoResume`,
`autoStart`, `state`, `maintBanner`, `POLL_MS`, `api`, `refreshNonce`, `PENDING`, `bpLoggingIn`,
`goToLogin`, `toast`, `el`, `debounce`, `onReturn`, `fireReturn`, `versionSeen`, `preview`, `deferLoading`, `isNarrow`.
199 lines, 17 names used by 33 modules at the cut (204 lines today).

Not in core, on purpose: `showView` / `renderRight` (they call every view, so they sit in `nav.js` inside the cycle), the
dialogs `bpAsk` / `bpConfirm` / `bpPrompt` and the toolbar overflow (`ui.js`: they reach into the shell and the terminal).

Two hand edits make core legal as a module. Both are made **in the monolith first**, as their own commit, where the
existing suite proves them:

1. `var lateBound = {};` beside `BP`. In `api()`, `setupRefused(data.code)` becomes `lateBound.setupRefused(data.code)`;
   beside `function setupRefused` goes `lateBound.setupRefused = setupRefused;`. (The name `hooks` is taken: the extension
   surface uses it 16 times.) After this, core references nothing outside itself.
2. Line 20: `return;` becomes `throw new Error('insecure context: the app does not start');` once the IIFE is gone. The card
   is drawn first, exactly as now. A throw while core runs stops every module that depends on it, which is all of them: the
   same effect as today's `return`.

### 3.2 Shared mutable state: the mechanism

- **`state`**: one exported object, changed by property (`state.view = …`), never reassigned. 292 references, none changes.
- **Constants and tables** (`BOOT`, `BP`, `SHORTCUTS`, `BP_MODELS`, `sessPanel`, `PT`, …): exported as they are. Objects
  changed in place work across modules without anything.
- **Variables assigned from another module**: the declaring module keeps the `var` and exports a setter
  `export function set_<name>(v) { return <name> = v; }`. The other module writes `set_<name>(value)` and reads the bare
  imported name, which always shows the current value. Generated by the tool; `grep '^export function set_' app/*.js` is
  then the complete list of cross-module mutable state. 34 at the cut, 25 today (2026-12-23, after wave B):
  - late-bound functions (one view installs, others call): `chatSync`, `todoSync`, `dayLineSync`, `journalSync`,
    `topNameSync` (`data.js`), `bpCtxPaint` (`term-watch.js`), `bpSeatChanged` (`term-attach.js`), `bpTermModel` (`models.js`), `usageReload`, `claudePlanHook` (`claude.js`),
    `bpTodoFirst`, `bpTodoSave`, `bpTodoHot` (`panes.js`), `calCleanup` (`nav.js`), `versionSeen` (`core.js`);
  - flags and values: `autoStart`, `autoResume`, `pendingAsk` (`core.js`), `claudeLoggedIn` (`claude.js`),
    `pendMax` (`panes.js`), `themeNow` (`theme.js`), `bpTermSeat` (`term-attach.js`), `bpMascotT`, `bpMascotSeq`, `bpSessFold` (`minds.js`).
  - No setter any more, because the only module that assigns them is now the one that declares them: `bpStopSession`, `currentClawSession`
    (`term-embed.js`), `journalDayNav` (`journal.js`), `settingsDraw`, `settingsCat`, `settingsAsked`, `settingsGo` (`settings.js`), `wizardImpl`
    (`account.js`), `bpPendingSends` (`chat.js`).
- **`lateBound`** in core: the registry for calls from core into the app (one entry now). It is also the tool to cut a
  cycle later if one ever has to go; it is not needed for the 46 mutual pairs that exist.
- **No event bus.** Nothing in the code needs one, and it would turn 56 plain assignments into indirect calls.
- Not chosen: moving the 34 variables (of the cut) into one object (`live.autoStart`). It rewrites 249 references instead of 56 and
  moves declarations away from the code that explains them. It can still be done later per variable.

### 3.3 Why cycles are safe here, and the two rules

When the browser loads the graph it first creates every module's `function` and `var` bindings, then runs the module
bodies in import order. A function in `calendar.js` that calls `showProjectSettings` from `project-settings.js` only needs
that binding to exist when the call happens, which is after boot. That is how the closure works today.

It breaks in exactly two ways, so two rules:

1. **Top-level code of a module (anything outside a function) may use only its own names and core.** Then the order in
   which area modules run cannot matter. True today for every statement outside the boot section.
2. **`core.js` has no import.** Then it always runs first.

And one style rule for the time of the split: top-level `function` stays `function`, top-level `var` stays `var`.
`let`/`const`/arrow at the top level would add a "used before it ran" failure that `var` and `function` do not have.

### 3.4 What changes besides the cut (same commit)

- A helper `test/spa-src.js`: `spaSource()` = `app.js` plus every `app/*.js`, with `import` lines removed and the leading
  `export ` of declarations dropped. The five slicing tests and `dev/pt-test.sh` read that instead of `app.js`, and their
  anchors lose the leading tab (the tool removes one level of indentation). Later (B3) the pure blocks become imports: done, so three tests
  read `spaSource()` today (`shortcuts`, `ckGrace`, `welcome`) and `dev/pt-test.sh` runs `test/lib/pt.test.js`.
- `dev/gate.sh`, `test/lib/spa.test.js`, `test/pages/welcome.test.js` as in 2.4.
- The journal-app skill: file map, "add a module", the two rules, `fix.mjs` / `check.mjs`.

## 4. The tools

All three share one analysis (acorn + eslint-scope: real scopes, so a local variable that shadows a top-level name is never
confused with it). The prototype in appendix B is `split.mjs` minus argument handling.

- `split.mjs <app.js> <manifest.json> <outdir>`: assigns every top-level statement of the IIFE to the module whose range
  holds its first line (with the comment lines above it); adds `export` to the declarations another module uses; writes one
  `import { … } from './x.js'` line per provider; generates the setters and rewrites the foreign writes; removes one tab of
  indentation; writes the boot statements to the entry. It refuses a range that cuts a statement, a multi-line template
  literal (none today), and a write form it does not know. Run time: under a second, so it is re-run on the newest app.js
  until the commit.
- `fix.mjs`: for the files as they are, recomputes each file's import lines and which declarations carry `export`, from the
  names the code uses. Run after moving a function from one module to another. Import lines are therefore never edited by
  hand, and a merge conflict in an import line is resolved by taking either side and running `fix.mjs`.
- `check.mjs` (in the gate), fails on:
  1. a file that does not parse as a module;
  2. an identifier that is neither declared, imported, nor a browser global (the list is in the prototype). This is the
     important one: a missing import is otherwise a `ReferenceError` only when that line runs, and the browser suite does
     not run every line;
  3. an assignment to an imported name;
  4. an import of a name the other file does not export, and a name exported by two files;
  5. rule 1 of 3.3 (top-level code touching another area module) and rule 2 (an import in core);
  6. a top-level `let`, `const` or `class`.
  It also links the graph in V8 without running it (`vm.SourceTextModule`, needs `--experimental-vm-modules`).

## 5. Work plan

Why not "N agents each cut their area out of app.js": it works (a fallback scheme is in 5.5), but the cut itself is
seconds of tool time, while N hand cuts of one file mean N merges, N chances for a missed import, and a file that is half
split for two days. The agents' time is better spent where the tool cannot help: checking each area in a browser, the one
lift out of `renderShell`, the tests, the CSS.

### 5.1 Step 0: serial, one agent (about half a day)

Each sub-step is its own commit and can ship alone.

| # | Work | Acceptance |
|---|---|---|
| 0.1 | `dev/spa-split/` (the three tools from appendix B, the manifest with ranges re-derived on the current file), devDependencies. No product change. | `split.mjs` on current `app.js` into `.mam/tmp/`: `check.mjs` clean, V8 link OK. |
| 0.2 | The loading change of 2.4 with **app.js untouched** (an IIFE is a valid module, its `return` is inside a function). | `npm run gate`; the full browser suite; staging: the shell is about 1 MB smaller, the module answers `immutable`, a second load takes it from cache, the build chip still appears after an edit; then both sites. Check through Cloudflare: `content-type: text/javascript`, `cf-cache-status`, no Rocket Loader rewrite of the tag. |
| 0.3 | The two hand edits of 3.1 in the monolith (edit 2 as `throw` only in 0.4). | gate; suite phases `start`, `settings`. |
| 0.4 | The core cut: `split.mjs` with a two-entry manifest (`core`, everything else). Result: `app/core.js` and `app.js` as one module without the IIFE. Tests of 3.4. | gate with `check.mjs`; the full browser suite; ship to staging and the first site. |

0.4 is the layout the request asked for ("core out, everything else still in one module"). It is a real, shippable state and
the rehearsal of step 1 with the smallest possible manifest.

### 5.2 Step 1: serial, the same agent (two hours plus the suite)

`split.mjs` with the full manifest: 34 modules and the entry in one commit, no hand edit. Moved lines: all 14,652.

Acceptance: `check.mjs` clean; gate; the full browser suite with zero recorded exceptions; the stub-backend comparison of
appendix C (same DOM as the commit before); staging, then the first site. The second site after wave A.

Before this commit: announce it. Work on app.js in other clones either lands before, or is ported after with 5.6.

Revert: one `git revert`. The loader of 0.2 serves the old single file again without a server change.

### 5.3 Wave A: parallel, 12 agents, each in its own worktree, each owning its files

Every agent: read its modules' import lines (what the module really depends on), run its phases of the browser suite, then
exercise by hand in a headless browser the paths the suite does not reach (listed per item), fix what it finds **inside its
own files**, and report anything that belongs in another module. No behaviour change, no renaming, no reformatting.
Moving a function between two owners' files is not done in wave A: it is listed for the integrator (5.4).

| Item | Owns | Lines | Hard? | Check beyond gate + `check.mjs` |
|---|---|---|---|---|
| A1 | `terminal`, `panes`, `models` | 1,850 | Hard: no suite coverage (no sandbox there), iframe and websocket code, 46 imports | Staging with a real sandbox: start a session, type, paste an image, attach a file, maximize / switch pane, model picker, stop; `dev/roll-probe.sh` and the terminal probe after the roll |
| A2 | `files`, `voice`, `claude`, `connect` | 1,460 | Medium: no suite coverage | Staging: file tree (open, preview each kind, rename, move, upload, drop), the microphone, Connect Claude card, Connect a computer / model dialogs |
| A3 | `shell`, `settings`, `account` | 1,650 | **Hard: the only non-mechanical move.** Lift lines 5808-6570 (Settings: `skinBlock` .. `claudeAccountBlock`, `settingsDraw`) out of `renderShell` into `settings.js` and 6571-6763 (`wizardImpl`) into `account.js`; the two assigned functions become top-level `set_settingsDraw(function …)` / `set_wizardImpl(function …)` statements; then `fix.mjs`. Measured: these blocks use no local of `renderShell`. | Suite phases `start`, `settings`, `sidebar`, `s`; by hand: every Settings category, two-step set-up, the first-run wizard on a new account, billing card, mascot lab |
| A4 | `tasks`, `nav`, `data` | 1,110 | Medium | Phases `tree`, `parents`, `names`, `rename`, `sidebar`, `reorder`, `onetask`; by hand: archive lists, search, the last-view restore |
| A5 | `calendar`, `when`, `shortcuts` | 1,225 | Easy: best covered | Phases `a` to `t`, `carry`, `s` |
| A6 | `taskview`, `journal`, `chat` | 1,585 | Medium: `taskview` has 68 imports and 9 setter calls | Phases `taskview`, `onetask`, `stepsx`, `undo`; by hand: a chat question and answer, earlier chat, day navigation |
| A7 | `project`, `project-settings`, `steps`, `manage` | 1,550 | Medium: `project` has 11 setter calls, session half needs a sandbox | Phases `stepsx`, `steps`; staging: project view with a session, both seats, project settings save, manage projects |
| A8 | `editor`, `undo`, `links`, `graph` | 1,720 | Easy | Phases `undo`, `links`; by hand: History and Compare, the graph view, the `[[` palette |
| A9 | `minds`, `usage`, `theme`, `ui` | 1,410 | Medium: polling code, little coverage | By hand: sessions panel and view, checkpoint button states, usage bars, theme and skin change, every dialog kind (`bpAsk`, `bpConfirm`, `bpPrompt`, `bpWait`), toolbar overflow at narrow width |
| A10 | `pt`, `steps-file`, `test/spa-src.js`, `dev/pt-test.sh` | 750 | Easy | `npm test`, `dev/pt-test.sh`; confirm the page does not request the two files |
| A11 | CSS: `css/NN-name.css` + `cssBundle()` (2.4) | 1,923 | Easy as slices | The joined bundle is byte-identical to the old `app.css` (compare sha256); the three pages that inline it render the same |
| A12 | A new phase in the browser suite: open every view type, every Settings category and every dialog once, fail on any recorded exception | new code | Medium; agree the file and the phase name with the agent that is rebuilding the suite | The phase passes on the commit before the cut and on the cut |

Conflicts: none by construction for A1-A10 (disjoint files) except generated import lines and `export` keywords when A3
runs `fix.mjs`; those are resolved by re-running `fix.mjs`. A11 touches `spa.js` and two page files, which nobody else
touches after step 0. A12 touches only the suite.

Merge order: A10, A11, A12 any time; A5, A8 first of the module owners (best covered, they prove the routine); A3 last
(it changes two other files' import lines). The integrator (the step-0 agent) merges one at a time, runs `fix.mjs`,
`check.mjs` and the gate after each merge, and the full browser suite once per batch of merges, not per merge.

**Wave A as run (2026-12-23): no agent found anything the cut broke.** Each compared its modules line by line with the file before the cut
and walked its paths in a browser on both. Merged into `main` and live: A11 (the stylesheet is `css/NN-name.css`, joined by `cssBundle()`), A12
(suite phase `views`: every view, Settings category and dialog once, fails on any page error; findings it cannot fail on sit in its `KNOWN`
table), and the older faults the walks turned up, fixed by their owners (clipboard rejection, pane hotkeys in a task with a folder, the history
window's focus, calendar find at phone width, the chat after a failed turn, cross-tab sync of a task with a folder, the Sessions view as last
view, poll chains piling up in `minds.js`, focus lost when the toolbar overflow re-fits). A3 was merged later the same day (`543cabeb`: the lift out of `renderShell`
into `settings.js` and `account.js`, plus `themeApply()` at boot, the broken Settings category "This site" and Esc on the import menu). The agents' full reports, with the functions
that sit in the wrong module (the input of B1) and the steps that need a real workspace (never run), were kept with the
maintainer's private notes. The phases `files`, `voice`, `claude`, `connect`, `manage` and `psettings` were written the same evening (289 checks with `views` and
`ctrlenter`; what each cannot cover without a real workspace, and two faults it documents as KNOWN, are in those notes too).

### 5.4 Wave B: parallel, 5 agents (after wave A is merged): RUN 2026-12-23

| Item | Work | Lines | Note |
|---|---|---|---|
| B1 | Integrator, serial: the cross-owner moves reported in wave A (a function that sits in the wrong module), each = move the text, `fix.mjs` | small | Must be one agent: every move touches two files |
| B2 | `terminal.js` (1,316) into `terminal.js`, `term-attach.js` (4126-4438), `term-embed.js` (5042-5734), `term-watch.js` (241-345) | 1,316 | Text moves inside one owner's area + `fix.mjs`; check as A1 |
| B3 | The pure blocks become modules that node tests import instead of slicing: `WL-PURE` (in `links`), `preview-helpers` (in `files`), `taskState` / `projectState` (in `tasks`), `pt`; retarget the five tests | ~450 | Each block has no import today (measured), so node can load it |
| B4 | CSS by area, one area per commit, starting with the areas that have a banner (calendar 1439-1662, task view 1663-1734, undo 1735-1798, tasks 1799-1923, wizard 1118-, links and graph 891-) | 1,923 | Moving a rule changes cascade order: before / after screenshots of the affected screens, light and dark |
| B5 | Docs: journal-app, node-app, journal-claw skills and `CLAUDE.md` name the module of each function they mention | text | After B1, so the names are final |

**Wave B as run (2026-12-23), one line each:**
- B1 done: 24 functions moved to the module they belong to, seven setters became plain assignments (the moves are in the table under 2.2).
- B2 done: `terminal.js` is `terminal.js` (talking to a terminal frame), `term-attach.js`, `term-embed.js`, `term-watch.js` and `upload.js`; `deepLink` / `askFor` went to `nav.js`, `loadExt` / `extSettings` to `shell.js`, `bpRecyclePlus` / `runProjectSync` to `project.js`; 25 setters. The line ranges of the B2 row above were the plan, not what was cut.
- B3 done: the pure blocks are `links-pure.js`, `files-pure.js`, `task-state.js` and `pt.js`, imported by node tests (details below).
- B4 done: the stylesheet is 17 slices by area in `journal-app/dashboard/css/` (1.4); 67 dead rules were deleted afterwards.
- B5 done (this pass): `CLAUDE.md`, the journal-app, node-app, journal-claw and journal-chat skills, this document and `dev/spa-split/README.md` name the module each function is in now; `dev/pt-test-body.js` is deleted.

**Done (B3, 2026-12-23):** the four blocks are modules that node tests import: `app/links-pure.js` (`test/lib/wikilinks-reduced.test.js`),
`app/files-pure.js` (`test/lib/preview.test.js`), `app/task-state.js` (`test/lib/taskState.test.js`) and `app/pt.js`, which was a module
already (`test/lib/pt.test.js`, the old `dev/pt-test-body.js` (deleted in B5) as 25 node test cases; `dev/pt-test.sh` runs that file). `manifest.json` has a
`pure` list for them (`fix.mjs` exports every top-level declaration, `check.mjs` rule 11; `dev/spa-split/README.md` "Pure modules"), so the
manifest stays. `test/spa-src.js` still serves three tests whose code cannot load in node: `shortcuts`, `ckGrace`, `welcome`.

**What is left.** Serial, one agent: delete `split.mjs` and the manifest's split-only parts (the ranges inside `modules`; the keys of `modules` stay
because `lib.mjs` takes the order of the import lines from them, and `entry`, `core`, `dead` and `pure` stay for `fix.mjs` and `check.mjs`) once no
open branch predates the cut; keep `fix.mjs` and `check.mjs`.
NOT yet (2026-12-23, `git branch --no-merged main` against the cut `ae33476e`): most of the unmerged local branches fork from before the cut, and four of
those change the one-file `app.js` (three of them also change `app.css`, which is gone: that part is ported by hand). Each is ported with `port.mjs`
(5.6) or dropped first. Whether their work already reached main another way was not checked.

### 5.5 What cannot be parallel

- Step 0 and step 1: they rewrite the whole file.
- Anything in `core.js`: one owner (the integrator). Every module imports it.
- B1: moves between two owners' files.
- A3 against the other owners is parallel in files but not in import lines; that is why it merges last.

If the maintainer still wants areas cut out of app.js one by one by parallel agents instead of step 1, this scheme merges
cleanly (tried in a throwaway repository: two branches deleting neighbouring ranges merge without conflict when one
unchanged line stays between them, and conflict when none does):

- step 0 puts `export` on every top-level declaration of app.js, a marker comment line at every range boundary of the
  manifest, an empty file per future module, a barrel `app/all.js` (`export * from` every module and `../app.js`), and in
  app.js one line `import {} from './app/all.js'; // slot <module>` per module with a comment line between slots;
- an agent deletes only the lines between its two markers, writes them to its file with one
  `import { … } from './all.js'` line, and fills only its own slot; nobody edits another line of app.js;
- because every import goes through the barrel, a name moving from app.js to a module changes no importer.

It costs a barrel that has to be removed again and two days of a half-split file. Not recommended.

### 5.6 Porting a branch that edited app.js before the cut

The cut is a pure function of (app.js, manifest), so a three-way merge per module works:

```
git show <cut-commit>^:journal-app/dashboard/app.js > .mam/tmp/port/base.js
git show <branch>:journal-app/dashboard/app.js      > .mam/tmp/port/theirs.js
node dev/spa-split/split.mjs .mam/tmp/port/base.js   dev/spa-split/manifest.json .mam/tmp/port/base
node dev/spa-split/split.mjs .mam/tmp/port/theirs.js dev/spa-split/manifest.json .mam/tmp/port/theirs
for f in .mam/tmp/port/theirs/*.js; do git merge-file journal-app/dashboard/app/$(basename $f) .mam/tmp/port/base/$(basename $f) $f; done
node dev/spa-split/fix.mjs && node dev/spa-split/check.mjs
```

A branch that added lines shifts the ranges: use line ranges re-derived for `theirs.js` (the manifest names each range by
its first and last declaration for this). Agent worktrees that exist at the time of a cut: ask what they hold before step 1.

## 6. What not to do

- Do not change behaviour, rename, reformat or "modernise" in the same commits. The value of the cut is that moved code is
  byte-identical apart from one tab and 56 setter calls, so a diff of moved lines proves it.
- Do not turn top-level `function` into arrow / `const`, or `var` into `let` / `const` (3.3).
- Do not hand-write or hand-fix import lines (`fix.mjs`). Do not give `core.js` an import.
- Do not add a bundler, a transpiler, an import map or a second front-end dependency.
- Do not break up the giant functions (`renderTodoView`, `projectFileTree`, `mountProject`, `renderChat`, …) now. Each is
  one closure over dozens of locals; splitting them is design work per function with no mechanical check. The one exception
  is A3, where the measurement shows the inner functions share nothing with their parent.
- Do not delete the rollback code (`pt.js`, `steps-file.js`) or the five unreferenced functions as part of the split.
- Do not move CSS rules between files in the same step as slicing (A11 is byte-identical, B4 is not).
- Do not run several full browser suites at once on a host that is short of memory; one full run per merge batch.

## 7. Risks that are not ruled out

1. **A path nothing exercises.** The static check removes the main failure of such a split (a name that is not imported).
   What it cannot see is behaviour that depends on timing: the app now starts after the document is parsed, from files,
   instead of inline. The boot comparison and the suite cover the start and the tested views. Terminals, file tree, voice,
   Connect Claude and the usage bars have no suite coverage and depend on the manual checks of A1, A2, A9.
2. **The edge.** Not tested from here: that a CDN in front of the site passes module files with the right content type and caches them by
   our header, that no script rewriting is on at the CDN, and how the first load of 35 files feels on a phone on a slow
   line (HTTP/2 and preload should make it one round trip; today it is one 1.3 MB document). Step 0.2 ships the loading
   change alone, with app.js unchanged, to find this out before any code moves.
3. **Work in flight.** Any branch that edits app.js across the cut needs 5.6. A feature freeze on app.js between the
   announcement and step 1 is the cheap way; step 1 is short.
4. Only Chromium was used for the proof. Module cycles with `function` and `var` are standard, but Safari on iOS was
   not run; A12 or a manual pass should include it.
5. A tab that is open across the deploy keeps running its old, complete graph (modules are loaded once). A tab that
   *starts loading* during a deploy can get mixed files; they are current code served `no-store`, and the stale-client
   chip then asks for a reload. Not tested.
6. The insecure-context card now ends in an uncaught error in the console (3.1). Harmless, but a suite that asserts "no
   console error" on a plain-http page would need to know.
7. `fix.mjs` and `check.mjs` are new code on two small dev packages. If the maintainer rejects devDependencies, the fallback is
   the same scripts run with `npx` in the gate, or checking the graph by loading it in headless Chromium; both are slower.

## Appendix A: the manifest (line ranges at `1b9c21e`)

```json
{
 "core":      [[1,22],[102,123],[458,612]],
 "theme":     [[23,101]],
 "minds":     [[124,240],[346,457],[6944,7012],[13175,13342]],
 "ui":        [[613,781],[4660,4828]],
 "editor":    [[782,1036]],
 "undo":      [[1037,1629]],
 "links":     [[1630,2082]],
 "graph":     [[2083,2500]],
 "data":      [[2501,2550],[2742,2786],[3099,3100],[8030,8123]],
 "account":   [[2551,2741],[6571,6763]],
 "models":    [[2787,3098]],
 "terminal":  [[241,345],[3101,3305],[4126,4438],[5042,5734]],
 "files":     [[3306,4125]],
 "voice":     [[4439,4659]],
 "claude":    [[4829,5041]],
 "shell":     [[5735,5807],[6764,6914],[7013,7259]],
 "settings":  [[5808,6570],[6915,6943]],
 "tasks":     [[7260,8029],[8124,8137],[8248,8271],[13957,13974]],
 "nav":       [[8138,8229]],
 "shortcuts": [[8240,8247],[8272,8330]],
 "when":      [[8230,8239],[8331,8606]],
 "calendar":  [[8607,9208],[13687,13956]],
 "journal":   [[9209,9414]],
 "taskview":  [[9415,10127],[13490,13686]],
 "panes":     [[10128,10349]],
 "chat":      [[10350,10817]],
 "connect":   [[10818,11023]],
 "projset":   [[11024,11497]],
 "project":   [[11498,11937],[13059,13174]],
 "pt":        [[11938,12252]],
 "steps":     [[12253,12625]],
 "stepsfile": [[12626,13058]],
 "manage":    [[13343,13489]],
 "usage":     [[13975,14499]],
 "boot":      [[14500,14653]]
}
```

The ranges 5808-6570 and 6571-6763 lie inside `renderShell` (5736-6869). The tool assigns a statement by its first line, so
all of `renderShell` lands in `shell`; those two ranges are the plan for A3.

## Appendix B: the prototype of `split.mjs` (ran on `1b9c21e`: 35 modules, 56 write sites rewritten, 34 setters, static check clean, V8 link OK for the 33 modules the entry reaches; `pt` and `stepsfile` are imported by nothing)

Needs `acorn` and `eslint-scope`. Run: `node --experimental-vm-modules proto.mjs <app.js> <manifest.json> <outdir>`.
A working copy with its `node_modules`, the analysis script used for every number in this document (`ana.mjs`: modes
`sections`, `writes`, `rank`, `matrix`, `need`, `toplevel`, `tdz`, `loadtime`, `inner`, `range`, `verify`, `table`) and the
generated modules is in this clone under `.mam/tmp/ana/` (not in git; this listing is the copy that stays).

```js
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import vm from 'node:vm';
import * as acorn from 'acorn';
import { analyze } from 'eslint-scope';

const [file, mfile, out] = process.argv.slice(2);
let src = readFileSync(file, 'utf8');
{ // the hand edit of 3.1 (here under the name `hooks`; the plan names it `lateBound`): core must import nothing
  const a = "\tvar BP = BOOT.restRoot + 'bp/v1/';"; if (!src.includes(a)) throw new Error('anchor BP');
  src = src.replace(a, a.replace('\tvar BP', '\tvar hooks = {}, BP'));
  const b = "{ setupRefused(data.code); return PENDING; }"; if (!src.includes(b)) throw new Error('anchor api');
  src = src.replace(b, "{ hooks.setupRefused(data.code); return PENDING; }");
  const c = "\tfunction setupRefused(code) {"; if (!src.includes(c)) throw new Error('anchor setupRefused');
  src = src.replace(c, "\thooks.setupRefused = function (code) { return setupRefused(code); };\n" + c);
}
const groups = JSON.parse(readFileSync(mfile, 'utf8'));
const groupOf = (line) => { for (const [g, rs] of Object.entries(groups)) for (const [a, b] of rs) if (line >= a && line <= b) return g; return '?'; };
const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', locations: true, ranges: true });
const sm = analyze(ast, { ecmaVersion: 2022, sourceType: 'script' });
const iife = ast.body.find((s) => s.type === 'ExpressionStatement' && s.expression.type === 'CallExpression').expression.callee;
const top = sm.acquire(iife);
const body = iife.body.body;
const stmtOf = (pos) => body.find((s) => pos >= s.range[0] && pos < s.range[1]);
const gOfPos = (pos) => groupOf(stmtOf(pos).loc.start.line); // a statement belongs whole to the group of its first line

const edits = [];
const exported = new Set();
// the one top-level return
(function walk(n) { if (!n || typeof n.type !== 'string') return; if (/Function/.test(n.type) && n !== iife) return; if (n.type === 'ReturnStatement') edits.push({ start: n.range[0], end: n.range[1], text: "throw new Error('insecure');" }); for (const k of Object.keys(n)) { const c = n[k]; if (Array.isArray(c)) c.forEach(walk); else if (c && typeof c.type === 'string') walk(c); } })(iife);

// parents, to find the assignment node of a write reference
const parent = new Map();
(function walk(n, p) { if (!n || typeof n.type !== 'string') return; parent.set(n, p); for (const k of Object.keys(n)) { const c = n[k]; if (Array.isArray(c)) c.forEach((x) => walk(x, n)); else if (c && typeof c.type === 'string') walk(c, n); } })(ast, null);

const imports = {}; const setters = {}; let nWrites = 0; const odd = [];
for (const v of top.variables) {
  if (v.name === 'arguments' || !v.defs[0]) continue;
  const dpos = v.defs[0].name.range[0]; const dg = gOfPos(dpos);
  const exportable = ['FunctionDeclaration', 'VariableDeclaration'].includes(stmtOf(dpos).type);
  for (const r of v.references) {
    const rg = gOfPos(r.identifier.range[0]);
    if (rg === dg) continue;
    if (!exportable) { odd.push(v.name + ' (declared inside a block) used from ' + rg); continue; }
    ((imports[rg] = imports[rg] || {})[dg] = imports[rg][dg] || new Set()).add(v.name); exported.add(stmtOf(dpos));
    if (r.isWrite() && !r.init) {
      nWrites++;
      const p = parent.get(r.identifier); const set = 'set_' + v.name;
      (setters[dg] = setters[dg] || new Set()).add(v.name); imports[rg][dg].add(set);
      if (p.type === 'AssignmentExpression' && p.left === r.identifier) {
        if (p.operator === '=') { edits.push({ start: p.range[0], end: p.right.range[0], text: set + '(' }); edits.push({ start: p.range[1], end: p.range[1], text: ')' }); }
        else { edits.push({ start: p.range[0], end: p.right.range[0], text: set + '(' + v.name + ' ' + p.operator.slice(0, -1) + ' (' }); edits.push({ start: p.range[1], end: p.range[1], text: '))' }); }
      } else if (p.type === 'UpdateExpression') {
        const op = p.operator[0];
        edits.push({ start: p.range[0], end: p.range[1], text: p.prefix ? set + '(' + v.name + ' ' + op + ' 1)' : '(' + set + '(' + v.name + ' ' + op + ' 1) ' + (op === '+' ? '-' : '+') + ' 1)' });
      } else odd.push('write form ' + p.type + ' for ' + v.name + ' at ' + r.identifier.loc.start.line);
    }
  }
}
for (const s of exported) edits.push({ start: s.range[0], end: s.range[0], text: 'export ' });
edits.sort((a, b) => a.start - b.start || a.end - b.end);
const slice = (a, b) => { let o = '', p = a; for (const e of edits) { if (e.start < a || e.start >= b) continue; o += src.slice(p, e.start) + e.text; p = e.end; } return o + src.slice(p, b); };

const texts = {}; let prevEnd = iife.body.range[0] + 1;
for (const s of body) {
  const g = groupOf(s.loc.start.line);
  let t = slice(prevEnd, s.range[1]); // from the end of the statement before: the comment lines above come along
  for (const e of edits) if (e.start === s.range[1] && e.end === s.range[1]) t += e.text; // the ")" of a setter call that ends the statement
  texts[g] = (texts[g] || '') + t; prevEnd = s.range[1];
}
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
const names = Object.keys(groups);
for (const g of names) {
  const imp = Object.entries(imports[g] || {}).sort((a, b) => (a[0] === 'core' ? -1 : b[0] === 'core' ? 1 : names.indexOf(a[0]) - names.indexOf(b[0]))).map(([from, set]) => `import { ${[...set].sort().join(', ')} } from './${from}.js';`).join('\n');
  const set = [...(setters[g] || [])].map((n) => `export function set_${n}(v) { return ${n} = v; }`).join('\n');
  const dedent = (t) => t.replace(/^\t/gm, ''); // safe only while no template literal spans lines (0 today): refuse otherwise
  writeFileSync(out + '/' + g + '.js', (imp ? imp + '\n' : '') + dedent(texts[g] || '') + '\n' + (set ? set + '\n' : ''));
}
console.log('modules', names.length, '| cross-module write sites rewritten', nWrites, '| setters', Object.values(setters).reduce((a, s) => a + s.size, 0), '| odd:', odd.join('; ') || 'none');

// the checks of check.mjs: (1) parse, (2) no undefined identifier, (3) no write to an import, core imports nothing
const BROWSER = new Set('AbortController Array ArrayBuffer Boolean ClipboardEvent DOMParser DataTransfer DataView Date Error Event FileReader Float32Array Image Infinity IntersectionObserver Intl JSON Math MutationObserver NodeFilter Number Object Promise RegExp ResizeObserver Set String TextDecoder URL URLSearchParams Uint32Array Uint8Array WebSocket atob btoa cancelAnimationFrame clearInterval clearTimeout console decodeURIComponent document encodeURIComponent fetch getComputedStyle history indexedDB isFinite isNaN localStorage location matchMedia navigator parseFloat parseInt performance requestAnimationFrame sessionStorage setInterval setTimeout undefined window'.split(' '));
let bad = 0;
for (const g of names) {
  const code = readFileSync(out + '/' + g + '.js', 'utf8');
  let a; try { a = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', ranges: true, locations: true }); } catch (e) { bad++; console.log('PARSE FAIL', g, e.message); continue; }
  const s2 = analyze(a, { ecmaVersion: 2022, sourceType: 'module' });
  const free = [...new Set(s2.globalScope.through.map((r) => r.identifier.name))].filter((n) => !BROWSER.has(n));
  if (free.length) { bad++; console.log('UNDEFINED in', g, free.join(' ')); }
  const mod = s2.globalScope.childScopes[0];
  for (const v of mod.variables) if (v.defs[0] && v.defs[0].type === 'ImportBinding' && v.references.some((r) => r.isWrite())) { bad++; console.log('WRITE TO IMPORT in', g, v.name); }
}
if (imports.core) { bad++; console.log('CORE IMPORTS', JSON.stringify(Object.keys(imports.core))); }
console.log('static check:', bad ? bad + ' problems' : 'clean');

// link in V8 without running anything (a missing or doubled export fails here)
const cache = new Map();
const load = (name) => { if (!cache.has(name)) cache.set(name, new vm.SourceTextModule(readFileSync(out + '/' + name, 'utf8'), { identifier: name })); return cache.get(name); };
try {
  const entry = load('boot.js');
  await entry.link((spec) => load(spec.replace('./', '')));
  console.log('V8 link: OK,', cache.size, 'modules, status', entry.status);
} catch (e) { console.log('V8 link FAILED:', e.message); }
```

What `split.mjs` still needs over this: the entry written as `../app.js` with `./app/…` import paths, the names
`lateBound` and the real file names, ranges given by declaration name, the refusals listed in section 4, and the top-level
rule of 3.3 as a check (the analysis exists as `ana.mjs loadtime`).

## Appendix C: the boot comparison

Render the real shell for a throwaway member (`renderShell(bootPayload(user, session))`, as `test/lib/spa.test.js` does),
write it twice into the directory of generated modules: once as it is, once with the inline app script replaced by
`<script type="module" src="./boot.js">`. Serve the directory with a static server (every API call answers 404 in both
pages), open both in headless Chromium, and after 2.5 s record: uncaught errors and rejected promises, the number of
elements under `#bp-app`, the set of class names, the visible text. Result on `1b9c21e`, both pages: 0 errors, 75 elements,
61 class sets, the same text (top bar, TASKS, SESSIONS, usage slot). It proves parsing, linking, the load order and
`renderShell`; it does not prove any view behind an API call, which is what the browser suite is for.
