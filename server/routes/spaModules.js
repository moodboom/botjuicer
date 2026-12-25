// spaModules.js: GET /app/m/<version>/app.js and /app/m/<version>/app/<name>.js, the SPA's code as ES module files, and
// /app/m/<version>/x/<module>/<file>, the page part of a module (ctx.assets of lib/modules.js: js or css, for its audience only).
// A page part sits two levels below the entry on purpose: `import { api } from '../../app/core.js'` in it is the page's own core.js
// (docs/design/spa-modules.md, 2.3). The shell points its one module script here; every import in those files is relative, so the
// version in the path covers all of them.
// - Only for a signed-in member, like the shell that used to carry this code inline: anything else gets what an unknown path gets.
// - Only the entry and the files that exist in <dashboard>/app/ right now (an exact-name allow-list: no traversal, no listing,
//   no other file of the dashboard directory).
// - The current version is cacheable for good (private: it sits behind the session); another version in the path (a tab that
//   started loading during a deploy) gets the current file uncached, so nothing wrong is ever kept.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../lib/config.js';
import { appVersion, moduleFiles } from '../lib/spa.js';
import { moduleAsset } from '../lib/modules.js';

export async function spaModuleRoutes(app) {
  app.get('/app/m/:v/*', (req, reply) => {
    const f = req.params['*'];
    if (!req.user || !req.url.split('?')[0].endsWith('/' + f)) return reply.callNotFound(); // the path as sent, exactly
    const part = /^x\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:js|css))$/.exec(f); // a module's page part: only what it announced, only for this member's audience
    const file = part ? moduleAsset(req.user, part[1], part[2]) : (f === 'app.js' || moduleFiles().includes(f)) ? resolve(config.dashboardDir, f) : null;
    if (!file) return reply.callNotFound();
    let body;
    try { body = readFileSync(file); } catch { return reply.callNotFound(); }
    return reply
      .header('Cache-Control', req.params.v === appVersion() ? 'private, max-age=31536000, immutable' : 'no-store')
      .type(f.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8').send(body);
  });
}
