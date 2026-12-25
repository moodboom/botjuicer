// Seeds the throwaway DB the e2e server uses: a registry project, two jobs, one failed run yesterday. Prints JSON.
import { createRequire } from 'node:module';
const root = process.env.ROOT;
const db = await import(root + '/server/lib/db.js');
const cfg = await import(root + '/server/lib/config.js');
db.openDb(process.env.MAM_DB);
const { upsertEntry } = await import(root + '/server/lib/registry.js');
const Sched = await import(root + '/server/lib/schedule.js');
const u = db.get("SELECT id FROM users WHERE email = 'cal@example.com'");
const { setTier } = await import(root + '/server/lib/tiers.js'); setTier(u.id, 'high');
upsertEntry(u.id, 'work/app', { display_name: 'Work App' });
const proj = db.get("SELECT todo AS id FROM task_dir WHERE uid = :u AND full_path = 'work/app'", { u: u.id });
const j1 = Sched.addJob(u.id, { project: 'work/app', name: 'report', cron: '0 7 * * 1-5', command: 'echo report' });
const j2 = Sched.addJob(u.id, { project: 'work/app', name: 'tick', cron: '0 * * * *', command: 'echo tick' });
const j3 = Sched.addJob(u.id, { project: 'work/app', name: 'frequent', cron: '*/10 * * * *', command: 'echo f' });
const y = Math.floor(Date.now() / 1000) - 86400;
db.run("INSERT INTO job_runs (job_id, uid, at, status, ms, note) VALUES (:j, :u, :at, 'fail', 10, 'boom')", { j: j1.id, u: u.id, at: y });
console.log(JSON.stringify({ uid: u.id, proj: proj.id, j1: j1.id, j2: j2.id, j3: j3.id }));
