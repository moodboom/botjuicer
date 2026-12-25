// A fresh install's default of the host-aws module: the region has no default (D1 of the layering plan; with the module's tests because core's tests import no module).
import '../../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('MAM_SANDBOX_HOST_REGION unset: the host-aws driver refuses before any request (no region of its own)', async () => {
  const E = await import('../../../server/modules/host-aws/awsEc2.js');
  const e = { MAM_SANDBOX_HOST_INSTANCE: 'i-0abc', MAM_SANDBOX_HOST_KEY_ID: 'AKIDTEST', MAM_SANDBOX_HOST_SECRET: 's3cret', MAM_SANDBOX_HOST_EC2_ENDPOINT: 'http://127.0.0.1:1' };
  await assert.rejects(E.power('start', e), /MAM_SANDBOX_HOST_INSTANCE, _REGION, _KEY_ID and _SECRET must be set/);
  await assert.rejects(E.power('start', { ...e, MAM_SANDBOX_HOST_REGION: ' ' }), /must be set/);
});
