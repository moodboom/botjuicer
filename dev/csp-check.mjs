// Signed-in headless walk of the SPA collecting Content-Security-Policy violations (report-only or enforced).
//   node dev/csp-check.mjs <sid-file | - for signed out> <host> [project]   (sid from a session minted by the operator; env CLICKS / PCLICKS = JSON [[selector, label], ...], LIST=1 prints the visible buttons, SHOT=file)
// Read-only: clicks navigation only; never Stop / Delete / a terminal.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
const require = createRequire(homedir() + '/.local/share/mam/webmcp/');
const { chromium } = require('playwright-core');
const [sidFile, host, project] = process.argv.slice(2);
const sid = sidFile === '-' ? '' : readFileSync(sidFile, 'utf8').trim();
const exe = execFileSync('mam-browser', ['--path'], { encoding: 'utf8' }).trim();
const b = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
const ctx = await b.newContext({ viewport: { width: 1700, height: 1000 } });
if (sid) await ctx.addCookies([{ name: 'mam_sess', value: sid, domain: host, path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
const seen = new Map();
const note = (where, v) => { const k = [v.d, v.b, v.s, v.l].join(' | '); if (!seen.has(k)) seen.set(k, where); };
await ctx.exposeBinding('__cspv', (src, v) => note(v.w, v));
await ctx.addInitScript(() => {
  document.addEventListener('securitypolicyviolation', (e) => {
    try { window.__cspv({ w: location.pathname + ' ' + (window.__where || ''), d: e.effectiveDirective, b: (e.blockedURI || '').slice(0, 120), s: (e.sourceFile || '').replace(/^https?:\/\/[^/]+/, '').slice(0, 80), l: e.lineNumber + ':' + (e.sample || '').slice(0, 60) }); } catch (x) {}
  });
});
const p = await ctx.newPage();
const hdr = {};
p.on('response', (r) => { const u = new URL(r.url()); if (r.request().resourceType() === 'document' || r.request().resourceType() === 'subdocument') {
  const h = r.headers(); hdr[u.pathname] = h['content-security-policy'] ? 'ENFORCE' : h['content-security-policy-report-only'] ? 'report' : 'NONE'; } });
p.on('console', (m) => { const t = m.text(); if (/Content Security Policy|Content-Security-Policy/i.test(t)) note('console', { d: 'console', b: t.slice(0, 200), s: '', l: '' }); });
const log = (...a) => console.log(...a);
const open = async (path, wait = 3000) => { try { await p.goto('https://' + host + path, { waitUntil: 'domcontentloaded', timeout: 20000 }); await p.waitForTimeout(wait); } catch (e) { log('ERR', path, String(e).slice(0, 120)); } };
const where = (w) => p.evaluate((x) => { window.__where = x; }, w).catch(() => {});
const tryClick = async (sel, w, wait = 1500) => { const l = p.locator(sel).first(); if (!(await l.count()) || !(await l.isVisible().catch(() => false))) { log('  (absent)', sel); return false; }
  await where(w); try { await l.click({ timeout: 3000 }); await p.waitForTimeout(wait); return true; } catch (e) { log('  (click failed)', sel); return false; } };
if (!sid) {
  for (const u of ['/', '/blog/login/', '/blog/login/?view=forgot', '/blog/welcome/', '/blog/c', '/blog/journal/']) await open(u, 1500);
} else {
  await open('/blog/journal/', 6000);
  if (process.env.LIST) {
    log(JSON.stringify(await p.evaluate(() => [...document.querySelectorAll('button, [role=button], a[href^="#"], .bp-tab')].filter((e) => e.offsetParent).slice(0, 80)
      .map((e) => (e.id ? '#' + e.id : '') + '.' + String(e.className).split(' ').slice(0, 2).join('.') + ' "' + (e.textContent || '').trim().slice(0, 18) + '" ' + (e.title || '').slice(0, 30)))));
  }
  for (const [sel, w] of (process.env.CLICKS ? JSON.parse(process.env.CLICKS) : [])) { await tryClick(sel, w); await p.keyboard.press('Escape').catch(() => {}); }
  if (project) { await open('/blog/journal/#project=' + encodeURIComponent(project), 7000); await where('project');
    for (const [sel, w] of (process.env.PCLICKS ? JSON.parse(process.env.PCLICKS) : [])) await tryClick(sel, w); }
  for (const f of p.frames()) if (f !== p.mainFrame()) log('frame', new URL(f.url()).pathname);
  if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT });
}
log('document CSP headers:', JSON.stringify(hdr));
log('violations:', seen.size);
for (const [k, w] of seen) log(' -', k, ' @', w);
await b.close();
