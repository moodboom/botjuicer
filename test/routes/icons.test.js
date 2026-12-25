// The site icons are the mascot (server/lib/icons.js): public PNG routes + link tags in the journal and login heads + the manifest.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const { ICONS } = await import('../../server/lib/icons.js');
const { manifest } = await import('../../server/lib/spa.js');
let app;
before(async () => { app = await makeApp(); });
after(async () => { await app.close(); });

test('every icon path serves a real PNG without a session, cacheable', async () => {
  for (const path of Object.keys(ICONS)) {
    const r = await app.inject({ method: 'GET', url: path });
    assert.equal(r.statusCode, 200, path);
    assert.equal(r.headers['content-type'], 'image/png');
    assert.match(r.headers['cache-control'], /public, max-age=\d+/);
    assert.deepEqual([...r.rawPayload.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${path} is a PNG`);
  }
});

test('the login page, the journal page and the manifest all point at icons that exist', async () => {
  const login = (await app.inject({ method: 'GET', url: '/login/' })).body;
  const u = await addUser();
  const journal = (await client(app, await sessionFor(u))('GET', '/app/')).body;
  for (const html of [login, String(journal)]) {
    const hrefs = [...html.matchAll(/<link rel="(?:icon|apple-touch-icon)"[^>]* href="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(hrefs.length >= 3);
    for (const h of hrefs) assert.ok(ICONS[h], `${h} is served`);
  }
  for (const i of manifest().icons) assert.ok(ICONS[new URL(i.src).pathname], i.src);
});
