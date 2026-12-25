// tiers.js: subscription tiers (docs/design/portable-runtime.md P3) - what one member's sandbox may use, INDEPENDENT of the member's
// role (admin / member): low, med, high, unlimited (the operator's own: no limits, never hibernates). The numbers are PLACEHOLDERS until
// P-perf measures Claude Code per session (memory, not vCPU, is the binding resource). MAM_TIERS (JSON {name: {field: value}})
// overrides or adds tiers; a member's tier is user_kv `_mam_tier`, else MAM_TIER_DEFAULT (unset = unlimited: a self-hosted install has no plans to sell; a site with plans sets it). `idle` = minutes without activity
// before the sweeper hibernates the sandbox (0 = never; MAM_SANDBOX_IDLE_MIN, when set, overrides every tier - sweep.js).
// `attach` = the largest file the member may attach to a session (routes/claw.js upload, sent in chunks); `media` = the largest audio /
// video file they may have transcribed (lib/media.js, which also has a transport ceiling). Both are sizes like "25m"; 0 = no limit.
// `maxTodos` / `maxProjects` = how many OPEN todos / registered projects the member may hold (count caps that encourage upgrading,
// 2026-11-17; enforced on create by lib/caps.js; 0 = no limit). Change them per deploy with MAM_TIERS, e.g.
// MAM_TIERS='{"low":{"maxTodos":100,"maxProjects":5}}' (only the named fields change; AWS: SSM /mam/MAM_TIERS).
// `machines` = how many computers the member may connect (lib/connect.js, Connect a computer; 0 = no limit).
// `seats` = how many seats (parallel top-level sessions, each in its own clone) ONE project may have (docs/design/second-seat.md; 2026-11-27:
// one on every plan except high = 2 and unlimited = no limit; 0 = no limit). The product builds two today, so "no limit" means 2 for now.
// `jobs` / `jobMinInterval` / `jobTimeout` = scheduled jobs (lib/schedule.js, docs/design/schedule.md): how many, the shortest gap in minutes between two fires, the longest
// run in minutes (0 = no limit). `mailPerDay` / `mailRecipients` / `mailAttach` = the mail gateway's caps (lib/mailpolicy.js; 0 = no limit, mailAttach is a size like "10m").
// `netMonth` = the member's monthly UPLOAD allowance, a size like "50g" (lib/netuse.js: the sweep adds up each sandbox's transmitted bytes; past it the sandbox is stopped and
// a start is refused with mam_net_used until the 1st; AWS bills egress; 0 = no limit).
// The pre-2026-11-08 names small/medium/large are accepted everywhere (stored kv, MAM_TIERS keys, cli) as aliases of low/med/high.
import { getUserKv, setUserKv, delUserKv } from './db.js';
import { permsOf } from './perms.js';

export const KV_TIER = '_mam_tier';

// "512m" / "2g" / plain bytes -> bytes (0 = unset).
export function bytes(v) {
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec(String(v || '').trim());
  if (!m) return 0;
  return Math.round(Number(m[1]) * { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase()]);
}
const BUILTIN = {
  low: { memory: '1g', cpus: 1, pids: 512, storage: '2g', maxSessions: 2, idle: 30, attach: '6m', media: '25m', maxTodos: 50, maxProjects: 3, machines: 5, seats: 1, jobs: 2, jobMinInterval: 60, jobTimeout: 10, mailRecipients: 5, mailAttach: '10m', netMonth: '150g' },
  med: { memory: '2g', cpus: 2, pids: 1024, storage: '5g', maxSessions: 4, idle: 120, attach: '25m', media: '50m', maxTodos: 500, maxProjects: 10, machines: 5, seats: 1, jobs: 10, jobMinInterval: 15, jobTimeout: 30, mailPerDay: 50, mailRecipients: 5, mailAttach: '10m', netMonth: '300g' },
  high: { memory: '4g', cpus: 2, pids: 2048, storage: '10g', maxSessions: 8, idle: 480, attach: '100m', media: '100m', maxTodos: 5000, maxProjects: 50, machines: 5, seats: 2, jobs: 50, jobMinInterval: 5, jobTimeout: 60, mailPerDay: 500, mailRecipients: 20, mailAttach: '25m', netMonth: '600g' },
  unlimited: { memory: 0, cpus: 0, pids: 0, storage: 0, maxSessions: 0, idle: 0, attach: 0, media: 0, maxTodos: 0, maxProjects: 0, machines: 0, seats: 0, jobs: 0, jobMinInterval: 0, jobTimeout: 0, mailPerDay: 0, mailRecipients: 0, mailAttach: 0, netMonth: 0 }, // 0 = no limit (runtime omits the field; pids → runtime/docker.js PIDS_CEILING) / never hibernate
};
const ALIAS = { small: 'low', medium: 'med', large: 'high' };
export const tierName = (n) => ALIAS[n] || n;

// Every tier, built-ins merged with MAM_TIERS (bad JSON = built-ins only, logged once).
let warned = false;
export function tiers() {
  let extra = {};
  if (process.env.MAM_TIERS) {
    try { extra = JSON.parse(process.env.MAM_TIERS) || {}; } catch {
      if (!warned) { warned = true; console.error('MAM_TIERS is not valid JSON; using the built-in tiers'); }
    }
  }
  const out = {};
  for (const [k, t] of Object.entries({ ...BUILTIN, ...extra })) {
    const name = tierName(k);
    out[name] = { ...BUILTIN.low, ...(BUILTIN[name] || {}), ...out[name], ...(t || {}) };
  }
  return out;
}

// MAM_TIER_DEFAULT unset = unlimited. A name that is set but not a tier falls back to `low`, as it always did: a typo on a site that
// sells plans must not hand every member the unlimited one.
export const defaultTier = () => {
  const n = tierName(String(process.env.MAM_TIER_DEFAULT || '').trim());
  return !n ? 'unlimited' : tiers()[n] ? n : 'low';
};

// The member's tier, normalized: {name, memory (bytes), cpus, pids, storage (bytes), maxSessions, idle (min), attach (bytes), media (bytes), maxTodos, maxProjects, machines,
// jobs, jobMinInterval (min), jobTimeout (min), mailPerDay (null = unnamed), mailRecipients, mailAttach (bytes), netMonth (bytes, 0 = no limit)}. An unknown stored
// name = the default. An EXPLICIT 0 (or '0') is "no limit" and stays 0; a missing or junk field falls back to the low tier's value.
export function tierOf(uid) {
  const all = tiers();
  const stored = tierName(String(getUserKv(uid, KV_TIER, '') || ''));
  const name = all[stored] ? stored : defaultTier();
  const t = all[name];
  const zero = (v) => v === 0 || v === '0';
  const num = (v, d) => (zero(v) ? 0 : Number(v) > 0 ? Number(v) : d);
  return {
    name, memory: zero(t.memory) ? 0 : bytes(t.memory) || bytes('1g'), cpus: num(t.cpus, 1), pids: Math.floor(num(t.pids, 512)),
    storage: bytes(t.storage), maxSessions: Math.floor(num(t.maxSessions, 1)), idle: Math.floor(num(t.idle, 30)),
    attach: zero(t.attach) ? 0 : bytes(t.attach) || bytes('6m'), media: zero(t.media) ? 0 : bytes(t.media) || bytes('25m'),
    maxTodos: Math.floor(num(t.maxTodos, BUILTIN.low.maxTodos)), maxProjects: Math.floor(num(t.maxProjects, BUILTIN.low.maxProjects)), machines: Math.floor(num(t.machines, BUILTIN.low.machines)), seats: Math.floor(num(t.seats, BUILTIN.low.seats)),
    jobs: Math.floor(num(t.jobs, BUILTIN.low.jobs)), jobMinInterval: Math.floor(num(t.jobMinInterval, BUILTIN.low.jobMinInterval)), jobTimeout: Math.floor(num(t.jobTimeout, BUILTIN.low.jobTimeout)),
    // mail caps (lib/mailpolicy.js capsFor): mailPerDay null = the tier names none (low: the registry's mail limits apply once tool_mail is granted)
    mailPerDay: zero(t.mailPerDay) ? 0 : Number(t.mailPerDay) > 0 ? Math.floor(Number(t.mailPerDay)) : null,
    mailRecipients: Math.floor(num(t.mailRecipients, BUILTIN.low.mailRecipients)), mailAttach: zero(t.mailAttach) ? 0 : bytes(t.mailAttach) || bytes(BUILTIN.low.mailAttach),
    netMonth: zero(t.netMonth) ? 0 : bytes(t.netMonth) || bytes(BUILTIN.low.netMonth),
  };
}

// Set (or with '' clear back to the default) a member's tier. Throws on an unknown name.
export function setTier(uid, name) {
  if (!name) { delUserKv(uid, KV_TIER); return tierOf(uid); }
  name = tierName(name);
  if (!tiers()[name]) throw new Error(`unknown tier ${name} (known: ${Object.keys(tiers()).join(', ')})`);
  setUserKv(uid, KV_TIER, name);
  return tierOf(uid);
}

// The member's EFFECTIVE limits = their tier with the unlimited_* permissions applied: a lifted limit is 0 (= no limit; runtime/docker.js
// then omits the field), `unlimited` lists which. Use this, not tierOf, wherever a limit is enforced or shown.
export function limitsOf(uid) {
  const t = tierOf(uid);
  const p = permsOf(uid);
  const out = { ...t, unlimited: [] };
  for (const [perm, field] of [['unlimited_cpu', 'cpus'], ['unlimited_memory', 'memory'], ['unlimited_disk', 'storage'], ['unlimited_sessions', 'maxSessions']]) {
    if (p.includes(perm)) { out[field] = 0; out.unlimited.push(field); }
  }
  return out;
}
