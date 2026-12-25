// /terms/ and /privacy/ (pages/legal.js): public, no session needed. Core ships no legal text: a page exists only when the site's
// MAM_LEGAL_DIR holds its file; otherwise it answers 404 with one plain sentence, never an empty agreement.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { freshDb, makeApp, dir, load, withModules } from '../helpers.js';
await freshDb();
const { legalHtml, legalAvailable } = await load('pages/legal.js');

const legal = join(dir, 'legal');
let app; let tick = 0;
// every write gets its own mtime: the page re-reads a file when its mtime or size changes
const put = (name, text) => { const p = join(legal, name); writeFileSync(p, text); tick += 10; utimesSync(p, 1e9 + tick, 1e9 + tick); };
const get = (url) => app.inject({ method: 'GET', url });
const main = (body) => body.slice(body.indexOf('<main'), body.indexOf('</main>'));
before(async () => { app = await makeApp(); });
after(async () => { await app.close(); delete process.env.MAM_LEGAL_DIR; });
beforeEach(() => { rmSync(legal, { recursive: true, force: true }); mkdirSync(legal, { recursive: true }); process.env.MAM_LEGAL_DIR = legal; });

test('no MAM_LEGAL_DIR: both pages answer 404 and say the operator has published nothing', async () => {
  delete process.env.MAM_LEGAL_DIR;
  assert.deepEqual(legalAvailable(), { terms: false, privacy: false });
  for (const [path, title, what] of [['/terms/', 'Terms of service', 'terms of service'], ['/privacy/', 'Privacy', 'a privacy statement'], ['/terms', 'Terms of service', 'terms of service']]) {
    const r = await get(path);
    assert.equal(r.statusCode, 404, path);
    assert.match(r.headers['content-type'], /text\/html/);
    assert.equal(r.headers['cache-control'], 'no-store');
    const m = main(r.body);
    assert.ok(m.includes(`<h1>${title}</h1>`) && m.includes(`The operator of this site has not published ${what} yet.`), path);
    assert.ok(!m.includes('href="/terms/"') && !m.includes('href="/privacy/"'), 'no link to a page that is not there');
    assert.ok(!/<h2>|<li>/.test(m), 'no agreement text of any kind');
  }
});

test('a missing, empty, title-only or oversized file is a 404, each page by itself', async () => {
  put('terms.md', '# Terms\n\n## One\n\nText.\n');
  assert.deepEqual(legalAvailable(), { terms: true, privacy: false });
  assert.equal((await get('/terms/')).statusCode, 200);
  const p = await get('/privacy/');
  assert.equal(p.statusCode, 404);
  assert.ok(main(p.body).includes('href="/terms/"') && !main(p.body).includes('href="/privacy/"'));
  for (const text of ['', '   \n\n', '# Only a title\n', '# Title\n\nUpdated: today\n', `## Big\n\n${'x'.repeat(600 * 1024)}`]) {
    put('terms.md', text);
    assert.equal((await get('/terms/')).statusCode, 404, JSON.stringify(text.slice(0, 20)));
  }
  mkdirSync(join(legal, 'privacy.md')); // a directory of that name is not a page
  assert.equal((await get('/privacy/')).statusCode, 404);
});

test('the files are rendered: title, date, sections, lists, the site values; and read again when they change', async (t) => {
  process.env.MAM_SUPPORT_EMAIL = 'help@example.org';
  // {price} and {days} come from the legalValues hook (a billing module answers it): here a stand-in, no real module
  t.after(await withModules('none'));
  (await load('lib/modules.js')).hooks.on('legalValues', () => ({ price: '$20', days: 14 }));
  put('terms.md', '# Rules of the house\r\n\r\nUpdated: 1 May 2030\r\n\r\n## The service\r\n{brand} costs {price} a month, the first {days} days are free.\r\nWrite to {mail}. {unknown} stays.\r\n\r\n- one\r\n- two **bold** and *soft*\r\n\r\n1. first\r\n2. second\r\n\r\n### Small\r\n\r\nSee [the site](https://example.org/a?b=1&c=2).\r\n');
  put('privacy.md', '## What we keep\n\nNothing.\n');
  const r = await get('/terms/');
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['cache-control'], 'public, max-age=300');
  assert.ok(r.body.includes('<title>Rules of the house · MY AI MIND</title>'));
  assert.equal(main(r.body), `<main class="lg">
<nav><a href="/">MY AI MIND</a><a href="/terms/">Terms</a><a href="/privacy/">Privacy</a></nav>
<h1>Rules of the house</h1>
<p class="lg-dim">Last updated 1 May 2030</p>
<h2>The service</h2>
<p>MY AI MIND costs $20 a month, the first 14 days are free. Write to <a href="mailto:help@example.org">help@example.org</a>. {unknown} stays.</p>
<ul><li>one</li><li>two <b>bold</b> and <i>soft</i></li></ul>
<ol><li>first</li><li>second</li></ol>
<h3>Small</h3>
<p>See <a href="https://example.org/a?b=1&amp;c=2">the site</a>.</p>
`);
  const p = await get('/privacy/');
  assert.ok(main(p.body).includes('<h1>Privacy</h1>\n<h2>What we keep</h2>\n<p>Nothing.</p>'), 'no title line: the default title, no date line');
  put('privacy.md', '## What we keep\n\nYour name.\n');
  assert.ok((await get('/privacy/')).body.includes('<p>Your name.</p>'));
  delete process.env.MAM_SUPPORT_EMAIL;
});

test('nothing in a file reaches the page as HTML or as a script link', async () => {
  put('terms.md', '# <script>alert(1)</script>\n\nUpdated: <b>now</b>\n\n## A <img src=x onerror=alert(1)>\n\n<script>alert(2)</script> "quoted" \'single\'\n\n- <a href="javascript:alert(3)">x</a>\n\n[bad](javascript:alert(4)) [data](data:text/html,x) [quote](https://e.org/"onmouseover="alert)\n');
  const r = await get('/terms/');
  assert.equal(r.statusCode, 200);
  const m = main(r.body).split('</nav>')[1];
  const link = '<a href="https://e.org/&quot;onmouseover=&quot;alert">quote</a>'; // the one real link: its quotes cannot leave the href
  assert.ok(m.includes(link));
  assert.ok(!/<(?!\/?(h1|h2|p|ul|li)\b)/.test(m.replace(link, '').replace(/<p class="lg-dim">/, '<p>')), 'only the tags the renderer writes, no link of a javascript: or data: target: ' + m);
  assert.ok(m.includes('&lt;script&gt;alert(2)&lt;/script&gt; &quot;quoted&quot; &#39;single&#39;'));
  assert.ok(!r.body.split('<main')[0].includes('<script>alert(1)'), 'the title is escaped in the head too');
});

test('legalHtml is pure: a site value is never read as markup', () => {
  const d = legalHtml('## H\n\n{brand} and {mail}', { brand: '*x* &amp; **y**', mail: '' });
  assert.deepEqual(d, { title: '', updated: '', html: '<h2>H</h2>\n<p>*x* &amp; **y** and </p>' });
});

test('{price} and {days} are empty when no module answers legalValues', async (t) => {
  t.after(await withModules('none'));
  put('terms.md', '## Cost\n\n[{price}] [{days}] {brand}\n');
  put('privacy.md', '## What we keep\n\nNothing.\n');
  assert.ok(main((await get('/terms/')).body).includes('<p>[] [] MY AI MIND</p>'));
});
