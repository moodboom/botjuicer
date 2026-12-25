// toolevents.js: the metered-use log of the managed tools (table tool_events, migration 005): the mail gateway counts per_day from it
// and it is the audit trail behind `node server/cli.js tools usage <email>`. One row per ACCEPTED use; meta holds counts only.
import { all, get, run } from './db.js';

export const dayStart = (now = Date.now()) => Math.floor(now / 86400000) * 86400; // 00:00 UTC of the day containing `now` (ms), in epoch s

export function recordEvent(uid, tool, meta = {}, at = Math.floor(Date.now() / 1000)) {
  return run('INSERT INTO tool_events (uid, tool, at, meta) VALUES (:uid, :tool, :at, :meta)', { uid: Number(uid), tool, at, meta: JSON.stringify(meta) }).id;
}
export const dropEvent = (id) => { run('DELETE FROM tool_events WHERE id = :id', { id }); };
// Feedback rows (meta.feedback, written by the mail-ses module) are audit entries, never uses: every counter below skips them.
const USE = "json_extract(meta, '$.feedback') IS NULL";
// Events of `tool` since `since` (epoch s) for one member, or for everyone when uid is null.
export const countSince = (tool, since, uid = null) =>
  get(`SELECT COUNT(*) AS n FROM tool_events WHERE tool = :tool AND at >= :since AND (:uid IS NULL OR uid = :uid) AND ${USE}`, { tool, since, uid: uid === null ? null : Number(uid) }).n;
// [{tool, today, d7, total}] for one member (today = since 00:00 UTC, d7 = the last 7 x 24 h).
export function usageOf(uid, now = Date.now()) {
  return all(`SELECT tool, SUM(at >= :today) AS today, SUM(at >= :d7) AS d7, COUNT(*) AS total FROM tool_events WHERE uid = :uid AND ${USE} GROUP BY tool ORDER BY tool`,
    { uid: Number(uid), today: dayStart(now), d7: Math.floor(now / 1000) - 7 * 86400 });
}
