// claw.js (routes): the claw/* routes: discovery, start, kill, the host-ssh ops not yet ported to the sandbox, and usage/transcribe.
// Replaces the corresponding half of bp_claw_register_routes() in includes/claw.php. Every route is admin-only
// (bp_can_bridge -> 403 bp_feature_off) except the authz route (routes/claw-sandbox.js). Status codes as PHP: 400 bad
// input, 422 bridge/app failure, never 5xx.
import fastifyMultipart from '@fastify/multipart';
import { clawHosts, projectBridge } from '../lib/bridge.js';
import { ApiError } from '../lib/posts.js';
import { get, getUserKv } from '../lib/db.js';
import { markSession } from '../lib/allTasks.js';
import { canonicalPath, cleanText } from '../lib/projects.js';
import { SANDBOX_HOST, seatFromCwd, seatNum, validProjectPath } from '../lib/sandbox.js';
import { bustLive, cached, killSandbox, liveForHosts, projectFromCwd, remember, restoreHibernated, startSandbox } from '../lib/clawLive.js';
import { transcribe as whisper } from '../lib/transcribe.js';
import { saveReading, storedReading, trackAnchors } from '../lib/usage.js';
import { config } from '../lib/config.js';
import { hooks } from '../lib/modules.js';
import { getEntry, labelFor, resolveProject } from '../lib/registry.js';
import { sandboxGate } from './projects.js';
import { notStartedError, recheckMissing } from '../lib/folderGone.js';
import { limitsOf } from '../lib/tiers.js';
import { memberMode } from '../lib/chatd.js';
import { charge, dailyMin, isWav, overBudget, voiceSlot, wavSeconds } from '../lib/media.js';
import { clawSandboxRoutes } from './claw-sandbox.js';

const SESSION_RE = /^claude-[A-Za-z0-9._-]+$/;
const MiB = 1024 * 1024;
const bad = (status, code, msg) => new ApiError(status, code, msg);

// WP_REST_Request ArrayAccess: a body field wins over a query field.
export const param = (req, k) => (req.body && typeof req.body === 'object' && req.body[k] !== undefined ? req.body[k] : req.query?.[k]);
const text = (req, k) => cleanText(param(req, k)); // sanitize_text_field((string) $req[k])
const truthy = (v) => !(v === undefined || v === null || v === '' || v === '0' || v === 0 || v === false); // !empty()

// Guards shared by the routes: a known host (400 code per route), a claude-* session name.
function knownHost(host, code = 'bp_claw_host') {
  if (!clawHosts().includes(host)) throw bad(400, code, 'Unknown host.');
  return host;
}
function claudeSession(s, code = 'bp_claw_session') {
  if (!SESSION_RE.test(s)) throw bad(400, code, 'Not a claw session.');
  return s;
}
// bp_claw_sanitize_model(): a dropdown model id ('' if it fails the charset).
// `/` is admitted for a connected open model (`open:m<conn>/<model id>`, docs/design/connect-model.md); every launch single-quotes it and mam-ops re-checks the shape.
const sanitizeModel = (raw) => { const m = cleanText(raw); return /^[A-Za-z0-9._:/[\]-]{1,160}$/.test(m) ? m : ''; };

// bp_route_claw_sessions(): GET -> [{name, host, cwd, project, [seat: 2 for a second-seat session], label, harness}] sorted by host+name (label = the project's display name, registry name_depth).
async function sessions(req) {
  const hosts = clawHosts();
  await restoreHibernated(req.user.id); // page open: a sweep-hibernated sandbox wakes here, its session back in the list
  if (truthy(param(req, 'fresh'))) for (const h of hosts) bustLive(req.user.id, h); // the page saw a terminal end: ask tmux now, not the 15 s cache
  const live = await liveForHosts(req.user.id, hosts);
  const out = [];
  for (const h of hosts) {
    for (const e of live[h]?.reachable ? live[h].entries : []) {
      if (!e.name) continue;
      const project = resolveProject(req.user.id, projectFromCwd(e.cwd)); // a sub-folder terminal belongs to its registered project
      const seat = project ? seatFromCwd(e.cwd) : 1; // a second-seat session (its own clone) is `<project> \u00b7 2`
      out.push({ name: e.name, host: h, cwd: e.cwd, project, ...(seat === 2 ? { seat } : {}), label: project ? labelFor(req.user.id, project, seat) : e.name, harness: e.cmd === 'opencode' ? 'opencode' : 'claude' });
    }
  }
  return out.sort((a, b) => (a.host + a.name < b.host + b.name ? -1 : a.host + a.name > b.host + b.name ? 1 : 0));
}

// The request's seat for a project: 1 unless `seat` is 2, which only a project that HAS a second seat answers to (409 otherwise). The
// server derives the directory from it (sessionFor / seatDir); a client never names a path.
function seatOf(req, project) {
  const seat = seatNum(param(req, 'seat'));
  if (seat === 2 && !getEntry(req.user.id, project)?.seat2) throw bad(409, 'bp_seat_off', 'This project has no second seat.');
  if (seat === 2) { const max = limitsOf(req.user.id).seats; if (max > 0 && max < 2) throw bad(403, 'bp_seat_plan', 'Your plan has one seat per project.'); } // a plan that dropped below two: the seat stays (remove it in settings) but does not start
  return seat;
}

// bp_route_claw_start(): POST { project, host[, seat] } -> { ok, name, host, cwd, project[, seat], sandbox }.
// resume (optional): the conversation id of one of the member's task chats (one conversation per task): the terminal starts INSIDE that conversation (`claude --resume <id>`, sandbox/bin/claw-attach's 6th arg). Checked first in the
// workspace (mam-ops claw_convo): a missing one would end the terminal at once, so the answer then says `resume_missing` and the page starts
// a fresh session with a one-line note. Starting a session makes the folder's task a project (rule D) and resumes it when it was paused.
async function start(req) {
  const project = canonicalPath(text(req, 'project'));
  const host = text(req, 'host');
  if (!project || !host) throw bad(400, 'bp_claw_bad', 'project and host are required.');
  knownHost(host);
  if (!validProjectPath(project)) throw bad(400, 'bp_claw_charset', 'project path has invalid characters.');
  const rid = resumeIdOf(req.user.id, param(req, 'resume'));
  const seat = seatOf(req, project);
  // a registered folder that is not in the workspace (moved or renamed by hand, or never cloned) is NOT made again by the start (claw-attach would
  // make it empty), and NOT cloned either (review fix A6: a folder the member moved by hand may hold work that a fresh clone at its place would
  // hide): the start holds with a plain line; the task's Files holds the one action (clone it, or start a new folder). A move of this member that
  // is pending is settled first and the folder looked at again (lib/folderGone.js recheckMissing; bp_move_pending when it cannot be).
  if (seat === 1 && getEntry(req.user.id, project) && (await recheckMissing(req.user.id, project, { wake: true }))) throw await notStartedError(req.user.id, project);
  const r = await startSandbox(req.user.id, project, seat);
  markSession(req.user.id, project);
  if (!rid) return r;
  return { ...r, ...((await convoExists(req.user.id, rid)) ? { resume: rid } : { resume_missing: true }) };
}
// '' when none is asked; 400 for anything but a UUID, 404 for one that is not the conversation of one of the member's chats.
export const CONVO_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function resumeIdOf(uid, v) {
  if (v === undefined || v === null || v === '') return '';
  const id = String(v).trim().toLowerCase();
  if (!CONVO_UUID.test(id)) throw bad(400, 'bp_claw_resume', 'resume: the id of a conversation.');
  const own = get("SELECT 1 AS x FROM post_kv k JOIN posts p ON p.id = k.post_id WHERE p.user_id = :uid AND p.type = 'chat' AND k.key = '_bp_chat_session' AND lower(k.value) = :v", { uid, v: JSON.stringify(id) });
  if (!own) throw bad(404, 'bp_claw_resume', 'No such conversation.');
  return id;
}
// Whether the workspace holds the conversation; any failure (an op the workspace does not know yet, no answer) counts as missing.
async function convoExists(uid, id) {
  try { return !!(await projectBridge({ op: 'claw_convo', host: SANDBOX_HOST, id }, uid)).exists; } catch { return false; }
}

// bp_route_claw_kill(): POST { host, session } - kill the tmux session now; { ok[, stopped] }.
async function kill(req) {
  const host = text(req, 'host'), session = text(req, 'session');
  if (!host || !session) throw bad(400, 'bp_claw_bad', 'host and session are required.');
  knownHost(host);
  claudeSession(session);
  return killSandbox(req.user.id, session);
}

// bp_route_claw_stop(): POST { host, session } - arm "checkpoint & stop" (nothing is killed here).
async function stopArm(req) {
  const host = text(req, 'host'), session = text(req, 'session');
  if (!host || !session) throw bad(400, 'bp_claw_bad', 'host and session are required.');
  knownHost(host);
  claudeSession(session);
  return { ok: !!(await projectBridge({ op: 'claw_stop', host, session }, req.user.id)).ok };
}

// bp_route_claw_sync(): POST { project, host[, seat] } -> { ok, output }.
async function sync(req) {
  const project = canonicalPath(text(req, 'project')), host = text(req, 'host');
  if (!project || !host) throw bad(400, 'bp_claw_bad', 'project and host are required.');
  knownHost(host);
  const r = await projectBridge({ op: 'claw_sync', host, fullPath: project, seat: seatOf(req, project) }, req.user.id);
  return { ok: !!r.ok, output: String(r.output ?? '') };
}

// bp_route_claw_buffer(): GET ?host&session[&sel=1] -> { ok, text } (selection or whole visible pane).
async function buffer(req) {
  const host = knownHost(text(req, 'host'));
  const r = await projectBridge({ op: truthy(param(req, 'sel')) ? 'claw_selection' : 'claw_buffer', host, session: text(req, 'session') }, req.user.id);
  return { ok: true, text: String(r.text ?? '') };
}

// bp_route_claw_health(): GET ?host&session -> { ok, raw } (the 🩺 two-sample tmux client text).
async function health(req) {
  const host = knownHost(text(req, 'host'));
  const session = text(req, 'session');
  if (!session) throw bad(400, 'bp_claw_session', 'Missing session.');
  const r = await projectBridge({ op: 'claw_health', host, session }, req.user.id);
  return { ok: true, raw: String(r.raw ?? '') };
}

// bp_route_claw_heal(): POST { host, session, cwd[, update, model] } - respawn a login-wedged session.
async function heal(req) {
  const host = text(req, 'host'), session = text(req, 'session'), cwd = text(req, 'cwd');
  if (!host || !session || !cwd) throw bad(400, 'bp_heal_bad', 'host, session and cwd are required.');
  knownHost(host, 'bp_heal_host');
  claudeSession(session, 'bp_heal_session');
  const args = { op: 'claw_heal', host, session, cwd };
  if (truthy(param(req, 'update'))) args.update = '1';
  if (truthy(param(req, 'model'))) {
    args.model = sanitizeModel(param(req, 'model'));
    if (!args.model) throw bad(400, 'bp_heal_model', 'Unknown model.');
  }
  return projectBridge(args, req.user.id);
}

// bp_route_claw_model(): GET ?host&cwd[&session] -> { model }.
async function model(req) {
  const host = text(req, 'host'), cwd = text(req, 'cwd');
  if (!host || !cwd) throw bad(400, 'bp_model_bad', 'host and cwd are required.');
  knownHost(host, 'bp_model_host');
  return projectBridge({ op: 'claw_model', host, cwd, session: text(req, 'session') }, req.user.id);
}

// The request's JSON body, or for multipart the text fields plus the file as base64 under `fileField` (+ _filename).
export async function blobBody(req, fileField) {
  if (!req.isMultipart?.()) return req.body && typeof req.body === 'object' ? req.body : {};
  const out = {};
  for await (const p of req.parts()) {
    if (p.type === 'file') { out[fileField] = (await p.toBuffer()).toString('base64'); out._filename = p.filename; } else out[p.fieldname] = p.value;
  }
  return out;
}

// sanitize_file_name(): drop shell-special characters, spaces -> '-', trim leading/trailing . - _.
const fileName = (n) => String(n ?? '').replace(/[?[\]/\\=<>:;,'"&$#*()|~`!{}%+\u0000-\u001f]/g, '').replace(/\s+/g, '-').replace(/-{2,}/g, '-').replace(/^[.\-_]+|[.\-_]+$/g, '');
const B64 = /^[A-Za-z0-9+/=]+$/;
const UPLOAD_MAX = 8 * MiB; // base64 chars of ONE request (~6 MiB of file): each request is one agent /ops call (16 MiB body cap)

// bp_route_claw_upload(): POST { host, name, data(base64), offset? } (JSON as app.js sends it, or multipart) -> { ok, path, size }.
// A file larger than one request comes in CHUNKS: the same name with `offset` = the bytes already sent (0 or absent = start the file
// over); the sandbox appends only when the file is exactly `offset` long, so chunks cannot be skipped, repeated or interleaved. The
// member's tier `attach` size (lib/tiers.js; 0 = no limit) caps offset + chunk, i.e. the whole file, whatever the client claims.
async function upload(req) {
  const b = await blobBody(req, 'data');
  const host = cleanText(b.host), name = fileName(b.name || b._filename), data = String(b.data ?? '');
  knownHost(host);
  if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) throw bad(400, 'bp_claw_name', 'Bad file name.');
  if (!data || data.length > UPLOAD_MAX || !B64.test(data)) throw bad(400, 'bp_claw_data', 'Bad or oversized file data.');
  const offset = b.offset === undefined || b.offset === '' ? 0 : Number(b.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) throw bad(400, 'bp_claw_data', 'Bad offset.');
  const end = offset + Buffer.byteLength(data, 'base64');
  const cap = limitsOf(req.user.id).attach;
  if (cap && end > cap) throw bad(413, 'bp_claw_size', `The file is larger than the ${Math.round(cap / MiB)} MB your plan can attach.`);
  // A project terminal names its project: the file then lands in <project>/upload/ (seat 1's clone, the one the Files tree shows) and
  // stays; anything else (the todo chat, an unknown project) keeps the temporary ~/.claw-uploads.
  const project = b.project ? canonicalPath(cleanText(b.project)) : '';
  const fullPath = project && host === SANDBOX_HOST && validProjectPath(project) && getEntry(req.user.id, project) ? project : undefined;
  const r = await projectBridge({ op: 'upload', host, name, data, offset, ...(fullPath ? { fullPath } : {}) }, req.user.id);
  // A sandbox still on a mam-ops without chunks ignores `offset` and answers no size: say so instead of leaving a truncated file.
  if (offset && Number(r.size) !== end) throw bad(409, 'bp_claw_upload', 'The sandbox is updating; try the upload again in a minute.');
  return { ok: true, path: String(r.path), size: end };
}

// bp_route_transcribe(): POST { data: base64 16 kHz mono WAV } (or multipart) -> { ok, text }; capped at ~2.5 min.
async function transcribe(req) {
  const data = String((await blobBody(req, 'data')).data ?? '');
  if (!data || data.length > 6 * MiB || !B64.test(data)) throw bad(400, 'bp_tx_data', 'Bad or oversized audio.');
  const buf = Buffer.from(data, 'base64');
  if (!isWav(buf)) throw bad(400, 'bp_tx_data', 'Bad or oversized audio.'); // an unmeasurable body would be charged nothing
  // a member's voice runs on OUR transcription service: metered by the daily audio budget they also have for attached media
  const metered = req.user.role !== 'admin';
  if (metered && overBudget(req.user.id)) throw new ApiError(429, 'bp_media_quota', `Daily voice budget used up (${dailyMin()} minutes of audio per day); try again tomorrow (UTC).`);
  const release = metered ? voiceSlot(req.user.id) : () => {};
  const sec = metered ? wavSeconds(buf) : 0;
  if (sec) charge(req.user.id, sec); // before the call: parallel requests then see each other's use
  let r;
  try { r = await whisper(data); } catch (e) { if (sec) charge(req.user.id, -sec); throw e; } finally { release(); }
  return { ok: true, text: String(r.text ?? '') };
}

// Voice input: admins always; members wherever members have a workspace at all (member-login mode). Was admin-only until the first
// member run on the AWS host (2026-11-13): the mic is in every member's top bar and answered "Terminals, projects ... not available".
function voiceGate(req, reply, done) {
  if (req.user?.role === 'admin' || memberMode()) return done();
  return sandboxGate(req, reply, done);
}

// GET claude/usage [?fresh=1]: the windows of the usage bars, with anchor events. Only on a site that switched the meter on
// (MAM_CLAUDE_USAGE, config.claudeUsage): switched off, the answer is { available: false, why: 'site' } and nothing is asked of the
// workspace (BOOT.claudeUsage tells the page, which then never calls this). Switched on, the reading is made in the member's OWN
// workspace (their Claude login stays there; only the numbers come back; a login the usage endpoint does not answer gives
// { available: false, why: 'login' }); a workspace that is asleep is not woken for it.
// One reading per member, shared by every tab, so the endpoint is asked seldom: a reading is served for USAGE_TTL (the page asks
// every 1 to 4 minutes per visible tab), requests at the same moment share one call, `fresh=1` only passes over a reading older than
// 60 s, and while the endpoint says "rate limited" the last reading is served again (stale: true; after a start of the app, the kept one).
const USAGE_TTL = 240;
const USAGE_OFF = { available: false, why: 'site' };
const usageLast = new Map(), usageFlying = new Map(); // uid -> last good reading / the call in flight
async function usage(req) {
  const uid = req.user.id, key = `usage:${uid}`, now = () => Math.floor(Date.now() / 1000);
  if (!config.claudeUsage) return USAGE_OFF;
  // no sign-in, and none asked of this member (a module answers `claudeOptional`): nothing to read, and the workspace is not asked
  if (getUserKv(uid, '_mam_claude_login', null)?.logged_in !== true && hooks.first('claudeOptional', uid)) return { available: false, why: 'login' };
  const c = cached(key);
  if (c && !(truthy(param(req, 'fresh')) && now() - (c.served_at || 0) >= 60)) return c;
  if (usageFlying.has(uid)) return usageFlying.get(uid);
  const last = usageLast.get(uid);
  const p = (async () => {
    try {
      const r = await projectBridge({ op: 'claude_usage', host: SANDBOX_HOST }, uid);
      if (r.available === false) return remember(key, { available: false, why: String(r.why || ''), served_at: now() }, USAGE_TTL); // no numbers for this login (or a workspace that has the meter off): nothing kept
      trackAnchors(uid, r);
      r.fetched_at = r.served_at = now();
      usageLast.set(uid, r);
      saveReading(uid, r);
      return remember(key, r, USAGE_TTL);
    } catch (e) {
      // rate limited: the last reading again (after a start of the app: the one kept in the database, a window that ended since at 0)
      if (/rate limited/.test(String(e?.message))) { const keep = last || storedReading(uid, now()); if (keep) return remember(key, { ...keep, stale: true, served_at: now() }, USAGE_TTL); }
      // the workspace is asleep (it is never woken for this): the last reading before it stopped, windows that ended since at 0
      if (e?.code === 'mam_exec_not_running') { const kept = storedReading(uid, now()); if (kept) return remember(key, { ...kept, stale: true, asleep: true, served_at: now() }, 60); }
      throw e;
    } finally { usageFlying.delete(uid); }
  })();
  usageFlying.set(uid, p);
  return p;
}

// claw/wslog: what the BROWSER saw when a terminal websocket closed (the SPA hooks the ttyd frame's WebSocket, journal-claw skill
// "Disconnect recording"). Diagnostics only: each event becomes one `wsdrop {json}` line on stdout (docker logs of the app), nothing
// is stored. Numbers, booleans and short strings from a fixed key list; at most 20 events a request.
const WSLOG_KEYS = ['t', 'sess', 'tab', 'code', 'reason', 'clean', 'opened', 'age', 'idle', 'msgs', 'err', 'hidden', 'focus', 'online', 'unload', 'net', 'netAgo', 'probe', 'probeMs', 'hiddenFor', 'ua'];
async function wslog(req) {
  const evs = Array.isArray(req.body?.events) ? req.body.events.slice(0, 20) : [];
  for (const e of evs) {
    if (!e || typeof e !== 'object') continue;
    const o = { uid: req.user.id };
    for (const k of WSLOG_KEYS) {
      const v = e[k];
      if (typeof v === 'number' && Number.isFinite(v)) o[k] = v;
      else if (typeof v === 'boolean') o[k] = v;
      else if (typeof v === 'string') o[k] = v.replace(/[^\x20-\x7e]/g, '?').slice(0, 160);
    }
    console.log('wsdrop ' + JSON.stringify(o));
  }
  return { ok: true, n: evs.length };
}

export async function clawRoutes(app) {
  await app.register(fastifyMultipart, { limits: { fileSize: Math.floor(UPLOAD_MAX * 0.75), files: 1, fields: 20 } });
  const big = (limit, preHandler = sandboxGate) => ({ preHandler, bodyLimit: limit }); // JSON base64 payloads outgrow Fastify's 1 MiB default
  const own = { preHandler: sandboxGate }; // members: their own sandbox only (the bridge target is derived from req.user.id)
  app.get('/claw/sessions', own, sessions);
  app.post('/claw/start', { preHandler: sandboxGate }, start); // members: host 'sandbox' only (sandboxGate), their own task
  app.post('/claw/kill', own, kill);
  app.post('/claw/stop', own, stopArm);
  app.post('/claw/upload', big(12 * MiB, sandboxGate), upload);
  app.post('/claw/sync', own, sync);
  app.get('/claw/buffer', own, buffer);
  app.get('/claw/health', own, health);
  app.post('/claw/wslog', own, wslog);
  app.post('/transcribe', big(8 * MiB, voiceGate), transcribe);
  app.get('/claude/usage', own, usage);
  app.post('/claw/heal', own, heal);
  app.get('/claw/model', own, model);
  await app.register(clawSandboxRoutes); // claw/sandbox, claw/sandbox/stop, claw/sandbox/sweep (new), claw/authz
}
