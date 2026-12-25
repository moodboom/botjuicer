// runtime/host.js: a sandbox host's POWER (docs/design/sandbox-host.md step 6). With MAM_SANDBOX_HOST_INSTANCE set, the machine that
// runs the member sandboxes is stopped while nobody uses it and started by the first call that needs it:
//   ready()      is it answering? (probes once when unknown; NEVER starts it)   -> reads answer "nothing runs" while it is down
//   up()         it must be up for this call: starts it when needed and waits MAM_SANDBOX_HOST_WAIT_S (50); a longer start goes on
//                in the background and the caller gets ApiError mam_host_starting (the member's "starting, try again shortly")
//   idleCheck()  the sweeper's tick: no sandbox and no call for MAM_SANDBOX_HOST_IDLE_MIN (10) -> stop it
// "Up" = the docker proxy answers /_ping: no EC2 Describe permission is needed, and a machine somebody else started (a deploy) is
// noticed by the same probe. Unset = not managed: every function is a no-op and the host is taken to be always there.
//
// ONE STATE PER HOST (docs/design/autoscale.md): at(h) is the power of the host h (a row of lib/runtime/hosts.js) with the same
// functions; the functions exported by name are those of host 1, the host of every install. Host 1 is managed by the setting above;
// another host is managed when its row names an instance. Nothing of one host's state is shared with another: a host that is down,
// starting or lost never changes what the app believes of the next one.
import { ApiError } from '../posts.js';
import { hooks } from '../modules.js';
import { engine } from './engine.js';
import * as capacity from '../capacity.js';
import { FIRST, power as bookPower } from './hosts.js';

const env = () => process.env;
const num = (k, d) => (Number(env()[k]) > 0 ? Number(env()[k]) : d);
const LOCAL = { id: FIRST };
const idOf = (h) => Number(h?.id ?? FIRST);
// The provider's id of the machine: host 1's is the setting, another host's is its row's.
export const instanceOf = (h = LOCAL) => (idOf(h) === FIRST ? String(env().MAM_SANDBOX_HOST_INSTANCE || '') : (h.instance && h.instance !== 'local' ? String(h.instance) : ''));
// managed = the instance is named AND a module supplies the power driver (the `hostPower` hook; host-aws: EC2)
export const managed = (h = LOCAL) => !!instanceOf(h) && hooks.has('hostPower');
const nameOf = (h) => (idOf(h) === FIRST ? 'sandbox host' : `sandbox host ${idOf(h)}`);

export const _deps = {
  ping: async (h) => { try { return (await engine('GET', '/_ping', undefined, { timeoutMs: 2500, retryMs: 0, ...(h?.docker_host ? { dockerHost: h.docker_host } : {}) })).status === 200; } catch { return false; } },
  // the driver gets the action, the env and the host ({id, instance, slot}): host-aws starts / stops THAT instance
  power: async (action, h) => { if (!hooks.has('hostPower')) throw new Error('no power driver for the sandbox host'); return hooks.first('hostPower', action, env(), { id: idOf(h), instance: instanceOf(h), slot: h?.slot || '' }); },
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (m) => console.log(m),
};

const ups = new Set();
export const onUp = (fn) => { ups.add(fn); }; // called with the host each time one turns out to be up after it was not (the store mirror)

const machines = new Map(); // host id -> its state
function machine(h) {
  const id = idOf(h);
  let m = machines.get(id);
  if (m) { m.h = h; return m; } // the newest row (its endpoint may have been written since)
  m = { h, state: 'unknown', starting: null, busyAt: 0, inflight: 0 }; // state: up | down | unknown
  machines.set(id, m);

  const markUp = () => {
    const was = m.state;
    m.state = 'up'; m.busyAt = _deps.now();
    if (was !== 'up') {
      bookPower(id, true, Math.floor(_deps.now() / 1000));
      for (const fn of ups) { try { fn(m.h); } catch { /* a listener's problem */ } }
    }
  };
  const markDown = () => { if (m.state !== 'down') bookPower(id, false, Math.floor(_deps.now() / 1000)); m.state = 'down'; };

  m.managed = () => managed(m.h);
  m.status = () => ({ managed: managed(m.h), state: m.starting ? 'starting' : m.state, busyAt: Math.floor(m.busyAt / 1000), inflight: m.inflight });
  // The driver's own answer to 'start' | 'stop' (the state the cloud reports), with no waiting and no bookkeeping: cli.js `sandbox host stop`.
  m.power = (action) => _deps.power(action, m.h);

  m.ready = async () => {
    if (!managed(m.h) || m.state === 'up') return true;
    if (m.state === 'down' || m.starting) return false;
    if (await _deps.ping(m.h)) { markUp(); return true; }
    if (m.state === 'unknown') markDown();
    return false;
  };

  // A call to a host we believed up could not be sent: look again before believing anything.
  m.lost = () => { if (managed(m.h) && m.state === 'up') m.state = 'unknown'; };

  const start = async () => {
    const t0 = _deps.now();
    if (await _deps.ping(m.h)) { markUp(); return; }
    _deps.log(`${nameOf(m.h)}: starting it`);
    for (let i = 0; ; i++) { // EC2 refuses a start while the instance is still stopping
      try { await _deps.power('start', m.h); capacity.note('host_starts'); break; } catch (e) {
        if (e.code !== 'IncorrectInstanceState' || i >= 36) throw e;
        await _deps.sleep(5000);
      }
    }
    for (let i = 0; i < 160; i++) {
      if (await _deps.ping(m.h)) { markUp(); _deps.log(`${nameOf(m.h)}: up after ${Math.round((_deps.now() - t0) / 1000)} s`); return; }
      await _deps.sleep(1500);
    }
    throw new Error('it was started but its docker proxy does not answer');
  };

  m.up = async (waitMs = num('MAM_SANDBOX_HOST_WAIT_S', 50) * 1000) => {
    if (!managed(m.h)) return;
    m.busyAt = _deps.now();
    if (m.state === 'up') return;
    if (!m.starting) {
      m.starting = start().catch((e) => { markDown(); _deps.log(`${nameOf(m.h)}: start FAILED: ${e.message}`); throw e; }).finally(() => { m.starting = null; });
      m.starting.catch(() => {});
    }
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => no(new ApiError(422, 'mam_host_starting', 'The workspace machine is starting. This takes about a minute: please try again shortly.')), waitMs); });
    try { await Promise.race([m.starting, late]); } catch (e) {
      if (e.code === 'mam_host_starting') throw e;
      throw new ApiError(422, 'mam_host_start_failed', 'The workspace machine could not be started: ' + e.message);
    } finally { clearTimeout(timer); }
  };

  // Run fn with the host up, and keep the idle stop away while it runs.
  m.hold = async (fn, waitMs = undefined) => {
    if (!managed(m.h)) return fn();
    m.inflight++;
    try { await m.up(waitMs); return await fn(); } finally { m.inflight--; m.busyAt = _deps.now(); }
  };

  // The sweeper's tick, with the number of running member sandboxes ON THIS HOST (null = the list could not be read).
  m.idleCheck = async (runningCount) => {
    if (!managed(m.h) || m.starting) return null;
    if (m.state !== 'up') { if (await _deps.ping(m.h)) markUp(); else if (m.state === 'unknown') markDown(); return null; }
    if (runningCount === null) return null;
    if (runningCount > 0 || m.inflight > 0) { m.busyAt = _deps.now(); return null; }
    const idleMin = num('MAM_SANDBOX_HOST_IDLE_MIN', 10);
    if (_deps.now() - m.busyAt < idleMin * 60000) return null;
    markDown();
    _deps.log(`${nameOf(m.h)}: no workspace for ${idleMin} min, stopping it`);
    try { await _deps.power('stop', m.h); capacity.note('host_stops'); return 'stopped'; } catch (e) { m.state = 'unknown'; _deps.log(`${nameOf(m.h)}: stop FAILED: ${e.message}`); return null; }
  };
  return m;
}

// The power of one host: {managed, status, power, ready, lost, up, hold, idleCheck}. No argument = host 1.
export const at = (h = LOCAL) => machine(h);
export function reset() { machines.clear(); }
// A host that is gone for good (lib/autoscale.js removed it): forget its state.
export const forget = (h) => { machines.delete(idOf(h)); };

// Host 1 by name: what every caller of before the pool uses.
export const status = () => at().status();
export const power = (action) => at().power(action);
export const ready = () => at().ready();
export const lost = () => at().lost();
export const up = (waitMs) => at().up(waitMs);
export const hold = (fn, waitMs = undefined) => at().hold(fn, waitMs);
export const idleCheck = (runningCount) => at().idleCheck(runningCount);
