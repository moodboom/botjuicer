// netuse.js: the monthly UPLOAD allowance per member (tier field `netMonth`; AWS bills traffic sent out). The sweep reads the transmitted-bytes
// counter of each running sandbox's eth0 (lib/exec.js activityProbe, the same exec round trip as the tmux probe) and adds the delta here.
// State is user kv `_mam_net` = { month: 'YYYY-MM' (UTC), bytes, cid, last }: cid = the container's identity (its start time), last = the
// counter seen at the previous pass. Past the allowance the sweep stops the sandbox and a start is refused (runtime admit() -> mam_net_used).
import { getUserKv, setUserKv } from './db.js';
import { limitsOf } from './tiers.js';

export const KV_NET = '_mam_net';
export const monthOf = (nowS) => new Date(nowS * 1000).toISOString().slice(0, 7);

// PURE. The new state after one counter reading. A different cid (or no state yet) = a new container: its counter counts from 0, so the
// whole counter is new traffic. The same cid with counter < last = the counter restarted (a reset we did not see): count it whole too.
// A new month drops the old bytes (the delta since the last pass counts in the new month).
export function account(state, { now, counter, cid }) {
  const month = monthOf(now);
  const c = Number.isFinite(Number(counter)) && Number(counter) >= 0 ? Math.floor(Number(counter)) : 0;
  const prev = state && typeof state === 'object' ? state : {};
  const same = prev.cid !== undefined && prev.cid !== null && String(prev.cid) === String(cid);
  const last = Number(prev.last) || 0;
  const delta = same && c >= last ? c - last : c;
  const base = prev.month === month ? Number(prev.bytes) || 0 : 0;
  return { month, bytes: base + delta, cid: String(cid), last: c };
}

// Bytes sent this month (a stored month other than the current one = 0).
export const usedBytes = (state, now) => (state && state.month === monthOf(now) ? Number(state.bytes) || 0 : 0);
export const usedBy = (uid, now = Math.floor(Date.now() / 1000)) => usedBytes(getUserKv(uid, KV_NET, null), now);
export const allowanceOf = (uid) => limitsOf(uid).netMonth || 0;
// Is this member past their allowance this month? (0 = no limit: never.)
export function overAllowance(uid, now = Math.floor(Date.now() / 1000)) {
  const a = allowanceOf(uid);
  return a > 0 && usedBy(uid, now) > a;
}

// Add one reading to the member's stored state; returns the new state.
export function record(uid, { counter, cid, now = Math.floor(Date.now() / 1000) }) {
  const s = account(getUserKv(uid, KV_NET, null), { now, counter, cid });
  setUserKv(uid, KV_NET, s);
  return s;
}
export function reset(uid, now = Math.floor(Date.now() / 1000)) {
  const prev = getUserKv(uid, KV_NET, null) || {};
  setUserKv(uid, KV_NET, { month: monthOf(now), bytes: 0, cid: prev.cid ?? null, last: Number(prev.last) || 0 });
}

export function human(n) {
  n = Number(n) || 0;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(2) : n} ${u[i]}`;
}
