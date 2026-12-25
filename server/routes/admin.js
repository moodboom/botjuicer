// admin.js (routes): the operator's Members + Tools views behind the settings modal's Members pane (docs/design/tooling.md T4). All admin-only
// (bridgeGate = users.role 'admin', the mirror of the `admin` perm); writes carry the session CSRF like every other write (routes/core.js gate).
// GET  admin/members        -> [{uid, email, name, verified, tier, perms, tools, variant, mailBlocked, probationUntil, usage:{tool:{today,week}}, sandbox}]
// POST admin/members/<uid>  {tier?, grant?:[perm], revoke?:[perm], mail_blocked?: bool (true = suspend the member's mail, false = clear a bounce/complaint/admin block)} -> the member's row (a member cannot revoke their OWN admin)
// GET  admin/tools          -> {registry, tiers, perms, disabled:{site, env, effective}, gateways:{mail}}
// POST admin/tools/<tool>   {disabled: bool} -> the same as GET admin/tools (the site_kv kill switch; no restart)
// GET  admin/claude         -> {enabled, installed, versions, latest, auto, lastCheck:{at, latest, installed, error?}|null, busy,
//                               sandbox: {images:[{name, present:bool|null}], missing:[name]} | null (runtime unconfigured)}  (the managed Claude Code store, lib/claudeStore.js; the sandbox images on the docker host)
// POST admin/claude/upgrade -> check({force}): {started:true, status} when an install is already running; else awaits up to 25 s ({busy:true, status} if longer; the install continues)
// POST admin/claude/auto    {on: bool} -> status (site_kv claude_auto_upgrade)
// GET  admin/autoscale -> {limits:{on, hostsMax, spendMax, ...Default, ...Set}, hosts:[{id, instance, power, members, running, usedMb, budgetMb, upMin, slot, net, size, candidate}],
//                          spend:{month, known, spent, projected}, notice:{at, reason, month, text}|null, remove}  (the pool of workspace hosts, lib/autoscale.js)
// POST admin/autoscale  {on?: bool|null, hostsMax?: int|null, spendMax?: dollars|null} -> the same (null = back to the setting's default; in force at the next decision)
// GET  admin/capacity[?days=N] -> {days:[{day, running:{peak, mean}, memMb:{peak, mean, budget}, starts, queued:{count, meanMs, maxMs}, refused, host:{starts, stops, upMin}}]} newest first (lib/capacity.js)
import { ApiError } from '../lib/posts.js';
import * as claude from '../lib/claudeStore.js';
import { get } from '../lib/db.js';
import { PERMS, grantPerm, revokePerm } from '../lib/perms.js';
import { setTier, tiers } from '../lib/tiers.js';
import { configured, describe, images } from '../lib/sandbox.js';
import { disabledView, mailHealth, membersView, registryView, setToolDisabled } from '../lib/toolsAdmin.js';
import { REGISTRY } from '../lib/tools.js';
import { hooks } from '../lib/modules.js';
import { bridgeGate } from './projects.js';
import * as capacity from '../lib/capacity.js';
import * as autoscale from '../lib/autoscale.js';

const list = (v, what) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ApiError(400, 'bp_bad', `${what} must be a list of permission names.`);
  return v;
};

// Sandbox status per member; '' when the runtime is unconfigured or the lookup fails (one cheap docker inspect each, in parallel).
async function sandboxOf(uid) {
  if (!configured()) return '';
  try { return (await describe(uid))?.status || 'STOPPED'; } catch { return ''; }
}
async function row(uid) {
  const m = membersView().find((x) => x.uid === uid);
  return m && { ...m, sandbox: await sandboxOf(uid) };
}

async function members() {
  const rows = membersView();
  const status = await Promise.all(rows.map((r) => sandboxOf(r.uid)));
  return rows.map((r, i) => ({ ...r, sandbox: status[i] }));
}

async function memberSet(req) {
  const uid = Number(req.params.uid);
  if (!Number.isInteger(uid) || !get('SELECT 1 AS x FROM users WHERE id = :uid', { uid })) throw new ApiError(404, 'bp_not_found', 'No such member.');
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const grant = list(b.grant, 'grant'), revoke = list(b.revoke, 'revoke');
  if (b.tier !== undefined && typeof b.tier !== 'string') throw new ApiError(400, 'bp_bad', 'tier must be a tier name.');
  if (b.tier && !tiers()[b.tier]) throw new ApiError(400, 'bp_bad', `Unknown tier ${b.tier} (known: ${Object.keys(tiers()).join(', ')}).`);
  for (const p of [...grant, ...revoke]) if (!PERMS[p]) throw new ApiError(400, 'bp_bad', `Unknown permission ${p}.`);
  if (revoke.includes('admin') && uid === req.user.id) throw new ApiError(400, 'bp_bad', 'You cannot revoke your own admin permission.');
  if (b.mail_blocked !== undefined && typeof b.mail_blocked !== 'boolean') throw new ApiError(400, 'bp_bad', 'mail_blocked must be true or false.');
  if (b.tier !== undefined) setTier(uid, b.tier); // '' = back to the default tier
  for (const p of grant) grantPerm(uid, p, req.user.id);
  for (const p of revoke) revokePerm(uid, p);
  hooks.all('adminMemberSet', uid, b); // the modules' own fields of the Members pane (mail-ses: mail_blocked, validated above)
  return row(uid);
}

// The sandbox images the docker host must carry (base + tool variants), for the admin Claude Code card; null when unconfigured.
async function sandboxImages() {
  if (!configured()) return null;
  const list = await images();
  return { images: list, missing: list.filter((i) => i.present === false).map((i) => i.name) };
}

async function toolsView() {
  return {
    registry: registryView(), tiers: Object.keys(tiers()), perms: Object.keys(PERMS), disabled: disabledView(),
    gateways: { mail: await mailHealth() },
  };
}
async function toolSet(req) {
  const tool = req.params.tool;
  if (!REGISTRY[tool]) throw new ApiError(404, 'bp_not_found', 'No such tool.');
  if (typeof req.body?.disabled !== 'boolean') throw new ApiError(400, 'bp_bad', 'disabled must be true or false.');
  setToolDisabled(tool, req.body.disabled);
  return toolsView();
}

async function claudeUpgrade() {
  if (!claude.enabled()) throw new ApiError(409, 'bp_claude_store_off', 'The Claude Code store is not configured (MAM_CLAUDE_STORE).');
  if (claude.isBusy()) return { started: true, status: claude.status() };
  const run = claude.check({ force: true });
  const r = await Promise.race([run, new Promise((res) => { const t = setTimeout(() => res(null), 25000); t.unref(); })]);
  return r ? { status: r } : { busy: true, status: claude.status() };
}
function claudeAuto(req) {
  if (typeof req.body?.on !== 'boolean') throw new ApiError(400, 'bp_bad', 'on must be true or false.');
  claude.setAuto(req.body.on);
  return claude.status();
}

async function autoscaleSet(req) {
  const b = req.body || {}, change = {};
  for (const k of ['on', 'hostsMax', 'spendMax']) if (b[k] !== undefined) change[k] = b[k];
  const rule = {}; // the rebalance rule's own two settings (lib/move.js)
  for (const k of ['rebalance', 'movesDay']) if (b[k] !== undefined) rule[k] = b[k];
  if (!Object.keys(change).length && !Object.keys(rule).length) throw new ApiError(400, 'bp_bad', 'Nothing to change: on, hostsMax, spendMax, rebalance or movesDay.');
  try {
    if (Object.keys(change).length) autoscale.setLimits(change);
    if (Object.keys(rule).length) (await import('../lib/move.js')).setSettings(rule);
  } catch (e) { throw new ApiError(400, 'bp_bad', e.message); }
  return autoscale.status();
}

export async function adminRoutes(app) {
  const g = { preHandler: bridgeGate };
  app.get('/admin/members', g, members);
  app.post('/admin/members/:uid', g, memberSet);
  app.get('/admin/tools', g, toolsView);
  app.post('/admin/tools/:tool', g, toolSet);
  app.get('/admin/claude', g, async () => ({ ...claude.status(), sandbox: await sandboxImages() }));
  app.post('/admin/claude/upgrade', g, claudeUpgrade);
  app.post('/admin/claude/auto', g, claudeAuto);
  app.get('/admin/autoscale', g, () => autoscale.status());
  app.post('/admin/autoscale', g, autoscaleSet);
  app.get('/admin/capacity', g, async (req) => ({ days: capacity.days(req.query?.days) }));
}
