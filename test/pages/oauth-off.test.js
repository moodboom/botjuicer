// No provider configured (the default): no buttons, no divider, no routes. A half-configured provider (Apple without its key) stays off too.
import { browser, freshDb, load, makeApp } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { MAM_APPLE_CLIENT_ID: 'com.example.web', MAM_APPLE_TEAM_ID: 'T', MAM_APPLE_KEY_ID: 'K' }); // no MAM_APPLE_PRIVATE_KEY
await freshDb();
const O = await load('lib/oauth.js');
let app;
before(async () => { app = await makeApp(); });
after(() => app.close());

test('nothing configured or only part of Apple: providersOn is empty', () => {
  assert.deepEqual(O.providersOn(), []);
  assert.equal(O.configured('google'), false); assert.equal(O.configured('apple'), false);
  assert.throws(() => O.begin('google'), /not configured/);
});

test('the login page and the wizard have no provider buttons and no divider; the start routes do not exist', async () => {
  const b = browser(app, '10.8.0.1');
  for (const url of ['/login/', '/?step=account']) {
    const r = await b('GET', url);
    assert.doesNotMatch(r.text, /Continue with|class="oa"|class="oa-or"|login\/oauth/, url);
  }
  for (const p of ['google', 'apple']) { const r = await b('GET', `/login/oauth/${p}/start`); assert.deepEqual([r.status, r.location], [302, '/app/']); }
});
