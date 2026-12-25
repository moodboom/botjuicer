// dev/spa-split/lib.mjs: what split.mjs, fix.mjs, check.mjs and prep.mjs share (docs/design/spa-modules.md, section 4).
// The parser is the devDependency `acorn` (never shipped: the image builds with --omit=dev); the scope analysis is the
// small one below. The V8 link check needs `node --experimental-vm-modules`; without the flag it is skipped and said so.
import * as acorn from 'acorn';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '../..');
export const DASH = resolve(ROOT, 'journal-app/dashboard');
export const MANIFEST = resolve(HERE, 'manifest.json');

export function parse(code, sourceType, what) {
	try { return acorn.parse(code, { ecmaVersion: 'latest', sourceType: sourceType || 'module', locations: true, ranges: true }); }
	catch (e) { e.message = (what || 'source') + ': ' + e.message; throw e; }
}

// Names a page has without declaring them: exactly the ones the app uses today. A free name that is not here and not
// declared in a module is an error, so a new global is added here on purpose (that is the point of the list).
export const BROWSER = new Set('AbortController Array ArrayBuffer Boolean ClipboardEvent DOMParser DataTransfer DataView Date Error Event FileReader Float32Array Image Infinity IntersectionObserver Intl JSON Math MutationObserver NodeFilter Number Object Promise RegExp ResizeObserver Set String TextDecoder URL URLSearchParams Uint32Array Uint8Array WebSocket atob btoa cancelAnimationFrame clearInterval clearTimeout console decodeURIComponent document encodeURIComponent fetch getComputedStyle history indexedDB isFinite isNaN localStorage location matchMedia navigator parseFloat parseInt performance requestAnimationFrame sessionStorage setInterval setTimeout undefined window'.split(' '));

export function kids(n) {
	const out = [];
	for (const k in n) {
		if (k === 'type' || k === 'loc' || k === 'range' || k === 'start' || k === 'end') continue;
		const c = n[k];
		if (Array.isArray(c)) { for (const x of c) if (x && typeof x.type === 'string') out.push(x); }
		else if (c && typeof c.type === 'string') out.push(c);
	}
	return out;
}
const isFn = (n) => n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression';

// ---- scope analysis -------------------------------------------------------------------------------------------
// analyze(ast) -> { top, refs }. top.vars: Map name -> variable { name, scope, defs: [{ id, kind, decl }], refs }.
// A reference: { id, name, v (its variable, or null = free), read, write, init, parent, inFn }.
//   init  = the write of a declaration (`var x = 1`, `for (var k in o)`), which is never a foreign write
//   inFn  = inside some function; false means the code runs while the module loads
// The code is strict (a module, or the 'use strict' closure before the cut): a function declared in a block is
// scoped to the block. Parameters and the body of a function share one scope (as eslint-scope does).
function Scope(kind, parent, isFunction, arrow) { this.kind = kind; this.parent = parent; this.fn = isFunction; this.arrow = !!arrow; this.vars = new Map(); }
function declare(scope, id, kind, decl) {
	let v = scope.vars.get(id.name);
	if (!v) { v = { name: id.name, scope, defs: [], refs: [] }; scope.vars.set(id.name, v); }
	v.defs.push({ id, kind, decl });
	return v;
}
function patternIds(p, out) {
	if (!p) return out;
	if (p.type === 'Identifier') out.push(p);
	else if (p.type === 'ObjectPattern') p.properties.forEach((q) => patternIds(q.type === 'RestElement' ? q.argument : q.value, out));
	else if (p.type === 'ArrayPattern') p.elements.forEach((q) => patternIds(q, out));
	else if (p.type === 'RestElement') patternIds(p.argument, out);
	else if (p.type === 'AssignmentPattern') patternIds(p.left, out);
	return out;
}
export function analyze(ast) {
	const scopeOf = new Map(); // a node that opens a scope -> that scope
	const top = new Scope('module', null, false);
	const fnScope = (s) => { while (s.parent && !s.fn) s = s.parent; return s; };

	// pass 1: every declaration, so a use above its declaration resolves (hoisting)
	(function decl(n, scope) {
		switch (n.type) {
			case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': {
				if (n.type === 'FunctionDeclaration' && n.id) declare(scope, n.id, 'function', n);
				let outer = scope;
				if (n.type === 'FunctionExpression' && n.id) { outer = new Scope('fname', scope, false); declare(outer, n.id, 'fname', n); }
				const s = new Scope('function', outer, true, n.type === 'ArrowFunctionExpression'); scopeOf.set(n, s);
				n.params.forEach((p) => { patternIds(p, []).forEach((id) => declare(s, id, 'param', n)); decl(p, s); });
				if (n.body.type === 'BlockStatement') n.body.body.forEach((c) => decl(c, s)); else decl(n.body, s);
				return;
			}
			case 'ClassDeclaration': case 'ClassExpression': {
				if (n.type === 'ClassDeclaration' && n.id) declare(scope, n.id, 'class', n);
				let s = scope;
				if (n.type === 'ClassExpression' && n.id) { s = new Scope('cname', scope, false); declare(s, n.id, 'cname', n); scopeOf.set(n, s); }
				if (n.superClass) decl(n.superClass, s);
				decl(n.body, s);
				return;
			}
			case 'VariableDeclaration': {
				const target = n.kind === 'var' ? fnScope(scope) : scope;
				n.declarations.forEach((d) => { patternIds(d.id, []).forEach((id) => declare(target, id, n.kind, n)); decl(d.id, scope); if (d.init) decl(d.init, scope); });
				return;
			}
			case 'ImportDeclaration': n.specifiers.forEach((sp) => declare(top, sp.local, 'import', n)); return;
			case 'CatchClause': {
				const s = new Scope('catch', scope, false); scopeOf.set(n, s);
				if (n.param) { patternIds(n.param, []).forEach((id) => declare(s, id, 'catch', n)); decl(n.param, s); }
				decl(n.body, s);
				return;
			}
			case 'BlockStatement': case 'ForStatement': case 'ForInStatement': case 'ForOfStatement': case 'SwitchStatement': case 'StaticBlock': {
				const s = new Scope('block', scope, false); scopeOf.set(n, s);
				kids(n).forEach((c) => decl(c, s));
				return;
			}
			default: kids(n).forEach((c) => decl(c, scope));
		}
	})(ast, top);

	// pass 2: every reference
	const refs = [];
	const lookup = (scope, name) => {
		for (let s = scope; s; s = s.parent) {
			const v = s.vars.get(name); if (v) return v;
			if (name === 'arguments' && s.fn && !s.arrow) return undefined; // the implicit one of a function: not a free name
		}
		return null;
	};
	const inFunction = (scope) => { for (let s = scope; s; s = s.parent) if (s.fn) return true; return false; };
	const ref = (id, scope, read, write, init, parent) => {
		const v = lookup(scope, id.name);
		if (v === undefined) return;
		const r = { id, name: id.name, v, read, write, init: !!init, parent: parent || null, inFn: inFunction(scope) };
		refs.push(r); if (v) v.refs.push(r);
	};
	const target = (p, scope, parent, init) => { // an assignment target or a declared pattern: its names are written
		if (!p) return;
		if (p.type === 'Identifier') ref(p, scope, parent && parent.type === 'UpdateExpression' || (parent && parent.type === 'AssignmentExpression' && parent.operator !== '=' && parent.left === p), true, init, parent);
		else if (p.type === 'ObjectPattern') p.properties.forEach((q) => { if (q.type === 'RestElement') target(q.argument, scope, p, init); else { if (q.computed) visit(q.key, scope); target(q.value, scope, p, init); } });
		else if (p.type === 'ArrayPattern') p.elements.forEach((q) => target(q, scope, p, init));
		else if (p.type === 'RestElement') target(p.argument, scope, p, init);
		else if (p.type === 'AssignmentPattern') { target(p.left, scope, p, init); visit(p.right, scope); }
		else visit(p, scope); // a member expression
	};
	const defaults = (p, scope) => { // a declared pattern that is not written here (a parameter): only its default values and computed keys are code
		if (!p) return;
		if (p.type === 'ObjectPattern') p.properties.forEach((q) => { if (q.type === 'RestElement') defaults(q.argument, scope); else { if (q.computed) visit(q.key, scope); defaults(q.value, scope); } });
		else if (p.type === 'ArrayPattern') p.elements.forEach((q) => defaults(q, scope));
		else if (p.type === 'RestElement') defaults(p.argument, scope);
		else if (p.type === 'AssignmentPattern') { defaults(p.left, scope); visit(p.right, scope); }
	};
	function visit(n, scope) {
		if (!n) return;
		switch (n.type) {
			case 'Identifier': ref(n, scope, true, false, false, null); return;
			case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': {
				const s = scopeOf.get(n);
				n.params.forEach((p) => defaults(p, s));
				if (n.body.type === 'BlockStatement') n.body.body.forEach((c) => visit(c, s)); else visit(n.body, s);
				return;
			}
			case 'ClassDeclaration': case 'ClassExpression': { const s = scopeOf.get(n) || scope; visit(n.superClass, s); visit(n.body, s); return; }
			case 'MethodDefinition': case 'PropertyDefinition': case 'Property': if (n.computed) visit(n.key, scope); visit(n.value, scope); return;
			case 'MemberExpression': visit(n.object, scope); if (n.computed) visit(n.property, scope); return;
			case 'VariableDeclaration': n.declarations.forEach((d) => { if (d.init) { target(d.id, scope, d, true); visit(d.init, scope); } else defaults(d.id, scope); }); return;
			case 'AssignmentExpression': target(n.left, scope, n, false); visit(n.right, scope); return;
			case 'UpdateExpression': target(n.argument, scope, n, false); return;
			case 'ForInStatement': case 'ForOfStatement': {
				const s = scopeOf.get(n);
				if (n.left.type === 'VariableDeclaration') n.left.declarations.forEach((d) => target(d.id, s, d, true)); else target(n.left, s, n, false);
				visit(n.right, s); visit(n.body, s);
				return;
			}
			case 'CatchClause': { const s = scopeOf.get(n); defaults(n.param, s); visit(n.body, s); return; }
			case 'BlockStatement': case 'ForStatement': case 'SwitchStatement': case 'StaticBlock': { const s = scopeOf.get(n); kids(n).forEach((c) => visit(c, s)); return; }
			case 'LabeledStatement': visit(n.body, scope); return;
			case 'BreakStatement': case 'ContinueStatement': case 'MetaProperty': case 'ImportDeclaration': case 'ExportAllDeclaration': return;
			case 'ExportNamedDeclaration': if (n.declaration) visit(n.declaration, scope); else if (!n.source) n.specifiers.forEach((sp) => visit(sp.local, scope)); return;
			default: kids(n).forEach((c) => visit(c, scope));
		}
	}
	visit(ast, top);
	return { top, refs, scopeOf };
}

// ---- module sets ------------------------------------------------------------------------------------------------
export function readManifest(file) {
	const m = JSON.parse(readFileSync(file || MANIFEST, 'utf8'));
	if (!m.modules || !m.entry || !m.modules[m.entry]) throw new Error('manifest: needs "modules" and an "entry" that is one of them');
	m.dead = m.dead || []; m.pure = m.pure || []; m.core = m.core || 'core'; m.api = m.api || {};
	m.order = Object.keys(m.modules);
	return m;
}
// The files of a split app: <dir>/app.js is the entry, <dir>/app/<name>.js the modules. -> [{ name, file, text }] in manifest order.
export function readSet(dir, man) {
	const names = existsSync(resolve(dir, 'app')) ? readdirSync(resolve(dir, 'app')).filter((f) => /\.js$/.test(f)).map((f) => f.slice(0, -3)) : [];
	if (names.includes(man.entry)) throw new Error('app/' + man.entry + '.js: the entry name is taken by a module');
	const rank = (n) => (n === man.core ? -1 : man.order.indexOf(n) === -1 ? 1e6 : man.order.indexOf(n));
	names.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
	const out = names.map((n) => ({ name: n, file: 'app/' + n + '.js', text: readFileSync(resolve(dir, 'app', n + '.js'), 'utf8') }));
	out.push({ name: man.entry, file: 'app.js', text: readFileSync(resolve(dir, 'app.js'), 'utf8') });
	return out;
}
export const isModuleSource = (text) => { const a = parse(text, 'module'); return a.body.some((s) => /^(Import|Export)/.test(s.type)); };

function applyEdits(text, edits) { // edits: { start, end, text }; an insertion (start === end) goes before a replacement that starts there
	edits.sort((a, b) => a.start - b.start || (a.end - a.start) - (b.end - b.start));
	let out = '', p = 0;
	for (const e of edits) { if (e.start < p) throw new Error('overlapping edits at ' + e.start); out += text.slice(p, e.start) + e.text; p = e.end; }
	return out + text.slice(p);
}

// Take the generated parts off a module: its import lines and the `export` in front of declarations.
export function strip(text, what) {
	let ast; const edits = [];
	try { ast = parse(text, 'module', what); } catch (e) {
		// A declaration that was moved into a module which still imports its name does not parse ("already been declared"). The import
		// lines are generated, one per line: take them off by their shape, then strip what is left.
		const bare = text.replace(/^import (?:\{[^}\n]*\} from )?'[^'\n]+';\r?\n/gm, '');
		if (bare === text || !/already been declared/.test(e.message)) throw e;
		return strip(bare, what);
	}
	for (const s of ast.body) {
		if (s.type === 'ImportDeclaration') { let e = s.range[1]; if (text[e] === '\r') e++; if (text[e] === '\n') e++; edits.push({ start: s.range[0], end: e, text: '' }); }
		else if (s.type === 'ExportNamedDeclaration' && s.declaration) edits.push({ start: s.range[0], end: s.declaration.range[0], text: '' });
		else if (/^Export/.test(s.type)) throw new Error((what || 'module') + ': line ' + s.loc.start.line + ': only `export` in front of a declaration is supported');
	}
	return applyEdits(text, edits);
}

const SETTER_NOTE = '// Setters for the variables that another module assigns (generated by dev/spa-split: an imported name cannot be assigned).';
const setterName = (n) => 'set_' + n;

// link(mods, man): mods = [{ name, file, text }] WITHOUT import lines and export keywords (strip() gives that).
// Finds for every free name the module that declares it, turns an assignment to another module's variable into a
// setter call (and writes the setter into the owner), puts `export` on what others use and the import lines on top.
// -> { files: [{ name, file, text }], problems: [text], stats }. Pure: the same input gives the same output.
export function link(mods, man) {
	const problems = [], info = new Map();
	for (const m of mods) {
		const ast = parse(m.text, 'module', m.file), sc = analyze(ast);
		const stmtAt = (pos) => ast.body.find((s) => pos >= s.range[0] && pos < s.range[1]);
		const decls = new Map();
		for (const v of sc.top.vars.values()) {
			const st = stmtAt(v.defs[0].id.range[0]);
			const direct = v.defs.some((d) => d.decl === stmtAt(d.id.range[0]));
			decls.set(v.name, { v, stmt: direct ? v.defs.find((d) => d.decl === stmtAt(d.id.range[0])).decl : st, exportable: direct });
		}
		info.set(m.name, { m, ast, sc, decls, edits: [], imports: new Map(), exported: new Set(), newSetters: [] });
	}
	const owners = new Map();
	for (const [name, i] of info) for (const n of i.decls.keys()) { if (!owners.has(n)) owners.set(n, []); owners.get(n).push(name); }
	const provider = (name, from, line) => {
		const o = owners.get(name);
		if (!o) return null;
		if (o.length > 1) { problems.push(`${from}:${line}: ${name} is declared in ${o.join(' and ')}: which one is meant is not decidable`); return null; }
		if (o[0] === man.entry) { problems.push(`${from}:${line}: ${name} is declared in the entry (${man.entry}); a module cannot import from the entry`); return null; }
		return o[0];
	};
	const take = (i, prov, name, line) => {
		const pi = info.get(prov), d = pi.decls.get(name);
		if (d) {
			if (!d.exportable) { problems.push(`${i.m.file}:${line}: ${name} is declared inside a block of ${pi.m.file} (line ${d.stmt.loc.start.line}) and cannot carry \`export\``); return; }
			pi.exported.add(d.stmt);
		}
		if (!i.imports.has(prov)) i.imports.set(prov, new Set());
		i.imports.get(prov).add(name);
	};
	let nWrites = 0; const setters = new Set();
	for (const [name, i] of info) {
		const seenBad = new Set();
		for (const r of i.sc.refs) {
			if (r.v) continue;
			const line = r.id.loc.start.line;
			if (!owners.has(r.name)) {
				if (!BROWSER.has(r.name) && !seenBad.has(r.name)) { seenBad.add(r.name); problems.push(`${i.m.file}:${line}: ${r.name} is not declared anywhere (and is not a known browser global)`); }
				continue;
			}
			const prov = provider(r.name, i.m.file, line);
			if (!prov) continue;
			const foreignWrite = r.write && !r.init;
			if (!foreignWrite || r.read) take(i, prov, r.name, line); // a plain `x = v` becomes set_x(v): the name itself is then not used here
			if (!foreignWrite) continue;
			// an assignment to another module's variable: a setter call
			nWrites++;
			const set = setterName(r.name), p = r.parent, src = i.m.text, pi = info.get(prov);
			const pd = pi.decls.get(r.name);
			if (pd.v.defs.some((d) => d.kind !== 'var')) { problems.push(`${i.m.file}:${line}: assigns ${r.name}, which ${pi.m.file} declares as a ${pd.v.defs[0].kind}, not a var`); continue; }
			if (p && p.type === 'AssignmentExpression' && p.left === r.id) {
				const mid = src.slice(p.left.range[1], p.right.range[0]), op = p.operator;
				const k = mid.indexOf(op);
				if (k === -1 || mid.slice(0, k).trim() !== '') { problems.push(`${i.m.file}:${line}: cannot rewrite the assignment to ${r.name}`); continue; }
				let cut = p.left.range[1] + k + op.length; if (src[cut] === ' ') cut++;
				if (op === '=') { i.edits.push({ start: p.range[0], end: cut, text: set + '(' }); i.edits.push({ start: p.range[1], end: p.range[1], text: ')' }); }
				else { i.edits.push({ start: p.range[0], end: cut, text: set + '(' + r.name + ' ' + op.slice(0, -1) + ' (' }); i.edits.push({ start: p.range[1], end: p.range[1], text: '))' }); }
			} else if (p && p.type === 'UpdateExpression') {
				const op = p.operator[0], asStatement = stmtIs(i.ast, p);
				i.edits.push({ start: p.range[0], end: p.range[1], text: (p.prefix || asStatement) ? set + '(' + r.name + ' ' + op + ' 1)' : '(' + set + '(' + r.name + ' ' + op + ' 1) ' + (op === '+' ? '-' : '+') + ' 1)' });
			} else { problems.push(`${i.m.file}:${line}: ${r.name} (of ${pi.m.file}) is assigned in a form the tool does not rewrite (${p ? p.type : 'unknown'})`); continue; }
			setters.add(r.name);
			if (pi.decls.has(set)) take(i, prov, set, line);
			else {
				if (owners.has(set)) { problems.push(`${i.m.file}:${line}: ${set} exists, but not in ${pi.m.file}, which declares ${r.name}`); continue; }
				if (!pi.newSetters.includes(r.name)) pi.newSetters.push(r.name);
				if (!i.imports.has(prov)) i.imports.set(prov, new Set());
				i.imports.get(prov).add(set);
			}
		}
	}
	// a pure module is also imported by node tests, which may use any of its names: every top-level declaration carries `export`
	for (const n of man.pure) { const pi = info.get(n); if (pi) for (const d of pi.decls.values()) if (d.exportable) pi.exported.add(d.stmt); }
	// the names a module's page part may import (manifest.json `api`): they carry `export` whether or not a module of the app imports them
	for (const [n, names] of Object.entries(man.api)) {
		const pi = info.get(n);
		if (!pi) { problems.push(`manifest api: no module ${n}`); continue; }
		for (const x of names) { const d = pi.decls.get(x); if (d && d.exportable) pi.exported.add(d.stmt); else problems.push(`manifest api: ${pi.m.file} has no top-level function or var ${x}`); }
	}
	// the entry reaches every module that is not marked dead, so a module nobody takes a name from still runs its load-time code
	const entry = info.get(man.entry);
	const files = [];
	const rank = (n) => (n === man.core ? -1 : man.order.indexOf(n) === -1 ? 1e6 : man.order.indexOf(n));
	for (const [name, i] of info) {
		for (const s of i.exported) i.edits.push({ start: s.range[0], end: s.range[0], text: 'export ' });
		let body = applyEdits(i.m.text, i.edits);
		if (i.newSetters.length) {
			if (!/\n$/.test(body)) body += '\n';
			if (body.indexOf(SETTER_NOTE) === -1) body += '\n' + SETTER_NOTE + '\n';
			body += i.newSetters.map((n) => `export function ${setterName(n)}(v) { return ${n} = v; }\n`).join('');
		}
		const from = name === man.entry ? [...info.keys()].filter((n) => n !== man.entry && (i.imports.has(n) || !man.dead.includes(n))) : [...i.imports.keys()];
		from.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
		const path = (n) => (name === man.entry ? './app/' : './') + n + '.js';
		const lines = from.map((n) => (i.imports.has(n) ? `import { ${[...i.imports.get(n)].sort().join(', ')} } from '${path(n)}';` : `import '${path(n)}';`));
		const head = name === man.entry ? (/^\/\*[\s\S]*?\*\/[ \t]*\n/.exec(body) || [''])[0] : ''; // the file comment of the entry stays above its imports
		files.push({ name, file: i.m.file, text: head + (lines.length ? lines.join('\n') + '\n' : '') + body.slice(head.length) });
	}
	if (!entry) problems.push('no entry module ' + man.entry);
	return { files, problems, stats: { modules: files.length, writes: nWrites, setters: [...setters].sort() } };
}
function stmtIs(ast, node) { // is this expression a whole statement (so its value is not used)?
	let found = false;
	(function walk(n) { if (found) return; if (n.type === 'ExpressionStatement' && n.expression === node) { found = true; return; } if (n.range[0] <= node.range[0] && n.range[1] >= node.range[1]) kids(n).forEach(walk); })(ast);
	return found;
}

// Link the graph in V8 without running it: a missing or doubled export, or a bad path, fails here.
export async function v8link(files, roots) {
	if (!vm.SourceTextModule) return { linked: 0, errs: [], skipped: true };
	const byFile = new Map(files.map((f) => [f.file, f])), cache = new Map(), errs = [];
	const load = (file) => { if (!cache.has(file)) { if (!byFile.has(file)) throw new Error('no such module file: ' + file); cache.set(file, new vm.SourceTextModule(byFile.get(file).text, { identifier: file })); } return cache.get(file); };
	const norm = (spec, ref) => { const base = ref.identifier.includes('/') ? ref.identifier.replace(/[^/]*$/, '') : ''; if (!/^\.\//.test(spec)) throw new Error(ref.identifier + ': import path ' + spec + ' is not relative'); return base + spec.slice(2); };
	for (const r of roots) { try { const m = load(r); if (m.status === 'unlinked') await m.link((spec, ref) => load(norm(spec, ref))); } catch (e) { errs.push(r + ': ' + e.message); } }
	return { linked: cache.size, errs };
}
