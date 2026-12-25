// spa.js: the SPA shell HTML, BOOT payload, PWA manifest and app version. Replaces bp_dashboard_render,
// bp_manifest_array, bp_app_version and bp_claw_models in includes/dashboard.php / claw.php.
import { ICON_LINKS } from './icons.js';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from './config.js';
import { getUserKv } from './db.js';
import { voicePause, voiceReview } from './voicePause.js';
import { permsOf } from './perms.js';
import { limitsOf } from './tiers.js';
import { clawHosts } from './bridge.js';
import { memberMode } from './chatd.js';
import { githubBoot } from './github.js';
import { recentsForUser } from './recents.js';
import { userRev } from './posts.js';
import { escHtml } from './wikilinks.js';
import { toolOn as scheduleOn } from './schedule.js';
import { connectEnabled } from './relay.js';
import { listModels } from './connect.js';
import { SANDBOX_HOST } from './sandbox.js';
import { assetsStamp, bootExt, bootModules, hooks } from './modules.js';
import { legalAvailable } from '../pages/legal.js';
import { nonceAttr } from './csp.js';
import { freshSignup } from './ready.js';
import { themeCss, themeHeadScript, themeNow, themesBoot } from './themes.js';

const dash = (f) => resolve(config.dashboardDir, f);
const mtime = (f) => { try { return Math.floor(statSync(dash(f)).mtimeMs / 1000); } catch { return 0; } };

// The SPA's module files beside the entry: <dashboard>/app/<name>.js (none until app.js is cut: docs/design/spa-modules.md). Read from the
// directory each time, like every SPA file (an edit + reload shows, no restart); also the allow-list of routes/spaModules.js.
export const moduleFiles = () => { try { return readdirSync(dash('app')).filter((f) => /^[a-z0-9-]+\.js$/.test(f)).sort().map((f) => 'app/' + f); } catch { return []; } };
// MAM_SPA_INLINE=1: app.js inline in the shell as before (the way back if the module script misbehaves behind a proxy).
// It only applies while app.js is one closure: a split app.js imports its modules by relative path and cannot be inline.
export const spaInline = () => process.env.MAM_SPA_INLINE === '1';

// The stylesheet is slices, <dashboard>/css/NN-name.css (docs/design/spa-modules.md, A11). The cascade order is the name order, so a slice's
// number is its place. cssBundle() is what every page that inlines the app's styles puts in its <style>: the slices joined in name
// order with nothing between them (each ends with its own newline). A dashboard directory from before the cut (MAM_DASHBOARD_DIR
// pointed at an older tree: no css/) still has the one app.css, and gets that.
export const cssFiles = () => { try { return readdirSync(dash('css')).filter((f) => /^[a-z0-9-]+\.css$/.test(f)).sort().map((f) => 'css/' + f); } catch { return []; } };
export function cssBundle() {
  const files = cssFiles();
  return files.length ? files.map((f) => readFileSync(dash(f), 'utf8')).join('') : readFileSync(dash('app.css'), 'utf8');
}

// bp_app_version(): newest mtime of the SPA files (string; the client only tests equality). Every module file and every css slice
// counts, or a change in one would not show as a new build; so does every page part a module announced (ctx.assets), which is served
// under the same versioned path.
export const appVersion = () => String(Math.max(assetsStamp(), ...['app.js', 'app.css', 'mascot.js', 'mascot-triggers.js', 'term-input.js', 'welcome.js', ...moduleFiles(), ...cssFiles()].map(mtime)));
// BOOT.modules: the page parts of the modules this member may load, as URLs beside the SPA's own files (routes/spaModules.js).
const pageParts = (user) => bootModules(user).map((f) => `/app/m/${appVersion()}/${f}`);

// What a phone suggests for a home-screen shortcut: the deploy's brand (MAM_BRAND) in lowercase, spaces as hyphens ("My Site" -> my-site).
export const shortcutName = () => config.brand.toLowerCase().replace(/\s+/g, '-');

// bp_manifest_array(): the PWA manifest.
export function manifest() {
  const icon = (src, sizes) => ({ src: config.baseUrl + src, sizes, type: 'image/png' });
  return {
    name: shortcutName(), short_name: shortcutName(),
    start_url: `${config.baseUrl}/app/`, scope: `${config.baseUrl}/app/`,
    display: 'standalone', orientation: 'any', background_color: '#14161a', theme_color: '#14161a',
    icons: [icon('/icon-512.png', '512x512'), icon('/icon-192.png', '192x192'), icon('/apple-touch-icon.png', '180x180'), icon('/favicon-32x32.png', '32x32')], // the mascot (lib/icons.js)
  };
}

// bp_claw_models(): the registry from claw-models.json ({claude, open}).
// `open` is per member: the file's entries plus one entry per model of each of the member's connected model servers (docs/design/connect-model.md):
// wire value `open:m<conn>/<model id>`, run in the member's own sandbox (SANDBOX_HOST).
export function clawModels(uid = 0) {
  let d = {};
  try { d = JSON.parse(readFileSync(config.clawModelsFile, 'utf8')); } catch { /* absent -> empty registry */ }
  const open = Array.isArray(d.open) ? [...d.open] : [];
  if (uid > 0 && connectEnabled()) {
    for (const c of listModels(uid)) for (const m of c.models) open.push({ id: `m${c.id}/${m.id}`, label: `${m.id} \u00b7 ${c.name}`, host: SANDBOX_HOST, runtime: 'open', ctx: m.ctx });
  }
  return { claude: Array.isArray(d.claude) ? d.claude : [], open };
}

// URLs the SPA bounces to: login (returning to the journal) and the signed logout link.
export const journalUrl = () => `${config.baseUrl}/app/`;
// where a signed-out visitor goes: the stand-alone login page (the public welcome wizard is the new-account path only), returning to `to`
export const loginRedirectUrl = (to = journalUrl()) => `${config.baseUrl}/login/?redirect_to=${encodeURIComponent(to)}`;

// bp_dashboard_render(): the BOOT blob. Keys as PHP (BOOT.user stays the display-name string the SPA prints);
// `uid` is an addition so tests and later code can see which account booted.
export function bootPayload(user, session, req) {
  const admin = user.role === 'admin';
  // The optional modules fill their own keys through the `boot` hook (lib/modules.js); a key core gives a neutral value keeps its place.
  return hooks.merge('boot', {
    restRoot: '/api/',
    nonce: session.csrf,
    nonce_url: '/app/?bp_nonce=1',
    user: user.display_name,
    email: user.email, // the member's own address: the first-run account page shows it as confirmed
    uid: user.id,
    logout: `${config.baseUrl}/login/?action=logout&redirect_to=${encodeURIComponent(journalUrl())}&_wpnonce=${session.csrf}`,
    login: loginRedirectUrl(),
    features: { bridge: admin || memberMode() }, // terminals / projects / usage: every member on their OWN sandbox (routes: sandboxGate)
    perms: permsOf(user.id),
    seats: limitsOf(user.id).seats, // seats per project the plan allows (0 = no limit): 1 hides Add a second seat (routes/projects.js enforces it)
    attachMax: limitsOf(user.id).attach, // bytes one attached file may have (the tier's `attach`; 0 = no limit); routes/claw.js upload enforces it
    github: githubBoot(user.id),
    schedule: scheduleOn(user.id), // the scheduled-jobs tool is on for this member: the top bar shows the calendar button
    amazon: false, // the amazon tool is on for this member: Settings shows the Amazon button (the amazon module's `boot` answer)
    connect: connectEnabled(), // MAM_CONNECT=1: the SPA offers Connect a computer (project settings)
    memberChat: memberMode(), // MAM_CHAT_AUTH=member: the SPA offers Connect Claude (guided login in the sandbox)
    chat_ws: '/blog/chat-ws', // the chat WebSocket path (app.js still hardcodes it)
    brand: config.brand, // MAM_BRAND: the wizard welcome page's big name
    claw_url: config.clawUrl,
    claw_hosts: clawHosts(),
    claw_models: clawModels(user.id),
    last_view: getUserKv(user.id, '_bp_last_view', null),
    fresh: freshSignup(user), // a sign-up not yet through set-up: the wizard's Cancel offers to remove it (account/cancel-signup)
    twostep: !!(user.totp_secret && user.totp_confirmed_at), twostepRequired: config.twostepRequired, claudePlans: memberMode() ? config.claudePlans : [], // mandatory two-step: the wizard cannot finish without it, an older account is asked at its next load
    claudeUsage: config.claudeUsage, // MAM_CLAUDE_USAGE: the site has the Claude usage meter; false = the page draws no usage bars and never asks claude/usage
    legal: legalAvailable(), // { terms, privacy }: the site has that page (MAM_LEGAL_DIR); a link to it shows only then
    billing: { on: false }, // the billing module's `boot` answer: {on, price, trialDays, trial (first month still offered), exempt, need, card, full (trial cap reached, this member would get the free period), waiting (asked to wait for a place)}: the subscription page / modal / Settings block (without the module: off)
    shortcuts: (function (v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; })(getUserKv(user.id, 'shortcuts', null)), // the member's key overrides { id: key } (routes/core.js; app.js SHORTCUTS)
    voice_review: voiceReview(user.id), // show what was heard before it is sent (the listening window's checkbox starts from it)
    voice_pause_ms: voicePause(user.id), // the member's own listening pause (routes/core.js; Settings and the wizard's voice page)
    tz: String(getUserKv(user.id, 'tz', '') || ''), // the stored zone; the SPA posts the browser's when it differs (POST tz)
    mascot_skin: (function (v) { return typeof v === 'string' && /^#[0-9a-f]{6}$/.test(v) ? v : ''; })(getUserKv(user.id, 'mascot_skin', null)), // '' = the stock white
    app_version: appVersion(),
    d3_url: `/app/vendor/d3.v7.min.js?v=${mtime('vendor/d3.v7.min.js')}`,
    recents: recentsForUser(user.id),
    rev: userRev(user.id), // the member's change revision at page build; the recents poll compares (cross-tab sync)
    themes: themesBoot(),
    themeNow: themeNow(user.id),
    ...(bootExt(user).length ? { ext: bootExt(user) } : {}), // site extension assets, operators only (lib/modules.js)
    ...(pageParts(user).length ? { modules: pageParts(user) } : {}), // the page parts the modules announced for this member (ctx.assets): the SPA loads them before it starts
  }, user, req);
}

// JSON safe inside an inline <script> (no </script>, no U+2028/9).
export const scriptJson = (o) => JSON.stringify(o).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

// The full SPA document: the stylesheet (cssBundle) and the small classic scripts inline; app.js as ONE module script from the versioned, session-gated
// path (routes/spaModules.js), with a preload line per module the entry imports so the browser fetches them together.
export function renderShell(boot, nonce = '') {
  const css = cssBundle();
  const js = readFileSync(dash('app.js'), 'utf8');
  // the mascot rig (contract file, made by a separate image project) + its triggers load before app.js
  const mascot = readFileSync(dash('mascot.js'), 'utf8') + '\n' + readFileSync(dash('mascot-triggers.js'), 'utf8');
  const welcome = readFileSync(dash('welcome.js'), 'utf8'); // the welcome scene + intro texts (BPWelcome), shared with the public welcome page
  const termInput = readFileSync(dash('term-input.js'), 'utf8'); // phone-keyboard input for the terminal (BPTermInput), used by app.js
  const isModule = /^import\s/m.test(js), inline = spaInline() && !isModule;
  const base = `/app/m/${boot.app_version}/`;
  const preload = inline ? '' : [...js.matchAll(/^import (?:\{[^}]*\} from )?'\.\/(app\/[a-z0-9-]+\.js)';$/gm)].map((m) => `<link rel="modulepreload" href="${base}${m[1]}">\n`).join('');
  // a module's page part (BOOT.modules): its stylesheet is linked here, after the app's own sheet and before the theme (so nothing is
  // drawn without it), its script is preloaded; the SPA imports the scripts itself (app/shell.js loadParts)
  const parts = (boot.modules || []).map((u) => (u.endsWith('.css') ? `<link rel="stylesheet" href="${escHtml(u)}">\n` : `<link rel="modulepreload" href="${escHtml(u)}">\n`));
  const partCss = parts.filter((l) => l.includes('rel="stylesheet"')).join(''), partJs = inline ? '' : parts.filter((l) => l.includes('modulepreload')).join('');
  const entry = inline ? `<script${nonceAttr(nonce)}>${js}</script>` : `<script type="module"${nonceAttr(nonce)} src="${base}app.js"></script>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
${themeHeadScript(boot.themeNow, null, nonce)}
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<title>Journal</title>
<meta name="theme-color" content="#14161a">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="${escHtml(shortcutName())}">
${ICON_LINKS}
<link rel="manifest" href="data:application/manifest+json,${encodeURIComponent(JSON.stringify(manifest()))}">
<style>${css}</style>
${partCss}<style>${themeCss()}</style>
${preload}${partJs}</head>
<body>
<div id="bp-app" aria-busy="true"></div>
<script${nonceAttr(nonce)}>window.BP_BOOT = ${scriptJson(boot)};</script>
<script${nonceAttr(nonce)}>${mascot}</script>
<script${nonceAttr(nonce)}>${welcome}</script>
<script${nonceAttr(nonce)}>${termInput}</script>
${entry}
</body>
</html>
`;
}
