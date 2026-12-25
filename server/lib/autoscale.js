// autoscale.js: a POOL of workspace hosts that follows demand (docs/design/autoscale.md). OFF unless it is switched on (the admin setting
// "auto-scale"; MAM_SANDBOX_AUTOSCALE=1 in the environment makes on the default): off, nothing here decides anything and a NEW member lives
// on host 1, as before the pool (a member an operator put on another host with `cli.js hosts place` or `hosts move` stays there and is served).
//   place(uid)     where a member lives. A member who has a host keeps it (their home is on its disk). A NEW member's first start goes to
//                  the running host with the most free room; else to a stopped host (the start itself wakes it); else a host is made
//                  (the `hostCreate` hook, in a free slot of `hostSlots`) - within the limits below. No way left = the start is refused with
//                  the ordinary "all workspaces are in use" (code mam_host_full) and the admin gets ONE notice.
//   mayStart(h)    may the stopped host h be started now for a member who lives on it? (the spend ceiling)
//   tick()         the sweeper: which hosts no member lives on, since when; a host empty for MAM_SANDBOX_HOST_EMPTY_DAYS is a removal
//                  CANDIDATE (reported) and is removed only with MAM_SANDBOX_HOST_REMOVE=1 (the `hostRemove` hook). Never host 1.
//   status()       everything the admin page, the CLI and a watch job show.
// THE SETTINGS are an admin's, stored in the database (site_kv) and read at every decision, so a change needs no restart:
//   on / off       site_kv `sandbox_autoscale`; MAM_SANDBOX_AUTOSCALE=1 in the environment makes on the default (else off)
//   hosts max      site_kv `sandbox_hosts_max`, default MAM_SANDBOX_HOSTS_MAX (1: the pool does not grow until somebody says how far)
//   spend max      site_kv `sandbox_spend_max`, dollars a month, default MAM_SANDBOX_SPEND_MAX (0 = NO CEILING SET)
// NO CEILING SET = THE POOL ADDS NOTHING: no host is made and no stopped host is woken for a new member. Members who already live on a
// host are served as ever. So a pool only ever grows inside a number somebody wrote down.
// THE MONTH'S SPEND is an estimate from the app's own book (hosts.js: the seconds each host was up this month) and the prices:
//   MAM_SANDBOX_HOST_PRICE_HOUR        dollars per hour a host is up: a number, or `size=price,size=price` (a bare number = any other size)
//   MAM_SANDBOX_HOST_PRICE_DISK_MONTH  dollars a month for a host's disks (and whatever else it costs while stopped), up or not
// or the `hostPrices` hook ({hour, diskMonth}) where the settings are unset. No price is built in. A host is added or started only if, with
// every host that is up now (and the new one) staying up for the rest of the month, the month still ends under the ceiling. With a ceiling
// set and NO price known the estimate cannot be made: no host is added (a host that exists is still started for its own members).
// HOST 1 is outside the ceiling's decisions (its cost is in the estimate): it is the host of every install and is started as ever, so
// a low ceiling can stop the pool from growing but never takes the site's one host away.
import { getSiteKv, getUserKv, setSiteKv, run } from './db.js';
import { hooks } from './modules.js';
import { limitsOf } from './tiers.js';
import * as capacity from './capacity.js';
import * as hosts from './runtime/hosts.js';
import * as power from './runtime/host.js';

const env = () => process.env;
export const _deps = {
  now: () => Date.now(),
  log: (m) => console.error(m),
  docker: async () => import('./runtime/docker.js'), // lazy: runtime/docker.js imports this file
};
const nowS = () => Math.floor(_deps.now() / 1000);
const num = (v, d) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);

/* ---- the admin settings ---- */
const KV_ON = 'sandbox_autoscale', KV_HOSTS = 'sandbox_hosts_max', KV_SPEND = 'sandbox_spend_max';
const kv = (key) => { try { return getSiteKv(key, null); } catch { return null; } };
const unset = (key) => run('DELETE FROM site_kv WHERE key = :k', { k: key });
export function enabled() {
  const v = kv(KV_ON);
  return typeof v === 'boolean' ? v : env().MAM_SANDBOX_AUTOSCALE === '1';
}
export function limits() {
  const envHosts = Math.max(1, Math.floor(num(env().MAM_SANDBOX_HOSTS_MAX, 1))), envSpend = num(env().MAM_SANDBOX_SPEND_MAX, 0);
  const h = kv(KV_HOSTS), s = kv(KV_SPEND), on = kv(KV_ON);
  const setH = Number.isInteger(h) && h >= 1, setS = typeof s === 'number' && s >= 0;
  return {
    on: enabled(), onDefault: env().MAM_SANDBOX_AUTOSCALE === '1', onSet: typeof on === 'boolean',
    hostsMax: setH ? h : envHosts, hostsMaxDefault: envHosts, hostsMaxSet: setH,
    spendMax: setS ? s : envSpend, spendMaxDefault: envSpend, spendMaxSet: setS,
  };
}
// {on?, hostsMax?, spendMax?}: a value stores it, null = back to the default of the settings. Throws a plain Error on a bad value.
export function setLimits({ on, hostsMax, spendMax } = {}) {
  if (on !== undefined && on !== null && typeof on !== 'boolean') throw new Error('Auto-scale is on or off.');
  if (hostsMax !== undefined && hostsMax !== null && (!Number.isInteger(hostsMax) || hostsMax < 1 || hostsMax > 1000)) throw new Error('The most hosts is a whole number from 1 to 1000.');
  if (spendMax !== undefined && spendMax !== null && (typeof spendMax !== 'number' || !Number.isFinite(spendMax) || spendMax < 0 || spendMax > 1e7)) throw new Error('The most spend a month is a number of dollars, 0 or more (0 = no ceiling set: the pool adds nothing).');
  if (on !== undefined) { if (on === null) unset(KV_ON); else setSiteKv(KV_ON, on); }
  if (hostsMax !== undefined) { if (hostsMax === null) unset(KV_HOSTS); else setSiteKv(KV_HOSTS, hostsMax); }
  if (spendMax !== undefined) { if (spendMax === null) unset(KV_SPEND); else setSiteKv(KV_SPEND, Math.round(spendMax * 100) / 100); }
  clearNotice(); // a new limit is a new question: the next refusal tells again
  return limits();
}

/* ---- prices and the month's spend ---- */
// {hourOf(size) -> dollars | null (not known), diskMonth: dollars | null}
export function prices() {
  const hour = String(env().MAM_SANDBOX_HOST_PRICE_HOUR ?? '').trim(), disk = env().MAM_SANDBOX_HOST_PRICE_DISK_MONTH;
  let hooked = null;
  if (!hour || disk === undefined || disk === '') { try { hooked = hooks.first('hostPrices', env()) || null; } catch { hooked = null; } }
  const bySize = {}; let any = null;
  if (hour) {
    for (const part of hour.split(',').map((x) => x.trim()).filter(Boolean)) {
      const [a, b] = part.split('=');
      if (b === undefined) { if (num(a, null) !== null) any = Number(a); } else if (num(b, null) !== null) bySize[a.trim()] = Number(b);
    }
  } else if (hooked && hooked.hour !== undefined) {
    if (typeof hooked.hour === 'number') any = hooked.hour; else Object.assign(bySize, hooked.hour || {});
  }
  const diskMonth = num(disk, null) ?? (hooked && typeof hooked.diskMonth === 'number' ? hooked.diskMonth : null);
  return { hourOf: (size) => (size && bySize[size] !== undefined ? bySize[size] : any), diskMonth };
}
const monthEndS = (s) => { const d = new Date(s * 1000); return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000); };
const stateOf = (h) => { const st = power.at(h).status(); return !st.managed ? 'up' : st.state; }; // up | down | unknown | starting
const isUp = (h) => { const s = stateOf(h); return s === 'up' || s === 'starting'; };
const round2 = (n) => Math.round(n * 100) / 100;

// This month so far and where it is heading: {month, known (every host has a price per hour), spent, projected (every host that is up
// now stays up to the end of the month), rate (dollars an hour now), left (hours to the end of the month), hosts:[{id, upMin, cost}]}.
export function spend(now = nowS()) {
  const p = prices(), left = Math.max(0, monthEndS(now) - now) / 3600;
  let spent = 0, rate = 0, known = true;
  const out = [];
  for (const h of hosts.everyRow()) {
    const upS = hosts.upSeconds(h, now), hour = p.hourOf(h.size);
    if (hour === null || hour === undefined) known = false;
    const live = h.state !== 'removed';
    const cost = (upS / 3600) * (hour || 0) + (live ? (p.diskMonth || 0) : 0);
    spent += cost;
    if (live && isUp(h)) rate += hour || 0;
    if (live || upS > 0) out.push({ id: h.id, upMin: Math.round(upS / 60), cost: round2(cost) });
  }
  return { month: hosts.monthOf(now), known, spent: round2(spent), projected: round2(spent + rate * left), rate, left, hosts: out };
}
// Would one more host up (size; isNew = its disks are new too) still end the month under the ceiling?
// {ok, reason: '' | 'ceiling' (none is set) | 'price' (none is known) | 'spend' (it would pass the ceiling)}
export function mayAdd({ size = '', isNew = false } = {}, now = nowS()) {
  const { spendMax } = limits();
  if (!(spendMax > 0)) return { ok: false, reason: 'ceiling' };
  const p = prices(), hour = p.hourOf(size);
  if (hour === null || hour === undefined) return { ok: false, reason: 'price' };
  const s = spend(now);
  const after = s.spent + (s.rate + hour) * s.left + (isNew ? (p.diskMonth || 0) : 0);
  return round2(after) <= spendMax ? { ok: true, reason: '' } : { ok: false, reason: 'spend' }; // to the cent, like the ceiling itself
}

/* ---- the ONE notice ---- */
// site_kv `autoscale_notice` {at, reason, month, text}: written once per reason and month (not once per refused start), logged once,
// shown on the admin page and carried by status() for whatever watches the site. Cleared when a setting changes, when the pool grows
// again, and at a new month.
const KV_NOTICE = 'autoscale_notice';
const TEXT = {
  hosts: (l) => `The workspace pool is at its limit of ${l.hostsMax} host(s) and has no room: new members' starts are refused until a workspace frees up or the limit is raised.`,
  ceiling: () => 'The workspace hosts have no room and no spend ceiling is set, so the pool adds nothing: new members\' starts are refused until a workspace frees up or a ceiling is set.',
  spend: (l) => `One more workspace host would pass this month's spend ceiling of $${l.spendMax}: starts that need it are refused until the ceiling is raised or the month ends.`,
  price: () => 'A spend ceiling is set but no price per host hour is known (MAM_SANDBOX_HOST_PRICE_HOUR): the spend cannot be estimated, so no workspace host is added.',
  slots: () => 'The workspace pool has no place left to make a host in (no free slot, or no host module that makes one): new members\' starts are refused until a workspace frees up or a host is added.',
  create: (l, why) => `A workspace host could not be made: ${why}`,
};
export const notice = () => kv(KV_NOTICE);
function tell(reason, why = '') {
  const month = hosts.monthOf(nowS()), cur = notice();
  if (cur && cur.reason === reason && cur.month === month) return;
  const text = TEXT[reason](limits(), String(why).slice(0, 200));
  try { setSiteKv(KV_NOTICE, { at: nowS(), reason, month, text }); } catch { /* the log still says it */ }
  _deps.log(`autoscale: ${text}`);
}
function clearNotice() { try { unset(KV_NOTICE); } catch { /* none */ } }
// exec.js startFailure turns the code into the member's plain message; counted with the starts refused for room (lib/capacity.js)
function refuse(reason, why = '') {
  tell(reason, why);
  capacity.note('refused');
  return Object.assign(new Error('the host is full'), { code: 'mam_host_full' });
}

/* ---- placement ---- */
const NO_LIMIT = 2 * 1024 ** 3;
const membersMax = () => Math.floor(num(env().MAM_SANDBOX_HOST_MEMBERS_MAX, 0));
// Members placed a moment ago whose workspace is not running yet: they count against their host's room, or a burst of first starts
// would all be sent to the one host that looked emptiest. {host id: {uid: placed at (ms)}}, forgotten after PENDING_MS.
const PENDING_MS = 180000;
const pending = new Map();
function pendingOn(hostId, runningUids = new Set()) {
  const m = pending.get(hostId);
  if (!m) return 0;
  let n = 0;
  for (const [uid, at] of m) { if (_deps.now() - at > PENDING_MS || runningUids.has(uid)) m.delete(uid); else n++; }
  return n;
}
function settle(uid, h) {
  hosts.assign(uid, h.id);
  if (!pending.has(h.id)) pending.set(h.id, new Map());
  pending.get(h.id).set(uid, _deps.now());
  return hosts.byId(h.id) || h;
}

let line = Promise.resolve(); // one placement at a time: two first starts never make two hosts for one need
export function place(uid) {
  uid = Number(uid);
  if (!enabled() || hosts.placed(uid)) return Promise.resolve(hosts.of(uid));
  const next = line.then(() => placeNow(uid));
  line = next.catch(() => {});
  return next;
}
async function placeNow(uid) {
  if (hosts.placed(uid)) return hosts.of(uid); // placed while this one waited in line
  const D = await _deps.docker();
  // a member whose home exists already (made before they had a row) lives where it is: never placed away from it
  let made = null;
  try { made = getUserKv(uid, D.KV_PROVISIONED, null); } catch { made = null; }
  if (made) {
    const at = hosts.list().find((h) => hosts.label(h) === made.host) || hosts.byId(hosts.FIRST) || { id: hosts.FIRST };
    hosts.assign(uid, at.id);
    return hosts.of(uid);
  }
  const per = D.memPer(), lim = limitsOf(uid).memory || NO_LIMIT, need = per ? Math.min(lim, per) : lim;
  const counts = hosts.memberCounts(), cap = membersMax();
  const all = hosts.list();
  const under = (h) => !cap || (counts[h.id] || 0) < cap;
  // 1. a host that is up, with room: the most free room wins (no budget = room without end)
  let best = null;
  for (const h of all) {
    if (!under(h) || !(await power.at(h).ready())) continue;
    const budget = D.budgetOf(h);
    let free = Infinity;
    if (budget) {
      let list;
      try { list = await D.runningOn(h); } catch { continue; } // a host that does not answer takes no new member
      free = budget - D.counted(list) - need * pendingOn(h.id, new Set(list.map((r) => r.uid)));
    }
    if (free >= need && (!best || free > best.free)) best = { h, free };
  }
  if (best) return settle(uid, best.h);
  // 2. a host that is not up. One that is being started already (somebody was just placed there) takes this member too while it has
  //    room. One that is stopped is woken by this member's own start: host 1 always (the host of every install), another one only
  //    inside the spend ceiling. Fewest members first, so the homes spread over the hosts.
  const down = all.filter((h) => under(h) && power.at(h).managed() && stateOf(h) !== 'up').sort((a, b) => (counts[a.id] || 0) - (counts[b.id] || 0) || a.id - b.id);
  let why = '';
  for (const h of down) {
    const budget = D.budgetOf(h);
    if (budget && budget - need * pendingOn(h.id) < need) continue; // the members placed there a moment ago fill it
    if (h.id !== hosts.FIRST && stateOf(h) !== 'starting') {
      const ok = mayAdd({ size: h.size });
      if (!ok.ok) { why = why || ok.reason; continue; }
      clearNotice();
    }
    return settle(uid, h);
  }
  if (why) throw refuse(why);
  // 3. a new host, within the limits
  const l = limits();
  if (all.length >= l.hostsMax) throw refuse('hosts');
  const ok = mayAdd({ isNew: true });
  if (!ok.ok && ok.reason === 'ceiling') throw refuse('ceiling'); // no ceiling set: nothing is added, and no host module is asked
  const taken = new Set(all.map((h) => h.slot).filter(Boolean));
  let slots = [];
  try { slots = hooks.first('hostSlots', env()) || []; } catch (e) { throw refuse('create', e.message); }
  const slot = slots.find((s) => !taken.has(s.slot));
  if (!slot || !hooks.has('hostCreate')) throw refuse('slots');
  const fits = mayAdd({ size: slot.size || '', isNew: true });
  if (!fits.ok) throw refuse(fits.reason);
  let host;
  try { host = await hooks.first('hostCreate', slot, env(), `mam-pool-${slot.slot}-${nowS()}`); } catch (e) { throw refuse('create', e.message); }
  if (!host || !host.instance) throw refuse('create', 'the host module made nothing');
  const h = hosts.add({ instance: host.instance, docker_host: host.dockerHost || slot.dockerHost || '', net: host.net || slot.net || '', slot: slot.slot, size: host.size || slot.size || '', mem_budget: host.memBudget || 0 });
  _deps.log(`autoscale: made workspace host ${h.id} (${h.instance}, slot ${h.slot}) for u${uid}`);
  clearNotice();
  return settle(uid, h);
}

// May the host h be started for a member who lives on it? Up already = yes, host 1 = yes. A stopped further host = only while its hours
// fit under the ceiling (no ceiling set or no price known: it cannot be judged, and a host that exists is started for its own members).
export function mayStart(h) {
  if (!enabled() || Number(h?.id ?? hosts.FIRST) === hosts.FIRST || !power.at(h).managed() || isUp(h)) return;
  const ok = mayAdd({ size: h.size });
  if (ok.ok || ok.reason !== 'spend') return;
  throw refuse('spend');
}

/* ---- the sweeper's part ---- */
const emptyDays = () => num(env().MAM_SANDBOX_HOST_EMPTY_DAYS, 7);
export const removeOn = () => env().MAM_SANDBOX_HOST_REMOVE === '1';
// A host the pool made (it has a slot), that no member has lived on for the empty time: [{id, instance, emptyDays}]
export function candidates(now = nowS()) {
  return hosts.list().filter((h) => h.id !== hosts.FIRST && h.slot && h.empty_since > 0 && now - h.empty_since >= emptyDays() * 86400)
    .map((h) => ({ id: h.id, instance: h.instance, emptyDays: Math.floor((now - h.empty_since) / 86400) }));
}
let reported = '';
export async function tick() {
  if (!enabled()) return null;
  hosts.noteEmpty(nowS());
  const cand = candidates();
  const key = cand.map((c) => c.id).join(',');
  if (key !== reported) { reported = key; if (cand.length) _deps.log(`autoscale: workspace host(s) ${key} have had no member for ${emptyDays()} days: candidates for removal${removeOn() ? '' : ' (MAM_SANDBOX_HOST_REMOVE=1 removes them)'}`); }
  const removed = [];
  if (removeOn() && hooks.has('hostRemove')) {
    const D = await _deps.docker();
    const counts = hosts.memberCounts();
    for (const c of cand) {
      const h = hosts.byId(c.id);
      if (!h || counts[h.id]) continue; // somebody was placed there since
      try {
        if (isUp(h) && (await D.runningOn(h)).length) continue;
        await hooks.first('hostRemove', { id: h.id, instance: h.instance, slot: h.slot }, env());
        hosts.setRemoved(h.id); power.forget(h); pending.delete(h.id); removed.push(h.id);
        _deps.log(`autoscale: removed workspace host ${h.id} (${h.instance}): no member for ${c.emptyDays} days`);
      } catch (e) { _deps.log(`autoscale: removing workspace host ${h.id} FAILED: ${e.message}`); }
    }
  }
  const n = notice();
  if (n && n.month !== hosts.monthOf(nowS())) clearNotice(); // a new month: the spend starts again
  return { candidates: cand, removed };
}
export const _reset = () => { line = Promise.resolve(); reported = ''; pending.clear(); };

// Everything about the pool for the admin page, the CLI and a watch job. running / usedMb are null for a host that is not up or does not answer.
export async function status() {
  const D = await _deps.docker();
  const counts = hosts.memberCounts(), now = nowS(), cand = new Set(candidates(now).map((c) => c.id));
  const list = [];
  for (const h of hosts.list()) {
    const st = power.at(h).status(), up = !st.managed || st.state === 'up';
    let running = null, usedMb = null;
    if (up) { try { const l = await D.runningOn(h); running = l.length; usedMb = Math.round(D.counted(l) / 1048576); } catch { /* does not answer */ } }
    list.push({ id: h.id, instance: h.id === hosts.FIRST ? (power.instanceOf() || 'local') : h.instance, slot: h.slot, size: h.size, net: h.net,
      power: !st.managed ? 'always' : st.state, members: counts[h.id] || 0, running, usedMb, budgetMb: Math.round(D.budgetOf(h) / 1048576),
      upMin: Math.round(hosts.upSeconds(h, now) / 60), candidate: cand.has(h.id) });
  }
  const s = spend(now);
  const moves = (await import('./move.js')).status(now); // the rebalance rule's settings, the kept homes, the last moves (lazy: move.js imports this file)
  return { limits: limits(), hosts: list, spend: { month: s.month, known: s.known, spent: s.spent, projected: s.projected }, notice: notice(), remove: removeOn(), moves };
}
