// folderName.js: THE folder-name generator (2026-12-22). The rule: the human-friendly name is always given by the member, and the
// file-friendly name is always generated, reliably, from the human-friendly name. One function for every caller (lib/projects.js exports
// it as growSlug, and as slugify for the old callers): a new project, a task's folder, a rename, the scaffold, a GitHub repo name.
//
// The rules, in this order:
//   1 Unicode NFKC (composed and decomposed input give the same result; full-width and ligature forms become plain ones).
//   2 Symbols become words: + plus, & and, % percent, @ at; "#" is "sharp" when it directly follows a letter (C#, F#) and is dropped
//     otherwise (Issue #12); a dot directly before a letter at the start of a word is "dot" (.NET). Every other dot keeps its place
//     (example.com). No other symbol is a word.
//   3 Lowercase. Accented Latin letters become plain ones (Café -> cafe); letters with no decomposition by a small table (ß ss, ø o, æ ae ...).
//   4 Letters and digits of any other script are kept as they are (日本語) ONLY when the switch is on (config.nativeFolderNames,
//     MAM_NATIVE_FOLDER_NAMES); off, they are separators, so such a title falls back to `project`. Emoji and every other symbol are separators.
//   5 Each run of separators becomes one "-"; "." "_" "-" stay where they stood; no leading or trailing ". _ -".
//   6 At most 60 characters (and 180 bytes), cut at a word boundary when one lies in the last 20 characters. Nothing usable = `project`.
import { config } from './config.js';

export const MAX_NAME_CHARS = 60;
export const MAX_NAME_BYTES = 180;
const NEAR_WORD = 20;
export const FALLBACK_NAME = 'project';

// Latin letters that have no decomposition into a plain letter and a mark (they are lowercase here: the title is lowercased first).
const LATIN = { 'ß': 'ss', 'ø': 'o', 'æ': 'ae', 'œ': 'oe', 'ł': 'l', 'đ': 'd', 'ð': 'd', 'þ': 'th', 'ı': 'i', 'ħ': 'h', 'ŧ': 't', 'ŋ': 'ng', 'ĸ': 'k', 'ƒ': 'f', 'ĳ': 'ij' };
const ASCII_ALNUM = /^[a-z0-9]$/;
const MARK = /^\p{M}$/u;
const LETTER_OR_DIGIT = /^[\p{L}\p{N}]$/u;
// characters that print as nothing (variation selectors, joiners, the Hangul fillers ...): separators, never part of a name (the validators refuse them too)
const INVISIBLE = /^[\p{Default_Ignorable_Code_Point}\u115f\u1160\u3164\uffa0]$/u;
const LATIN_SCRIPT = /^\p{Script=Latin}$/u;

// The symbols that are words (rule 2): applied to the NFKC text, before anything is lowercased or dropped.
function symbolsToWords(s) {
  return s
    .replace(/(\p{L})#/gu, '$1 sharp ')
    .replace(/#/g, ' ')
    .replace(/\+/g, ' plus ')
    .replace(/&/g, ' and ')
    .replace(/%/g, ' percent ')
    .replace(/@/g, ' at ')
    .replace(/(^|\s)\.(?=\p{L})/gu, '$1 dot ');
}

// -> the text with every character plain, native or a separator ("-")
function plain(s, native) {
  let out = '', prevLatin = false, lastAlnum = false;
  const put = (t, latin, alnum) => { out += t; prevLatin = latin; lastAlnum = alnum; };
  for (const ch of s.toLowerCase()) {
    if (ASCII_ALNUM.test(ch)) { put(ch, true, true); continue; }
    if (ch === '.' || ch === '_' || ch === '-') { put(ch, false, false); continue; }
    if (INVISIBLE.test(ch)) { put('-', false, false); continue; }
    if (LATIN[ch]) { put(LATIN[ch], true, true); continue; }
    if (MARK.test(ch)) {
      if (prevLatin) continue; // an accent on a Latin letter that has no composed form: gone
      if (native && lastAlnum) { out += ch; continue; } // a vowel sign of Devanagari, Thai ...: part of the word
      put('-', false, false); continue;
    }
    if (LETTER_OR_DIGIT.test(ch)) {
      if (LATIN_SCRIPT.test(ch)) {
        const d = ch.normalize('NFD');
        let mapped = '';
        for (const c of d) mapped += ASCII_ALNUM.test(c) ? c : LATIN[c] || (MARK.test(c) ? '' : '\0');
        if (mapped && !mapped.includes('\0')) { put(mapped, true, true); continue; }
      }
      if (native) { put(ch, false, true); continue; }
    }
    put('-', false, false);
  }
  return out;
}

// -> { text, cut }: the first `maxChars` characters / `maxBytes` bytes of `s`, ending at a word boundary when one is near
function cutName(s, maxChars, maxBytes) {
  const cps = Array.from(s);
  let limit = 0, bytes = 0;
  while (limit < cps.length && limit < maxChars) {
    const b = Buffer.byteLength(cps[limit]);
    if (bytes + b > maxBytes) break;
    bytes += b; limit++;
  }
  if (limit >= cps.length) return s;
  let at = limit;
  for (let i = limit; i >= Math.max(1, limit - NEAR_WORD); i--) if (cps[i] === '-' || cps[i] === '_') { at = i; break; }
  return cps.slice(0, at).join('');
}

// folderName(title [, { native }]): the folder name a title gives. native: the switch for letters of other scripts (default: the config's);
// pass false where only ASCII is possible (a GitHub repository name).
export function folderName(title, { native = config.nativeFolderNames } = {}) {
  let s = plain(symbolsToWords(String(title ?? '').normalize('NFKC')), native);
  if (native) s = s.normalize('NFC');
  s = s.replace(/-{2,}/g, '-').replace(/\.{2,}/g, '.').replace(/^[._-]+/, '');
  s = cutName(s, MAX_NAME_CHARS, MAX_NAME_BYTES).replace(/[._-]+$/, '');
  return s || FALLBACK_NAME;
}

// The n-th candidate of a name: n = 1 the name itself, then name-2, name-3 ... (a name taken by another folder under the same parent).
export const withSuffix = (name, n) => (n <= 1 ? name : `${name}-${n}`);

// The names a PROJECT uses for itself at the top of its own folder (2026-12-22: a child task "Sources" inside a project would generate a folder
// that collides with the project's own `sources/`). A folder generated directly INSIDE a project's folder never takes one of these names: it gets the
// suffix as if the name were taken (lib/folderMove.js takenPaths, lib/projects.js growLocked); at the top level of the workspace they are free.
// Read from the code, not from memory:
//   sources, upload, links         the product's own folders of a project: code sources (sandbox/bin/mam-ops source_add, `sources/<name>` in the
//                                  generated context.md, lib/registry.js), attachments (mam-ops upload: <project>/upload/<name>) and captured links
//                                  (mam-ops links_capture: <project>/links/*.url)
//   node_modules, dist, build      the scaffold's .gitignore (lib/projects.js scaffold): a folder of that name inside a project is ignored by git
//   todo-chat.md                   the chat file the scaffold can write at a project's top level (lib/projects.js CHAT_FILE)
//   .mam .claude .git .gitignore .env   written by the product / git / the scaffold too, but a generated name never starts with a dot: they cannot occur
//   (listed so nobody adds them by mistake; test/lib/folder-name.test.js proves that no title generates one)
export const RESERVED_CHILD_NAMES = Object.freeze(['sources', 'upload', 'links', 'node_modules', 'dist', 'build', 'todo-chat.md']);
export const DOT_NAMES_OF_A_PROJECT = Object.freeze(['.mam', '.claude', '.git', '.gitignore', '.env']);
