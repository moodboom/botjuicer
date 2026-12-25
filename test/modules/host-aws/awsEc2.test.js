// modules/host-aws: the EC2 power driver (awsEc2.js: the signed request against a local fake endpoint, never AWS) and the module's
// answer to the `hostPower` hook, which is what makes lib/runtime/host.js manage the host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const E = await import('../../../server/modules/host-aws/awsEc2.js');

test('awsEc2: a signed form POST with the action and the instance; the state comes back; a refusal carries EC2\'s code', async () => {
  const seen = [];
  const srv = createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
    seen.push({ auth: req.headers.authorization, date: req.headers['x-amz-date'], b });
    if (b.includes('StopInstances')) { res.writeHead(400); res.end('<Response><Errors><Error><Code>IncorrectInstanceState</Code><Message>not now</Message></Error></Errors></Response>'); return; }
    res.end('<StartInstancesResponse><instancesSet><item><currentState><code>0</code><name>pending</name></currentState><previousState><name>stopped</name></previousState></item></instancesSet></StartInstancesResponse>');
  }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const e = { MAM_SANDBOX_HOST_INSTANCE: 'i-0abc', MAM_SANDBOX_HOST_KEY_ID: 'AKIDTEST', MAM_SANDBOX_HOST_SECRET: 's3cret', MAM_SANDBOX_HOST_REGION: 'us-west-2', MAM_SANDBOX_HOST_EC2_ENDPOINT: `http://127.0.0.1:${srv.address().port}` };
  try {
    assert.equal(await E.power('start', e), 'pending');
    assert.equal(seen[0].b, 'Action=StartInstances&InstanceId.1=i-0abc&Version=2016-11-15');
    assert.match(seen[0].auth, /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/us-west-2\/ec2\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
    assert.ok(!seen[0].auth.includes('s3cret'));
    await assert.rejects(E.power('stop', e), (x) => x.code === 'IncorrectInstanceState' && /not now/.test(x.message));
    await assert.rejects(E.power('start', { MAM_SANDBOX_HOST_INSTANCE: 'i-0abc' }), /must be set/);
  } finally { srv.close(); }
  // the signature is the documented SigV4 one: fixed inputs, fixed result
  const a = E.signed({ region: 'us-west-2', keyId: 'AKIDTEST', secret: 's3cret', body: 'Action=StartInstances&InstanceId.1=i-0abc&Version=2016-11-15', now: new Date('2026-11-30T12:00:00Z') });
  const b = E.signed({ region: 'us-west-2', keyId: 'AKIDTEST', secret: 's3cret', body: 'Action=StartInstances&InstanceId.1=i-0abc&Version=2016-11-15', now: new Date('2026-11-30T12:00:00Z') });
  assert.equal(a.headers.authorization, b.headers.authorization);
  assert.equal(a.url, 'https://ec2.us-west-2.amazonaws.com/');
});

test('the module answers hostPower: with the instance named the host is managed, and the call reaches the driver with the env', async () => {
  const was = process.env.MAM_MODULES;
  const M = await import('../../../server/lib/modules.js');
  const H = await import('../../../server/lib/runtime/host.js');
  process.env.MAM_MODULES = 'host-aws'; M._resetModules();
  try {
    assert.equal(H.managed(), false, 'no instance named');
    process.env.MAM_SANDBOX_HOST_INSTANCE = 'i-0abc';
    assert.equal(H.managed(), true);
    await assert.rejects(M.hooks.first('hostPower', 'start', { MAM_SANDBOX_HOST_INSTANCE: 'i-0abc' }), /must be set/); // the driver ran, and refused before any request
  } finally {
    delete process.env.MAM_SANDBOX_HOST_INSTANCE;
    if (was === undefined) delete process.env.MAM_MODULES; else process.env.MAM_MODULES = was;
    M._resetModules();
  }
});

/* ---- the pool: power per host, the slots, a host made from the launch template, a host ended (docs/design/autoscale.md) ---- */
const fakeEc2 = async (answer) => {
  const seen = [];
  const srv = createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { seen.push(b); const a = answer(b); res.writeHead(a.status || 200); res.end(a.body); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { seen, srv, env: { MAM_SANDBOX_HOST_INSTANCE: 'i-0f1257', MAM_SANDBOX_HOST_KEY_ID: 'AKIDTEST', MAM_SANDBOX_HOST_SECRET: 's3cret', MAM_SANDBOX_HOST_REGION: 'us-west-2', MAM_SANDBOX_HOST_EC2_ENDPOINT: `http://127.0.0.1:${srv.address().port}` } };
};
const POOL = { MAM_SANDBOX_HOST_TEMPLATE: 'lt-0aa11', MAM_SANDBOX_HOST_SLOTS: 's2=eni-0b2=10.9.0.22=10.202, s3=eni-0c3=10.9.0.23=10.203' };

test('power for a pool host acts on THAT host\'s instance; without a host it is the settings\' instance, as before', async () => {
  const f = await fakeEc2(() => ({ body: '<r><currentState><name>stopping</name></currentState></r>' }));
  try {
    assert.equal(await E.power('stop', f.env, { id: 2, instance: 'i-0b0b' }), 'stopping');
    assert.equal(await E.power('start', f.env), 'stopping');
    assert.equal(await E.power('start', f.env, { id: 1, instance: '' }), 'stopping');
    assert.deepEqual(f.seen, ['Action=StopInstances&InstanceId.1=i-0b0b&Version=2016-11-15', 'Action=StartInstances&InstanceId.1=i-0f1257&Version=2016-11-15', 'Action=StartInstances&InstanceId.1=i-0f1257&Version=2016-11-15']);
  } finally { f.srv.close(); }
});

test('slots: none without a launch template; each entry is name=eni=address=net and gives the host\'s docker endpoint; a bad entry is an error', () => {
  assert.deepEqual(E.slots({ MAM_SANDBOX_HOST_SLOTS: POOL.MAM_SANDBOX_HOST_SLOTS }), []);
  assert.deepEqual(E.slots(POOL), [
    { slot: 's2', eni: 'eni-0b2', address: '10.9.0.22', net: '10.202', dockerHost: 'https://10.9.0.22:2376' },
    { slot: 's3', eni: 'eni-0c3', address: '10.9.0.23', net: '10.203', dockerHost: 'https://10.9.0.23:2376' }]);
  assert.equal(E.slots({ ...POOL, MAM_SANDBOX_HOST_PROXY_PORT: '2400' })[0].dockerHost, 'https://10.9.0.22:2400');
  assert.throws(() => E.slots({ ...POOL, MAM_SANDBOX_HOST_SLOTS: 's2=eni-0b2=10.9.0.22' }), /not name=eni-id=address=net/);
});

test('create: ONE instance from the launch template on the slot\'s network interface, nothing else in the request; the answer names the host', async () => {
  const f = await fakeEc2(() => ({ body: '<RunInstancesResponse><instancesSet><item><instanceId>i-0e3e1</instanceId><instanceType>m9.test</instanceType><privateIpAddress>10.9.0.23</privateIpAddress></item></instancesSet></RunInstancesResponse>' }));
  try {
    const h = await E.create({ slot: 's3' }, { ...f.env, ...POOL }, 'mam-pool-s3-1');
    assert.deepEqual(h, { instance: 'i-0e3e1', address: '10.9.0.23', dockerHost: 'https://10.9.0.23:2376', net: '10.203', slot: 's3', size: 'm9.test' });
    assert.equal(f.seen[0], 'Action=RunInstances&LaunchTemplate.LaunchTemplateId=lt-0aa11&MinCount=1&MaxCount=1&NetworkInterface.1.DeviceIndex=0&NetworkInterface.1.NetworkInterfaceId=eni-0c3&ClientToken=mam-pool-s3-1&Version=2016-11-15');
    await assert.rejects(E.create({ slot: 'nope' }, { ...f.env, ...POOL }), /no slot nope/);
    await assert.rejects(E.create({ slot: 's3' }, f.env), /MAM_SANDBOX_HOST_TEMPLATE/);
    assert.equal(f.seen.length, 1, 'a refused create sends nothing');
  } finally { f.srv.close(); }
  const g = await fakeEc2(() => ({ status: 400, body: '<Response><Errors><Error><Code>InsufficientInstanceCapacity</Code><Message>none left</Message></Error></Errors></Response>' }));
  try { await assert.rejects(E.create('s2', { ...g.env, ...POOL }), (x) => x.code === 'InsufficientInstanceCapacity'); } finally { g.srv.close(); }
});

test('remove: ends a pool host by its instance; the first host is refused whatever the caller says', async () => {
  const f = await fakeEc2(() => ({ body: '<r><currentState><name>shutting-down</name></currentState></r>' }));
  try {
    assert.equal(await E.remove({ id: 3, instance: 'i-0e3e1' }, { ...f.env, ...POOL }), 'shutting-down');
    assert.deepEqual(f.seen, ['Action=TerminateInstances&InstanceId.1=i-0e3e1&Version=2016-11-15']);
    await assert.rejects(E.remove({ id: 3, instance: 'i-0f1257' }, { ...f.env, ...POOL }), /first host is never removed/);
    await assert.rejects(E.remove({ id: 1, instance: 'i-0aaaa' }, { ...f.env, ...POOL }), /first host is never removed/);
    await assert.rejects(E.remove({ id: 3, instance: 'local' }, { ...f.env, ...POOL }), /instance id/);
    assert.equal(f.seen.length, 1);
  } finally { f.srv.close(); }
});

test('the module answers the pool hooks only where a launch template is set', async () => {
  const was = process.env.MAM_MODULES;
  const M = await import('../../../server/lib/modules.js');
  process.env.MAM_MODULES = 'host-aws'; M._resetModules();
  try {
    for (const h of ['hostPower', 'hostSlots', 'hostCreate', 'hostRemove']) assert.equal(M.hooks.has(h), true, h);
    assert.equal(M.hooks.first('hostSlots', {}), undefined);
    assert.equal(M.hooks.first('hostCreate', { slot: 's2' }, {}), undefined);
    assert.equal(M.hooks.first('hostRemove', { id: 2, instance: 'i-0b' }, {}), undefined);
    assert.equal(M.hooks.first('hostSlots', POOL).length, 2);
    await assert.rejects(M.hooks.first('hostPower', 'stop', { MAM_SANDBOX_HOST_INSTANCE: 'i-0abc' }, { id: 2, instance: 'i-0b0b' }), /must be set/); // the driver ran with the host, and refused before any request
  } finally {
    if (was === undefined) delete process.env.MAM_MODULES; else process.env.MAM_MODULES = was;
    M._resetModules();
  }
});
