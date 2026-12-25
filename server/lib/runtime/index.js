// runtime/: the member sandbox runtime behind one interface (docs/design/portable-runtime.md). ONE backend today: docker.
// configured() = MAM_RUNTIME=docker. describe/ensure -> {id, host, status: RUNNING|PENDING|STOPPED, address, reason, startedAt}.
// Every call that names a member acts on the host that member lives on (hosts.js; docs/design/autoscale.md): host = one host's power,
// hosts = the hosts and who lives where.
export { provision, ensure, describe, stop, destroyHome, dropHomeCopies,running, runningOn, runningByHost, images, preflight, resetCache, HOST, KV_PROVISIONED } from './docker.js';

export * as host from './host.js';
export * as hosts from './hosts.js';

export const configured = () => process.env.MAM_RUNTIME === 'docker';
