// What only an admin or a workspace can set, done behind the server's back (the throwaway server has neither). env: ROOT, MAM_DB, and
// TIER = the e2e member's plan (the line printed is the plan before), or PROJECT + SEAT2 (1 / 0) = that project's second-seat flag, the one
// the server sets itself once the workspace has made (or removed) the second clone.
const root = process.env.ROOT;
const db = await import(root + '/server/lib/db.js');
db.openDb(process.env.MAM_DB);
const u = db.get("SELECT id FROM users WHERE email = 'cal@example.com'");
const T = await import(root + '/server/lib/tiers.js');
const before = T.tierOf(u.id);
if (process.env.TIER) T.setTier(u.id, process.env.TIER);
if (process.env.PROJECT) { const { upsertEntry } = await import(root + '/server/lib/registry.js'); upsertEntry(u.id, process.env.PROJECT, { seat2: process.env.SEAT2 === '1' }); }
console.log(typeof before === 'string' ? before : (before && before.name) || '');
