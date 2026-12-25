// chat-probe.js: headless end-to-end probe of the chat through the REAL bridge and claude CLI, with no spend. Run:
//   ANTHROPIC_API_KEY=sk-ant-api03-fake node dev/chat-probe.js
// Starts the app on a temp DB/port, logs in a temp member, opens the chat WebSocket, sends one message and prints every
// frame plus the CLI's init event (tools, mcp_servers). With a fake key the expected end is an `error` frame about the
// API key; with a REAL key it is a normal answer (that costs money - the acceptance test of the first live turn).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'mam-probe-'));
process.env.MAM_SECRETS = process.env.MAM_SECRETS || '/dev/null';
process.env.MAM_DB = join(tmp, 'data', 'mam.sqlite');
process.env.MAM_CHAT_ROOT = join(tmp, 'chat');
process.env.MAM_BASE_URL = 'http://localhost:3000';
process.env.MAM_LOG_LEVEL = 'silent';
process.env.MAM_CHAT_TURN_S = process.env.MAM_CHAT_TURN_S || '90';
if (!process.env.ANTHROPIC_API_KEY) { console.error('set ANTHROPIC_API_KEY (a fake sk-ant-api03-fake is fine)'); process.exit(2); }

const { config } = await import('../server/lib/config.js');
const db = await import('../server/lib/db.js');
const { buildApp } = await import('../server/index.js');
const { createSession, COOKIE } = await import('../server/lib/session.js');
const { createPost } = await import('../server/lib/posts.js');
const { events, stopAll } = await import('../server/chat/warm.js');

db.openDb(config.dbFile);
const uid = db.run("INSERT INTO users (login, email, pass_hash, display_name, verified_at, created_at) VALUES ('probe', 'probe@example.test', 'x', 'Probe', 1, 1)").id;
const sess = createSession({ setCookie() {} }, uid);
const todo = createPost(uid, 'todo', { title: 'Probe todo', content: '<p>a note</p>', status: 'publish' });
const app = await buildApp();
await app.listen({ port: 0, host: '127.0.0.1' });
const port = app.server.address().port;

events.on('system', ({ event }) => {
  console.log('init:', JSON.stringify({ subtype: event.subtype, model: event.model, tools: event.tools, mcp_servers: event.mcp_servers }));
});

const ws = new WebSocket(`ws://127.0.0.1:${port}/blog/chat-ws`, { headers: { Origin: new URL(config.baseUrl).origin, Cookie: `${COOKIE}=${sess.id}` } });
const finish = async (code) => { try { ws.close(); } catch { /* closed */ } stopAll(); await app.close(); db.closeDb(); rmSync(tmp, { recursive: true, force: true }); process.exit(code); };
const guard = setTimeout(() => { console.log('probe: timed out'); finish(1); }, (Number(process.env.MAM_CHAT_TURN_S) + 30) * 1000);
ws.onopen = () => ws.send(JSON.stringify({ type: 'send', todo_id: todo.id, chat_id: 0, message: 'Say hello in five words.', model: 'haiku', resume: false }));
ws.onmessage = (ev) => {
  const f = JSON.parse(ev.data);
  console.log('frame:', JSON.stringify(f).slice(0, 300));
  if (f.type === 'done' || f.type === 'error') { clearTimeout(guard); finish(f.type === 'error' && /invalid api key/i.test(f.error) ? 0 : f.type === 'done' ? 0 : 1); }
};
ws.onerror = () => { console.log('probe: websocket error'); finish(1); };
