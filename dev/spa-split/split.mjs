#!/usr/bin/env node
// dev/spa-split/split.mjs: the one-time cut of journal-app/dashboard/app.js (one closure) into ES modules.
// Plan: docs/design/spa-modules.md. The cut is a pure function of (app.js, manifest.json): run it again on a newer app.js
// and the result follows.
//
//   node dev/spa-split/split.mjs                         cut journal-app/dashboard/app.js IN PLACE (app.js + app/*.js)
//   node dev/spa-split/split.mjs <app.js> <outdir>       cut a copy: writes <outdir>/app.js and <outdir>/app/*.js
//   options: --manifest <file>   --only core   (the core cut of step 0.4: `core` and everything else in the entry)
//            --list              print which module every top-level statement goes to, write nothing
//            --place name=module a top-level function or variable the manifest does not place goes to that module;
//                                ignored when there is no such name (port.mjs passes it on for a function only the
//                                branch has; for good, give the name a range in the manifest)
//
// The manifest places every top-level statement of the closure by NAME, never by line number: a module is a list of
// ranges [first, last]; an anchor is the name of a top-level function or variable, "~text" (the one top-level
// statement that starts with that text), "^" (the first statement) or "$" (the last). A statement that no range holds,
// an anchor that is gone or matches twice, and ranges that overlap all stop the tool with nothing written.
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { parse, kids, link, v8link, readManifest, isModuleSource, strip, DASH, MANIFEST } from './lib.mjs';

const argv = process.argv.slice(2), pos = [], opt = {};
for (let i = 0; i < argv.length; i++) {
	if (argv[i] === '--manifest') opt.manifest = argv[++i];
	else if (argv[i] === '--only') opt.only = argv[++i];
	else if (argv[i] === '--place') { const m = /^([\w$]+)=([a-z0-9-]+)$/.exec(argv[++i] || ''); if (!m) die('--place <name>=<module>'); (opt.place = opt.place || []).push([m[1], m[2]]); }
	else if (argv[i] === '--list') opt.list = true;
	else if (/^--/.test(argv[i])) die('unknown option ' + argv[i]);
	else pos.push(argv[i]);
}
function die(msg) { console.error('split: ' + msg); process.exit(1); }
if (pos.length === 1 || pos.length > 2) die('usage: split.mjs [<app.js> <outdir>] [--manifest f] [--only core] [--place name=module] [--list]');
const inFile = resolve(pos[0] || resolve(DASH, 'app.js')), outDir = resolve(pos[1] || DASH);
const man = readManifest(opt.manifest || MANIFEST);
const src = readFileSync(inFile, 'utf8');

// ---- the input: the one closure (the first cut), or an entry that is already a module (cut further) -------------------
// Second form: after `--only core` app.js is a module that still holds everything but core. Its top-level statements
// are placed by the same manifest; the modules that already exist beside it (app/*.js) stay as they are. Both roads
// give the same bytes (the dry run compares them).
const errs = [];
const HEAD_RE = /^\/\*[\s\S]*?\*\/[ \t]*\n/;
let text, body, first, endPos, header = '', iife = null, topReturn = null, existing = [];
if (!isModuleSource(src)) {
	const ast = parse(src, 'script', inFile);
	if (ast.body.length !== 1 || ast.body[0].type !== 'ExpressionStatement' || ast.body[0].expression.type !== 'CallExpression') die('expected one statement: (function () { ... })();');
	const call = ast.body[0].expression; iife = call.callee;
	if (iife.type !== 'FunctionExpression' || iife.params.length || call.arguments.length || iife.id) die('expected a closure without name, parameters or arguments');
	const all = iife.body.body;
	if (!all.length || all[0].directive !== 'use strict') die("the closure does not start with 'use strict': a module is always strict, so the cut would change behaviour");
	text = src; body = all.slice(1);
	const k = src.indexOf('\n', all[0].range[1]); first = k === -1 ? src.length : k + 1;
	endPos = iife.body.range[1] - 1;
	header = src.slice(0, ast.body[0].range[0]);
	if (header.trim() && !/^\/\*[\s\S]*\*\/\s*$/.test(header)) die('text above the closure that is not one block comment');
	header = header.trim() ? header.replace(/\s*$/, '\n') : '';
} else {
	text = strip(src, inFile);
	header = (HEAD_RE.exec(text) || [''])[0];
	body = parse(text, 'module', inFile).body;
	first = header.length; endPos = text.length;
	const adir = resolve(dirname(inFile), 'app');
	if (existsSync(adir)) existing = readdirSync(adir).filter((f) => /\.js$/.test(f)).map((f) => ({ name: f.slice(0, -3), file: 'app/' + f, text: strip(readFileSync(resolve(adir, f), 'utf8'), 'app/' + f) }));
	if (existing.some((m) => m.name === man.entry)) die('app/' + man.entry + '.js: the entry name is taken by a module');
}
const have = new Set(existing.map((m) => m.name));

// things a module cannot keep
if (iife) {
	(function walk(n, inArrow) {
		if (n !== iife && /Function/.test(n.type)) { if (n.type !== 'ArrowFunctionExpression') return; inArrow = true; }
		if (n.type === 'ReturnStatement' && !inArrow) { if (topReturn) errs.push('line ' + n.loc.start.line + ': a second top-level return'); else topReturn = n; }
		if (n.type === 'ThisExpression') errs.push('line ' + n.loc.start.line + ': `this` at the top level of the closure');
		if (n.type === 'Identifier' && n.name === 'arguments') errs.push('line ' + n.loc.start.line + ': `arguments` at the top level of the closure');
		if (n.type === 'AwaitExpression') errs.push('line ' + n.loc.start.line + ': await at the top level');
		kids(n).forEach((c) => walk(c, inArrow));
	})(iife, false);
	(function walk(n) { // one tab comes off every line: a string or template that spans lines would change
		if (n.type === 'TemplateLiteral' && n.loc.start.line !== n.loc.end.line) errs.push('line ' + n.loc.start.line + ': a template literal that spans lines (the cut removes one tab per line)');
		if (n.type === 'Literal' && typeof n.value === 'string' && n.loc.start.line !== n.loc.end.line) errs.push('line ' + n.loc.start.line + ': a string that spans lines');
		kids(n).forEach(walk);
	})(iife);
}

// ---- statements and their text ------------------------------------------------------------------------------------
// A statement's text runs from the end of the line the statement before it ends on (so the comment lines above a
// statement belong to it, and a comment behind a statement stays with that statement) to the end of its own last line.
const lineEnd = (p) => { const k = text.indexOf('\n', p); return k === -1 ? text.length : k + 1; };
const bounds = []; // text boundary after statement i
for (let i = 0; i < body.length; i++) {
	const le = lineEnd(body[i].range[1]);
	bounds.push(i + 1 < body.length && body[i + 1].range[0] < le ? body[i].range[1] : (i + 1 === body.length ? Math.min(le, endPos) : le));
}
const segStart = (i) => (i === 0 ? first : bounds[i - 1]);
const tail = body.length ? text.slice(bounds[body.length - 1], endPos) : ''; // comment lines after the last statement
const namesOf = (s) => (s.type === 'FunctionDeclaration' ? [s.id.name] : s.type === 'VariableDeclaration' ? s.declarations.flatMap((d) => (d.id.type === 'Identifier' ? [d.id.name] : [])) : []);
const label = (i) => { const s = body[i], n = namesOf(s); return 'line ' + s.loc.start.line + ': ' + (n.length ? (s.type === 'FunctionDeclaration' ? 'function ' : 'var ') + n.join(', ') : text.slice(s.range[0], s.range[0] + 70).split('\n')[0]); };

const byName = new Map();
body.forEach((s, i) => namesOf(s).forEach((n) => { if (!byName.has(n)) byName.set(n, []); byName.get(n).push(i); }));
for (const [n, l] of byName) if (/^set_/.test(n)) errs.push('line ' + body[l[0]].loc.start.line + ': the name ' + n + ' collides with the generated setters (set_<name>)');

function anchor(a, mod) {
	if (a === '^') return 0;
	if (a === '$') return body.length - 1;
	if (a[0] === '~') {
		const t = a.slice(1), hit = [];
		body.forEach((s, i) => { if (text.startsWith(t, s.range[0])) hit.push(i); });
		if (hit.length !== 1) { errs.push(`manifest ${mod}: the text anchor ${JSON.stringify(a)} matches ${hit.length} top-level statements (needs exactly 1)` + (hit.length ? ': ' + hit.slice(0, 4).map(label).join(' | ') : '')); return -1; }
		return hit[0];
	}
	const l = byName.get(a);
	if (!l) { errs.push(`manifest ${mod}: no top-level function or variable is named ${a} (renamed, removed, or moved inside a function?)`); return -1; }
	if (l.length > 1) { errs.push(`manifest ${mod}: ${a} is declared ${l.length} times at the top level`); return -1; }
	return l[0];
}
const owner = new Array(body.length).fill(null);
for (const mod of man.order) {
	if (have.has(mod)) continue; // cut out earlier: the file stays as it is
	for (const r of man.modules[mod]) {
		if (!Array.isArray(r) || r.length < 1 || r.length > 2) { errs.push(`manifest ${mod}: a range is [first] or [first, last]`); continue; }
		const a = anchor(r[0], mod), b = anchor(r[r.length - 1], mod);
		if (a < 0 || b < 0) continue;
		if (b < a) { errs.push(`manifest ${mod}: range ${JSON.stringify(r)} ends (line ${body[b].loc.start.line}) before it starts (line ${body[a].loc.start.line})`); continue; }
		for (let i = a; i <= b; i++) { if (owner[i] && owner[i] !== mod) errs.push(`manifest: ${label(i)} is in ${owner[i]} and in ${mod} (range ${JSON.stringify(r)})`); owner[i] = mod; }
	}
}
for (const [n, mod] of opt.place || []) { // only where the manifest is silent
	if (!man.modules[mod]) { errs.push('--place: no module ' + mod); continue; }
	for (const i of byName.get(n) || []) if (!owner[i]) owner[i] = mod;
}
if (!errs.length) {
	const near = (i, d) => { for (let k = i + d; k >= 0 && k < body.length; k += d) if (owner[k]) return owner[k]; return 'the ' + (d < 0 ? 'start' : 'end'); };
	for (let i = 0; i < body.length; i++) {
		if (owner[i]) continue;
		let j = i; while (j + 1 < body.length && !owner[j + 1]) j++;
		errs.push(`not placed by the manifest (between ${near(i, -1)} and ${near(j, 1)}): ` + Array.from({ length: Math.min(j - i + 1, 6) }, (_, k) => label(i + k)).join(' | ') + (j - i + 1 > 6 ? ' | … ' + (j - i + 1) + ' statements' : ''));
		i = j;
	}
}
if (topReturn && !errs.length) {
	const i = body.findIndex((s) => topReturn.range[0] >= s.range[0] && topReturn.range[1] <= s.range[1]);
	if (owner[i] !== man.core) errs.push('line ' + topReturn.loc.start.line + ': the top-level return is not in ' + man.core + ' (a throw there stops the whole app; anywhere else it would not)');
	if (topReturn.argument) errs.push('line ' + topReturn.loc.start.line + ': the top-level return has a value');
}
if (errs.length) { console.error('split: ' + errs.length + ' problem(s), nothing written:\n  ' + errs.join('\n  ')); process.exit(1); }

if (opt.only && opt.only !== man.core) die('--only takes the core module name (' + man.core + ')');
const modOf = (i) => (opt.only ? (owner[i] === man.core ? man.core : man.entry) : owner[i]);
if (opt.list) {
	let prev = null, start = 0;
	const flush = (i) => { if (prev !== null) console.log(String(body[start].loc.start.line).padStart(6) + '-' + String(body[i - 1].loc.end.line).padEnd(6) + ' ' + prev.padEnd(18) + label(start).replace(/^line \d+: /, '').slice(0, 60) + '  ..  ' + label(i - 1).replace(/^line \d+: /, '').slice(0, 60)); };
	for (let i = 0; i < body.length; i++) { if (modOf(i) !== prev) { flush(i); prev = modOf(i); start = i; } }
	flush(body.length);
	process.exit(0);
}

if (!iife && body.every((_, i) => modOf(i) === man.entry)) { console.log('split: ' + inFile + ' is cut already (every statement left in it belongs to the entry): nothing to do. Use fix.mjs and check.mjs.'); process.exit(0); }

// ---- cut ----------------------------------------------------------------------------------------------------------
// The one top-level return (the "This address is not secure" card) becomes a throw: a module has no return, and a throw
// while core runs stops every module that depends on it, which is all of them.
const THROW = "throw new Error('insecure context: the app does not start');";
const texts = new Map();
for (let i = 0; i < body.length; i++) {
	let a = segStart(i), b = bounds[i], t;
	if (topReturn && topReturn.range[0] >= a && topReturn.range[1] <= b) t = text.slice(a, topReturn.range[0]) + THROW + text.slice(topReturn.range[1], b);
	else t = text.slice(a, b);
	if (i === body.length - 1) t += tail;
	const m = modOf(i);
	texts.set(m, (texts.get(m) || '') + t);
}
const dedent = (t) => (iife ? t.replace(/^\t/gm, '') : t);
const order = (opt.only ? [man.core, man.entry] : man.order).concat(existing.map((m) => m.name).filter((n) => man.order.indexOf(n) === -1));
const mods = [];
for (const n of order) {
	const old = existing.find((m) => m.name === n);
	if (old) mods.push(old);
	else if (texts.has(n)) mods.push({ name: n, file: n === man.entry ? 'app.js' : 'app/' + n + '.js', text: (n === man.entry ? header : '') + dedent(texts.get(n)).replace(/^\n+/, '') });
	else console.error('split: note: module ' + n + ' got no statement');
}
if (!mods.some((m) => m.name === man.entry)) die('the entry ' + man.entry + ' got no statement');
const res = link(mods, man);
const lk = await v8link(res.files, res.files.map((f) => f.file));
const problems = res.problems.concat(lk.errs.map((e) => 'V8 link: ' + e));

// ---- write ----------------------------------------------------------------------------------------------------------
mkdirSync(resolve(outDir, 'app'), { recursive: true });
const keep = new Set(res.files.map((f) => f.file));
for (const f of readdirSync(resolve(outDir, 'app'))) if (/\.js$/.test(f) && !keep.has('app/' + f)) rmSync(resolve(outDir, 'app', f)); // a module of an older manifest
for (const f of res.files) { mkdirSync(dirname(resolve(outDir, f.file)), { recursive: true }); writeFileSync(resolve(outDir, f.file), f.text); }
const lines = (t) => t.split('\n').length - 1;
console.log('split: ' + res.files.length + ' files into ' + outDir + ' | ' + body.length + ' top-level statements, ' + lines(src) + ' lines in app.js, ' + res.files.reduce((a, f) => a + lines(f.text), 0) + ' out');
console.log('split: assignments to another module\'s variable rewritten: ' + res.stats.writes + ' | setters: ' + res.stats.setters.length + (res.stats.setters.length ? ' (' + res.stats.setters.join(' ') + ')' : ''));
if (problems.length) { console.error('split: ' + problems.length + ' problem(s) in the result (files written for inspection, do not commit):\n  ' + problems.join('\n  ')); process.exit(1); }
console.log('split: names resolve' + (lk.skipped ? '' : ', V8 links ' + lk.linked + ' modules') + '. Now: node dev/spa-split/check.mjs ' + (pos[1] ? outDir : ''));
