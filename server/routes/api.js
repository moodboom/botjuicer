// api.js: the /api/bp/v1 plugin — installs the auth/CSRF gate once, tolerant JSON parsing, and mounts every
// route module behind it. Replaces rest_api_init + bp_can_edit as the single front door.
import { gate, setupGate, coreRoutes } from './core.js';
import { postRoutes } from './posts.js';
import { versionRoutes } from './versions.js';
import { todoRoutes } from './todo.js';
import { journalRoutes } from './journal.js';
import { linkRoutes } from './links.js';
import { githubRoutes } from './github.js';
import { projectRoutes } from './projects.js';
import { clawRoutes } from './claw.js';
import { chatRoutes } from './chat.js';
import { mindRoutes } from './minds.js';
import { adminRoutes } from './admin.js';
import { connectRoutes } from './connect.js';
import { inboxRoutes } from './inbox.js';
import { firecrawlRoutes } from './firecrawl.js';
import { scheduleRoutes } from './schedule.js';
import { calendarRoutes } from './calendar.js';
import { accountRoutes } from './account.js';
import { importRoutes } from './import.js';
import { registerModules } from '../lib/modules.js';
import { installProjectProvider, warmProjects } from '../lib/projects.js';

// The wikilinks provider is sync; links/graph routes get the member's repo list cached first.
const NEEDS_PROJECTS = /^\/api\/bp\/v1\/(links\/(targets|proj)|graph)(\?|\/?$)/;
const warm = async (req) => { if (req.user && NEEDS_PROJECTS.test(req.url)) await warmProjects(req.user.id); };

export async function apiRoutes(app, opts = {}) {
  installProjectProvider();
  app.addHook('onRequest', gate);
  app.addHook('preHandler', setupGate); // before every route's own preHandler
  app.addHook('preHandler', warm);
  // WP treated an empty JSON body as "no params"; Fastify would answer 400.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (!body) return done(null, {});
    try { done(null, JSON.parse(body)); } catch { const e = new Error('Invalid JSON body.'); e.statusCode = 400; e.code = 'rest_invalid_json'; done(e); }
  });
  await app.register(coreRoutes);
  await app.register(postRoutes);
  await app.register(versionRoutes); // posts/<id>/versions: the History panel and the page's undo past what it holds (lib/versions.js)
  await app.register(todoRoutes);
  await app.register(journalRoutes);
  await app.register(linkRoutes);
  await app.register(githubRoutes);
  await app.register(projectRoutes);
  await app.register(clawRoutes);
  await app.register(chatRoutes);
  await app.register(mindRoutes);
  await app.register(adminRoutes);
  await app.register(scheduleRoutes); // the SPA's scheduled-tasks dialog (the sandbox's mam-schedule uses the public scheduleSandboxRoutes in index.js)
  await app.register(calendarRoutes); // calendar, calendar/task|event: the "when" of todos by day (lib/calendar.js; todo/<id>/task|event|when are in todo.js)
  await app.register(importRoutes); // import/opml: an outline file into todos (lib/opml.js)
  await app.register(accountRoutes); // account/security + account/2fa/*: two-step sign-in set-up (lib/twostep.js)
  await app.register(connectRoutes); // Connect a computer (404 unless MAM_CONNECT=1)
  await app.register(inboxRoutes); // the member's own mail account for the project Email setting (docs/design/email.md)
  await app.register(firecrawlRoutes); // the member's own Firecrawl key for web search (docs/design/tooling.md)
  // The optional modules' routes (lib/modules.js, docs/modules.md): the in-tree ones MAM_MODULES admits, MAM_MODULE_DIRS, then the site
  // extension MAM_EXT_DIR (operator-only routes; no-op when unset). What a module hands to ctx.routes.open() lands in opts.open: index.js mounts it.
  await registerModules(app, opts.open);
}
