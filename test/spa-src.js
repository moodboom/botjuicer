// spaSource(): the SPA's code as ONE text, for the three tests that still read it as text: test/lib/shortcuts.test.js (the
// SHORTCUTS / SHORTCUT_FIXED literals of app/shortcuts.js against the server's), test/lib/ckGrace.test.js (ckApply .. ckClicked of
// app/minds.js and the api() block of app/core.js, run in a vm with stand-ins: neither file loads in node, both touch the page)
// and test/pages/welcome.test.js (patterns that must or must not occur anywhere). A block that node can load as it is does not
// belong here: it is a pure module (dev/spa-split/manifest.json "pure": links-pure, files-pure, task-state, pt) and its test
// imports it. The text is all module files joined (the order means nothing) without the generated parts (import lines, the
// `export` in front of declarations) and with one tab of indentation, which the anchors of the three tests expect
// ("\tfunction ckApply(").
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
const DASH = fileURLToPath(new URL('../journal-app/dashboard/', import.meta.url));
export function spaSource() {
  const files = [...readdirSync(join(DASH, 'app')).filter((f) => /\.js$/.test(f)).sort().map((f) => join('app', f)), 'app.js'];
  return files.map((f) => readFileSync(join(DASH, f), 'utf8')
    .replace(/^import [^\n]*;\n/gm, '').replace(/^export /gm, '').replace(/^(?=.)/gm, '\t')).join('\n');
}
