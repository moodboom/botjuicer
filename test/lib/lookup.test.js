// sandbox/bin/mam-lookup (docs/design/tooling.md, "Free research sources") against a local fake of every source, reached through MAM_LOOKUP_BASE:
// one parse test per subcommand (text and --json), dates reach the query, the cache, 429 -> exit 4, the XML and address guards, the User-Agent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const CLI = fileURLToPath(new URL('../../sandbox/bin/mam-lookup', import.meta.url));
let srv, base, home, reqs;
const json = (res, o, code = 200) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
const xml = (res, s) => { res.setHeader('content-type', 'application/xml'); res.end(s); };

const ROUTES = {
  '/wiki/w/api.php': (u, res) => (u.searchParams.get('prop') === 'extracts'
    ? json(res, { query: { pages: [{ title: 'Krebs cycle', extract: 'The Krebs cycle is a pathway.\n== History ==\nFound in 1937.' }] } })
    : json(res, { query: { search: [{ title: 'Krebs cycle', timestamp: '2026-11-02T10:00:00Z', snippet: 'The <span class="searchmatch">Krebs</span> cycle &amp; more' }] } })),
  '/papers/works': (u, res) => (u.searchParams.get('search') === 'oafail' ? json(res, { error: 'down' }, 500)
    : json(res, { results: [{ id: 'https://openalex.org/W1', title: 'Fasting study', doi: 'https://doi.org/10.1/abc', publication_date: '2024-03-04', cited_by_count: 42,
      authorships: [{ author: { display_name: 'A One' } }, { author: { display_name: 'B Two' } }], primary_location: { source: { display_name: 'Nature' } },
      open_access: { oa_url: 'https://example.org/fasting.pdf' }, abstract_inverted_index: { Fasting: [0], helps: [1] } }] })),
  '/crossref/works': (u, res) => json(res, { message: { items: [{ title: ['Crossref hit'], DOI: '10.2/xyz', URL: 'https://doi.org/10.2/xyz', issued: { 'date-parts': [[2023, 5]] },
    author: [{ given: 'C', family: 'Three' }], 'container-title': ['Journal X'], 'is-referenced-by-count': 7 }] } }),
  '/arxiv/api/query': (u, res) => xml(res, `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2501.00001v1</id><published>2025-01-02T00:00:00Z</published>
    <title>Diffusion
    models</title><summary>We study things.</summary><author><name>D Four</name></author><category term="cs.LG"/></entry></feed>`),
  '/pubmed/entrez/eutils/esearch.fcgi': (u, res) => json(res, { esearchresult: { idlist: ['111'] } }),
  '/pubmed/entrez/eutils/esummary.fcgi': (u, res) => json(res, { result: { uids: ['111'], 111: { title: 'Melatonin trial.', sortpubdate: '2025/03/01 00:00', fulljournalname: 'Sleep Journal',
    authors: [{ name: 'E Five' }], articleids: [{ idtype: 'doi', value: '10.3/mel' }] } } }),
  '/news/api/v2/doc/doc': (u, res) => json(res, { articles: [{ url: 'https://news.example/a', title: 'Hafenstreik', seendate: '20261105T093000Z', domain: 'news.example', sourcecountry: 'Germany', language: 'German' }] }),
  '/hn/api/v1/search': (u, res) => (u.searchParams.get('query') === 'limit' ? res.writeHead(429, { 'content-type': 'application/json' }).end('{"message":"Rate limit reached for this IP"}')
    : json(res, { hits: [{ objectID: '9', title: 'SQLite is great', url: 'https://sqlite.example/', points: 100, num_comments: 5, created_at: '2026-01-02T03:04:05Z' }] })),
  '/hn/api/v1/search_by_date': (u, res) => json(res, { hits: [{ objectID: '10', title: 'Dated', url: '', points: 1, num_comments: 0, created_at: '2026-02-03T00:00:00Z' }] }),
  '/stack/2.3/search/advanced': (u, res) => { res.setHeader('content-type', 'application/json'); res.setHeader('content-encoding', 'gzip');
    res.end(gzipSync(JSON.stringify({ items: [{ title: 'How to &amp; async', link: 'https://stackoverflow.com/q/1', creation_date: 1700000000, score: 12, answer_count: 3, accepted_answer_id: 5, is_answered: true, tags: ['python'] }] }))); },
  '/github/search/repositories': (u, res) => json(res, { items: [{ full_name: 'o/parser', html_url: 'https://github.com/o/parser', pushed_at: '2026-10-01T00:00:00Z', stargazers_count: 99, language: 'Rust', description: 'A parser' }] }),
  '/github/search/issues': (u, res) => json(res, { items: [{ title: 'Leak', html_url: 'https://github.com/o/r/issues/3', created_at: '2026-09-01T00:00:00Z', state: 'open', comments: 2, body: 'It leaks', repository_url: 'https://api.github.com/repos/o/r' }] }),
  '/books/search.json': (u, res) => json(res, { docs: [{ key: '/works/OL1W', title: 'Dune', author_name: ['Frank Herbert'], first_publish_year: 1965, edition_count: 150, subject: ['Fiction'] }] }),
  '/place/search': (u, res) => json(res, [{ display_name: 'Brandenburger Tor, Berlin', name: 'Brandenburger Tor', category: 'historic', type: 'monument', lat: '52.5163', lon: '13.3777', osm_type: 'way', osm_id: 5 }]),
  '/archive/wayback/available': (u, res) => json(res, { archived_snapshots: { closest: { available: true, timestamp: '20200101000000', url: 'http://web.archive.org/web/20200101000000/http://example.com/' } } }),
  '/archive/cdx/search/cdx': (u, res) => json(res, [['urlkey', 'timestamp', 'original'], u.searchParams.get('limit') === '1' ? ['k', '20010101000000', 'http://example.com/'] : ['k', '20261201000000', 'https://example.com/']]),
  '/feed.xml': (u, res) => xml(res, `<rss version="2.0"><channel><title>My Blog</title>
    <item><title>New post</title><link>https://b.example/new</link><pubDate>Tue, 03 Nov 2026 10:00:00 GMT</pubDate><description>&lt;p&gt;Hello&lt;/p&gt;</description></item>
    <item><title>Old post</title><link>https://b.example/old</link><pubDate>Mon, 03 Aug 2026 10:00:00 GMT</pubDate></item></channel></rss>`),
  '/evil.xml': (u, res) => xml(res, '<?xml version="1.0"?>\n<!DOCTYPE rss [<!ENTITY x "boom">]><rss><channel><title>&x;</title></channel></rss>'),
  '/robots.txt': (u, res) => res.end(`User-agent: *\nSitemap: ${base}/sitemap_index.xml\n`),
  '/sitemap_index.xml': (u, res) => xml(res, `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${base}/blog.xml.gz</loc></sitemap></sitemapindex>`),
  '/blog.xml.gz': (u, res) => { res.end(gzipSync('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://s.example/blog/a</loc><lastmod>2026-11-01</lastmod></url><url><loc>https://s.example/about</loc></url></urlset>')); },
};

before(async () => {
  srv = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    reqs.push({ path: u.pathname, search: u.search, ua: req.headers['user-agent'], q: u.searchParams });
    const route = ROUTES[u.pathname.replace(/^\/(feed|sitemap)(?=\/)/, '')] || ROUTES[u.pathname];
    if (!route) { res.statusCode = 404; return res.end('nope'); }
    route(u, res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { srv.close(); });
beforeEach(() => { reqs = []; home = mkdtempSync(join(tmpdir(), 'mam-lookup-')); });

const run = (args, extra = {}) => new Promise((resolve) => {
  const env = { PATH: process.env.PATH, HOME: home, MAM_LOOKUP_BASE: base, MAM_LOOKUP_CONTACT: 'ops@example.org', ...extra };
  if (extra.MAM_LOOKUP_CONTACT === '') delete env.MAM_LOOKUP_CONTACT;
  if (extra.MAM_LOOKUP_BASE === '') delete env.MAM_LOOKUP_BASE;
  execFile('python3', [CLI, ...args], { env, timeout: 30000 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
});
const asJson = async (args) => { const r = await run([...args, '--json']); assert.equal(r.code, 0, r.stderr); return JSON.parse(r.stdout); };

test('wiki: text output (title, date and source, url, snippet without markup) and --page prints the extract', async () => {
  const r = await run(['wiki', 'krebs']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'Krebs cycle\n2026-11-02 · Wikipedia\nhttps://en.wikipedia.org/wiki/Krebs_cycle\nThe Krebs cycle & more');
  const p = await run(['wiki', '--page', 'Krebs cycle']);
  assert.match(p.stdout, /Krebs cycle\nWikipedia\nhttps:\/\/en\.wikipedia\.org\/wiki\/Krebs_cycle\n\nThe Krebs cycle is a pathway\.\n== History ==/);
  assert.equal(reqs[1].q.get('titles'), 'Krebs cycle');
  const rs = await run(['wiki', '--since', '2020-01-01', 'krebs']);
  assert.match(rs.stderr, /--since is ignored by "wiki"/);
});

test('papers: OpenAlex fields, dates reach the filter, Crossref is the fallback when OpenAlex fails', async () => {
  const [w] = await asJson(['papers', 'fasting', '--since', '2023-01-01', '--until', '2024-12-31', '--lang', 'en']);
  assert.deepEqual([w.title, w.url, w.date, w.source, w.cited_by, w.doi, w.venue, w.snippet], ['Fasting study', 'https://example.org/fasting.pdf', '2024-03-04', 'OpenAlex', 42, 'https://doi.org/10.1/abc', 'Nature', 'Fasting helps']);
  assert.deepEqual(w.authors, ['A One', 'B Two']);
  assert.equal(reqs[0].q.get('filter'), 'from_publication_date:2023-01-01,to_publication_date:2024-12-31,language:en');
  const t = await run(['papers', 'fasting']);
  assert.match(t.stdout, /A One, B Two · Nature · cited by 42 · doi:10\.1\/abc/);
  const [c] = await asJson(['papers', 'oafail']);
  assert.deepEqual([c.title, c.source, c.date, c.cited_by], ['Crossref hit', 'Crossref', '2023-05', 7]);
});

test('arxiv: Atom parsed, whitespace collapsed, dates become submittedDate', async () => {
  const [e] = await asJson(['arxiv', 'diffusion', 'models', '--since', '2025-01-01', '--until', '2025-02-01']);
  assert.deepEqual([e.title, e.url, e.date, e.source, e.snippet], ['Diffusion models', 'http://arxiv.org/abs/2501.00001v1', '2025-01-02', 'arXiv', 'We study things.']);
  assert.match(reqs[0].q.get('search_query'), /all:diffusion AND all:models AND submittedDate:\[202501010000 TO 202502012359\]/);
  assert.match((await run(['arxiv', 'x'])).stdout, /D Four · cs\.LG/);
});

test('pubmed: esearch then esummary, dates become pdat range', async () => {
  const [e] = await asJson(['pubmed', 'melatonin', '--since', '2025-01-01']);
  assert.deepEqual([e.title, e.url, e.date, e.venue, e.doi], ['Melatonin trial.', 'https://pubmed.ncbi.nlm.nih.gov/111/', '2025-03-01', 'Sleep Journal', '10.3/mel']);
  assert.equal(reqs[0].q.get('mindate'), '2025/01/01');
  assert.equal(reqs[0].q.get('datetype'), 'pdat');
  assert.equal(reqs[1].q.get('id'), '111');
  assert.match((await run(['pubmed', 'x'])).stdout, /E Five · Sleep Journal · doi:10\.3\/mel/);
});

test('news: GDELT operators and datetimes reach the query', async () => {
  const [a] = await asJson(['news', 'port strike', '--since', '2026-11-01', '--until', '2026-11-30', '--lang', 'de', '--country', 'Germany']);
  assert.deepEqual([a.title, a.url, a.date, a.source], ['Hafenstreik', 'https://news.example/a', '2026-11-05', 'news.example']);
  const q = reqs[0].q;
  assert.equal(q.get('query'), 'port strike sourcelang:german sourcecountry:germany');
  assert.equal(q.get('startdatetime'), '20261101000000');
  assert.equal(q.get('enddatetime'), '20261130235959');
  assert.equal(q.get('maxrecords'), '8');
  assert.match((await run(['news', 'x'])).stdout, /Hafenstreik\n2026-11-05 · news\.example\nhttps:\/\/news\.example\/a\nGermany · German/);
});

test('hn: search, search_by_date with numericFilters when dates are given', async () => {
  const [a] = await asJson(['hn', 'sqlite']);
  assert.deepEqual([a.title, a.date, a.points, a.discussion], ['SQLite is great', '2026-01-02', 100, 'https://news.ycombinator.com/item?id=9']);
  assert.equal(reqs[0].path, '/hn/api/v1/search');
  const [b] = await asJson(['hn', 'sqlite', '--since', '2026-02-01', '--until', '2026-02-28']);
  assert.equal(b.title, 'Dated');
  assert.equal(reqs[1].path, '/hn/api/v1/search_by_date');
  assert.equal(reqs[1].q.get('numericFilters'), 'created_at_i>=1769904000,created_at_i<=1772323199');
  assert.match((await run(['hn', 'sqlite'])).stdout, /100 points · 5 comments/);
});

test('stack: a gzip response is decoded, site and epoch dates reach the query', async () => {
  const [a] = await asJson(['stack', 'asyncio', '--site', 'unix', '--since', '2023-11-14', '--until', '2023-11-15']);
  assert.deepEqual([a.title, a.url, a.date, a.score], ['How to & async', 'https://stackoverflow.com/q/1', '2023-11-14', 12]);
  assert.equal(reqs[0].q.get('site'), 'unix');
  assert.equal(reqs[0].q.get('fromdate'), '1699920000');
  assert.equal(reqs[0].q.get('todate'), '1700092799');
  assert.match((await run(['stack', 'x'])).stdout, /score 12 · 3 answers \(accepted\) · python/);
});

test('github: repositories, --issues, dates become a created: qualifier', async () => {
  const [r] = await asJson(['github', 'parser', '--since', '2026-01-01']);
  assert.deepEqual([r.title, r.url, r.date, r.stars, r.language], ['o/parser', 'https://github.com/o/parser', '2026-10-01', 99, 'Rust']);
  assert.equal(reqs[0].q.get('q'), 'parser created:>=2026-01-01');
  const [i] = await asJson(['github', '--issues', 'leak']);
  assert.deepEqual([i.title, i.repo, i.state, i.date], ['Leak', 'o/r', 'open', '2026-09-01']);
  assert.equal(reqs[1].path, '/github/search/issues');
  assert.match((await run(['github', 'x'])).stdout, /99 stars · Rust · A parser/);
});

test('books: Open Library docs parsed, --lang becomes a 3-letter code', async () => {
  const [b] = await asJson(['books', 'dune', '--lang', 'en']);
  assert.deepEqual([b.title, b.url, b.date, b.authors], ['Dune', 'https://openlibrary.org/works/OL1W', '1965', ['Frank Herbert']]);
  assert.equal(reqs[0].q.get('language'), 'eng');
  assert.match((await run(['books', 'x'])).stdout, /Frank Herbert · 150 editions/);
});

test('place: name, type, lat/lon and an openstreetmap.org link', async () => {
  const [p] = await asJson(['place', 'Brandenburger Tor', '--lang', 'de']);
  assert.deepEqual([p.title, p.url, p.lat, p.lon, p.type], ['Brandenburger Tor, Berlin', 'https://www.openstreetmap.org/way/5', '52.5163', '13.3777', 'monument']);
  assert.match(p.map, /^https:\/\/www\.openstreetmap\.org\/\?mlat=52\.5163&mlon=13\.3777/);
  assert.equal(reqs[0].q.get('accept-language'), 'de');
  assert.match((await run(['place', 'x'])).stdout, /historic\/monument · lat 52\.5163, lon 13\.3777/);
});

test('place: only with the operator\'s MAM_LOOKUP_CONTACT, which goes into the User-Agent of this source alone', async () => {
  const r = await run(['place', 'x'], { MAM_LOOKUP_CONTACT: '' });
  assert.equal(r.code, 1); assert.match(r.stderr, /not set up on this install.*MAM_LOOKUP_CONTACT/); assert.equal(reqs.length, 0);
  await run(['place', 'y', '--no-cache']);
  assert.equal(reqs.at(-1).ua, 'mam-lookup/1.0 (ops@example.org)');
});

test('place: two processes are spaced at least a second apart', async () => {
  const t0 = Date.now();
  await Promise.all([run(['place', 'a']), run(['place', 'b'])]);
  assert.ok(Date.now() - t0 >= 1000, `took ${Date.now() - t0} ms`);
});

test('archive: closest, first and last capture; --at reaches the query', async () => {
  const r = await asJson(['archive', 'example.com', '--at', '20200101']);
  assert.deepEqual(r.map((x) => x.date), ['2020-01-01', '2001-01-01', '2026-12-01']);
  assert.equal(r[0].url, 'https://web.archive.org/web/20200101000000/http://example.com/');
  assert.equal(reqs[0].q.get('timestamp'), '20200101');
  assert.deepEqual(reqs.slice(1).map((x) => x.q.get('limit')), ['1', '-1']);
});

test('feed: items listed, --since filters, the snippet loses its markup', async () => {
  const all = await asJson(['feed', `${base}/feed.xml`]);
  assert.deepEqual(all.map((x) => x.title), ['New post', 'Old post']);
  const [n] = await asJson(['feed', `${base}/feed.xml`, '--since', '2026-10-01']);
  assert.deepEqual([n.title, n.url, n.date, n.source, n.snippet], ['New post', 'https://b.example/new', '2026-11-03', 'My Blog', 'Hello']);
  assert.equal((await asJson(['feed', `${base}/feed.xml`, '--since', '2026-10-01'])).length, 1);
  assert.match((await run(['feed', `${base}/feed.xml`, '-n', '1'])).stdout, /^New post\n2026-11-03 · My Blog\nhttps:\/\/b\.example\/new\nHello\n$/);
});

test('feed refuses a DOCTYPE / entity declaration', async () => {
  const r = await run(['feed', `${base}/evil.xml`]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /DOCTYPE or entity/);
});

test('sitemap: robots.txt, one level of index, a gzip sitemap, --match and --since', async () => {
  const all = await asJson(['sitemap', base]);
  assert.deepEqual(all.map((x) => x.url), ['https://s.example/blog/a', 'https://s.example/about']);
  assert.equal(all[0].date, '2026-11-01');
  assert.deepEqual((await asJson(['sitemap', base, '--match', 'BLOG'])).map((x) => x.url), ['https://s.example/blog/a']);
  assert.deepEqual((await asJson(['sitemap', base, '--since', '2026-10-01'])).map((x) => x.url), ['https://s.example/blog/a']);
  assert.deepEqual((await asJson(['sitemap', `${base}/sitemap_index.xml`])).length, 2);
});

test('news: when GDELT refuses, the source says so and exits 4 (no second search engine is asked)', async () => {
  const gd = ROUTES['/news/api/v2/doc/doc'];
  ROUTES['/news/api/v2/doc/doc'] = (u, res) => res.writeHead(429, { 'content-type': 'text/plain' }).end('Please limit requests');
  try {
    const r = await run(['news', 'port strike', '--json']);
    assert.equal(r.code, 4, r.stderr);
    assert.ok(reqs.every((q) => q.path === '/news/api/v2/doc/doc'), JSON.stringify(reqs.map((q) => q.path)));
  } finally { ROUTES['/news/api/v2/doc/doc'] = gd; }
});

test('sitemap: a site without one says so plainly', async () => {
  const keep = { r: ROUTES['/robots.txt'] };
  ROUTES['/robots.txt'] = (u, res) => res.end('User-agent: *\n');
  try {
    const r = await run(['sitemap', base]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /publishes no sitemap \(none named in its robots\.txt, none at .*\/sitemap\.xml\)/);
  } finally { ROUTES['/robots.txt'] = keep.r; }
});

test('no results: "no results" and exit 0 (text), [] (--json)', async () => {
  ROUTES['/books/search.json'] = (u, res) => json(res, { docs: [] });
  const r = await run(['books', 'zzz']);
  assert.deepEqual([r.code, r.stdout.trim()], [0, 'no results']);
  assert.equal((await run(['books', 'zzz', '--json'])).stdout.trim(), '[]');
});

test('cache: a second identical call makes no request, --no-cache does; files are 0600', async () => {
  await run(['hn', 'cached']);
  await run(['hn', 'cached']);
  assert.equal(reqs.length, 1);
  await run(['hn', 'cached', '--no-cache']);
  assert.equal(reqs.length, 2);
  const dir = join(home, '.cache/mam/lookup');
  const files = readdirSync(dir).filter((f) => f.endsWith('.cache'));
  assert.equal(files.length, 1);
  assert.equal(statSync(join(dir, files[0])).mode & 0o777, 0o600);
});

test('HTTP 429 is exit 4 with the source\'s own words and the shared-limit hint; it is not cached', async () => {
  const r = await run(['hn', 'limit']);
  assert.equal(r.code, 4);
  assert.match(r.stderr, /hn refused the request \(HTTP 429\): "Rate limit reached for this IP"/);
  assert.match(r.stderr, /shared with other members: try again later or use another source/);
  assert.equal(r.stdout, '');
  await run(['hn', 'limit']);
  assert.equal(reqs.length, 2);
});

test('network failure is exit 5, a usage error exit 2', async () => {
  const r = await run(['hn', 'x'], { MAM_LOOKUP_BASE: 'http://127.0.0.1:1' });
  assert.equal(r.code, 5);
  assert.equal((await run(['hn', 'x', '--since', 'yesterday'])).code, 2);
  assert.equal((await run(['hn'])).code, 2);
  assert.equal((await run(['nosuch', 'x'])).code, 2);
});

test('address guard (MAM_LOOKUP_BASE unset): file:, loopback and private hosts are refused before any request', async () => {
  const off = { MAM_LOOKUP_BASE: '' };
  for (const u of ['file:///etc/passwd', `${base}/feed.xml`, 'http://localhost/x', 'http://10.1.2.3/x', 'http://169.254.169.254/latest', 'ftp://example.com/x']) {
    const r = await run(['feed', u], off);
    assert.equal(r.code, 2, `${u}: ${r.stderr}`);
  }
  assert.equal((await run(['sitemap', '127.0.0.1'], off)).code, 2);
  assert.equal((await run(['archive', 'http://192.168.0.1/'], off)).code, 2);
  assert.equal(reqs.length, 0);
});

test('every request carries the User-Agent mam-lookup/1.0 and nothing else identifying', async () => {
  await run(['wiki', 'a']); await run(['feed', `${base}/feed.xml`]); await run(['archive', 'example.com']);
  assert.ok(reqs.length >= 4);
  assert.ok(reqs.every((r) => r.ua === 'mam-lookup/1.0'), JSON.stringify(reqs.map((r) => r.ua)));
});

test('sources lists every subcommand', async () => {
  const r = await run(['sources']);
  for (const n of ['wiki', 'papers', 'arxiv', 'pubmed', 'news', 'hn', 'stack', 'github', 'books', 'place', 'archive', 'feed', 'sitemap']) assert.match(r.stdout, new RegExp(`^${n}\\s`, 'm'));
});
