// host-aws: the power driver of the sandbox host on EC2 (start / stop one instance; lib/runtime/host.js does the waiting and the idle
// check). Inert until MAM_SANDBOX_HOST_INSTANCE is set. awsEc2.js is the whole driver.
// For a POOL of hosts (lib/autoscale.js, docs/design/autoscale.md) it also names the prepared slots and makes / ends a host from the
// launch template: inert until MAM_SANDBOX_HOST_TEMPLATE is set.
import { create, power, remove, slots } from './awsEc2.js';

export function setup(ctx) {
  ctx.hooks.on('hostPower', (action, env, host) => power(action, env, host)); // 'start' | 'stop' [, the host {id, instance}] -> a promise of the state EC2 reports
  ctx.hooks.on('hostSlots', (env) => { const s = slots(env); return s.length ? s : undefined; }); // the places a further host can be made in
  ctx.hooks.on('hostCreate', (slot, env, token) => (env.MAM_SANDBOX_HOST_TEMPLATE ? create(slot, env, token) : undefined)); // -> {instance, address, dockerHost, net, slot, size}
  ctx.hooks.on('hostRemove', (host, env) => (env.MAM_SANDBOX_HOST_TEMPLATE ? remove(host, env) : undefined)); // ends a pool host for good
}
