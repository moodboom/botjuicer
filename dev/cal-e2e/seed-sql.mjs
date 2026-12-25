// Runs SQL against the throwaway DB behind the server's back (the throwaway server has no workspace: a folder, a session fact or 300 tasks
// cannot be made through it). env: ROOT, MAM_DB, SQL (statements separated by ";\n"; :uid is the e2e member). Prints the last insert id.
const db = await import(process.env.ROOT + '/server/lib/db.js');
db.openDb(process.env.MAM_DB);
const u = db.get("SELECT id FROM users WHERE email = 'cal@example.com'");
let last = 0;
db.tx(() => { for (const q of String(process.env.SQL).split(';\n').map((x) => x.trim()).filter(Boolean)) { const r = db.run(q, q.includes(':uid') ? { uid: u.id } : {}); last = Number(r.id || r.lastInsertRowid || last); } });
console.log(last);
