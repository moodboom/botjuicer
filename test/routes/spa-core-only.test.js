// The core alone serves no hosted screen: with MAM_MODULES=none the page (the shell and every file under /app/m/<version>/) holds no
// billing screen and no screen of a site's own module. Those live with their modules (server/modules/billing-stripe/dashboard/, a site's own
// module) and reach the page as page parts (BOOT.modules, app/shell.js loadParts).
import { addUser, client, freshDb, makeApp, sessionFor, withModules } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const undo = await withModules('none');
const SPA = await import('../../server/lib/spa.js');
let app, c;
before(async () => { app = await makeApp(); c = client(app, await sessionFor(await addUser())); });
after(async () => { await app.close(); undo(); });
const HOSTED = [/billing\/checkout/, /billing\/portal/, /billing\/wait/, /stripe/i];
// (a site's own module pins the same for its own strings, in its own tests)

test('MAM_MODULES=none: the shell and every served SPA file hold no string of a module screen', async () => {
  const shell = await c('GET', '/app/');
  assert.equal(shell.status, 200);
  const boot = JSON.parse(/window\.BP_BOOT = (.*?);<\/script>/s.exec(shell.text)[1]);
  assert.equal('modules' in boot, false);
  assert.deepEqual(boot.billing, { on: false });
  const files = ['app.js', ...SPA.moduleFiles()];
  assert.ok(files.length > 30, 'the module files of the SPA');
  const texts = [['/app/', shell.text]];
  for (const f of files) {
    const r = await c('GET', `/app/m/${boot.app_version}/${f}`);
    assert.equal(r.status, 200, f);
    texts.push([f, r.text]);
  }
  for (const [name, text] of texts) for (const re of HOSTED) assert.equal(re.test(text), false, `${name} holds ${re}`);
  // and no page part of a module is served
  const unknown = (await c('GET', '/no/such/page')).status;
  for (const f of ['x/billing-stripe/billing.js', 'x/billing-stripe/billing.css']) assert.equal((await c('GET', `/app/m/${boot.app_version}/${f}`)).status, unknown, f);
});
