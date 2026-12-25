// lib/opml.js: the OPML reader (nesting, attributes, entities, refusals, hostile input) and the import plan (mapping, markup made inert).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_BYTES, OpmlError, parseOpml, planImport } from '../../server/lib/opml.js';

const wrap = (body, head = '') => `<?xml version="1.0"?><opml version="2.0"><head>${head}</head><body>${body}</body></opml>`;
const refused = (s) => assert.throws(() => parseOpml(s), OpmlError);
const plan = (body, o = {}) => planImport(parseOpml(wrap(body)), { today: '2026-12-13', ...o });

test('parse: nesting, both quote styles, self-closing, notes, completion', () => {
  const r = parseOpml(wrap(`<outline text="a" _note="n"><outline text='b' _complete="true"/><outline text="c"></outline></outline><outline text="d"/>`));
  assert.equal(r.nodes.length, 2);
  const [a, d] = r.nodes;
  assert.deepEqual([a.text, a.note, a.complete, a.children.map((x) => x.text), a.children.map((x) => x.complete)], ['a', 'n', false, ['b', 'c'], [true, false]]);
  assert.equal(d.text, 'd');
});

test('parse: the five XML entities and numeric character references; the title', () => {
  const r = parseOpml(wrap(`<outline text="&lt;&gt;&amp;&quot;&apos; &#65;&#x42; &#10;x" _note="n&#10;m"/>`, '<title>A &amp; B</title>'));
  assert.equal(r.nodes[0].text, `<>&"' AB \nx`);
  assert.equal(r.nodes[0].note, 'n\nm');
  assert.equal(r.title, 'A & B');
  assert.equal(parseOpml(wrap('', '<title><![CDATA[x < y]]></title>')).title, 'x < y');
  assert.equal(parseOpml(wrap(`<outline text="&#xD800;&#0;"/>`)).nodes[0].text, '\ufffd\ufffd');
});

test('parse: comments, processing instructions and unknown elements are ignored; outlines outside the body are not read', () => {
  const r = parseOpml(`<?xml version="1.0"?><?pi x?><opml><!-- <outline text="no"/> --><head><title>T</title><outline text="in head"><outline text="x"/></outline></head><body><foo><outline text="in foo"/></foo><outline text="yes"><bar a="1"/><outline text="kid"/></outline></body></opml>`);
  assert.deepEqual(r.nodes.map((n) => [n.text, n.children.map((k) => k.text)]), [['yes', ['kid']]]);
});

test('parse: DOCTYPE and ENTITY are refused', () => {
  refused(`<?xml version="1.0"?><!DOCTYPE opml [<!ENTITY a "b">]><opml><body><outline text="&a;"/></body></opml>`);
  refused(wrap('<outline text="x"/>').replace('<opml', '<!doctype opml><opml'));
});

test('parse: depth 100 is read, 101 is refused', () => {
  const nest = (n) => '<outline text="x">'.repeat(n) + '</outline>'.repeat(n);
  let nd = parseOpml(wrap(nest(100))).nodes, d = 0;
  while (nd.length) { d++; nd = nd[0].children; }
  assert.equal(d, 100);
  refused(wrap(nest(101)));
});

test('parse: hostile nesting (200k deep, outlines or other elements) is refused, not a crash', () => {
  refused(wrap('<outline text="x">'.repeat(200000)));
  refused(wrap('<a>'.repeat(200000)));
  refused(wrap('<a><outline text="x">'.repeat(100000)));
  assert.ok(parseOpml(wrap('</outline>'.repeat(200000))).nodes.length === 0); // stray closers: nothing to close, nothing to fail
});

test('parse: empty, whitespace-only, not OPML, too large', () => {
  refused(''); refused('  \n ');
  refused('<?xml version="1.0"?><rss><channel><title>x</title></channel></rss>');
  refused('just some text');
  refused('x'.repeat(MAX_BYTES + 1));
  assert.deepEqual(parseOpml('<opml><body/></opml>'), { title: '', nodes: [] });
  assert.equal(parseOpml('\ufeff' + wrap('<outline text="bom"/>')).nodes[0].text, 'bom');
});

test('parse: a truncated file keeps what was complete and does not hang', () => {
  assert.equal(parseOpml('<opml><body><outline text="a"/><outline text="b').nodes.length, 1);
  assert.equal(parseOpml('<opml><body><outline text="a"/><outline').nodes.length, 1);
});

test('plan: mapping - one todo per top-level bullet, note first, descendants as a nested list with their notes', () => {
  const p = plan(`<outline text="Top" _note="the note"><outline text="a" _note="an"><outline text="a1"/></outline><outline text="b"/></outline><outline text="Plain"/>`, { fileName: 'My Outline.opml' });
  assert.equal(p.parentTitle, 'My Outline (imported 2026-12-13)');
  assert.deepEqual(p.todos, [
    { title: 'Top', content: '<p>the note</p><ul><li>a<br>an<ul><li>a1</li></ul></li><li>b</li></ul>', done: false },
    { title: 'Plain', content: '', done: false },
  ]);
});

test('plan: parent title - head title, else the file name without extension, else the fallback; generic titles do not count', () => {
  const t = (head, fileName) => planImport(parseOpml(wrap('<outline text="x"/>', head)), { today: 'D', fileName }).parentTitle;
  assert.equal(t('<title>Trip &amp; Tax</title>', 'f.opml'), 'Trip & Tax (imported D)');
  assert.equal(t('<title></title>', 'C:\\docs\\Garden.v2.opml'), 'Garden.v2 (imported D)');
  assert.equal(t('<title>Untitled</title>', 'dir/Notes.xml'), 'Notes (imported D)');
  assert.equal(t('', ''), 'Imported outline (imported D)');
  assert.equal(t('<title>  </title>', '.opml'), 'Imported outline (imported D)');
});

test('plan: a title over 200 characters is cut, and the full text leads the body', () => {
  const long = 'word '.repeat(80).trim(); // 399
  const p = plan(`<outline text="${long}" _note="n"/><outline text="${'x'.repeat(200)}"/>`);
  assert.equal(Array.from(p.todos[0].title).length, 200);
  assert.ok(p.todos[0].title.endsWith('\u2026'));
  assert.equal(p.todos[0].content, `<p>${long}</p><p>n</p>`);
  assert.equal(p.todos[1].title.length, 200); // exactly 200 stays whole
  assert.equal(p.todos[1].content, '');
});

test('plan: completed bullets - skipped with their subtree by default, imported as done with the flag, descendants marked', () => {
  const body = `<outline text="open"><outline text="d1" _complete="true"><outline text="d2"/></outline><outline text="d3"/></outline><outline text="finished" _complete="true" _note="fn"><outline text="k1" _complete="true"/><outline text="k2"/></outline>`;
  const a = plan(body);
  assert.deepEqual([a.todos.map((t) => t.title), a.todos[0].content, a.skippedCompleted], [['open'], '<ul><li>d3</li></ul>', 5]); // d1 d2 finished k1 k2
  const b = plan(body, { completed: true });
  assert.equal(b.skippedCompleted, 0);
  assert.deepEqual(b.todos.map((t) => [t.title, t.done]), [['open', false], ['finished', true]]);
  assert.equal(b.todos[0].content, '<ul><li>\u2713 d1<ul><li>d2</li></ul></li><li>d3</li></ul>');
  assert.equal(b.todos[1].content, '<p>fn</p><ul><li>\u2713 k1</li><li>k2</li></ul>');
});

test('plan: empty bullets are dropped (no text, no note, nothing under them); one with a note or children stays', () => {
  const p = plan(`<outline text=""/><outline text="  "/><outline text="&lt;b&gt;&lt;/b&gt;"/><outline text="" _note="only a note"/><outline text=""><outline text="kid"/></outline><outline text="x"><outline text=""/></outline>`);
  assert.equal(p.dropped, 4); // three empty top-level + the empty child of x
  assert.deepEqual(p.todos.map((t) => t.title), ['(untitled)', '(untitled)', 'x']);
  assert.equal(p.todos[0].content, '<p>only a note</p>');
  assert.equal(p.todos[1].content, '<ul><li>kid</li></ul>');
});

test('plan: markup is stripped to visible text and what is left is escaped for the HTML content format', () => {
  const p = plan(`<outline text="&lt;b&gt;Bold&lt;/b&gt; &lt;i&gt;it&lt;/i&gt; &amp;amp; &amp;lt;tag&amp;gt; &amp;#65; &amp;nbsp;x" _note="&lt;img src=x onerror=alert(1)&gt;line1&lt;br&gt;line2 &lt;script&gt;alert(2)&lt;/script&gt;"><outline text="&lt;a href=&quot;javascript:alert(1)&quot;&gt;click&lt;/a&gt; &lt;a href=&quot;https://ok.test/p?a=1&amp;amp;b=2&quot;&gt;site&lt;/a&gt; &lt;a href=&quot;data:text/html,x&quot;&gt;d&lt;/a&gt;" _note="1 &amp;lt; 2 &amp;amp;&amp;amp; 3 &amp;gt; 2"/><outline text="a &lt; b and c &gt; d &lt;3"/></outline>`);
  const t = p.todos[0];
  assert.equal(t.title, 'Bold it & <tag> A x');
  assert.equal(t.content, '<p>line1<br>line2</p><ul><li>click site (https://ok.test/p?a=1&amp;b=2) d<br>1 &lt; 2 &amp;&amp; 3 &gt; 2</li><li>a &lt; b and c &gt; d &lt;3</li></ul>');
  for (const bad of ['<img', 'onerror=alert(1)>', '<script', 'javascript:', 'data:text', '<a ']) assert.equal(JSON.stringify(p).includes(bad) && t.content.includes(bad), false, bad);
  assert.equal(/<(?!\/?(?:p|br|ul|li)>)/.test(p.todos.map((x) => x.content).join('')), false); // only the four tags this module writes
});

test('plan: an unclosed tag, a lone < and hostile quoting stay inert text and finish fast', () => {
  const p = plan(`<outline text="&lt;a href=&quot;x &lt;b&gt;never closed"/><outline text="5 &lt; 6"/><outline text="${'&lt;a &quot;'.repeat(20000)}"/>`);
  assert.equal(/<(?!\/?(?:p|br|ul|li)>)/.test(p.todos.map((x) => x.content).join('')), false);
  assert.equal(p.todos[1].title, '5 < 6');
});

test('plan: the real-shaped fixture', () => {
  const parsed = parseOpml(readFileSync(new URL('../fixtures/workflowy-sample.opml', import.meta.url), 'utf8'));
  const p = planImport(parsed, { today: '2026-12-13', fileName: 'workflowy-sample.opml' });
  assert.equal(p.parentTitle, 'workflowy-sample (imported 2026-12-13)');
  assert.deepEqual(p.todos.map((t) => t.title), ['Launch plan Q1', 'Research & reading', 'Home', 'Read this later', 'Ideas']);
  assert.equal(p.todos[0].content.startsWith('<p>Owner: Sam &amp; Lee<br>Review weekly</p><ul><li>Website<br>Copy is in the doc (https://example.test/doc?a=1&amp;b=2)<ul>'), true);
  assert.equal(p.skippedCompleted, 8); // Hero image, Announcement+2, Thinking.., Renew passport, Compost bin, Taxes
  assert.equal(p.dropped, 1);
  assert.equal(p.todos.every((t) => !t.done), true);
  const q = planImport(parsed, { completed: true, today: 'D' });
  assert.deepEqual([q.skippedCompleted, q.todos.length, q.todos.filter((t) => t.done).length], [0, 6, 1]);
});

test('plan: 100 levels render as 99 nested list items (no recursion)', () => {
  const nest = '<outline text="x">'.repeat(100) + '</outline>'.repeat(100);
  const p = plan(nest);
  assert.equal(p.todos[0].content.split('<li>').length - 1, 99);
});
