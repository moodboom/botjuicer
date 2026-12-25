// The amazon module's `boot` answer (lib/spa.js bootPayload merges it): BOOT.amazon follows the amazon tool switch.
import { addUser, freshDb } from '../../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { MAM_RUNTIME: 'docker', MAM_CLAW_URL: '/claw/' });
await freshDb();
const SPA = await import('../../../server/lib/spa.js');
const session = { csrf: 'abcDEF1234567890abcd' };

test('bootPayload: amazon follows the amazon tool switch', async () => {
  const u = await addUser({ display_name: 'Ann', role: 'member' });
  try {
    assert.equal(SPA.bootPayload(u, session).amazon, true);
    process.env.MAM_TOOLS_DISABLED = 'amazon'; assert.equal(SPA.bootPayload(u, session).amazon, false);
  } finally { delete process.env.MAM_TOOLS_DISABLED; }
});
