// github.js on a server without the OAuth app configured (config is read at import, hence its own process).
import { addUser, freshDb } from '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const G = await import('../../server/lib/github.js');

test('githubConfigured is false and boot says so', async () => {
  const u = await addUser();
  assert.equal(G.githubConfigured(), false);
  assert.deepEqual(G.githubBoot(u.id), { configured: false, connected: false, login: '' });
});

test('connect URL and API calls are 503 bp_gh_unconfigured', async () => {
  const u = await addUser();
  assert.throws(() => G.githubConnectUrl(u.id), (e) => e.statusCode === 503 && e.code === 'bp_gh_unconfigured');
  assert.throws(() => G.ghApi(u.id, 'GET', '/user'), (e) => e.statusCode === 503);
});

test('githubFinish is error:unconfigured', async () => {
  const u = await addUser();
  assert.equal(await G.githubFinish(u.id, { code: 'c', state: 's' }), 'error:unconfigured');
  assert.ok(db);
});
