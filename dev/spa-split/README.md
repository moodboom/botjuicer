# dev/spa-split: the tools of the SPA module split

Plan and rules: `docs/design/spa-modules.md`. The parser is the devDependency `acorn` (`npm ci` installs it; the image
builds without it), the scope analysis is in `lib.mjs`. `check.mjs` also links the graph in V8 when run as
`node --experimental-vm-modules dev/spa-split/check.mjs` (the gate does).

| File | What it does |
|---|---|
| `manifest.json` | The module map: which top-level statement of app.js goes to which module, by name (no line numbers). Also the lists `dead` (nothing imports them, the page never loads them) and `pure` (see below). |
| `prep.mjs` | The hand edit of step 0.3 (`lateBound`, so core imports nothing), as a command. Run on the one-file app.js. |
| `split.mjs` | The cut. Refuses, with nothing written, a statement the map does not place, an anchor that is gone or double, and anything a module cannot keep. |
| `fix.mjs` | After the cut: rewrites import lines, `export` keywords and setters from what the code uses. Never edit those by hand. |
| `check.mjs` | The static gate (11 rules, listed on top of the file). Exits 0 with a note while app.js is still one closure. |
| `port.mjs` | Brings a branch that edited the one-file app.js across the cut. |
| `walk.mjs`, `compare.sh` | Open every view and click every button once on two dashboard directories; diff pages and errors. `walk.mjs` pins the theme mode to dark: two walks that straddle a Clock-theme slot change differed in every step. |
| `term-walk.mjs`, `term-walk.sh` | The terminal area of a task with a folder (`app/terminal.js`, `term-attach.js`, `term-embed.js`, `term-watch.js`, `upload.js`, `panes.js`, `models.js`) against a throwaway server without a workspace: a fake terminal frame records what reaches it. `term-walk.sh <name> <checkout root> [1\|2\|3]` writes `.mam/tmp/term-walk/<name>/transcript.txt`; diff two checkouts' transcripts. |
| `shim.sh` | Dry run only: a dashboard directory that loads a split app on a server that still inlines app.js. |

## The cut (done 2026-12-23; kept so a branch can be ported and the cut can be run again on a newer one-file app.js)

```
node dev/spa-split/prep.mjs                      # step 0.3, once (says "already applied" after that)
node dev/spa-split/split.mjs --only core         # step 0.4: app/core.js + app.js as one module
node dev/spa-split/split.mjs                     # step 1: all modules (from the closure or from the 0.4 state: same bytes)
node dev/spa-split/check.mjs
```

`split.mjs` works in place on `journal-app/dashboard`; with `<app.js> <outdir>` it cuts a copy. `--list` prints where
every statement goes and writes nothing. A second run says the file is cut already and changes nothing. If it stops
with "not placed by the manifest", a top-level statement was added between two ranges: give it a place in
`manifest.json` (extend a range or add one) and run again.

## Dry run (nothing in the tracked tree changes)

```
D=$PWD/.mam/tmp/split; mkdir -p $D/mono && cp -r journal-app/dashboard/. $D/mono/
cp journal-app/dashboard/app.js $D/app.js && node dev/spa-split/prep.mjs $D/app.js
node dev/spa-split/split.mjs $D/app.js $D/out && node dev/spa-split/check.mjs $D/out
bash dev/spa-split/shim.sh $D/out $D/shim                       # only while the server still inlines app.js
bash dev/spa-split/compare.sh $D/mono $D/shim $D/cmp            # about 10 minutes per directory: run it in the background
```

After step 0.2 the shim is not needed: compare a `git worktree` of the commit before the cut with the checkout.

## Port a branch that edited the one-file app.js

`<cut>` is the commit of the cut on main (step 0.4, or step 1 if the branch is older than both: the tool cuts the
branch's file the way this checkout is cut).

```
git checkout <branch>
git merge <cut>^                      # 1. everything before the cut: an ordinary merge, app.js is one file on both sides
B=$(git rev-parse HEAD)               #    the branch with its own app.js, to port from
git merge --no-commit main            # 2. stops with a conflict in journal-app/dashboard/app.js
git checkout main -- journal-app/dashboard/app.js journal-app/dashboard/app    # take main's split files
node dev/spa-split/port.mjs <cut> $B  # 3. cuts both one-file versions, merges module by module, runs fix + check
npm run gate && git add journal-app/dashboard && git commit
```

If the branch added a top-level function between two ranges of the manifest, the tool stops and names it: run it
again with `--place <name>=<module>`. A conflict is marked in the module file (`<<<<<<<`); resolve it there, then `node dev/spa-split/fix.mjs &&
node dev/spa-split/check.mjs`. Conflicts in import lines cannot happen: the merge runs on the files without their
generated lines and `fix.mjs` writes them again. A function that main moved to another module after the cut shows as a
conflict in the old module: put the branch's change into the new one by hand.

## After the cut: moving code

Move the text, then `node dev/spa-split/fix.mjs && node dev/spa-split/check.mjs`. Rules the check enforces: core imports
nothing; code that runs while a module loads touches only its own module and core; top-level `function` stays
`function` and `var` stays `var`; a variable another module assigns is assigned through its `set_<name>`.

The modules today (41 files in `app/` + the entry; one line each in the journal-app skill, "The SPA's modules"): the 34 of the cut, plus `term-attach`,
`term-embed`, `term-watch` and `upload` (cut out of `terminal` in wave B2; `terminal` keeps the code that talks to a terminal frame) and the pure
modules `links-pure`, `files-pure`, `task-state`. `manifest.json`'s `modules` map still describes the cut: it has no key for those seven and places the
names that moved since (the table under 2.2 of `docs/design/spa-modules.md`) in their old module; only `split.mjs` and `port.mjs` read its ranges.

## Pure modules (node tests import them)

A module on the `pure` list of `manifest.json` imports nothing and uses no global that node lacks (`window`, `document`),
so a node test loads the file as it is: `import { wlFilter } from '../../journal-app/dashboard/app/links-pure.js'`. Today:
`links-pure` (the [[ palette's filter), `files-pure` (the Files panel's and the preview's helpers) and `task-state`
(`taskState`, `projectState`). `fix.mjs` puts `export` on EVERY top-level
declaration of a pure module, because a test may use a name no other module does; `check.mjs` rule 11 fails when one
gains an import or a browser global. To test a block of the page in node: move it into a module of its own, add the name
to `pure`, run `fix.mjs` and the check, import it in the test. A test that cuts text out of the SPA (`test/spa-src.js`) is
for code that cannot load in node.
