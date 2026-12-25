#!/usr/bin/env node
// dev/spa-split/check.mjs: the static gate of the module split (docs/design/spa-modules.md, section 4). It only reads.
//   node dev/spa-split/check.mjs [<dir>] [-v]     <dir> holds app.js and app/*.js; default journal-app/dashboard
// Fails (exit 1) on:
//   1  a file that does not parse as a module
//   2  a name that is neither declared, imported, nor a browser global (a missing import is otherwise a
//      ReferenceError only when that line runs)
//   3  an assignment to an imported name (it must go through the owner's set_<name>)
//   4  an import of a name the other file does not export; a name exported by two files; an import that is not
//      `import { a, b } from './x.js'` (no rename, no default, no namespace); a module that imports the entry
//   5  rule 1: code that runs while a module loads (outside functions, or in a function it calls at that time) and
//      touches another module that is not core; rule 2: an import in core
//   6  a top-level let, const or class
//   7  a module the entry does not reach (its load-time code would never run), or a `dead` module that is imported
//   8  a setter that is not `export function set_x(v) { return x = v; }` beside its `var x`
//   9  generated parts that fix.mjs would write differently (a hand-edited import line)
//  10  a graph that V8 does not link
//  12  a module's page part (server/modules/*/dashboard/*.js, site/ext/*/dashboard/*.js; only with the default <dir>) that does not
//      parse, imports something that is not `import { a } from '../../app/<module>.js'`, or imports a name that is not on the
//      `api` list of manifest.json (the names fix.mjs keeps exported for the parts)
//  11  a `pure` module (manifest.json: node tests import it as it is) that imports something, or uses a global that
//      node does not have (window, document, ...)
// Before the cut (app.js is still one closure) there is nothing to check: it says so and exits 0, so the gate can
// carry it from now on.
import { resolve, relative } from 'node:path';
import { parse, analyze, kids, BROWSER, readManifest, readSet, strip, link, v8link, isModuleSource, DASH } from './lib.mjs';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
const args = process.argv.slice(2), verbose = args.includes('-v');
const dir = resolve(args.filter((a) => !/^-/.test(a))[0] || DASH);
const man = readManifest();
if (!isModuleSource(readFileSync(resolve(dir, 'app.js'), 'utf8'))) { console.log('check: ' + dir + '/app.js is one closure (not cut yet): nothing to check'); process.exit(0); }

const bad = []; let linkSkipped = false;
const fail = (rule, file, line, msg) => bad.push(`[${rule}] ${file}${line ? ':' + line : ''}: ${msg}`);
const set = readSet(dir, man);
const info = new Map();
for (const m of set) {
	let ast;
	try { ast = parse(m.text, 'module', m.file); } catch (e) { fail(1, m.file, 0, e.message); continue; }
	const sc = analyze(ast), isEntry = m.name === man.entry;
	const i = { m, ast, sc, imports: new Map(), from: [], exports: new Map(), fns: new Map() }; // imports: local name -> provider module
	info.set(m.name, i);
	for (const s of ast.body) {
		const line = s.loc.start.line;
		if (s.type === 'ImportDeclaration') {
			const mt = (isEntry ? /^\.\/app\/([a-z0-9-]+)\.js$/ : /^\.\/([a-z0-9-]+)\.js$/).exec(s.source.value);
			if (!mt) { fail(4, m.file, line, 'import path ' + s.source.value + ' (must be ' + (isEntry ? './app/<name>.js' : './<name>.js') + ')'); continue; }
			if (mt[1] === m.name) fail(4, m.file, line, 'imports itself');
			i.from.push(mt[1]);
			if (!s.specifiers.length && !isEntry) fail(4, m.file, line, 'an import without names (only the entry has those)');
			for (const sp of s.specifiers) {
				if (sp.type !== 'ImportSpecifier' || sp.imported.name !== sp.local.name) { fail(4, m.file, line, 'only `import { name }` without rename is allowed'); continue; }
				i.imports.set(sp.local.name, mt[1]);
			}
		} else if (s.type === 'ExportNamedDeclaration' && s.declaration && !s.source) {
			const d = s.declaration;
			if (d.type === 'FunctionDeclaration') i.exports.set(d.id.name, d);
			else if (d.type === 'VariableDeclaration' && d.kind === 'var') d.declarations.forEach((x) => { if (x.id.type === 'Identifier') i.exports.set(x.id.name, d); else fail(4, m.file, line, 'an exported destructuring declaration'); });
			else fail(6, m.file, line, 'export of a ' + (d.kind || d.type) + ' (top-level function stays function, var stays var)');
		} else if (/^Export/.test(s.type)) fail(4, m.file, line, 'only `export` in front of a function or var declaration is allowed');
	}
	for (const s of ast.body) { const d = s.type === 'ExportNamedDeclaration' ? s.declaration : s; if (d && d.type === 'FunctionDeclaration') i.fns.set(d.id.name, d); }
	if (isEntry && i.exports.size) fail(4, m.file, 0, 'the entry exports ' + [...i.exports.keys()].join(', '));
	if (m.name === man.core && i.from.length) fail(5, m.file, 0, 'core imports from ' + i.from.join(', ') + ' (rule 2: core imports nothing; use lateBound)');
	// 2, 3, 6
	const seen = new Set();
	for (const r of sc.refs) {
		if (!r.v) { if (!BROWSER.has(r.name) && !seen.has(r.name)) { seen.add(r.name); fail(2, m.file, r.id.loc.start.line, r.name + ' is not declared, not imported and not a known browser global'); } continue; }
		if (r.write && r.v.defs[0].kind === 'import') fail(3, m.file, r.id.loc.start.line, 'assigns the imported name ' + r.name + ' (use set_' + r.name + ' of ' + i.imports.get(r.name) + ', or run fix.mjs)');
	}
	// 11
	if (man.pure.includes(m.name)) {
		if (i.from.length) fail(11, m.file, 0, 'a pure module imports ' + i.from.join(', ') + ' (node tests load it alone: move the code that needs it out, or take the module off the pure list in manifest.json)');
		const seen11 = new Set();
		for (const r of sc.refs) if (!r.v && !(r.name in globalThis) && !seen11.has(r.name)) { seen11.add(r.name); fail(11, m.file, r.id.loc.start.line, r.name + ' does not exist in node (a pure module is imported by node tests)'); }
	}
	for (const v of sc.top.vars.values()) for (const d of v.defs) if (d.kind === 'let' || d.kind === 'const' || d.kind === 'class') fail(6, m.file, d.id.loc.start.line, 'top-level ' + d.kind + ' ' + v.name + ' (use var or function: they exist before any module runs)');
	// 8
	for (const [n, d] of i.exports) {
		if (!/^set_/.test(n)) continue;
		const x = n.slice(4), v = sc.top.vars.get(x), text = m.text.slice(d.range[0], d.range[1]);
		if (!v || v.defs.some((q) => q.kind !== 'var')) fail(8, m.file, d.loc.start.line, n + ': no top-level var ' + x + ' in this file');
		else if (text.replace(/\s+/g, ' ') !== `function ${n}(v) { return ${x} = v; }`) fail(8, m.file, d.loc.start.line, n + ' is not the generated form');
	}
}

// 4: names across files
const exportedBy = new Map();
for (const [name, i] of info) for (const n of i.exports.keys()) { if (!exportedBy.has(n)) exportedBy.set(n, []); exportedBy.get(n).push(name); }
for (const [n, l] of exportedBy) if (l.length > 1) fail(4, 'app/' + l[0] + '.js', 0, n + ' is exported by ' + l.join(' and '));
for (const [name, i] of info) {
	for (const p of i.from) { if (p === man.entry) fail(4, i.m.file, 0, 'imports the entry'); else if (!info.has(p)) fail(4, i.m.file, 0, 'imports ' + p + '.js, which does not exist'); }
	for (const [n, p] of i.imports) if (info.has(p) && !info.get(p).exports.has(n)) fail(4, i.m.file, 0, n + ' is not exported by ' + info.get(p).m.file);
}

// 7: reach
const reach = new Set();
(function go(n) { if (reach.has(n) || !info.has(n)) return; reach.add(n); info.get(n).from.forEach(go); })(man.entry);
for (const [name, i] of info) {
	const dead = man.dead.includes(name);
	if (!dead && !reach.has(name)) fail(7, i.m.file, 0, 'not reached from the entry (and not listed as dead in manifest.json)');
	if (dead) for (const [o, oi] of info) if (oi.from.includes(name) && !man.dead.includes(o)) fail(7, oi.m.file, 0, 'imports the dead module ' + name + ' (take it off the dead list in manifest.json if it lives again)');
}

// 5: rule 1. Code that runs at load = top-level code outside functions, the body of a function that is called on the
// spot, and (followed through the graph) the body of every top-level function such code calls by name. In a followed
// function a callback handed straight to forEach / map / … counts as run. What such code may touch: its own module
// and core. A function of another module is created before any module runs, so at depth > 0 only another module's
// VARIABLES count (they are still undefined if that module has not run yet); at depth 0 the rule is literal.
const SYNC = new Set(['forEach', 'map', 'filter', 'some', 'every', 'reduce', 'find', 'findIndex', 'sort', 'flatMap']);
const reaches = [];
for (const [name, i0] of info) {
	if (name === man.entry || !i0.sc) continue; // the entry runs last, after every module it reaches
	const done = new Set(), queue = [];
	const refAt = (i) => { if (!i.refMap) { i.refMap = new Map(); for (const r of i.sc.refs) i.refMap.set(r.id, r); } return i.refMap; };
	const scan = (i, node, path) => {
		(function walk(n, callee) {
			if (n.type === 'FunctionDeclaration') return;
			if ((n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') && !callee) return;
			if (n.type === 'Identifier') {
				const r = refAt(i).get(n);
				if (!r || !r.v || r.v.scope !== i.sc.top) return;
				const owner = r.v.defs[0].kind === 'import' ? i.imports.get(r.name) : i.m.name;
				const oi = info.get(owner); if (!oi) return;
				const fn = oi.fns.get(r.name);
				if (owner !== name && owner !== man.core && (!path.length || !fn)) {
					const key = name + ' ' + r.name;
					if (!done.has(key)) { done.add(key); (path.length ? reaches : bad).push(`[5] ${i0.m.file}: load-time code ${path.length ? 'reaches' : 'uses'} ${r.name} of ${owner}.js` + (path.length ? ' through ' + path.join(' > ') : ` (line ${n.loc.start.line}; rule 1: only its own names and core)`)); }
				}
				if (fn && callee === 'call' && !done.has(owner + '/' + r.name)) { done.add(owner + '/' + r.name); queue.push([oi, fn, path.concat(r.name)]); }
				return;
			}
			if (n.type === 'CallExpression' || n.type === 'NewExpression') {
				walk(n.callee, n.callee.type === 'Identifier' ? 'call' : 'iife');
				const sync = n.callee.type === 'MemberExpression' && !n.callee.computed && SYNC.has(n.callee.property.name);
				n.arguments.forEach((a) => walk(a, sync ? 'iife' : null));
				return;
			}
			if (n.type === 'MemberExpression') { walk(n.object, null); if (n.computed) walk(n.property, null); return; }
			if (n.type === 'Property' || n.type === 'MethodDefinition' || n.type === 'PropertyDefinition') { if (n.computed) walk(n.key, null); if (n.value) walk(n.value, null); return; }
			if (n.type === 'ImportDeclaration' || n.type === 'LabeledStatement' && false) return;
			kids(n).forEach((c) => walk(c, null));
		})(node, null);
	};
	for (const s of i0.ast.body) { if (s.type === 'ImportDeclaration') continue; const d = s.type === 'ExportNamedDeclaration' ? s.declaration : s; if (d.type !== 'FunctionDeclaration') scan(i0, d, []); }
	while (queue.length) { const [i, fn, path] = queue.shift(); scan(i, fn.body, path); }
}
for (const r of reaches) bad.push(r);

// 9: the generated parts are what fix.mjs would write
if (!bad.some((b) => /^\[1\]/.test(b))) {
	try {
		const res = link(set.map((m) => ({ name: m.name, file: m.file, text: strip(m.text, m.file) })), man);
		for (const f of res.files) if (f.text !== set.find((m) => m.name === f.name).text) fail(9, f.file, 0, 'import lines / export keywords / setters differ from what the code needs: run node dev/spa-split/fix.mjs');
	} catch (e) { fail(9, dir, 0, e.message); }
	// 10
	const lk = await v8link(set, set.map((m) => m.file));
	linkSkipped = !!lk.skipped;
	lk.errs.forEach((e) => fail(10, e.split(':')[0], 0, e));
}

// 12: the page parts of the modules in this checkout
let nParts = 0;
if (dir === resolve(DASH)) {
	const root = resolve(DASH, '..', '..');
	for (const base of ['server/modules', 'site/ext']) {
		if (!existsSync(resolve(root, base))) continue;
		for (const mod of readdirSync(resolve(root, base)).sort()) {
			const d = resolve(root, base, mod, 'dashboard');
			if (!existsSync(d)) continue;
			for (const f of readdirSync(d).filter((x) => /\.js$/.test(x)).sort()) {
				const file = relative(root, resolve(d, f)), text = readFileSync(resolve(d, f), 'utf8');
				let ast;
				try { ast = parse(text, isModuleSource(text) ? 'module' : 'script', file); } catch (e) { fail(12, file, 0, e.message); continue; }
				nParts++;
				for (const s of ast.body) {
					if (s.type !== 'ImportDeclaration') continue;
					const mt = /^\.\.\/\.\.\/app\/([a-z0-9-]+)\.js$/.exec(s.source.value), line = s.loc.start.line;
					if (!mt) { fail(12, file, line, 'import path ' + s.source.value + " (a page part imports the app's modules as '../../app/<name>.js')"); continue; }
					for (const sp of s.specifiers) {
						if (sp.type !== 'ImportSpecifier' || sp.imported.name !== sp.local.name) fail(12, file, line, 'only `import { name }` without rename is allowed');
						else if (!(man.api[mt[1]] || []).includes(sp.imported.name)) fail(12, file, line, sp.imported.name + ' of app/' + mt[1] + '.js is not on the `api` list of dev/spa-split/manifest.json');
						else if (info.has(mt[1]) && !info.get(mt[1]).exports.has(sp.imported.name)) fail(12, file, line, sp.imported.name + ' is not exported by app/' + mt[1] + '.js (run node dev/spa-split/fix.mjs)');
					}
				}
			}
		}
	}
}

const sum = [...info.values()];
if (verbose) for (const i of sum) console.log(i.m.file.padEnd(28) + String(i.m.text.split('\n').length - 1).padStart(6) + ' lines  imports ' + String(i.imports.size).padStart(3) + ' / ' + String(new Set(i.from).size).padStart(2) + '  exports ' + String(i.exports.size).padStart(3));
if (bad.length) { console.error('check: ' + bad.length + ' problem(s) in ' + dir + ':\n  ' + bad.join('\n  ')); process.exit(1); }
console.log('check: clean. ' + sum.length + ' files, ' + sum.reduce((a, i) => a + i.m.text.split('\n').length - 1, 0) + ' lines, ' + [...exportedBy.keys()].filter((n) => /^set_/.test(n)).length + ' setters, ' + reach.size + ' modules reached from the entry, ' + (man.dead.filter((d) => info.has(d)).join(' + ') || 'none') + ' dead; ' + (linkSkipped ? 'V8 link skipped (run with node --experimental-vm-modules)' : 'V8 links the graph'));
