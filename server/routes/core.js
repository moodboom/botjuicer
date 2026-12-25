// core.js: the bp/v1 API gates and the routes of dashboard.php (view, recents, app-version). Replaces
// bp_can_edit(), the REST nonce/cookie auth of WordPress core and bp_view_register_route / bp_recents_register_route /
// bp_app_version_register_route.
import { ApiError } from '../lib/posts.js';
import { config } from '../lib/config.js';
import { claudeMissing, notReady, setupRoute, twostepMissing } from '../lib/ready.js';
import { delUserKv, getUserKv, setUserKv } from '../lib/db.js';
import { safeEqual } from '../lib/session.js';
import { appVersion } from '../lib/spa.js';
import { setTz, themeNow } from '../lib/themes.js';
import { userRev } from '../lib/posts.js';
import { VOICE_PAUSE } from '../lib/voicePause.js';
import { shortcutDef, shortcutProblem, validShortcutKey } from '../lib/shortcuts.js';
import { VIEW_TYPES, recentsForUser, sanitizeKey, sanitizeText, saveLastView } from '../lib/recents.js';
import { ungated } from '../lib/modules.js';

const OPEN = new Set(['/api/bp/v1/app-version', '/api/bp/v1/claw/authz']); // the only core routes without a login
const open = (path) => OPEN.has(path) || ungated(path); // + the ones a module declared (ctx.routes.ungated: each authenticates by itself)
export const err = (reply, status, code, message) => reply.code(status).send({ code, message, data: { status } });

// The API auth layer (WP cookie auth + bp_can_edit): 401 rest_not_logged_in, then 403 rest_cookie_invalid_nonce for
// any write whose X-WP-Nonce is not the session csrf. These two codes are what app.js keys goToLogin/refresh on.
export function gate(req, reply, done) {
  if (open(req.url.split('?')[0].replace(/\/+$/, ''))) return done();
  if (!req.user) return err(reply, 401, 'rest_not_logged_in', 'You are not currently logged in.');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !safeEqual(req.headers['x-wp-nonce'], req.session.csrf)) {
    return err(reply, 403, 'rest_cookie_invalid_nonce', 'Cookie check failed');
  }
  return done();
}

// The set-up gate (preHandler on the same scope, so a JSON body is parsed): a signed-in member who is not set up (lib/ready.js: mandatory
// two-step missing, or no admitted Claude login where the plan gate is on) reaches only the routes setting up needs. 422 + the code the
// wizard's own check answers with; the SPA brings the matching screen up (app.js api()).
const API = '/api/bp/v1/';
export function setupGate(req, reply, done) {
  if (!req.user) return done(); // the OPEN routes
  const why = notReady(req.user);
  if (!why) return done();
  const path = req.url.split('?')[0].replace(/\/+$/, '');
  if (open(path) || (path.startsWith(API) && setupRoute(path.slice(API.length), req.body, req.user))) return done();
  // Only the card is missing (two-step and the Claude plan are in): the wizard's "How you talk" page comes BEFORE the card page, and its
  // two calls must work there (the pause setting was silently never saved, 2026-12-16). Voice stays under its own daily minutes cap.
  if (why.code === 'bp_billing_required' && (path === `${API}voice/pause` || path === `${API}transcribe`)) return done();
  return err(reply, 422, why.code, why.message);
}

// bp_save_last_view(): POST view {type, id, title}.
function postView(req, reply) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const type = sanitizeKey(b.type);
  if (!VIEW_TYPES.includes(type)) return err(reply, 400, 'bp_bad_view', 'Unknown view type.');
  saveLastView(req.user.id, type, parseInt(b.id, 10) || 0, sanitizeText(b.title));
  return { ok: true };
}

// bp_route_recents(): GET recents -> { recents, theme, app_version, rev }. rev = the member's change revision (posts.js userRev).
function getRecents(req, reply) {
  reply.header('Cache-Control', 'no-cache, must-revalidate, max-age=0');
  return { recents: recentsForUser(req.user.id), theme: themeNow(req.user.id), skin: mascotSkin(req.user.id), app_version: appVersion(), rev: userRev(req.user.id) };
}

// bp_route_app_version(): GET/HEAD app-version -> { version }, no-store.
function getAppVersion(req, reply) {
  reply.header('Cache-Control', 'no-store');
  return { version: appVersion() };
}

// The first-run wizard's Finish. There is NO stored "wizard finished" mark (2026-12-07: it went out of step with the account):
// the SPA shows the Create-your-account page while two-step sign-in is missing (app.js accountOpen), read from the account itself.
// The route stays for a page loaded before that change: it checks the set-up and keeps the browser's time zone.
function postWizardDone(req) {
  if (claudeMissing(req.user.id)) throw new ApiError(422, 'bp_claude_plan', 'A Claude Max subscription is required.');
  if (twostepMissing(req.user)) throw new ApiError(422, 'bp_2fa_required', 'Set up two-step sign-in first.');
  if (req.body && req.body.tz) setTz(req.user.id, req.body.tz); // the browser's zone, for the default day clock (themes.js)
  return { ok: true, done: true };
}
// The browser's time zone, sent by the SPA on a load where it differs from the stored one (BOOT.tz): a member who never finished the wizard
// (an imported account) or who moved had 'UTC' as the default zone of a new scheduled task ("every Monday at 9" ran at 9 UTC; live probe 2026-11-23).
function postTz(req) {
  return { ok: setTz(req.user.id, req.body && req.body.tz) };
}

// The mascot's skin colour, per account (user_kv mascot_skin = '#rrggbb'; no row = the stock white). BOOT.mascot_skin seeds a page,
// the recents poll carries it to the member's other tabs and devices.
export function mascotSkin(uid) {
  const v = getUserKv(uid, 'mascot_skin', null);
  return typeof v === 'string' && /^#[0-9a-f]{6}$/.test(v) ? v : '';
}
function postMascotSkin(req, reply) {
  const color = String((req.body && req.body.color) || '').toLowerCase();
  if (!color) delUserKv(req.user.id, 'mascot_skin');
  else if (!/^#[0-9a-f]{6}$/.test(color)) return err(reply, 400, 'bad_color', 'color must be #rrggbb, or empty to reset.');
  else setUserKv(req.user.id, 'mascot_skin', color);
  return { ok: true, color };
}

// How long the voice listener waits in silence before it sends what was said, per account (user_kv voice_pause_ms; no row = the
// default, 1 s). 2026-12-07: people pause for different lengths, so it is the member's own setting (Settings, and the wizard's
// "say something" page that measures their pauses). BOOT.voice_pause_ms seeds a page.
function postVoicePause(req, reply) {
  const ms = req.body && req.body.ms;
  if (!Number.isInteger(ms) || ms < VOICE_PAUSE.min || ms > VOICE_PAUSE.max) return err(reply, 400, 'bad_pause', `ms must be a whole number from ${VOICE_PAUSE.min} to ${VOICE_PAUSE.max}.`);
  setUserKv(req.user.id, 'voice_pause_ms', ms);
  return { ok: true, ms };
}

function postVoiceReview(req, reply) {
  const on = req.body && req.body.on;
  if (typeof on !== 'boolean') return err(reply, 400, 'bad_review', 'on must be true or false.');
  if (on) setUserKv(req.user.id, 'voice_review', true); else delUserKv(req.user.id, 'voice_review');
  return { ok: true, on };
}

// Configurable keyboard shortcuts: user_kv `shortcuts` = only the member's overrides { id: key } (no row = every default). The registry
// and the conflict rule live in lib/shortcuts.js (and the SPA's SHORTCUTS in app.js: KEEP IN SYNC, a test compares them).
// 400 = unknown id / not a key; 409 = the key is taken (code shortcut_conflict: another action of the same group or of Everywhere) or
// is one of the app's fixed keys (shortcut_fixed). `key: ''` drops the override (the default is checked the same way).
function postPrefShortcut(req, reply) {
  const { id, key } = req.body || {};
  if (typeof id !== 'string' || !shortcutDef(id)) return err(reply, 400, 'bad_shortcut', 'Unknown shortcut.');
  if (typeof key !== 'string' || (key !== '' && !validShortcutKey(key))) return err(reply, 400, 'bad_shortcut', 'That is not a key.');
  const cur = getUserKv(req.user.id, 'shortcuts', null), all = cur && typeof cur === 'object' && !Array.isArray(cur) ? { ...cur } : {};
  const bad = shortcutProblem(all, id, key);
  if (bad) return err(reply, 409, bad.code, bad.message);
  if (key) all[id] = key; else delete all[id];
  if (Object.keys(all).length) setUserKv(req.user.id, 'shortcuts', all); else delUserKv(req.user.id, 'shortcuts');
  return { ok: true, id, key };
}

// Fastify plugin, mounted at /api/bp/v1 (so BOOT.restRoot '/api/' + 'bp/v1/...' resolves).
export async function coreRoutes(app) {
  app.post('/view', postView);
  app.get('/recents', getRecents);
  app.post('/wizard/done', postWizardDone);
  app.post('/tz', postTz);
  app.post('/mascot/skin', postMascotSkin);
  app.post('/voice/pause', postVoicePause);
  app.post('/voice/review', postVoiceReview);
  app.post('/prefs/shortcut', postPrefShortcut);
  app.get('/app-version', getAppVersion);
}
