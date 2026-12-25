#!/usr/bin/env node
// dev/spa-split/fix.mjs: after the cut, rewrites the generated parts of the modules from what the code uses: the import
// lines, the `export` in front of declarations, and the setters (an assignment to another module's variable becomes
// set_<name>(…), and the owner gets the setter). Run it after moving a function from one module to another, after a
// merge that touched import lines, and in the port recipe (dev/spa-split/README.md). Import lines are never edited by hand.
//   node dev/spa-split/fix.mjs [<dir>]     <dir> holds app.js and app/*.js; default journal-app/dashboard
//   --check                                write nothing; exit 1 if a file would change (the gate uses this through check.mjs)
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readManifest, readSet, strip, link, DASH } from './lib.mjs';
const args = process.argv.slice(2), checkOnly = args.includes('--check');
const dir = resolve(args.filter((a) => !/^--/.test(a))[0] || DASH);
const man = readManifest();
let set;
try { set = readSet(dir, man); } catch (e) { console.error('fix: ' + e.message); process.exit(1); }
const res = link(set.map((m) => ({ name: m.name, file: m.file, text: strip(m.text, m.file) })), man);
let changed = 0;
for (const f of res.files) {
	const old = set.find((m) => m.name === f.name).text;
	if (f.text !== old) { changed++; if (!checkOnly) writeFileSync(resolve(dir, f.file), f.text); console.log('fix: ' + (checkOnly ? 'would change ' : 'rewrote ') + f.file); }
}
if (res.problems.length) { console.error('fix: ' + res.problems.length + ' problem(s):\n  ' + res.problems.join('\n  ')); process.exit(1); }
console.log('fix: ' + res.files.length + ' files, ' + changed + (checkOnly ? ' would change' : ' rewritten') + ', ' + res.stats.writes + ' new setter call(s)');
process.exit(checkOnly && changed ? 1 : 0);
