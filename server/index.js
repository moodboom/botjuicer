// index.js: the Fastify bootstrap. Replaces WordPress itself plus journal-app.php (constants, includes, rewrites).
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyFormbody from '@fastify/formbody';
import { fileURLToPath } from 'node:url';
import { config, brandSlug, proxyTrust } from './lib/config.js';
import { openDb, closeDb } from './lib/db.js';
import { fixStepPrefixes } from './lib/convert.js';
import { treeFromPathsAll } from './lib/treePaths.js';
import { backfillDirPins } from './lib/dirPins.js';
import { humanizeNames, humanizeParentNames } from './lib/humanNames.js';
import { backfillHadSession } from './lib/allTasks.js';
import { reconcileAll } from './lib/folderMove.js';
import { startScheduler as startClaudeStore } from './lib/claudeStore.js';
import { publish as publishProduct } from './lib/productStore.js';
import { start as startStoreMirror } from './lib/storeMirror.js';
import { iconRoutes } from './lib/icons.js';
import { purgeSessions, installSession } from './lib/session.js';
import { loginPage } from './pages/login.js';
import { oauthPages } from './pages/oauth.js';
import { legalPages } from './pages/legal.js';
import { sweepRemovals } from './lib/removeAccount.js';
import { bootRoutes } from './routes/boot.js';
import { spaModuleRoutes } from './routes/spaModules.js';
import { apiRoutes } from './routes/api.js';
import { githubCallbackPage } from './routes/github.js';
import { ApiError } from './lib/posts.js';
import { clawAuthz } from './lib/clawAuthz.js';
import { startSweeper } from './lib/sweep.js';
import { syncFirst as syncFirstHost } from './lib/runtime/hosts.js';
import { holdChanges } from './lib/runtime/engine.js';
import { extStatic, mountOpenRoutes } from './lib/modules.js';
import fastifyWebsocket from '@fastify/websocket';
import { chatWs } from './chat/ws.js';
import { relayRoutes } from './lib/relay.js';
import { internalRoutes, chatToolsRoutes } from './routes/internal.js';
import { mediaRoutes } from './routes/media.js';
import { scheduleSandboxRoutes } from './routes/schedule.js';
import { calendarSandboxRoutes } from './routes/calendar.js';
import { startScheduler } from './lib/schedule.js';
import { installerRoutes } from './routes/connect.js';
import { installSecurityHeaders } from './lib/csp.js';

// Build the app (no listen), so tests can inject requests.
export async function buildApp() {
  const app = Fastify({ logger: { level: process.env.MAM_LOG_LEVEL || 'warn' }, trustProxy: proxyTrust(config.trustProxy), routerOptions: { ignoreTrailingSlash: true } });
  await app.register(fastifyCookie);
  await app.register(fastifyFormbody);
  installSession(app);
  await app.register(loginPage);
  await app.register(oauthPages); // /login/oauth/<provider>/start + callback (Google, Apple; only the configured ones)
  await app.register(legalPages); // /terms/ and /privacy/, public
  await app.register(bootRoutes);
  await app.register(spaModuleRoutes); // GET /app/m/<version>/…: the SPA's code as module files, signed-in members only
  await app.register(githubCallbackPage);
  await app.register(extStatic); // GET /ext/<file>: operator-only extension assets (404 unless MAM_EXT_DIR); /ext/<module>/<file>: a module's announced assets
  const open = []; // routes the optional modules want OUTSIDE the api gate (ctx.routes.open): collected while apiRoutes registers them
  await app.register(apiRoutes, { prefix: '/api/bp/v1', open });
  await app.register(chatToolsRoutes, { prefix: '/api/bp/v1/chat-tools' }); // public, token-auth (member-login chat)
  await app.register(mediaRoutes, { prefix: '/api/bp/v1/media' }); // public, bearer-auth per member (mam-transcribe in the sandbox)
  await mountOpenRoutes(app, open); // the modules' public routes, at the root scope (amazon: /api/bp/v1/amazon, bearer-auth per member, mam-amazon in the sandbox)
  await app.register(calendarSandboxRoutes, { prefix: '/api/bp/v1/calendar' }); // public, bearer-auth per member (mam-calendar in the sandbox; the page's own routes are in apiRoutes)
  await app.register(scheduleSandboxRoutes, { prefix: '/api/bp/v1/schedule' }); // public, bearer-auth per member (mam-schedule in the sandbox); the SPA's session routes are in apiRoutes
  // The websocket routes live in ONE encapsulated child: @fastify/websocket wraps every route handler registered in its scope so an
  // upgrade-headed request gets a 101 and is then closed when the route has no websocket handler. Registered at the root that wrapper
  // caught `/_claw_authz` too: Caddy's forward_auth subrequest for `/claw/ws` carries the browser's Upgrade headers, got a 101 instead
  // of the 200 + X-Claw-Upstream, and no terminal could connect (ttyd's client looped on "Reconnecting"). Keep the plugin in here.
  await app.register(async (ws) => {
    await ws.register(fastifyWebsocket, { options: { maxPayload: 1 << 20 } }); // once, for the websocket routes in this scope only
    await ws.register(chatWs); // /blog/chat-ws + /chat-ws: the chat daemon, in-process
    await ws.register(relayRoutes, { prefix: '/api/bp/v1/connect' }); // public, bearer-auth: the Connect-a-computer relay (404 unless MAM_CONNECT=1)
  });
  await app.register(installerRoutes); // GET /c/<code>.ps1: the public one-time installer link (Connect a computer)
  await app.register(internalRoutes, { prefix: '/internal/chat' }); // loopback + per-spawn token (the chat MCP server)
  installSecurityHeaders(app); // root hooks only: security headers on every response, the CSP + nonce on HTML (lib/csp.js)
  app.get('/healthz', async () => ({ ok: true }));
  await app.register(iconRoutes); // /favicon.ico, /favicon-32x32.png, /apple-touch-icon.png ...: the mascot (public)
  app.get('/_claw_authz', clawAuthz); // the nginx auth_request gate (cookie session; also GET /app/?bp_claw_authz=1)
  // An upgrade-headed request that a plain route answered (the gate above under Caddy, or any stray `Upgrade:`) came in through the
  // server's 'upgrade' event: Node has detached its parser from that socket, so nothing closes it once the client goes away
  // (allowHalfOpen) and it would sit in the connection count for ever. End it ourselves after the response.
  app.addHook('onResponse', (req, reply, done) => {
    if (req.raw.headers.upgrade !== undefined && !reply.hijacked) reply.raw.socket?.destroySoon();
    done();
  });

  // Unknown API paths: the WP 404 JSON; any other page: back to the journal (login gate does the rest).
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) {
      return reply.code(404).send({ code: 'rest_no_route', message: 'No route was found matching the URL and request method.', data: { status: 404 } });
    }
    return ['GET', 'HEAD'].includes(req.method) ? reply.redirect('/app/', 302) : reply.code(404).send({ code: 'not_found', message: 'Not found.' });
  });
  // Never leak a stack: an unexpected failure is a JSON 500, a client error keeps its 4xx.
  app.setErrorHandler((e, req, reply) => {
    const status = e.statusCode && (e.statusCode < 500 || e instanceof ApiError) ? e.statusCode : 500; // ApiError 502/503 = GitHub, as PHP
    if (status === 500) req.log.error(e);
    reply.code(status).send({ code: e.code || 'internal_error', message: status === 500 ? 'Internal error.' : e.message, data: { status } });
  });
  return app;
}

const STOP_GRACE_MS = 1000;

// Start listening, run housekeeping, shut down cleanly on SIGINT/SIGTERM.
async function main() {
  if (config.insecureBase) { // before anything is opened: nothing half-started is left behind
    console.error(`MAM_BASE_URL is ${config.baseUrl}: plain http is only served on localhost. Over http a browser withholds the clipboard, the microphone and pasted images, and passwords cross the network in clear text. Set MAM_BASE_URL to the https address members open (or MAM_ALLOW_HTTP=1 to run anyway).`);
    process.exit(1);
  }
  openDb(config.dbFile);
  const pins = backfillDirPins(); // FIRST: the directory of every plain parent pinned at what its children's folders show, before anything derives it from a title (lib/dirPins.js)
  fixStepPrefixes(); // steps imported with the "NEW STEP date:" marker in the title (lib/convert.js)
  backfillHadSession(); // rule D: every task that held a folder before is a project (once per database; lib/allTasks.js)
  const tree = treeFromPathsAll(); // the tree rebuilt to match the folder paths (once per database; lib/treePaths.js)
  const named = humanizeNames(); // folder-style names of before -> human names that generate the same folder (once per database; lib/humanNames.js)
  const parents = humanizeParentNames(); // titles with parent folders ("taxes/2025") -> the folder's own name ("2025"); once per database, nothing moves on disk
  const app = await buildApp();
  if (pins.users) app.log.info(`unified task: directory names pinned: ${pins.pinned} plain parents, ${pins.conflicts} with disagreeing folders and ${pins.nofit} not fitting the tree left as they are`);
  for (const l of pins.list) app.log.warn(`unified task: dir pin: ${l}`);
  if (named.renamed || named.kept.length || named.skipped.length) app.log.info(`unified task: ${named.renamed} folder-style names made human, ${named.kept.length} with parent folders kept, ${named.skipped.length} skipped`);
  if (parents.renamed || parents.skipped.length) app.log.info(`unified task: ${parents.renamed} names with parent folders made the folder's own name, ${parents.skipped.length} skipped`);
  if (tree.moved || tree.left) app.log.info(`unified task: tree from paths: ${tree.created} directory tasks, ${tree.moved} tasks moved, ${tree.left} left as is`);
  reconcileAll(app.log).catch(() => {}); // folder moves an earlier run left unfinished: put back where the workspace answers (lib/folderMove.js)
  const timer = setInterval(purgeSessions, 3600 * 1000);
  timer.unref();
  const removals = setInterval(() => { sweepRemovals(app.log).catch(() => {}); }, 3600 * 1000); // accounts whose paid month has ended (lib/removeAccount.js)
  removals.unref();
  syncFirstHost(); // the hosts table's row 1 names the machine the settings name (a record; lib/runtime/hosts.js)
  const stopSweeper = startSweeper(); // idle hibernation of member sandboxes (no-op while AWS is unconfigured)
  const stopScheduler = startScheduler(); // scheduled jobs: wakes a sandbox when one is due (no-op while the runtime is unconfigured)
  publishProduct(); // hot product files for running sandboxes (productStore.js; no-op without MAM_CLAUDE_STORE)
  const stopClaude = startClaudeStore(); // managed Claude Code upgrades (no-op without MAM_CLAUDE_STORE)
  const stopMirror = startStoreMirror(); // both stores on a sandbox host apart from the app (no-op without MAM_STORE_MIRROR)
  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return;
    stopping = true;
    stopClaude();
    stopMirror();
    console.log(`${sig}: shutting down`);
    clearInterval(timer);
    stopSweeper();
    stopScheduler();
    // app.close() waits for every open connection (chat WebSockets, keep-alive), which used to run into docker's 10 s SIGKILL: a
    // third of a roll's outage. Give it a moment, then close the DB and leave; the edge already answers 503 from the first refusal.
    // The grace is only for requests IN FLIGHT (a save must finish): with none, leave at once - waiting out the full second on idle
    // keep-alive sockets was a fifth of the outage (measured 2026-11-11).
    const leave = () => { try { closeDb(); } catch { /* closing anyway */ } process.exit(0); };
    const hard = setTimeout(leave, STOP_GRACE_MS);
    const idle = setInterval(() => { if (inflight <= 0) leave(); }, 25);
    app.close().then(() => { clearTimeout(hard); clearInterval(idle); leave(); }, leave); // stops accepting right away
    app.server.closeIdleConnections?.();
  };
  // HTTP requests being answered right now (WebSocket upgrades are not 'request' events: they are dropped on a roll and reconnect)
  let inflight = 0;
  app.server.on('request', (_req, res) => { inflight++; res.once('close', () => { inflight--; }); });
  process.on('SIGINT', () => stop('SIGINT'));
  // deploy/roll.sh, just before it recreates the docker proxy under this (old) app: hold sandbox changes until the stop (engine.js)
  process.on('SIGUSR2', () => { console.log('SIGUSR2: a roll is starting, holding sandbox changes'); holdChanges(); });
  process.on('SIGTERM', () => stop('SIGTERM'));
  await app.listen({ port: config.port, host: config.host });
  console.log(`${brandSlug()} listening on ${config.host}:${config.port} (${config.baseUrl}), db ${config.dbFile}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
