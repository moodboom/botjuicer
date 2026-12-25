// The folder-name generator (lib/folderName.js; owner 2026-12-22): table-driven, switch on and off, the tmux name and Claude key of a native path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { folderName, withSuffix, MAX_NAME_CHARS } = await import('../../server/lib/folderName.js');
const { growSlug, slugify } = await import('../../server/lib/projects.js');
const S = await import('../../server/lib/sandbox.js');
const { config } = await import('../../server/lib/config.js');

const off = (t) => folderName(t, { native: false });
const on = (t) => folderName(t, { native: true });
const nfd = (t) => t.normalize('NFD');

test('symbols are words (the owner\'s table), the same with the switch on or off', () => {
  const rows = [['C++', 'c-plus-plus'], ['C#', 'c-sharp'], ['F#', 'f-sharp'], ['Q&A', 'q-and-a'], ['.NET', 'dot-net'], ['50% Off', '50-percent-off'],
    ['Me @ Work', 'me-at-work'], ['Issue #12', 'issue-12'], ['C# 8', 'c-sharp-8'], ['ASP .NET Core', 'asp-dot-net-core'], ['Tom & Jerry', 'tom-and-jerry'],
    ['12/25 Dinner', '12-25-dinner'], ['AC/DC', 'ac-dc'], ['a/b/c', 'a-b-c'], ['/', 'project'], ['x//y', 'x-y'], ['example.test', 'example.test'], ['ASP.NET', 'asp.net'], ['#hashtag', 'hashtag'], ['a_b.c-d', 'a_b.c-d']];
  for (const [t, want] of rows) { assert.equal(off(t), want, t); assert.equal(on(t), want, t); }
});

test('accented Latin letters become plain ones, composed or decomposed; letters with no decomposition by the table', () => {
  const rows = [['Café', 'cafe'], ['Crème Brûlée', 'creme-brulee'], ['Straße', 'strasse'], ['Øre Æble', 'ore-aeble'], ['Łódź', 'lodz'], ['Œuvre', 'oeuvre'],
    ['Đà Lạt', 'da-lat'], ['İstanbul', 'istanbul'], ['ǅ', 'dz'], ['ﬁle', 'file'], ['Ｈｅｌｌｏ', 'hello']];
  for (const [t, want] of rows) { assert.equal(off(t), want, t); assert.equal(on(t), want, t); assert.equal(off(nfd(t)), want, 'NFD ' + t); assert.equal(on(nfd(t)), want, 'NFD ' + t); }
});

test('other scripts stay native with the switch on (NFC, lowercased), and fall back to "project" with it off', () => {
  const rows = [['日本語', '日本語'], ['Привет Мир', 'привет-мир'], ['Ελλάδα', 'ελλάδα'], ['Café 日本語', 'cafe-日本語'], ['東京 2025', '東京-2025'], ['हिन्दी', 'हिन्दी']];
  for (const [t, want] of rows) { assert.equal(on(t), want.normalize('NFC'), t); assert.equal(on(nfd(t)), want.normalize('NFC'), 'NFD ' + t); }
  assert.equal(off('日本語'), 'project'); assert.equal(off('Привет'), 'project'); assert.equal(off('Café 日本語'), 'cafe'); assert.equal(off('東京 2025'), '2025');
  assert.equal(on('Привет'), 'привет'); assert.equal(on('й'.normalize('NFD')), 'й'); // the composed form is what is stored
});

test('emoji are dropped; nothing usable gives project', () => {
  for (const t of ['😀', '🎉🎉', '  ', '', '???', '...', '---', '___', '!@', null, undefined]) assert.equal(on(t) === 'project' || t === '!@', true, String(t));
  assert.equal(on('🎉 Party 🎉'), 'party'); assert.equal(off('Fun 😀 Day'), 'fun-day');
  assert.equal(off('!!!'), 'project'); assert.equal(off('...'), 'project'); assert.equal(off(null), 'project');
});

test('leading and trailing punctuation, runs of separators, case', () => {
  const rows = [['  My Cool App!  ', 'my-cool-app'], ['_draft', 'draft'], ['-x-', 'x'], ['..hidden', 'hidden'], ['a - b', 'a-b'], ['a---b', 'a-b'], ['a...b', 'a.b'],
    ['End.', 'end'], ['Hello,   World', 'hello-world'], ['UPPER lower', 'upper-lower'], ['UPPER', 'upper'], ['Upper', 'upper']];
  for (const [t, want] of rows) assert.equal(off(t), want, t);
});

test('case-only change and the same title give the same name (nothing to rename)', () => {
  for (const t of ['My App', 'Café Bar', 'C# Notes', 'Q&A', 'Привет']) { assert.equal(on(t.toUpperCase()), on(t)); assert.equal(on(t.toLowerCase()), on(t)); assert.equal(on(t), on(t)); }
});

test('long titles: 60 characters, cut at a word boundary when one is near', () => {
  assert.equal(off('a'.repeat(300)).length, MAX_NAME_CHARS);
  assert.equal(off('a'.repeat(59) + '.b'), 'a'.repeat(59), 'a cut that ends in punctuation is trimmed');
  const words = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike';
  const n = off(words);
  assert.ok(n.length <= 60 && n.length >= 40, n); assert.ok(words.replace(/ /g, '-').startsWith(n)); assert.equal(words.replace(/ /g, '-')[n.length], '-', 'cut at a word: ' + n);
  assert.equal(off('x'.repeat(45) + ' ' + 'y'.repeat(30)), 'x'.repeat(45), 'the word boundary is 15 characters before the limit: used');
  assert.equal(off('x'.repeat(30) + ' ' + 'y'.repeat(60)).length, 60, 'no boundary near: a plain cut');
  const jp = on('日本語'.repeat(40)); assert.ok(Array.from(jp).length <= 60 && Buffer.byteLength(jp) <= 180, jp.length);
  assert.equal(withSuffix('c', 1), 'c'); assert.equal(withSuffix('c', 2), 'c-2');
});

test('the config switch is the default; one function for every caller', () => {
  assert.equal(growSlug, slugify); assert.equal(growSlug, folderName);
  const was = process.env.MAM_NATIVE_FOLDER_NAMES;
  try {
    delete process.env.MAM_NATIVE_FOLDER_NAMES; assert.equal(config.nativeFolderNames, false); assert.equal(folderName('日本語'), 'project');
    process.env.MAM_NATIVE_FOLDER_NAMES = '1'; assert.equal(config.nativeFolderNames, true); assert.equal(folderName('日本語'), '日本語');
  } finally { if (was === undefined) delete process.env.MAM_NATIVE_FOLDER_NAMES; else process.env.MAM_NATIVE_FOLDER_NAMES = was; }
});

test('the old folders still round trip: growSlug(humanName(leaf)) === leaf', async () => {
  const { humanName } = await import('../../server/lib/humanNames.js');
  for (const leaf of ['support-desk-chatbot', 'example.test', '444-maple', 'acme-65u8qg-tv', '2023-d3-sample-skeleton', 'my-ai-mind']) assert.equal(growSlug(humanName(leaf)), leaf, leaf);
});

test('validProjectPath: letters of any script (NFC) are ALWAYS valid (the switch gates only the generator); the same dangers refused both ways', () => {
  const was = process.env.MAM_NATIVE_FOLDER_NAMES;
  const nat = ['日本語', 'a/привет-мир', 'cafe-日本語/x', 'हिन्दी', 'ελλάδα/東京-2025'];
  const bad = ['a/日\uFE0F本', 'a/\u3164', 'a/\uFFA0x', 'a/x\u200Dy', 'a/日\u034F本', 'a/日 本', 'a/日;本', '日/../x', '.日本', '-日本', 'a//日', '日本\n', '日本$(x)', '日本\u202e', 'e\u0301'.normalize('NFD') + 'x/' + 'é'.normalize('NFD'), '日'.repeat(101), '日'.repeat(81)];
  try {
    delete process.env.MAM_NATIVE_FOLDER_NAMES;
    for (const p of nat) assert.equal(S.validProjectPath(p), true, 'off ' + p); // turning the switch off must not lock a member out of the folders made while it was on
    process.env.MAM_NATIVE_FOLDER_NAMES = '1';
    for (const p of nat) assert.equal(S.validProjectPath(p), true, 'on ' + p);
    for (const p of bad) assert.equal(S.validProjectPath(p), false, 'on ' + JSON.stringify(p));
    assert.equal(S.validProjectPath('a/b'), true);
  } finally { if (was === undefined) delete process.env.MAM_NATIVE_FOLDER_NAMES; else process.env.MAM_NATIVE_FOLDER_NAMES = was; }
});

test('pathProblem says what to do, in the member\'s words', () => {
  assert.match(S.pathProblem('a/b/c/d/e/f/g'), /7 levels deep.*move it higher/);
  assert.match(S.pathProblem('a/' + 'b'.repeat(300)), /add up to 302 characters.*shorter name/);
  assert.match(S.pathProblem('a/-x'), /letters or digits/);
});

test('sessionFor: the tmux name of a native path is ASCII (letters and digits kept, the hash of the real folder added) and distinct per folder', () => {
  const was = process.env.MAM_NATIVE_FOLDER_NAMES; process.env.MAM_NATIVE_FOLDER_NAMES = '1';
  try {
    const a = S.sessionFor('日本語'), b = S.sessionFor('中文'), c = S.sessionFor('cafe-日本語/x');
    for (const s of [a, b, c]) assert.match(s.name, /^claude-[A-Za-z0-9._-]*-[0-9a-f]{8}$/);
    assert.notEqual(a.name, b.name); assert.equal(a.cwd, '/home/mam/projects/日本語'); assert.match(c.name, /^claude-cafe--x-[0-9a-f]{8}$/);
    assert.equal(S.projectFromCwd(a.cwd), '日本語'); assert.equal(S.projectFromCwd(c.cwd), 'cafe-日本語/x');
  } finally { if (was === undefined) delete process.env.MAM_NATIVE_FOLDER_NAMES; else process.env.MAM_NATIVE_FOLDER_NAMES = was; }
});

test('invisible characters (variation selectors, joiners, Hangul fillers) are separators: "日\uFE0F本" is not a second look-alike of "日本"', () => {
  assert.equal(on('日本'), '日本'); assert.equal(on('日\uFE0F本'), '日-本'); assert.notEqual(on('日\uFE0F本'), on('日本'));
  assert.equal(on('\u3164'), 'project'); assert.equal(on('a\uFFA0b'), 'a-b'); assert.equal(on('a\u034Fb'), 'a-b'); assert.equal(on('x\u200Dy'), 'x-y');
  assert.equal(on('\u{E0100}'), 'project'); assert.equal(off('a\uFE0Fb'), 'a-b');
});

test('no generated name can contain a slash, a backslash, a control character or start with a dot', () => {
  const nasty = ['a/b', '/a', 'a/', '..//..', 'a\\b', 'a\u0000b', 'a\nb', '../../etc', '12/25', 'x/\u2215y', 'a\u2044b', '\uFF0Fx', '.hidden/x', '.git', '.env', '.mam', '日/本'];
  for (const t of nasty) for (const f of [off, on]) { const n = f(t); assert.ok(!/[\/\\\u0000-\u001f]/.test(n) && !n.startsWith('.') && n.length > 0, JSON.stringify(t) + ' -> ' + n); }
  const { DOT_NAMES_OF_A_PROJECT } = { DOT_NAMES_OF_A_PROJECT: ['.mam', '.claude', '.git', '.gitignore', '.env'] };
  for (const n of DOT_NAMES_OF_A_PROJECT) assert.ok(!off(n).startsWith('.'));
});
