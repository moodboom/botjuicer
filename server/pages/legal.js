// legal.js (pages): the PUBLIC /terms/ and /privacy/ pages. Core ships NO legal text (2026-12-23): the operator of a site writes
// two files, MAM_LEGAL_DIR/terms.md and MAM_LEGAL_DIR/privacy.md, and this renders them in the app's own look (its stylesheet + the theme),
// no script but the theme one, no session, no BOOT data. A page whose file is missing, empty or unreadable answers 404 with one plain
// sentence saying so: never an empty agreement. The files are read again when they change (no restart).
//
// The file format (a small, safe subset of markdown; everything is escaped, raw HTML is shown as text):
//   # Title                      the first line; without it the page is titled "Terms of service" / "Privacy"
//   Updated: 16 December 2026    optional, before the first section: shown small under the title as "Last updated ..."
//   ## Section    ### Smaller    headings
//   text                         a paragraph ends at a blank line
//   - item   or   1. item        lists
//   **bold**  *emphasis*  [text](https://...)  (links: http, https and mailto only)
//   {brand} {mail} {price} {days}   filled in from the site's settings: its name, the support address (MAM_SUPPORT_EMAIL, as a
//                                mail link), the subscription price label and the free days (from the module that sells the
//                                subscription, the `legalValues` hook; empty where the site has none)
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../lib/config.js';
import { cssBundle } from '../lib/spa.js';
import { hooks } from '../lib/modules.js';
import { themeCss, themeHeadScript, DEFAULT_SLOTS } from '../lib/themes.js';
import { ICON_LINKS } from '../lib/icons.js';
import { esc } from './authForm.js';

const STYLE = `
html,body{height:auto;overflow:auto}
.lg{max-width:720px;margin:0 auto;padding:28px 20px 60px;font-size:16px;line-height:1.55;color:var(--ink)}
.lg h1{font-size:26px;margin:0 0 4px}
.lg h2{font-size:18px;margin:28px 0 6px}
.lg h3{font-size:16px;margin:18px 0 6px}
.lg p,.lg li{margin:0 0 10px}
.lg ul,.lg ol{padding-left:22px;margin:0 0 10px}
.lg .lg-dim{color:var(--ink-dim);font-size:14px}
.lg a{color:var(--accent)}
.lg nav{display:flex;flex-wrap:wrap;gap:6px 18px;margin:0 0 22px;font-size:14px}
`;


const PAGES = {
  terms: { title: 'Terms of service', missing: 'The operator of this site has not published terms of service yet.' },
  privacy: { title: 'Privacy', missing: 'The operator of this site has not published a privacy statement yet.' },
};
const MAX_BYTES = 512 * 1024;

const values = () => {
  const mail = esc(config.supportEmail || '');
  // {price} and {days} belong to whoever sells the subscription: the `legalValues` hook (the billing module answers it). Nobody
  // answers = both are empty, and a site's text then simply should not use them.
  const sold = hooks.merge('legalValues', { price: '', days: '' });
  return {
    brand: esc(config.brand.toUpperCase()), price: esc(String(sold.price ?? '')), days: esc(String(sold.days ?? '')),
    mail: mail ? `<a href="mailto:${mail}">${mail}</a>` : '',
  };
};
// One run of text: escaped FIRST (quotes too, so a link target cannot leave its href), so the only tags are the ones written here;
// the {placeholders} are filled last, so a site name is never read as markup.
const inline = (t, v) => esc(t)
  .replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s()]+)\)/g, '<a href="$2">$1</a>')
  .replace(/\*\*(?!\s)(.+?)\*\*/g, '<b>$1</b>')
  .replace(/(^|[\s(])\*(?!\s)(.+?)\*(?=[\s.,;:!?)]|$)/g, '$1<i>$2</i>')
  .replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(v, k) ? v[k] : m));

const UL = /^\s*[-*]\s+/;
const OL = /^\s*\d+[.)]\s+/;
const list = (tag, mark, lines, v) => {
  const items = [];
  for (const l of lines) { if (mark.test(l) || !items.length) items.push(l.replace(mark, '')); else items[items.length - 1] += ' ' + l.trim(); }
  return `<${tag}>${items.map((li) => `<li>${inline(li.trim(), v)}</li>`).join('')}</${tag}>`;
};

// The text of one file -> { title, updated, html } (pure). html is '' when the file says nothing below its title.
export function legalHtml(text, v = values()) {
  const blocks = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/^(#{1,3}\s.*)$/gm, '\n$1\n').trim().split(/\n\s*\n/);
  let title = ''; let updated = ''; const out = [];
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim());
    if (!lines.length) continue;
    const h = lines.length === 1 && lines[0].match(/^(#{1,3})\s+(.*?)\s*#*\s*$/);
    const up = !out.length && lines.length === 1 && lines[0].match(/^\s*updated:\s*(.+?)\s*$/i);
    if (h && h[1] === '#' && !title && !out.length) title = h[2];
    else if (h) out.push(`<h${Math.max(2, h[1].length)}>${inline(h[2], v)}</h${Math.max(2, h[1].length)}>`);
    else if (up && !updated) updated = up[1];
    else if (UL.test(lines[0])) out.push(list('ul', UL, lines, v));
    else if (OL.test(lines[0])) out.push(list('ol', OL, lines, v));
    else out.push(`<p>${inline(lines.map((l) => l.trim()).join(' '), v)}</p>`);
  }
  return { title, updated, html: out.join('\n') };
}

// The file of one page, or null: no MAM_LEGAL_DIR, no such file, not a plain file, too large, unreadable, or nothing in it.
const cache = new Map(); // path -> { key, text }
function legalText(which) {
  if (!Object.hasOwn(PAGES, which) || !config.legalDir) return null;
  const path = resolve(config.legalDir, `${which}.md`);
  try {
    const st = statSync(path);
    if (!st.isFile() || !st.size || st.size > MAX_BYTES) return null;
    const key = `${st.mtimeMs}:${st.size}`;
    let c = cache.get(path);
    if (c?.key !== key) { const text = readFileSync(path, 'utf8'); c = { key, text: legalHtml(text, {}).html ? text : null }; cache.set(path, c); }
    return c.text;
  } catch { return null; }
}
// Which of the two pages this site has: for whoever shows a link to them (a link to a page that is not there helps nobody).
export const legalAvailable = () => ({ terms: legalText('terms') !== null, privacy: legalText('privacy') !== null });

// -> { status: 200 | 404, body }
export function renderLegal(which, nonce) {
  const text = legalText(which);
  const doc = text === null ? null : legalHtml(text);
  const title = doc?.title || PAGES[which].title;
  const brand = esc(config.brand.toUpperCase());
  const has = legalAvailable();
  const main = doc
    ? `<h1>${esc(title)}</h1>${doc.updated ? `\n<p class="lg-dim">Last updated ${esc(doc.updated)}</p>` : ''}\n${doc.html}`
    : `<h1>${esc(title)}</h1>\n<p>${esc(PAGES[which].missing)}</p>`;
  return { status: doc ? 200 : 404, body: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
${themeHeadScript('bitpost', DEFAULT_SLOTS, nonce)}
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)} · ${brand}</title>
${ICON_LINKS}
<style>${cssBundle()}</style>
<style>${themeCss()}${STYLE}</style>
</head>
<body>
<main class="lg">
<nav><a href="/">${brand}</a>${has.terms ? '<a href="/terms/">Terms</a>' : ''}${has.privacy ? '<a href="/privacy/">Privacy</a>' : ''}</nav>
${main}
</main>
</body>
</html>
` };
}

export async function legalPages(app) {
  for (const which of Object.keys(PAGES)) {
    const send = (req, reply) => {
      const { status, body } = renderLegal(which, req.cspNonce);
      return reply.code(status).header('Cache-Control', status === 200 ? 'public, max-age=300' : 'no-store').type('text/html; charset=utf-8').send(body);
    };
    app.get(`/${which}/`, send); // the router ignores a trailing slash: /terms works too
  }
}
