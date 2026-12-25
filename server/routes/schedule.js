// schedule.js (routes): scheduled jobs (lib/schedule.js, docs/design/schedule.md). Two plugins:
//  scheduleSandboxRoutes  PUBLIC, mounted at /api/bp/v1/schedule (index.js): the member's sandbox helper `mam-schedule`.
//    GET    /<uid>/jobs?cwd=|project=|all=1      -> { ok, jobs }     (cwd = a path under ~/projects: the registered project containing it)
//    POST   /<uid>/jobs                          -> { ok, job }      body { cwd|project, name, cron, tz?, command | prompt, timeout_min? } (a PROJECT job; todo jobs are made from the todo's chat)
//    PATCH  /<uid>/jobs/<jid>                    -> { ok, job }      body any of { enabled, cron, tz, command, prompt, timeout_min }
//    DELETE /<uid>/jobs/<jid>                    -> { ok }
//    POST   /<uid>/jobs/<jid>/run                -> { ok, job }      once, now
//    GET    /<uid>/status                        -> { ok, enabled, tz, count, limits }
//    Auth = Authorization: Bearer <scheduleCredential(uid)>, recomputed from the uid in the path, constant-time compare, in onRequest (the media
//    pattern); an unknown uid and a bad bearer are the same 401. Every job lookup is scoped to that uid.
//  scheduleRoutes         the SPA, inside the api gate (session + CSRF on writes), the member = req.user:
//    GET schedule[?project=|?todo=<id>] -> { tool, limits, count, jobs } (no filter: all the member's jobs; a todo that is not the member's: 404); POST schedule/<id> {enabled?, cron?, tz?} (at least one; the job as `GET schedule` shows it); DELETE schedule/<id>; POST schedule/<id>/run
import { createHash, timingSafeEqual } from 'node:crypto';
import { get } from '../lib/db.js';
import { ApiError, ownedPost } from '../lib/posts.js';
import { scheduleCredential } from '../lib/chatd.js';
import { readyError } from '../lib/ready.js';
import { addJob, countJobs, limitsFor, listJobs, memberTz, removeJob, runNow, toolOn, updateJob } from '../lib/schedule.js';
import { resolveProject } from '../lib/registry.js';

const digest = (s) => createHash('sha256').update(String(s)).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));

function auth(req, reply, done) {
  const uid = Number(req.params.id);
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '';
  const ok = Number.isInteger(uid) && uid > 0 && get('SELECT 1 AS x FROM users WHERE id = :uid', { uid }) && bearer && same(bearer, scheduleCredential(uid));
  done(ok ? readyError(uid) || undefined : new ApiError(401, 'bp_schedule_auth', 'bad credential')); // set-up gate: lib/ready.js
}
const on = (uid) => { if (!toolOn(uid)) throw new ApiError(403, 'bp_schedule_off', 'Scheduled jobs are not enabled for your account (ask the admin for the tool_schedule permission, then restart the sandbox).'); };
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const limitsView = (uid) => { const l = limitsFor(uid); return { jobs: l.jobs, min_interval: l.minInterval, timeout: l.timeout }; };

export async function scheduleSandboxRoutes(app) {
  // an empty JSON body (DELETE, run) is {} rather than Fastify's 400, as in the api plugin
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, text, done) => {
    if (!text) return done(null, {});
    try { done(null, JSON.parse(text)); } catch { const e = new Error('Invalid JSON body.'); e.statusCode = 400; e.code = 'rest_invalid_json'; done(e); }
  });
  const o = { onRequest: auth };
  app.get('/:id/status', o, (req) => { const uid = Number(req.params.id); return { ok: true, enabled: toolOn(uid), tz: memberTz(uid), count: countJobs(uid), limits: limitsView(uid) }; });
  app.get('/:id/jobs', o, (req) => {
    const uid = Number(req.params.id), q = req.query || {};
    on(uid);
    const project = q.project ? String(q.project) : q.cwd ? resolveProject(uid, String(q.cwd).replace(/^\/+|\/+$/g, '')) : '';
    return { ok: true, jobs: listJobs(uid, q.all === '1' || !project ? {} : { project }) };
  });
  app.post('/:id/jobs', o, (req) => {
    const uid = Number(req.params.id), b = body(req);
    on(uid);
    if (b.todo !== undefined && b.todo !== null && b.todo !== '') throw new ApiError(422, 'bp_job_target', "A task's scheduled prompt is made from that task's chat, not from here.");
    return { ok: true, job: addJob(uid, b) };
  });
  app.patch('/:id/jobs/:jid', o, (req) => { const uid = Number(req.params.id); on(uid); return { ok: true, job: updateJob(uid, req.params.jid, body(req)) }; });
  app.delete('/:id/jobs/:jid', o, (req) => { const uid = Number(req.params.id); on(uid); return removeJob(uid, req.params.jid); });
  app.post('/:id/jobs/:jid/run', o, async (req) => { const uid = Number(req.params.id); on(uid); return runNow(uid, req.params.jid); });
}

export async function scheduleRoutes(app) {
  app.get('/schedule', (req) => {
    const uid = req.user.id;
    const project = req.query?.project ? String(req.query.project) : '';
    const todo = req.query?.todo ? ownedPost(uid, req.query.todo, 'todo') : null;
    if (req.query?.todo && !todo) throw new ApiError(404, 'bp_not_found', 'Not found.');
    return { tool: toolOn(uid), limits: limitsView(uid), count: countJobs(uid), jobs: listJobs(uid, project ? { project } : todo ? { todo: todo.id } : {}) }; // no filter = every job of the member
  });
  app.post('/schedule/:id', (req) => {
    const b = body(req), patch = {};
    if (b.cron === undefined && b.tz === undefined && typeof b.enabled !== 'boolean') throw new ApiError(400, 'bp_job_enabled', 'enabled (true or false) is required.');
    if (b.enabled !== undefined) { if (typeof b.enabled !== 'boolean') throw new ApiError(400, 'bp_job_enabled', 'enabled must be true or false.'); patch.enabled = b.enabled; }
    if (b.cron !== undefined) patch.cron = typeof b.cron === 'string' ? b.cron : ''; // updateJob's checks (valid cron, time zone, the plan's minimum interval), next_at recomputed
    if (b.tz !== undefined) patch.tz = typeof b.tz === 'string' ? b.tz : '';
    return updateJob(req.user.id, req.params.id, patch);
  });
  app.delete('/schedule/:id', (req) => removeJob(req.user.id, req.params.id));
  app.post('/schedule/:id/run', async (req) => { on(req.user.id); return runNow(req.user.id, req.params.id); });
}
