#!/usr/bin/env node
// dev/spa-split/prep.mjs: the hand edit of step 0.3 (docs/design/spa-modules.md, 3.1), as a command that can be run again.
// core must import nothing, and api() calls setupRefused (account): the call goes through a registry in core.
//   var lateBound = {};                         beside BP
//   lateBound.setupRefused(data.code)           in api()
//   lateBound.setupRefused = setupRefused;      under function setupRefused
// Works on the one-file app.js, before the cut. Usage: node dev/spa-split/prep.mjs [<app.js>]   (--check: change nothing, exit 1 if not applied)
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse, DASH } from './lib.mjs';
const args = process.argv.slice(2), checkOnly = args.includes('--check');
const file = resolve(args.filter((a) => a !== '--check')[0] || resolve(DASH, 'app.js'));
let src = readFileSync(file, 'utf8');
const die = (m) => { console.error('prep: ' + m); process.exit(1); };
if (/\blateBound\b/.test(src)) {
	const n = (src.match(/\blateBound\b/g) || []).length;
	if (n < 3 || /[^.\w]setupRefused\(data\.code\)/.test(src)) die('lateBound is there, but not all three places (found ' + n + ')');
	console.log('prep: already applied'); process.exit(0);
}
if (checkOnly) die('not applied');
const one = (needle, what) => { const k = src.indexOf(needle); if (k === -1 || src.indexOf(needle, k + 1) !== -1) die('anchor not found exactly once: ' + what); return k; };
const a = "\tvar BP = BOOT.restRoot + 'bp/v1/';";
let k = src.indexOf('\n', one(a, 'var BP')) + 1; src = src.slice(0, k) + '\tvar lateBound = {}; // calls from core into the app: core imports nothing (docs/design/spa-modules.md)\n' + src.slice(k);
const b = 'setupRefused(data.code)';
k = one(b, 'the setupRefused call in api()'); src = src.slice(0, k) + 'lateBound.' + src.slice(k);
const ast = parse(src, 'script', file);
const fn = ast.body[0].expression.callee.body.body.find((s) => s.type === 'FunctionDeclaration' && s.id.name === 'setupRefused');
if (!fn) die('no top-level function setupRefused');
let e = src.indexOf('\n', fn.range[1]) + 1;
src = src.slice(0, e) + '\tlateBound.setupRefused = setupRefused;\n' + src.slice(e);
parse(src, 'script', file);
writeFileSync(file, src);
console.log('prep: lateBound added (3 places) in ' + file);
