// internal.js: loopback-only routes the chat MCP server (server/chat/mcp.js) calls with its per-spawn token. NOT part
// of bp/v1 and never reachable by a member: refused unless the TCP peer is loopback AND the token maps to a live spawn.
// The member and the todo come from the token, never from the body.
import { ApiError, asWriter } from '../lib/posts.js';
import { tokenInfo } from '../chat/warm.js';
import * as tools from '../chat/tools.js';
import { memberMode } from '../lib/chatd.js';
import { readyError } from '../lib/ready.js';
import { MEDIA_BODY_LIMIT, formatTranscript, runTranscribe } from '../lib/media.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const forbidden = () => new ApiError(403, 'bp_forbidden', 'forbidden');

export const TOOLS = {
  note_append: (uid, todo, b) => tools.noteAppend(uid, todo, b.text),
  set_title: (uid, todo, b, info) => tools.setTitle(uid, todo, b.title, b.confirm === true, info?.chatId),
  set_parent: (uid, todo, b) => tools.setParent(uid, todo, b.parent),
  links: (uid, todo) => tools.links(uid, todo),
  find: (uid, todo, b) => tools.find(uid, b.query),
  // member-scoped: the uid is the token's, the body only names the project and the step text (a child task of the project's task).
  // project_task_* are the old names of project_step_* (until 2026-12-15) and the old body field `task`: both still answer, an older sandbox's MCP server sends them.
  project_list: (uid) => tools.projectList(uid),
  project_step_add: (uid, todo, b) => tools.projectStepAdd(uid, b.fullPath, b.step ?? b.task),
  project_step_done: (uid, todo, b) => tools.projectStepDone(uid, b.fullPath, b.step ?? b.task, b.explanation),
  project_task_add: (uid, todo, b) => tools.projectStepAdd(uid, b.fullPath, b.step ?? b.task),
  project_task_done: (uid, todo, b) => tools.projectStepDone(uid, b.fullPath, b.step ?? b.task, b.explanation),
  // scheduled prompts of THIS todo (b.name / b.cron / b.prompt / b.tz); `info.chatId` tells schedule_add whether the turn is a scheduled one
  schedule_list: (uid, todo) => tools.scheduleList(uid, todo),
  schedule_add: (uid, todo, b, info) => tools.scheduleAdd(uid, todo, info.chatId, b),
  schedule_remove: (uid, todo, b) => tools.scheduleRemove(uid, todo, b),
  // the calendar: member-scoped (calendar_list, task_add, event_add) and THIS todo's own (todo_set_task, todo_set_event, todo_clear_when); lib/calendar.js is the one code path
  calendar_list: (uid, todo, b) => tools.calendarList(uid, b),
  task_add: (uid, todo, b) => tools.taskAdd(uid, b),
  event_add: (uid, todo, b) => tools.eventAdd(uid, b),
  todo_set_task: (uid, todo, b) => tools.todoSetTask(uid, todo, b),
  todo_set_event: (uid, todo, b) => tools.todoSetEvent(uid, todo, b),
  todo_clear_when: (uid, todo) => tools.todoClearWhen(uid, todo),
  amazon_cart_link: (uid, todo, b) => tools.amazonCartLink(uid, b),
  media_transcribe: async (uid, todo, b) => formatTranscript(await runTranscribe(uid, b)), // body { name, data (base64), language?, translate? }: the MCP server read the file
};

// The shared handler: token -> {uid, todoId}, then the TOOLS entry.
async function runTool(req) {
  const info = tokenInfo(req.headers['x-mam-chat-token']);
  const fn = Object.hasOwn(TOOLS, req.params.tool) ? TOOLS[req.params.tool] : null;
  if (!info) throw forbidden();
  const notSetUp = readyError(info.uid); // the set-up gate (lib/ready.js)
  if (notSetUp) throw notSetUp;
  if (!fn) throw new ApiError(404, 'bp_no_tool', 'No such tool.');
  return { ok: true, text: await asWriter('session', () => fn(info.uid, info.todoId, req.body && typeof req.body === 'object' ? req.body : {}, info)) }; // a saved version names the session as its maker
}

// Every tool shares one route, so its bodyLimit is the media one (~133 MiB = lib/media.js MEDIA_CEILING; the member's own tier cap is enforced by runTranscribe, Fastify's default is 1 MiB). Anything over the old default is
// refused up front unless the per-spawn token is a live one, so the larger limit does not widen what a stranger can make us buffer (a body with
// no Content-Length, i.e. chunked, counts as large).
const BIG = { bodyLimit: MEDIA_BODY_LIMIT };
const bigNeedsToken = (req, reply, done) => done(!(Number(req.headers['content-length']) <= 1048576) && !tokenInfo(req.headers['x-mam-chat-token']) ? forbidden() : undefined);

const jsonBody = (app) => app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  try { done(null, body ? JSON.parse(body) : {}); } catch { const e = new Error('Invalid JSON body.'); e.statusCode = 400; done(e); }
});

// POST /api/bp/v1/chat-tools/<tool> (member-login chat): the sandbox is not on loopback, so this is public - no cookie
// session, no CSRF; the per-spawn X-MAM-Chat-Token is the only auth. 404 unless MAM_CHAT_AUTH=member.
export async function chatToolsRoutes(app) {
  jsonBody(app);
  app.post('/:tool', { ...BIG, onRequest: bigNeedsToken }, (req) => {
    if (!memberMode()) throw new ApiError(404, 'rest_no_route', 'No route was found matching the URL and request method.');
    return runTool(req);
  });
}

export async function internalRoutes(app) {
  app.addHook('onRequest', (req, reply, done) => {
    // The raw socket peer, not req.ip: a proxied request (X-Forwarded-For set) is never the local MCP server.
    const peer = req.raw.socket.remoteAddress;
    done(LOOPBACK.has(peer) && !req.headers['x-forwarded-for'] ? undefined : forbidden());
  });
  jsonBody(app);
  app.post('/:tool', BIG, runTool); // (loopback + token already gate the request)
}
