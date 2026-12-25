// make-config-doc.mjs: write docs/configuration.md from dev/app.env.example (the one reference of the settings), and tell which
// MAM_* names the code reads. The document is generated and committed; a test (test/dev/config-doc.test.js) fails when it is
// stale, when the code reads a name the template does not mention, and when a line of the template would set a value.
//   node dev/make-config-doc.mjs            write docs/configuration.md
//   node dev/make-config-doc.mjs --check    exit 1 when it is stale or a name is missing (prints which)
// The template's line format: `# --- Title` starts a section; `# NAME=default   # text` is a setting; a line that starts with `#`
// and five or more spaces continues the setting above it; any other comment line is text of the section (before the first section: of the file).
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const TEMPLATE = 'dev/app.env.example', DOC = 'docs/configuration.md';
const NAME = /\bMAM_[A-Z0-9_]*[A-Z0-9]\b/g; // a name that ends in `_` is a family written as MAM_X_* in a comment, not a name
const SETTING = /^# ([A-Z][A-Z0-9_]*)=(.*?)(?:\s+# (.*))?$/;

// parse(text) -> { intro: [lines], sections: [{ title, text: [lines], settings: [{ name, value, text }] }] }
export function parse(text) {
  const out = { intro: [], sections: [] };
  let sec = null, last = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) { last = null; continue; }
    if (line.startsWith('# --- ')) { sec = { title: line.slice(6).trim(), text: [], settings: [] }; out.sections.push(sec); last = null; continue; }
    const m = sec && SETTING.exec(line);
    if (m) { last = { name: m[1], value: m[2].trim(), text: (m[3] || '').trim() }; sec.settings.push(last); continue; }
    if (last && /^# {5,}\S/.test(line)) { last.text += ' ' + line.slice(1).trim(); continue; }
    last = null;
    (sec ? sec.text : out.intro).push(line.replace(/^# ?/, ''));
  }
  return out;
}

// names(text): every MAM_* name a text mentions.
export const names = (text) => new Set(text.match(NAME) || []);

// namesRead(): the MAM_* names in the code that reads the environment: server/**/*.js|mjs and every program of sandbox/bin.
export function namesRead(root = ROOT) {
  const found = new Map(); // name -> first file
  const walk = (dir, pick) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = dir + '/' + e.name;
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(rel, pick); continue; }
      if (!e.isFile() || !pick(e.name)) continue;
      for (const n of names(readFileSync(join(root, rel), 'utf8'))) if (!found.has(n)) found.set(n, rel);
    }
  };
  walk('server', (f) => /\.m?js$/.test(f));
  walk('sandbox/bin', () => true);
  return found;
}

const cell = (s) => s.replace(/\|/g, '\\|');
const code = (s) => (s ? '`' + s.replace(/`/g, "'") + '`' : '');

export function render(text = readFileSync(join(ROOT, TEMPLATE), 'utf8')) {
  const t = parse(text);
  const out = ['# Configuration', '',
    `<!-- GENERATED from ${TEMPLATE} by \`node dev/make-config-doc.mjs\`. Do not edit: change the template and run it again. -->`, '',
    `Every setting of the app is an environment variable. This page lists all of them, section by section, as \`${TEMPLATE}\` does:`,
    'the name, its default (empty = not set), and what it does. Put the ones you change in your env file as `KEY=value` lines',
    '(`docs/self-host.md` says which file an install reads).', ''];
  for (const s of t.sections) {
    out.push('## ' + s.title, '');
    if (s.text.length) out.push(...s.text, '');
    if (s.settings.length) {
      out.push('| Setting | Default | What it does |', '|---|---|---|');
      for (const v of s.settings) out.push(`| \`${v.name}\` | ${cell(code(v.value))} | ${cell(v.text)} |`);
      out.push('');
    }
  }
  return out.join('\n');
}

// missing(): names the code reads that the template does not mention, as [name, first file].
export function missing(text = readFileSync(join(ROOT, TEMPLATE), 'utf8')) {
  const have = names(text);
  return [...namesRead()].filter(([n]) => !have.has(n)).sort();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const doc = render(), miss = missing();
  for (const [n, f] of miss) console.error(`not in ${TEMPLATE}: ${n} (read in ${f})`);
  if (process.argv.includes('--check')) {
    let cur = ''; try { cur = readFileSync(join(ROOT, DOC), 'utf8'); } catch { /* no file yet */ }
    if (cur !== doc) console.error(`${DOC} is stale: run node dev/make-config-doc.mjs`);
    process.exit(cur !== doc || miss.length ? 1 : 0);
  }
  writeFileSync(join(ROOT, DOC), doc);
  console.log(`${DOC}: ${parse(readFileSync(join(ROOT, TEMPLATE), 'utf8')).sections.reduce((n, s) => n + s.settings.length, 0)} settings`);
  process.exit(miss.length ? 1 : 0);
}
