// config.js: all environment configuration in one frozen object. Replaces the MAM_*/BP_* constants of
// journal-app.php and the wp-config.php defines.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Dev secrets: KEY=value lines from $MAM_SECRETS (when set) else ~/.config/my-ai-mind/secrets.env; env already set wins.
// MAM_SECRETS=/dev/null = load nothing.
export function loadSecrets(file = process.env.MAM_SECRETS || resolve(homedir(), '.config', 'my-ai-mind', 'secrets.env')) {
  if (!existsSync(file)) return 0;
  let n = 0;
  for (const l of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(MAM_[A-Z0-9_]+)=(.*)$/.exec(l);
    if (m && process.env[m[1]] === undefined) { process.env[m[1]] = m[2]; n++; }
  }
  return n;
}
loadSecrets();

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const env = process.env;
const flag = (v, dflt) => (v === undefined || v === '' ? dflt : !/^(0|false|no|off)$/i.test(v));
// MAM_TRUST_PROXY: an integer N = trust N proxy hops (Fastify number); true/yes/on = trust all; 0/false/empty = off.
const trust = (v) => (/^\d+$/.test(v || '') ? Number(v) || false : flag(v, false));
// What Fastify gets as trustProxy. A bare hop count is refused by Fastify 5 (it trusts nobody: every visitor would share the edge's
// address), so the count becomes a function: the first N hops are trusted, EXCEPT a direct peer on a sandbox bridge that is not the edge
// (A.B.0.3 / A.B.16.3; A.B = MAM_SANDBOX_NET) - a workspace calling the app directly cannot name its own X-Forwarded-For.
// Is this peer address a WORKSPACE on one of the stack's sandbox bridges (and not the edge, A.B.0.3 / A.B.16.3)?
export const workspaceAddr = (addr, net = process.env.MAM_SANDBOX_NET || '172.29') => {
  const o = String(addr || '').replace(/^::ffff:/i, '').split('.');
  if (o.length !== 4 || `${o[0]}.${o[1]}` !== net || +o[2] > 31) return false;
  return !((o[2] === '0' || o[2] === '16') && o[3] === '3');
};
export const proxyTrust = (tp, net = process.env.MAM_SANDBOX_NET || '172.29') => {
  if (!tp) return false;
  return (addr, i) => (tp === true || i < tp) && !workspaceAddr(addr, net);
};
const baseUrl = (env.MAM_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
// Plain http is for this machine only (2026-12-21). A browser gives the clipboard, the microphone and pasted images only to an
// https page or to localhost, and over http the password and the session cookie cross the network in clear text: the app then looks
// fine and half of it silently does not work. So a base address that is http and not localhost is a configuration error
// (server/index.js refuses to start), unless MAM_ALLOW_HTTP=1 says the operator knows.
// Is this base address the machine itself (localhost, *.localhost, 127.0.0.1, [::1]; any scheme, any port)?
export const localBase = (url) => {
  try { const h = new URL(url).hostname; return h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '[::1]'; } catch { return false; }
};
export const httpOnlyBase = (url) => {
  try { return new URL(url).protocol !== 'https:' && !localBase(url); } catch { return true; }
};

// The name of a fresh install (MAM_BRAND unset) and of its default sender: the project's public name.
export const DEFAULT_BRAND = 'botjuicer';
// The site's name as one lower-case word for the places that take no spaces (a user agent, the start line of the log): `my-site` for `My Site`.
export const brandSlug = (name = config.brand) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || DEFAULT_BRAND;

export const config = Object.freeze({
  root,
  port: Number(env.MAM_PORT) || 3000,
  // A base address that is this machine itself is served to this machine only, unless MAM_HOST says otherwise (a stock `npm start` listened on every interface and showed the confirm link to the whole network). The container
  // image sets MAM_HOST=0.0.0.0 (the edge is another container); there the PUBLISHED port is what is bound to loopback (MAM_HTTP_BIND).
  host: env.MAM_HOST || (localBase(baseUrl) ? '127.0.0.1' : '0.0.0.0'),
  // The stack's edge is published on this machine's loopback only (dev/compose.yml hands the app its MAM_HTTP_BIND as MAM_EDGE_BIND;
  // deploy/local/up.sh sets it to 127.0.0.1): a request that arrives through the edge then came from this machine (auth.js localPeer).
  get edgeLocal() { return /^(127\.0\.0\.1|::1|\[::1\]|localhost)$/.test(process.env.MAM_EDGE_BIND || ''); },
  dbFile: resolve(env.MAM_DB || resolve(root, 'data', 'mam.sqlite')),
  baseUrl,
  insecureBase: httpOnlyBase(baseUrl) && !flag(env.MAM_ALLOW_HTTP, false), // true = main() refuses to start
  // Sign-up (MAM_SIGNUP_OPEN): 1 = open to anyone, 0 = closed. UNSET = the rule of a fresh install: open while the database holds no
  // account, closed from the first one on (lib/auth.js signupOpen() applies it). Read live.
  get signupMode() { const v = process.env.MAM_SIGNUP_OPEN; return v === undefined || v === '' ? 'auto' : flag(v, true) ? 'open' : 'closed'; },
  // The first account made on an empty database is an admin (whoever installs the product is its operator). MAM_FIRST_ADMIN=0: admins
  // come from MAM_ADMIN_EMAILS and `cli.js promote` only. Read live.
  get firstAdmin() { return flag(process.env.MAM_FIRST_ADMIN, true); },
  localBase: localBase(baseUrl), // the base address is this machine itself
  // Folder names in the member's own script (2026-12-22): ON = a title in Japanese, Cyrillic, Greek ... gives a folder in that script ("日本語"); OFF (default) = such a
  // title falls back to `project` as before. Accents and symbols are turned into plain letters and words either way (lib/folderName.js). Read live.
  get nativeFolderNames() { return flag(process.env.MAM_NATIVE_FOLDER_NAMES, false); },
  // The Claude plans a member's own login must be on (comma list of subscriptionType names, e.g. "max"); empty = any plan. Member-login mode only.
  get claudePlans() { return String(process.env.MAM_CLAUDE_PLANS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean); },
  // MAM_CLAUDE_USAGE: the Claude usage meter (the usage bars of the page). OFF by default: nothing reads a member's Claude login for it and
  // nothing asks Anthropic. ON: a tool in the member's own workspace reads that member's login token in place and asks Anthropic's usage
  // endpoint (not part of a documented public API); only the utilisation numbers reach the app. dev/app.env.example. Read live.
  get claudeUsage() { return flag(process.env.MAM_CLAUDE_USAGE, false); },
  // MAM_SUPPORT_EMAIL: the address the legal pages ({mail}) and a few messages show. Unset = none: those places show nothing.
  get supportEmail() { return String(process.env.MAM_SUPPORT_EMAIL || '').trim(); },
  get twostepRequired() { return flag(process.env.MAM_TWOSTEP_REQUIRED, true); }, // 2026-11-29: an authenticator app is mandatory for every account (0 = optional again)
  // MAM_CSP: enforce (default since 2026-12-13) | report (Content-Security-Policy-Report-Only) | off (lib/csp.js); read per request so a test or a restart-free flip works
  get cspMode() { const m = String(process.env.MAM_CSP || '').trim().toLowerCase(); return m === 'report' || m === 'off' ? m : 'enforce'; },
  adminEmails: (env.MAM_ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  smtpUrl: env.MAM_SMTP_URL || '',
  mailFrom: env.MAM_MAIL_FROM || `${DEFAULT_BRAND} <noreply@localhost>`,
  cookieSecure: flag(env.MAM_COOKIE_SECURE, baseUrl.startsWith('https://')),
  trustProxy: trust(env.MAM_TRUST_PROXY),
  mailIpHour: Number(env.MAM_MAIL_IP_HOUR) || 10,    // mail abuse guard: mails per IP / per recipient per hour
  mailToHour: Number(env.MAM_MAIL_TO_HOUR) || 3,
  githubClientId: env.MAM_GITHUB_CLIENT_ID || '',
  githubClientSecret: env.MAM_GITHUB_CLIENT_SECRET || '',
  githubApi: (env.MAM_GITHUB_API || 'https://api.github.com').replace(/\/+$/, ''),
  githubOauth: (env.MAM_GITHUB_OAUTH || 'https://github.com').replace(/\/+$/, ''),
  // Sign in with Google / Apple (OpenID Connect, lib/oauth.js; docs/design/sign-in.md): a provider is off, and its button hidden, unless every part is set.
  googleClientId: env.MAM_GOOGLE_CLIENT_ID || '',
  googleClientSecret: env.MAM_GOOGLE_CLIENT_SECRET || '',
  appleClientId: env.MAM_APPLE_CLIENT_ID || '',   // the Services ID
  appleTeamId: env.MAM_APPLE_TEAM_ID || '',
  appleKeyId: env.MAM_APPLE_KEY_ID || '',
  applePrivateKey: (env.MAM_APPLE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim(), // the .p8 PEM text; a literal \n in the env value is a newline
  clawUrl: env.MAM_CLAW_URL || '/claw/',
  brand: (env.MAM_BRAND || '').trim() || DEFAULT_BRAND, // the site's name: welcome and login pages (BOOT.brand), legal pages, account mail, two-step issuer; a site sets its own
  get legalDir() { return String(process.env.MAM_LEGAL_DIR || '').trim(); }, // the site's own terms.md + privacy.md (pages/legal.js); unset = neither page exists
  // MAM_DASHBOARD_DIR: serve the SPA files (app.js/css, mascot*.js, vendor/) from this dir instead of the image's copy — a bind-mounted
  // checkout on the live host, so an SPA edit + reload needs no image build (spa.js reads them per request; appVersion = their mtime).
  dashboardDir: env.MAM_DASHBOARD_DIR ? resolve(env.MAM_DASHBOARD_DIR) : resolve(root, 'journal-app', 'dashboard'),
  clawModelsFile: resolve(root, 'journal-app', 'claw-models.json'),
});
