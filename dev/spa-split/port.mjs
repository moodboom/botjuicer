#!/usr/bin/env node
// dev/spa-split/port.mjs: brings a branch that still edited the one-file app.js across the cut (docs/design/spa-modules.md
// 5.6). The cut is a pure function of app.js and the manifest, so the branch's app.js is cut the same way and merged
// module by module (three-way: the app.js before the cut, the branch's app.js, the modules in this checkout).
//   node dev/spa-split/port.mjs <cut-commit> [<branch ref, default HEAD>] [--place <name>=<module> ...]
// The whole procedure is in dev/spa-split/README.md ("Port a branch"). Run it in a checkout whose
// journal-app/dashboard already holds the split app.
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { strip, isModuleSource, readManifest, ROOT, DASH, HERE } from './lib.mjs';
const place = [], pos = [];
for (let i = 2; i < process.argv.length; i++) { if (process.argv[i] === '--place') place.push('--place', process.argv[++i]); else pos.push(process.argv[i]); }
const [cut, ref = 'HEAD'] = pos;
const die = (m) => { console.error('port: ' + m); process.exit(1); };
if (!cut) die('usage: port.mjs <cut-commit> [<branch ref>]');
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
const APP = 'journal-app/dashboard/app.js';
if (!isModuleSource(readFileSync(resolve(DASH, 'app.js'), 'utf8'))) die('journal-app/dashboard/app.js in this checkout is still one closure: take the split files first (README, step 2)');
if (spawnSync('git', ['merge-base', '--is-ancestor', cut + '^', ref], { cwd: ROOT }).status !== 0) die(ref + ' does not contain ' + cut + '^ (the last commit before the cut). First: git merge ' + cut + '^   (an ordinary merge, app.js is one file on both sides)');
const base = git('show', cut + '^:' + APP), theirs = git('show', ref + ':' + APP);
if (isModuleSource(theirs)) die(ref + ' already has a split app.js: nothing to port');
if (base === theirs) { console.log('port: ' + ref + ' did not change app.js since ' + cut + '^: nothing to port'); process.exit(0); }
const T = resolve(ROOT, '.mam/tmp/port'); rmSync(T, { recursive: true, force: true }); mkdirSync(T, { recursive: true });
const man = readManifest();
const here = readdirSync(resolve(DASH, 'app')).filter((f) => /\.js$/.test(f));
const only = here.length === 1 && here[0] === man.core + '.js' ? ['--only', man.core] : []; // the core cut (step 0.4) or the full cut
for (const [name, text] of [['base', base], ['theirs', theirs]]) {
	writeFileSync(resolve(T, name + '.js'), text);
	const r = spawnSync(process.execPath, [resolve(HERE, 'split.mjs'), resolve(T, name + '.js'), resolve(T, name), ...only, ...place], { encoding: 'utf8' });
	if (r.status !== 0) die('the cut of ' + name + ' (' + (name === 'base' ? cut + '^' : ref) + ') failed:\n' + r.stderr + '\n' + (name === 'theirs' ? 'For a new top-level function that sits between two ranges, say where it goes: --place <name>=<module>' : ''));
}
const list = (d) => ['app.js', ...readdirSync(resolve(T, d, 'app')).map((f) => 'app/' + f)];
const files = [...new Set([...list('base'), ...list('theirs')])];
let changed = 0, conflicts = 0;
for (const f of files) {
	const rd = (p) => (existsSync(p) ? strip(readFileSync(p, 'utf8'), p) : '');
	const b = rd(resolve(T, 'base', f)), t = rd(resolve(T, 'theirs', f));
	if (b === t) continue;
	changed++;
	const oursPath = resolve(DASH, f);
	if (!existsSync(oursPath)) { conflicts++; console.log('port: CONFLICT ' + f + ': the branch changed it, and this checkout has no such module any more. Its text: ' + resolve(T, 'theirs', f)); continue; }
	const m = resolve(T, 'merge'); mkdirSync(resolve(m, 'app'), { recursive: true });
	const o = resolve(m, f + '.ours'), bb = resolve(m, f + '.base'), tt = resolve(m, f + '.theirs');
	writeFileSync(o, strip(readFileSync(oursPath, 'utf8'), f)); writeFileSync(bb, b); writeFileSync(tt, t);
	const r = spawnSync('git', ['merge-file', '-p', '-L', 'this checkout', '-L', 'before the cut', '-L', ref, o, bb, tt], { encoding: 'utf8', maxBuffer: 1 << 26 });
	if (r.status < 0 || r.status > 127) die('git merge-file failed on ' + f + ': ' + r.stderr);
	writeFileSync(oursPath, r.stdout);
	if (r.status > 0) { conflicts += r.status; console.log('port: CONFLICT ' + f + ': ' + r.status + ' place(s) marked <<<<<<< in the file'); } else console.log('port: merged ' + f);
}
if (!changed) { console.log('port: the branch changed nothing that the cut moves'); process.exit(0); }
if (conflicts) { console.log('port: ' + conflicts + ' conflict(s). Resolve the marked places, then: node dev/spa-split/fix.mjs && node dev/spa-split/check.mjs'); process.exit(1); }
for (const tool of ['fix.mjs', 'check.mjs']) { const r = spawnSync(process.execPath, [resolve(HERE, tool)], { stdio: 'inherit' }); if (r.status !== 0) process.exit(1); }
console.log('port: ' + changed + ' file(s) carry the branch\'s changes. Now the gate, then git add journal-app/dashboard and commit.');
