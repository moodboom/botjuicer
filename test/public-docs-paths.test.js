// The public instructions name real files: every `design/...`, `docs/...` and `dev/...` path written in CLAUDE.md and in the public
// skills (.claude/skills/<name>/SKILL.md; a skill that is a LINK is a private one of the site overlay and is skipped, like site/ itself)
// must exist in the tree. A moved or renamed script or document that a skill still names fails here, not in a session that follows the
// stale pointer. Paths with a wildcard or a placeholder (`dev/node-*.sh`, `docs/design/<name>.md`, `dev/{a,b}.sh`) are checked up to
// the directory in front of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(import.meta.dirname, '..');

// Named on purpose although they are not in the tree: files an install makes itself (git-ignored), and files the text says are gone.
const NOT_IN_TREE = new Set([
	'dev/.env', 'dev/app.env', // the compose env of a local or staging stack, written by the operator or deploy/local/up.sh
	'dev/tests', // prose ("for dev/tests"), not a path
]);

function sources() {
	const out = ['CLAUDE.md'];
	const dir = join(ROOT, '.claude/skills');
	if (!existsSync(dir)) return out;
	for (const name of readdirSync(dir).sort()) {
		const p = join(dir, name);
		if (lstatSync(p).isSymbolicLink()) continue;
		if (existsSync(join(p, 'SKILL.md'))) out.push(`.claude/skills/${name}/SKILL.md`);
	}
	return out;
}

// design/x.md, docs/design/x.md, dev/x.sh ... not when it is the tail of a longer path (site/design/x.md, ~/dev/x, journal-app/docs/x).
const PATH_RE = /(?<![\w./~<>*-])(?:design|docs|dev)\/[\w.<>*{},/-]*[\w>*}/]/g;

function named(text) {
	const found = new Map();
	text.split('\n').forEach((line, i) => {
		for (const m of line.matchAll(PATH_RE)) if (!found.has(m[0])) found.set(m[0], i + 1);
	});
	return found;
}

// The part of a path that can be checked: all of it, or the directory in front of the first wildcard / placeholder.
function checkable(p) {
	const cut = p.search(/[<*{]/);
	if (cut < 0) return p.replace(/\/$/, '');
	const slash = p.lastIndexOf('/', cut);
	return slash < 0 ? '' : p.slice(0, slash);
}

for (const src of sources()) {
	test(`paths named in ${src} exist`, () => {
		const file = join(ROOT, src);
		if (!existsSync(file)) return; // an export without this file
		const missing = [];
		for (const [p, line] of named(readFileSync(file, 'utf8'))) {
			if (NOT_IN_TREE.has(p)) continue;
			const c = checkable(p);
			if (c && !existsSync(join(ROOT, c))) missing.push(`${src}:${line} ${p}`);
		}
		assert.deepEqual(missing, [], `named but not in the tree (fix the path, or the text):\n${missing.join('\n')}`);
	});
}

// ---- every file of the public tree: a design document it names is in the public tree too -----------------------------------------
// The public tree = what dev/public-export.sh writes: the tracked files without site/ and without the paths of site/export-exclude.txt
// (in an export or an unpacked release, which has neither git nor site/: every file there is). A `design/<name>.md` or
// `docs/design/<name>.md` written in any of them (a code comment, a test, a script, a document) must be a file of that same tree: a reader
// of the public repository can open it. A document of a private overlay is not named at all (the next test).
const DESIGN_RE = /(?<![\w./~<>*-])(?:docs\/)?design\/[\w-]+(?:\/[\w.-]+)*\.md\b/g;
const NOT_EXPORTED_YET = new Set(); // nothing: every design document a public file names is exported
const SKIP_DIRS = new Set(['.git', 'node_modules', '.mam', 'site']);

function walk(dir, rel, out) {
	for (const name of readdirSync(dir).sort()) {
		if (!rel && SKIP_DIRS.has(name)) continue;
		const p = join(dir, name), r = rel ? rel + '/' + name : name, st = lstatSync(p);
		if (st.isSymbolicLink()) continue;
		if (st.isDirectory()) walk(p, r, out); else if (st.isFile()) out.push(r);
	}
	return out;
}

function publicFiles() {
	const list = join(ROOT, 'site/export-exclude.txt');
	if (!existsSync(list) || !existsSync(join(ROOT, '.git'))) return walk(ROOT, '', []);
	const left = readFileSync(list, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim().replace(/\/+$/, '')).filter(Boolean);
	const r = spawnSync('git', ['ls-files', '-s', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
	if (r.status !== 0) return walk(ROOT, '', []);
	return r.stdout.split('\0').filter(Boolean).map((l) => /^(\d+) \S+ \d+\t(.*)$/s.exec(l)).filter((m) => m && m[1] !== '120000').map((m) => m[2])
		.filter((p) => p !== 'site' && !p.startsWith('site/') && !left.some((x) => p === x || p.startsWith(x + '/')));
}

test('a design document named in any file of the public tree is in the public tree', () => {
	const files = publicFiles(), have = new Set(files), missing = [];
	for (const rel of files) {
		if (/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|pdf|zip|gz|sqlite|mp3|wav|svg)$/i.test(rel) || rel === 'package-lock.json' || rel === 'test/public-docs-paths.test.js') continue; // (this file: its comments hold example paths)
		let text; try { text = readFileSync(join(ROOT, rel), 'utf8'); } catch { continue; } // tracked but not on disk here
		if (text.includes('\0')) continue;
		const seen = new Set();
		text.split('\n').forEach((line, i) => {
			for (const m of line.matchAll(DESIGN_RE)) {
				if (seen.has(m[0]) || NOT_EXPORTED_YET.has(m[0])) continue;
				seen.add(m[0]);
				if (!have.has(m[0])) missing.push(`${rel}:${i + 1} ${m[0]}`);
			}
		});
	}
	assert.deepEqual(missing, [], `named in a public file, but not a file of the public tree (correct the path, or say the fact without the pointer):\n${missing.join('\n')}`);
});

// ---- no public file points into an overlay ---------------------------------------------------------------------------------------
// `site/` is the overlay directory of ONE install (docs/design/layering.md): a stranger's checkout has none, or their own. A public file
// may therefore name a path under it only as the generic idea, in one of the forms below; a document, script or test of somebody's own
// overlay (`site/design/...`, `site/ops/<their script>`, `site/ext/<their module>`, `site/sites/<their site>/...`) is never named: say
// the fact without the pointer. Checked: every `site/...` that is not the tail of a longer path (`/app/site/ext`, `"$ROOT/site/..."`
// and `../../site/...` are paths the code builds, not mentions).
const SITE_RE = /(?<![\w./~<>*$@{}-])site\/[\w.<>*{},$/-]*/g;
const SITE_OK = [
	/^site\/$/, // the directory itself
	/^site\/sites\/(<name>|<site>|\*|N|\$[A-Za-z_]+)\/(site\.env|pins\.env|legal\/?|terraform\.tfvars)?$/, // a site's values, by placeholder
	/^site\/ext\/?$/, /^site\/ext\/(<name>|\*)\/?(index\.js|e2e\.mjs|dashboard\/\*\.js)?$/, // an install's own modules, by placeholder
	/^site\/ops\/?$/, /^site\/ops\/(ship\.sh|stage\.sh|\*\.sh)$/, // the two scripts the public stubs dev/ship.sh and dev/stage.sh start
	/^site\/CLAUDE\.md$/, /^site\/skills\/?$/, /^site\/skills\/<name>\/?$/, // the operator's own rules and skills
	/^site\/(denylist|export-exclude)\.txt$/, // what the release tools read (dev/public-check.sh, dev/public-export.sh)
	/^site\/aws-site$/, // which site the AWS scripts take by default (dev/aws-site.sh)
	/^site\/test\/own-names\.txt$/, // names no default of the code may hold (test/lib/fresh-defaults.test.js)
	/^site\/\*\*(\/\*\.test\.js)?$/, // the test globs of package.json
];

test('a public file names a path of the overlay only in a generic form', () => {
	const bad = [];
	for (const rel of publicFiles()) {
		if (/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|pdf|zip|gz|sqlite|mp3|wav|svg)$/i.test(rel) || rel === 'package-lock.json' || rel === 'test/public-docs-paths.test.js' || rel.startsWith('journal-app/dashboard/vendor/')) continue; // (this file: its comments hold example paths)
		let text; try { text = readFileSync(join(ROOT, rel), 'utf8'); } catch { continue; }
		if (text.includes('\0')) continue;
		text.split('\n').forEach((line, i) => {
			for (const m of line.matchAll(SITE_RE)) {
				const p = m[0].replace(/[.,:;]+$/, '');
				if (!SITE_OK.some((re) => re.test(p))) bad.push(`${rel}:${i + 1} ${p}`);
			}
		});
	}
	assert.deepEqual(bad, [], `a path of a private overlay in a public file (keep the fact, drop the pointer; the generic forms are SITE_OK in this test):\n${bad.join('\n')}`);
});

test('the private skills are links into site/skills and resolve when the overlay is there', () => {
	const dir = join(ROOT, '.claude/skills');
	if (!existsSync(dir) || !existsSync(join(ROOT, 'site/skills'))) return; // the public tree: no overlay, no links
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (!lstatSync(p).isSymbolicLink()) continue;
		assert.ok(existsSync(join(p, 'SKILL.md')), `.claude/skills/${name} is a link without a SKILL.md behind it`);
		const head = readFileSync(join(p, 'SKILL.md'), 'utf8').split('\n');
		assert.equal(head[0], '---', `${name}: frontmatter`);
		assert.equal(head[1], `name: ${name}`, `${name}: the name in the frontmatter is the directory name`);
		assert.match(head[2], /^description: \S/, `${name}: description`);
	}
});
