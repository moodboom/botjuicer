// Marks steps as added by a session (and gives them a day), as the workspace command does, in the throwaway DB.
// env: ROOT, MAM_DB, MARKS = JSON [[stepId, 'YYYY-MM-DD' | ''], ...]
const root = process.env.ROOT;
const db = await import(root + '/server/lib/db.js');
db.openDb(process.env.MAM_DB);
const posts = await import(root + '/server/lib/posts.js');
for (const [id, day] of JSON.parse(process.env.MARKS)) { posts.setMeta(id, '_step_by', 'session'); if (day) posts.setMeta(id, '_step_added', day); }
console.log('ok');
