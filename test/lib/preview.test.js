import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../../journal-app/dashboard/app/files-pure.js';
import { PREVIEW_TEXT, extOf, previewType } from '../../server/lib/preview.js';

test('previewType: a fixed extension map; html / xml / every text type are text/plain; unknown binaries are not previewable', () => {
  assert.equal(extOf('a.tar.GZ'), 'gz'); assert.equal(extOf('.gitignore'), ''); assert.equal(extOf('.env.example'), 'env.example'); assert.equal(extOf('README'), '');
  const t = { 'a.png': 'image/png', 'A.JPEG': 'image/jpeg', 'a.svg': 'image/svg+xml', 'a.ico': 'image/x-icon', 'a.mp4': 'video/mp4', 'a.m4v': 'video/mp4', 'a.ogv': 'video/ogg', 'a.m4a': 'audio/mp4', 'a.wav': 'audio/wav',
    'a.html': PREVIEW_TEXT, 'a.htm': PREVIEW_TEXT, 'a.xml': PREVIEW_TEXT, 'a.sh': PREVIEW_TEXT, 'x.env.example': PREVIEW_TEXT, 'Dockerfile': PREVIEW_TEXT, '.gitignore': PREVIEW_TEXT, 'LICENSE': PREVIEW_TEXT,
    'a.zip': null, 'a.exe': null, 'a.pdf': null, 'a.woff2': null };
  for (const [n, want] of Object.entries(t)) assert.equal(previewType(n), want, n);
  assert.ok(!Object.values(t).some((v) => v === 'text/html' || v === 'application/xml'));
});

// the SPA's pure helpers: app/files-pure.js is a pure module, node imports it as it is
const ctx = { pvKind: P.pvKind, pvLooksText: P.pvLooksText, ft: P, lim: [P.PV_TEXT_MAX, P.PV_BLOB_MAX] };

test('pvKind: image / video / audio / text / sniff by name; svg is an image, html and xml are text, other binaries are not previewable', () => {
  const t = { 'a.png': 'image', 'a.SVG': 'image', 'a.avif': 'image', 'a.mov': 'video', 'a.webm': 'video', 'a.flac': 'audio', 'a.mp3': 'audio',
    'a.md': 'text', 'a.html': 'text', 'a.xml': 'text', 'a.tsx': 'text', 'a.env.example': 'text', 'Dockerfile': 'text', 'Makefile': 'text', '.gitignore': 'text', '.env.example': 'text',
    'LICENSE': 'sniff', 'notes': 'sniff', 'a.zip': '', 'a.pdf': '', 'a.exe': '', 'a.tar.gz': '' };
  for (const [n, want] of Object.entries(t)) assert.equal(ctx.pvKind(n), want, n);
  assert.deepEqual([...ctx.lim], [512 * 1024, 10 * 1024 * 1024]);
});

test('pvLooksText: no NUL byte and valid UTF-8; a character cut by the 4 KB read is fine', () => {
  const u = (b) => new Uint8Array(b);
  assert.equal(ctx.pvLooksText(u(Buffer.from('hello\nworld é'))), true);
  assert.equal(ctx.pvLooksText(u([])), true);
  assert.equal(ctx.pvLooksText(u([0x68, 0, 0x69])), false); // NUL
  assert.equal(ctx.pvLooksText(u([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00])), false); // PNG-ish
  assert.equal(ctx.pvLooksText(u([0xff, 0xfe, 0x41, 0x42])), false); // invalid UTF-8 in the middle
  assert.equal(ctx.pvLooksText(u([...Buffer.from('ab'), 0xe2, 0x82])), true); // the first two bytes of a euro sign, cut
  assert.equal(ctx.pvLooksText(u([0xe2, 0x82, 0x41, 0x42])), false); // a broken sequence in the middle
});

test('file tree helpers: link names, valid names, http(s)-only hrefs, drop rules, typed folder paths', () => {
  const f = ctx.ft;
  assert.equal(f.ftLinkName('Amazon list.url'), 'Amazon list'); assert.equal(f.ftLinkName('a.txt'), 'a.txt');
  assert.equal(f.ftDir('a/b/c.md'), 'a/b'); assert.equal(f.ftDir('c.md'), ''); assert.equal(f.ftBase('a/b/c.md'), 'c.md'); assert.equal(f.ftJoin('', 'x'), 'x'); assert.equal(f.ftJoin('a', 'x'), 'a/x');
  for (const bad of ['', ' a', 'a ', '.', '..', 'a/b', 'a\\b']) assert.equal(f.ftNameOk(bad), false, JSON.stringify(bad));
  assert.equal(f.ftNameOk('notes v2.md'), true);
  assert.equal(f.ftHref('https://a.b/c'), 'https://a.b/c'); assert.equal(f.ftHref('javascript:alert(1)'), ''); assert.equal(f.ftHref('file:///etc/passwd'), ''); assert.equal(f.ftHref(''), '');
  assert.equal(f.ftDropOk('a/x.md', false, 'a'), false); assert.equal(f.ftDropOk('a/x.md', false, ''), true); assert.equal(f.ftDropOk('x.md', false, ''), false);
  assert.equal(f.ftDropOk('a', true, 'a'), false); assert.equal(f.ftDropOk('a', true, 'a/b'), false); assert.equal(f.ftDropOk('a', true, 'ab'), true); assert.equal(f.ftDropOk('a/b', true, 'a'), false); assert.equal(f.ftDropOk('a/b', true, ''), true);
  assert.equal(f.ftDirPath(' docs//sub/ '), 'docs/sub'); assert.equal(f.ftDirPath(''), ''); assert.equal(f.ftDirPath('a/../b'), null); assert.equal(f.ftDirPath('a/./b'), null);
});

test('ftFilterMatch: case-insensitive substring of the full path; a link also matches its shown name; empty matches all', () => {
  const m = ctx.ft.ftFilterMatch;
  assert.equal(m('docs/Notes/a.md', null, ''), true); assert.equal(m('docs/Notes/a.md', null, '   '), true);
  assert.equal(m('docs/Notes/a.md', null, 'notes/A'), true); assert.equal(m('docs/Notes/a.md', null, 'DOCS'), true);
  assert.equal(m('docs/Notes/a.md', null, 'zzz'), false);
  assert.equal(m('links/x.url', 'Amazon list', 'amazon'), true); assert.equal(m('links/x.url', 'Amazon list', 'links/'), true); assert.equal(m('links/x.url', 'Amazon list', 'ebay'), false);
});

test('ftTileList: previewable files only, filtered, newest first with mtimes else tree order; links and no-extension files left out', () => {
  const t = (...a) => [...ctx.ft.ftTileList(...a)].map((o) => ({ ...o })); // plain copies for deepEqual
  const files = ['z.png', 'docs/b.md', 'docs/a.txt', 'LICENSE', 'notes', 'Dockerfile', 'a.zip', 'links/x.url', 'clip.mp4', 'song.mp3', 'a.pdf', 'img/old.jpg'];
  const links = { 'links/x.url': 'https://a.example/' }, sizes = { 'z.png': 100, 'docs/b.md': 5 };
  const tree = t(files, sizes, null, links, '').map((x) => x.path);
  assert.deepEqual(tree, ['docs/a.txt', 'docs/b.md', 'img/old.jpg', 'clip.mp4', 'Dockerfile', 'song.mp3', 'z.png']); // folders first, then names (case-insensitive)
  assert.deepEqual(t(files, sizes, {}, links, '').map((x) => x.path), tree); // an empty mtimes map = no times
  const timed = t(files, sizes, { 'z.png': 50, 'docs/b.md': 300, 'docs/a.txt': 100, 'img/old.jpg': 10, 'clip.mp4': 300 }, links, '').map((x) => x.path);
  assert.deepEqual(timed, ['docs/b.md', 'clip.mp4', 'docs/a.txt', 'z.png', 'img/old.jpg', 'Dockerfile', 'song.mp3']); // newest first, ties in tree order, no time last
  assert.deepEqual(t(files, sizes, null, links, 'DOCS/').map((x) => [x.path, x.kind, x.size]), [['docs/a.txt', 'text', -1], ['docs/b.md', 'text', 5]]);
  assert.deepEqual(t(files, sizes, null, links, '.png').map((x) => [x.path, x.kind, x.size]), [['z.png', 'image', 100]]);
  assert.deepEqual(t(files, sizes, null, links, 'LICENSE'), []); assert.deepEqual(t([], null, null, null, ''), []);
  assert.equal(t(['x.url'], null, null, { 'x.url': 'u' }, '').length, 0);
});

test('ftTileList kinds: only the allowed kinds, combined with the text filter; [] = nothing, null = all; ftKindCounts counts per kind for the text filter', () => {
  const t = (...a) => [...ctx.ft.ftTileList(...a)].map((o) => o.path);
  const files = ['a.png', 'b.png', 'n.md', 'docs/c.md', 'v.mp4', 's.mp3', 'x.zip', 'l.url'], links = { 'l.url': 'https://x.example/' };
  assert.deepEqual(t(files, null, null, links, '', null), ['docs/c.md', 'a.png', 'b.png', 'n.md', 's.mp3', 'v.mp4']);
  assert.deepEqual(t(files, null, null, links, '', ['image']), ['a.png', 'b.png']);
  assert.deepEqual(t(files, null, null, links, '', ['text', 'audio']), ['docs/c.md', 'n.md', 's.mp3']);
  assert.deepEqual(t(files, null, null, links, 'a', ['image', 'text']), ['a.png']); // both filters must match
  assert.deepEqual(t(files, null, null, links, '', []), []);
  assert.deepEqual({ ...ctx.ft.ftKindCounts(files, links, '') }, { image: 2, text: 2, video: 1, audio: 1 });
  assert.deepEqual({ ...ctx.ft.ftKindCounts(files, links, 'docs') }, { image: 0, text: 1, video: 0, audio: 0 });
});
