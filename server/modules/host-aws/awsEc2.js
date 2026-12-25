// awsEc2.js: start / stop ONE EC2 instance (the sandbox host, docs/design/sandbox-host.md step 6) with the EC2 Query API. No SDK: a
// SigV4-signed POST (node:crypto), like the voice-aws module's awsTranscribe.js.
//   MAM_SANDBOX_HOST_INSTANCE   the instance id (set = lib/runtime/host.js manages its power)
//   MAM_SANDBOX_HOST_REGION     its region (required, no default)
//   MAM_SANDBOX_HOST_KEY_ID / MAM_SANDBOX_HOST_SECRET   the IAM user `mam-sandbox-power` (deploy/aws/sandbox_host.tf): StartInstances +
//                               StopInstances on that one instance, nothing else (not even Describe: the proxy's ping says "up")
//   MAM_SANDBOX_HOST_EC2_ENDPOINT   override the https origin (tests)
// THE POOL (docs/design/autoscale.md): further hosts are made from ONE launch template, each in a prepared SLOT = a network interface that
// already has its private address, its route for the slice of the workspace address range, and its security group (deploy/aws/sandbox_pool.tf).
//   MAM_SANDBOX_HOST_TEMPLATE   the launch template's id (lt-...); unset = this module makes no host
//   MAM_SANDBOX_HOST_SLOTS      the slots, comma-separated `name=eni-id=private-address=net` (net = the slot's slice as its hosts' MAM_SANDBOX_NET)
//   MAM_SANDBOX_HOST_PROXY_PORT the docker proxy's port on a pool host (2376)
// The same key starts, stops, creates and ends them: its policy admits the template and instances carrying the pool's tag, nothing else.
import { createHash, createHmac } from 'node:crypto';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();

// The signed request for a form body: { url, headers, body }.
export function signed({ region, keyId, secret, endpoint, body, now = new Date() }) {
  const origin = (endpoint || `https://ec2.${region}.amazonaws.com`).replace(/\/+$/, '');
  const host = origin.replace(/^https?:\/\//, '');
  const stamp = now.toISOString().replace(/[-:]|\.\d+/g, '');
  const day = stamp.slice(0, 8);
  const scope = `${day}/${region}/ec2/aws4_request`;
  const type = 'application/x-www-form-urlencoded; charset=utf-8';
  const canonical = ['POST', '/', '', `content-type:${type}\nhost:${host}\nx-amz-date:${stamp}\n`, 'content-type;host;x-amz-date', sha(body)].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha(canonical)].join('\n');
  const key = [day, region, 'ec2', 'aws4_request'].reduce((k, s) => hmac(k, s), 'AWS4' + secret);
  const authorization = `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=content-type;host;x-amz-date, Signature=${hmac(key, toSign).toString('hex')}`;
  return { url: origin + '/', headers: { 'content-type': type, 'x-amz-date': stamp, authorization }, body };
}

// One signed call: the answer's text. A refusal rejects with .code = EC2's error code.
async function ec2(what, body, e) {
  const region = String(e.MAM_SANDBOX_HOST_REGION || '').trim();
  const rq = signed({ region, keyId: e.MAM_SANDBOX_HOST_KEY_ID, secret: e.MAM_SANDBOX_HOST_SECRET, endpoint: e.MAM_SANDBOX_HOST_EC2_ENDPOINT, body });
  const r = await fetch(rq.url, { method: 'POST', headers: rq.headers, body: rq.body, signal: AbortSignal.timeout(15000) });
  const text = await r.text();
  if (!r.ok) {
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] || `HTTP ${r.status}`;
    throw Object.assign(new Error(`EC2 ${what}: ${code}: ${(/<Message>([^<]+)<\/Message>/.exec(text)?.[1] || '').slice(0, 200)}`), { code });
  }
  return text;
}
const keyed = (e) => !!String(e.MAM_SANDBOX_HOST_REGION || '').trim() && !!e.MAM_SANDBOX_HOST_KEY_ID && !!e.MAM_SANDBOX_HOST_SECRET;

// power('start' | 'stop') -> the state EC2 reports now ('pending', 'running', 'stopping', 'stopped'). A refusal rejects with
// .code = EC2's error code (IncorrectInstanceState: a start while the instance is still stopping).
// host = the host to act on ({instance}: a pool host's own instance, lib/runtime/host.js); none = MAM_SANDBOX_HOST_INSTANCE.
export async function power(action, e = process.env, host = undefined) {
  const id = host?.instance || e.MAM_SANDBOX_HOST_INSTANCE;
  if (!id || !keyed(e)) throw new Error('sandbox host power: MAM_SANDBOX_HOST_INSTANCE, _REGION, _KEY_ID and _SECRET must be set');
  const text = await ec2(action, `Action=${action === 'start' ? 'StartInstances' : 'StopInstances'}&InstanceId.1=${encodeURIComponent(id)}&Version=2016-11-15`, e);
  return /<currentState>[\s\S]*?<name>([^<]+)<\/name>/.exec(text)?.[1] || '';
}

// The prepared places for further hosts: [{slot, eni, address, net, dockerHost}] ([] = no pool here). A malformed entry is an error, not a skip.
export function slots(e = process.env) {
  if (!e.MAM_SANDBOX_HOST_TEMPLATE) return [];
  const port = Number(e.MAM_SANDBOX_HOST_PROXY_PORT) > 0 ? Number(e.MAM_SANDBOX_HOST_PROXY_PORT) : 2376;
  return String(e.MAM_SANDBOX_HOST_SLOTS || '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const [slot, eni, address, net] = x.split('=');
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(slot || '') || !/^eni-[0-9a-f]+$/.test(eni || '') || !/^\d{1,3}(\.\d{1,3}){3}$/.test(address || '') || !/^\d{1,3}\.\d{1,3}$/.test(net || '')) throw new Error(`MAM_SANDBOX_HOST_SLOTS: "${x}" is not name=eni-id=address=net`);
    return { slot, eni, address, net, dockerHost: `https://${address}:${port}` };
  });
}

// create(slot) -> {instance, address, dockerHost, net, slot, size}: one instance from the launch template on the slot's network interface.
// The template decides everything else (image, size, role, disks, tags, user data). token = an idempotency token: the same token never makes two.
export async function create(slot, e = process.env, token = '') {
  const tpl = e.MAM_SANDBOX_HOST_TEMPLATE;
  if (!tpl || !keyed(e)) throw new Error('sandbox host create: MAM_SANDBOX_HOST_TEMPLATE, _REGION, _KEY_ID and _SECRET must be set');
  const s = slots(e).find((x) => x.slot === (slot?.slot || slot));
  if (!s) throw new Error(`sandbox host create: no slot ${slot?.slot || slot} in MAM_SANDBOX_HOST_SLOTS`);
  const q = ['Action=RunInstances', `LaunchTemplate.LaunchTemplateId=${encodeURIComponent(tpl)}`, 'MinCount=1', 'MaxCount=1',
    'NetworkInterface.1.DeviceIndex=0', `NetworkInterface.1.NetworkInterfaceId=${encodeURIComponent(s.eni)}`,
    ...(token ? [`ClientToken=${encodeURIComponent(String(token).slice(0, 64))}`] : []), 'Version=2016-11-15'];
  const text = await ec2('create', q.join('&'), e);
  const instance = /<instanceId>(i-[0-9a-f]+)<\/instanceId>/.exec(text)?.[1];
  if (!instance) throw new Error('EC2 create: the answer names no instance');
  return { instance, address: s.address, dockerHost: s.dockerHost, net: s.net, slot: s.slot, size: /<instanceType>([^<]+)<\/instanceType>/.exec(text)?.[1] || '' };
}

// remove(host) -> the state EC2 reports: ends a POOL host for good (its disks go with it: lib/autoscale.js only asks for a host no member
// lives on). Never the first host: the instance the settings name is refused here, whatever the caller says.
export async function remove(host, e = process.env) {
  const id = String(host?.instance || '');
  if (!/^i-[0-9a-f]+$/.test(id) || !keyed(e)) throw new Error('sandbox host remove: an instance id and MAM_SANDBOX_HOST_REGION, _KEY_ID and _SECRET are needed');
  if (id === e.MAM_SANDBOX_HOST_INSTANCE || Number(host?.id) === 1) throw new Error('sandbox host remove: the first host is never removed');
  const text = await ec2('remove', `Action=TerminateInstances&InstanceId.1=${encodeURIComponent(id)}&Version=2016-11-15`, e);
  return /<currentState>[\s\S]*?<name>([^<]+)<\/name>/.exec(text)?.[1] || '';
}
