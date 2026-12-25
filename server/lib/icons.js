// icons.js: the site icons = the mascot (rendered from journal-app/dashboard/mascot.js, idle pose; journal-app/dashboard/icons/*.png).
// Public, cacheable routes at the root paths browsers and the PWA manifest ask for, plus the <link> tags both page heads carry.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from './config.js';

// request path -> file in <dashboardDir>/icons
export const ICONS = {
  '/favicon.ico': 'favicon-32x32.png', // browsers accept a PNG here; saves shipping an .ico
  '/favicon-32x32.png': 'favicon-32x32.png',
  '/favicon-64x64.png': 'favicon-64x64.png',
  '/icon-192.png': 'icon-192.png',
  '/icon-512.png': 'icon-512.png',
  '/apple-touch-icon.png': 'apple-touch-icon.png',
  '/mstile-150x150.png': 'mstile-150x150.png',
};

export const ICON_LINKS = '<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">\n'
  + '<link rel="icon" type="image/png" sizes="64x64" href="/favicon-64x64.png">\n'
  + '<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">\n'
  + '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">';

export async function iconRoutes(app) {
  for (const [path, file] of Object.entries(ICONS)) {
    app.get(path, (req, reply) => {
      let buf;
      try { buf = readFileSync(resolve(config.dashboardDir, 'icons', file)); } catch { return reply.code(404).send({ code: 'not_found', message: 'Not found.' }); }
      return reply.header('content-type', 'image/png').header('cache-control', 'public, max-age=86400').send(buf);
    });
  }
}
