// Gives a todo a chat post in the throwaway DB, as the server's first turn does (server/chat/store.js resolveOrCreate) - the throwaway server has no
// Claude login, so no real turn can run. env: ROOT, MAM_DB, TODO. A transcript turn is added when ASKED is set. Prints the chat id.
const root = process.env.ROOT;
const db = await import(root + '/server/lib/db.js');
db.openDb(process.env.MAM_DB);
const store = await import(root + '/server/chat/store.js');
const u = db.get("SELECT id FROM users WHERE email = 'cal@example.com'");
const id = store.resolveOrCreate(u.id, Number(process.env.TODO), 0);
if (process.env.ASKED) store.setTranscript(id, [{ role: 'user', content: process.env.ASKED, ts: 1 }, { role: 'assistant', content: 'An answer.', ts: 2 }]);
console.log(id);
