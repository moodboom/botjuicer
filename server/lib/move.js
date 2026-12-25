// move.js: a member's home goes from one workspace host to another (docs/design/autoscale.md "Moving a member").
//   moveMember(uid, toHostId)   only while their workspace is STOPPED. Lock, copy, verify, switch; the old home is KEPT for a day.
//   moveBack(uid)               undo the last move while its kept home is still there: the member lives on the old host again, with the
//                               home as it was at the move; the home of the host they leave is kept for a day in its turn.
//   dropKept(uid)               remove the copies of a member's home that are not their own, now.
//   sweepKept()                 the sweeper: kept homes whose day is over, the half-made target of a mover that died.
//   rebalance()                 the sweeper: the rule that decides who moves (OFF unless its own admin setting is on, and never with auto-scale off).
// THE ORDER OF A MOVE, and what a failure at each point leaves:
//   1 the lock      a row of member_moves in state `copying` with a heartbeat (hosts.moving), looked for and inserted in ONE
//                   transaction. From here a start of this member WAITS (runtime/docker.js gate). Refused before it: a start in
//                   flight in this process, a move already running.
//   2 stopped?      a fresh look at the source host: a container that runs or is being made = refused. Nothing was made.
//   3 target home   the quota helper makes the NEW, empty home with the member's quota on the target. Anything at that path already
//                   = refused, and it is not touched: a move only writes into, and only removes, a home it made itself.
//   4 copy          runtime/docker.js copyHome: a reader on the source (home READ-ONLY), an unpacker on the target, the bytes through
//                   this process. The unpacker refuses a home that is not empty: then nothing was written and nothing is removed.
//   5 verify        the same listing on both hosts (entries, files, bytes, a digest of the tree, a digest of every file's content).
//   6 stopped?      the look of 2 again, and the lock is still ours.
//   7 the switch    ONE transaction: the member's host, the provisioned marker, the move's row (done, the source kept until ...).
// A failure in 3 to 6 removes what was written on the target (or marks it for the sweeper when the host cannot be asked) and leaves the
// member where they were, startable: the source was only ever read. After 7 the member lives on the target.
// THE MEMBER COMES FIRST: a start that has to wait on the lock marks the row (`wanted`), and a move that sees the mark anywhere in
// 1 to 6, or in the transaction of 7 before its first write, gives up as `refused`: the lock goes at once, then what was written on
// the target is removed. The same for a move by hand and for an undo. A mark after 7 marks nothing: the move is over.
// THE SOURCE IS NEVER WRITTEN BY A MOVE. It is removed by the sweeper after MAM_SANDBOX_MOVE_KEEP_H (24), and only while the member
// does not live on that host. The app never starts a host to remove a kept home (delete-user does: removed means removed).
import { all, get, getSiteKv, getUserKv, run, setSiteKv, setUserKv, txNow } from './db.js';
import { limitsOf } from './tiers.js';
import * as capacity from './capacity.js';
import * as autoscale from './autoscale.js';
import * as hosts from './runtime/hosts.js';
import * as power from './runtime/host.js';
import * as D from './runtime/docker.js';
import { sameSum } from './runtime/copy.js';
import { ApiError } from './posts.js';

const env = () => process.env;
export const _deps = {
  now: () => Date.now(),
  log: (m) => console.error(m),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  graceMs: process.env.NODE_TEST_CONTEXT ? 0 : 1500, // between the lock and the first look: a start that passed its last check a moment ago has sent its create by then
  beatMs: 15000,
  wantMs: 300, // how often a mover looks whether a start is waiting on it (one small read)
  retryMs: 500, // before the one second try to end a row that could not be written
  limits: (uid) => limitsOf(uid),
  holdMs: 300000, // how long a move waits for a stopped host to come up
  step: async () => {}, // tests: called with the name of each point of a move
};
const nowS = () => Math.floor(_deps.now() / 1000);
const num = (v, d) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
const refuse = (m) => Object.assign(new Error(m), { code: 'mam_move_refused' });
const idOf = (h) => Number(h?.id ?? hosts.FIRST);

/* ---- settings ---- */
export const keepS = () => Math.round(num(env().MAM_SANDBOX_MOVE_KEEP_H, 24) * 3600);
const KV_REB = 'sandbox_rebalance', KV_DAY = 'sandbox_moves_day';
const kv = (key) => { try { return getSiteKv(key, null); } catch { return null; } };
// The rebalance rule's two admin settings (stored in the database, read at every decision): on / off, and the most moves in 24 hours.
export function settings() {
  const on = kv(KV_REB), day = kv(KV_DAY);
  const envDay = Math.floor(num(env().MAM_SANDBOX_MOVES_DAY, 4)), setDay = Number.isInteger(day) && day >= 0;
  return {
    rebalance: typeof on === 'boolean' ? on : env().MAM_SANDBOX_REBALANCE === '1', rebalanceDefault: env().MAM_SANDBOX_REBALANCE === '1', rebalanceSet: typeof on === 'boolean',
    movesDay: setDay ? day : envDay, movesDayDefault: envDay, movesDaySet: setDay, keepHours: keepS() / 3600,
  };
}
// {rebalance?, movesDay?}: a value stores it, null = back to the default. Throws a plain Error on a bad value.
export function setSettings({ rebalance: on, movesDay } = {}) {
  if (on !== undefined && on !== null && typeof on !== 'boolean') throw new Error('Rebalance is on or off.');
  if (movesDay !== undefined && movesDay !== null && (!Number.isInteger(movesDay) || movesDay < 0 || movesDay > 1000)) throw new Error('The most moves a day is a whole number from 0 to 1000.');
  const unset = (k) => run('DELETE FROM site_kv WHERE key = :k', { k });
  if (on !== undefined) { if (on === null) unset(KV_REB); else setSiteKv(KV_REB, on); }
  if (movesDay !== undefined) { if (movesDay === null) unset(KV_DAY); else setSiteKv(KV_DAY, movesDay); }
  said = '';
  return settings();
}

/* ---- one move ---- */
const row = (id) => get('SELECT * FROM member_moves WHERE id = :id', { id });
// THE LOCK, taken in one transaction that holds the database's write lock from the look to the insert: no other process (a
// `cli.js hosts move` next to the app) can take one for the same member in between. Nothing is awaited in it. -> the row's id
function lock(uid, fromId, toId, by) {
  return txNow(() => {
    const now = nowS();
    if (hosts.moving(uid, now)) throw refuse('a move of this member is running');
    if (D.busy(uid)) throw refuse('their workspace is being started');
    return Number(run('INSERT INTO member_moves (user_id, from_host, to_host, by, state, started_at, beat) VALUES (:uid, :f, :t, :by, :st, :now, :now)',
      { uid, f: fromId, t: toId, by: String(by).slice(0, 20), st: 'copying', now }).id);
  });
}
// Asked INSIDE the transaction of a switch, before its first write: the row is still this mover's lock (not ended by anybody, its
// heartbeat fresh) and no start is waiting on it. Throws otherwise, and the transaction switches nothing.
function mustHold(id, now, what) {
  const r = row(id);
  if (!r || r.state !== 'copying' || r.beat <= now - hosts.MOVE_STALE_S) throw new Error(`the ${what} lost its lock (it stood still too long): nothing was switched`);
  if (r.wanted) throw wantedBack();
}
// THE MEMBER COMES FIRST. A start that has to wait on a move marks its row (`wanted`, runtime/docker.js gate; the mover may be
// another process, so the mark is in the database). The mover looks for the mark every `wantMs` and at every point of the move:
//   check()   throws the refusal once the mark is there;
//   signal    fires then: the copy and the listings that run are given up at once (runtime/docker.js copyHome, sumHome);
//   held()    a wait for a stopped host is left at once too. Work that has BEGUN is never left running behind: it is awaited, and
//             it ends by itself at its next check().
// The switch asks once more inside its own transaction (mustHold): a mark either comes before the switch, and then nothing is
// switched, or after it, and then it marks nothing (the row no longer locks) and the start goes to the new host.
const wantedBack = () => Object.assign(refuse('their workspace was asked for during the move: the move was given up and they stay where they are'), { wanted: true });
function watch(id) {
  const ac = new AbortController();
  const look = () => {
    if (ac.signal.aborted) return true;
    let r = null;
    try { r = get('SELECT wanted FROM member_moves WHERE id = :id', { id }); } catch { /* asked again at the next look */ }
    if (r?.wanted) ac.abort(wantedBack());
    return ac.signal.aborted;
  };
  const timer = setInterval(look, _deps.wantMs);
  timer.unref?.();
  // THE HEARTBEAT keeps a lock fresh and never makes a stale one fresh again: a lock that went stale is no lock (the gate let
  // a start through, the sweeper may have settled the row), so a mover that stood still too long finds its beat write nothing,
  // and gives the move up there (the signal fires with a failure, not with the refusal of a give-way). "Stale" is one thing
  // everywhere in this file: `beat <= now - hosts.MOVE_STALE_S` on this file's clock, as hosts.moving() judges it.
  const beat = setInterval(() => {
    try {
      const now = nowS();
      if (!run("UPDATE member_moves SET beat = :now WHERE id = :id AND state = 'copying' AND beat > :t", { id, now, t: now - hosts.MOVE_STALE_S }).changes
        && !ac.signal.aborted) ac.abort(new Error('the move lost its lock (it stood still too long): nothing was switched'));
    } catch { /* next beat */ }
  }, _deps.beatMs);
  beat.unref?.();
  const check = () => { if (look()) throw ac.signal.reason; };
  const held = (h, fn) => {
    check();
    let began = false;
    const work = power.at(h).hold(() => { began = true; check(); return fn(); }, _deps.holdMs);
    work.catch(() => {}); // a wait that was left: its end is nobody's news
    return Promise.race([work, new Promise((_, no) => { ac.signal.addEventListener('abort', () => { if (!began) no(ac.signal.reason); }, { once: true }); })]);
  };
  // Did a start ask for the member's workspace, whatever else went wrong at the same moment? One more look, never a throw.
  const wanted = () => { look(); return ac.signal.aborted && ac.signal.reason?.wanted === true ? ac.signal.reason : null; };
  return { signal: ac.signal, check, held, wanted, stop: () => { clearInterval(timer); clearInterval(beat); } };
}
// The member's workspace must not run, and must not be about to: a fresh look at the host they live on.
async function mustBeStopped(uid) {
  const d = await D.describe(uid, true);
  if (d && d.status !== 'STOPPED') throw refuse('their workspace is running (or being started): a home is only moved while it is stopped');
}
// The most the tar of a home may be: twice the member's allowance plus room for the headers of many small files. 0 = no allowance, no cap.
const maxStream = (uid) => { const s = limitsOf(uid).storage; return s > 0 ? 2 * s + 1024 ** 3 : 0; };
const sumText = (s) => (s ? `${s.entries} entries, ${s.files} files, ${s.bytes} bytes, tree ${s.tree.slice(0, 12)}, data ${s.data.slice(0, 12)}` : 'nothing');
// The end of a move that did not happen. A REFUSAL (the workspace ran, a home without a record) is not a failure of the copy: its row
// says `refused` and it is not counted with the failed moves.
// It ends a row that is still the LOCK, and no other: a move whose switch was made stays `done` (and keeps naming the home it
// kept) whatever was thrown after it. `why` is the word the rebalance rule reads (migration 036).
// -> true (it ended the row) | false (the row was not the lock any more) | null (the row could not be written)
function finishFailed(id, e, leftOn = 0) {
  const refused = e?.code === 'mam_move_refused', why = e?.wanted ? 'wanted' : e?.code === 'mam_move_unreadable' ? 'unreadable' : '';
  let ended = null;
  try {
    ended = run("UPDATE member_moves SET state = :st, done_at = :now, note = :note, why = :why, keep_host = :k, keep_until = :now WHERE id = :id AND state = 'copying'",
      { id, st: refused ? 'refused' : 'failed', now: nowS(), note: String(e?.message || e).slice(0, 400), why, k: leftOn }).changes > 0;
  } catch { return null; }
  if (ended && !refused) capacity.note('moves_failed');
  return ended;
}
// The same, tried once more after a short wait when the row could not be written (another writer held the database past the
// busy timeout): a member may be waiting on this lock. When it still cannot be written the lock is left to go stale: the mover
// has stopped beating by then (watch.stop), the row is settled by the sweeper and what was written is removed by it.
async function endRow(id, e, leftOn = 0) {
  let ended = finishFailed(id, e, leftOn);
  if (ended === null) { await _deps.sleep(_deps.retryMs); ended = finishFailed(id, e, leftOn); }
  return ended;
}
const peek = (id) => { try { return row(id) || null; } catch { return null; } };

// Move the member's home to the host `toId`. -> {id, from, to, copied, sum, streamBytes, keepUntil}. Throws: code mam_move_refused
// (nothing was begun), else the failure (everything begun was undone). progress({phase, bytes}) is called along the way.
export async function moveMember(uid, toId, { by = 'cli', progress = null } = {}) {
  uid = Number(uid);
  const from = hosts.of(uid), to = hosts.byId(toId);
  if (!to || to.state === 'removed') throw refuse(`there is no workspace host ${toId}`);
  if (idOf(from) === idOf(to)) throw refuse(`they live on host ${idOf(to)} already`);
  let made = null;
  try { made = getUserKv(uid, D.KV_PROVISIONED, null); } catch { made = null; }
  if (made && !D.homesRoot()) throw refuse('a home is moved in homes mode only (MAM_SANDBOX_HOMES): a named volume cannot be removed through the docker proxy');
  if (made && made.host !== hosts.label(from)) throw refuse(`the record of their home names host ${made.host}, their place is host ${idOf(from)}: not moved`);
  if (hosts.kept(uid).some((k) => k.keep_host === idOf(to))) throw refuse(`a copy of their home from an earlier move still lies on host ${idOf(to)} (hosts move-back undoes that move, hosts move-clean removes the copy)`);
  if (idOf(to) !== hosts.FIRST && power.at(to).managed() && power.at(to).status().state !== 'up' && autoscale.enabled()) {
    const ok = autoscale.mayAdd({ size: to.size });
    if (!ok.ok && ok.reason === 'spend') throw refuse(`host ${idOf(to)} is stopped and starting it would pass this month's spend ceiling`);
  }
  const storage = _deps.limits(uid).storage, cap = maxStream(uid);
  // Whose the home on the target is, in the row first (a mover that dies leaves it to the sweeper) and then here:
  //   0  nothing of this move's is there
  //   2  the helper that makes it was asked for and its end is not known: an EMPTY directory there may be this move's
  //      (removed with rmdir only, never emptied: something in it was not written by this move)
  //   1  this move made it: what is in it is this move's copy, removed whole
  let dirty = 0, w = null, t0 = 0;
  const mark = (n) => { run('UPDATE member_moves SET dirty = :n WHERE id = :id', { id, n }); dirty = n; };
  // THE LOCK. Every statement from here to the end of the move is inside the try: whatever throws, the lock is ended and its
  // heartbeat stopped.
  const id = lock(uid, idOf(from), idOf(to), by);
  // THE SWITCH: one transaction that holds the write lock from its look at the row to its last update, with nothing awaited in it.
  // It switches only while the row is still this mover's lock and nobody waits on it, and only together with the row's own update.
  const flip = (sum, streamBytes) => txNow(() => {
    const now = nowS(), keepUntil = made ? now + keepS() : 0;
    mustHold(id, now, 'move');
    hosts.assign(uid, idOf(to));
    if (made) setUserKv(uid, D.KV_PROVISIONED, { runtime: 'docker', host: hosts.label(to), home: D.homeDir(uid), storage, at: now });
    const done = run(`UPDATE member_moves SET state = 'done', done_at = :now, entries = :e, files = :f, bytes = :b, stream_bytes = :s, tree = :tree, data = :data, keep_host = :k, keep_until = :u WHERE id = :id AND state = 'copying'`,
      { id, now, e: sum?.entries || 0, f: sum?.files || 0, b: sum?.bytes || 0, s: streamBytes, tree: sum?.tree || '', data: sum?.data || '', k: made ? idOf(from) : 0, u: keepUntil });
    if (!done.changes) throw new Error('the move lost its lock: nothing was switched');
    return keepUntil;
  });
  try {
    t0 = nowS();
    w = watch(id);
    await _deps.step('locked');
    if (!made) { // no home anywhere yet: nothing to copy, the place alone changes (their first start makes the home on the new host)
      await _deps.sleep(_deps.graceMs);
      w.check();
      await mustBeStopped(uid);
      // "no record of a home" must really be "no home": a home whose record was lost would be left behind and the member would find an
      // empty one. The engine itself says so when a helper is asked for over a directory that is not there; any other answer = not moved.
      if (D.homesRoot()) {
        const why = await w.held(from, () => D.sumHome(uid, from, { signal: w.signal }).then(() => 'there', (e) => { if (e?.wanted) throw e; return String(e?.message || e); }));
        if (why === 'there') throw refuse(`a home of theirs is on host ${idOf(from)} though no record names it: not moved`);
        if (!/bind source path does not exist/.test(why)) throw refuse(`could not tell whether a home of theirs is on host ${idOf(from)} (${why.slice(0, 160)}): not moved`);
      }
      flip(null, 0);
      D.resetCache(); capacity.note('moves');
      _deps.log(`move: u${uid} host ${idOf(from)} -> ${idOf(to)} (${by}): no home yet, the place alone changed`);
      return { id, from: idOf(from), to: idOf(to), copied: false, sum: null, streamBytes: 0, keepUntil: 0 };
    }
    const done = await w.held(from, () => w.held(to, async () => {
      await _deps.sleep(_deps.graceMs);
      w.check();
      await mustBeStopped(uid);
      await _deps.step('stopped');
      w.check(); // the last look before anything is made on the target
      progress?.({ phase: 'target home' });
      // The target home is this move's once the helper that makes it has returned, or failed AFTER it found the path free
      // (homeBegun: what lies there then is its own half-made home). A helper that found something there made nothing: that is
      // not this move's and is not touched. Until one of the three is known the row says "being made" (2).
      mark(2);
      await _deps.step('making');
      try { await D.makeHomeOn(uid, to); } catch (e) { if (e?.homeBegun) mark(1); else if (e?.code === 'mam_move_target_not_empty') mark(0); throw e; }
      mark(1);
      await _deps.step('made');
      w.check();
      let last = 0;
      const copy = await D.copyHome(uid, from, to, {
        maxBytes: cap, signal: w.signal,
        onBytes: (n) => { if (progress && n - last >= 64 * 1024 * 1024) { last = n; progress({ phase: 'copy', bytes: n }); } },
      });
      await _deps.step('copied');
      w.check();
      progress?.({ phase: 'verify', bytes: copy.bytes });
      const [a, b] = await sumBoth(uid, from, to, w.signal);
      if (!sameSum(a, b)) throw new Error(`the copy does not match the home: source ${sumText(a)}; target ${sumText(b)}`);
      await _deps.step('verified');
      await mustBeStopped(uid);
      const keepUntil = flip(a, copy.bytes);
      return { sum: a, streamBytes: copy.bytes, keepUntil };
    }));
    D.resetCache(); capacity.note('moves');
    _deps.log(`move: u${uid} host ${idOf(from)} -> ${idOf(to)} (${by}): ${sumText(done.sum)}, ${done.streamBytes} bytes of archive, ${nowS() - t0} s; the home on host ${idOf(from)} is kept until ${new Date(done.keepUntil * 1000).toISOString()}`);
    return { id, from: idOf(from), to: idOf(to), copied: true, ...done };
  } catch (err) {
    w?.stop(); // the heartbeat too: from here the lock is ended, or left to go stale
    // a start that asked for the workspace makes this a give-way whatever else went wrong in the same moment
    const e = w?.wanted() || err;
    const say = (m) => { try { _deps.log(m); } catch { /* the outcome is in the row */ } };
    const head = `move: u${uid} host ${idOf(from)} -> ${idOf(to)} (${by})`;
    const lies = dirty > 0 && idOf(hosts.of(uid)) !== idOf(to); // something on the target may be this move's, and the member does not live there
    // THE LOCK GOES FIRST (a member may be waiting), and with it the row names what lies on the target as a copy to remove, never
    // as anybody's home. Only then is it removed, under the row's own claim (dropOne): here if its host answers, else by the sweeper.
    const ended = await endRow(id, e, lies ? idOf(to) : 0);
    if (ended) {
      say(e?.wanted ? `${head} GIVEN UP: ${e.message}` : `${head} ${e?.code === 'mam_move_refused' ? 'REFUSED' : 'FAILED'}: ${e?.message || e}; they stay on host ${idOf(from)}`);
      if (lies) {
        const r = peek(id);
        const res = r ? await dropOne(r).catch(() => 'left') : 'left';
        if (res !== 'removed') say(`${head}: what was written on host ${idOf(to)} is left for the sweeper`);
      }
    } else if (ended === null) say(`${head}: ${e?.message || e}; its row could NOT be written: the lock ends when it goes stale, the sweeper settles it`);
    else say(`${head}: an error AFTER the move had ended (${e?.message || e}); its row is as the move left it, they live on host ${idOf(hosts.of(uid))}`);
    throw e;
  } finally { w?.stop(); }
}
// The listing of the home on both hosts. When one fails, or `signal` fires, the other is given up too, and neither helper is left
// running behind: what is thrown is the first failure.
async function sumBoth(uid, from, to, signal) {
  const ac = new AbortController();
  const stop = () => ac.abort(signal.reason);
  if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  const one = (h) => D.sumHome(uid, h, { signal: ac.signal }).catch((e) => { ac.abort(e); throw e; });
  const r = await Promise.allSettled([one(from), one(to)]);
  signal.removeEventListener('abort', stop);
  if (ac.signal.aborted) throw ac.signal.reason;
  return r.map((x) => x.value);
}

// Undo the member's last move: they live on the host they came from again, with the home that was kept there (what they did on the
// other host since stays there, kept for a day in its turn). Only while the kept home is still there and their workspace is stopped.
export async function moveBack(uid) {
  uid = Number(uid);
  const last = get("SELECT * FROM member_moves WHERE user_id = :uid AND state IN ('done', 'back') ORDER BY id DESC LIMIT 1", { uid });
  if (!last || last.state !== 'done') throw refuse('there is no move of this member to undo');
  if (last.keep_host !== last.from_host) throw refuse(`the home that was kept on host ${last.from_host} is gone: the move cannot be undone`);
  const cur = hosts.of(uid), back = hosts.byId(last.from_host);
  if (idOf(cur) !== last.to_host) throw refuse(`they live on host ${idOf(cur)}, not on host ${last.to_host} where that move put them`);
  if (!back || back.state === 'removed') throw refuse(`host ${last.from_host} is gone`);
  // the kept home's time is over (the sweeper may be removing it this moment: it marks the row with -1 before it starts)
  if (last.keep_until <= nowS()) throw refuse(last.keep_until < 0 ? `the home that was kept on host ${last.from_host} is being removed: the move cannot be undone` : `the time the home on host ${last.from_host} was kept for is over: the move cannot be undone`);
  let w = null;
  const id = lock(uid, last.to_host, last.from_host, 'back'); // everything after it is inside the try
  try {
    w = watch(id); // the heartbeat (the two listings can take minutes), and an undo gives way to the member like a move: it writes nothing on any host, so giving up leaves nothing behind
    await _deps.sleep(_deps.graceMs);
    w.check();
    await mustBeStopped(uid);
    const made = getUserKv(uid, D.KV_PROVISIONED, null);
    // THE HOME THEY RETURN TO IS LOOKED AT, not believed: its listing on its own host must be the one the row recorded (a move
    // records the home both hosts agreed on; an undo records the home it left). A home that is gone, half removed or changed = refused.
    const kept = await w.held(back, () => D.sumHome(uid, back, { signal: w.signal })).catch((e) => { throw e?.wanted ? e : refuse(`the home that was kept on host ${last.from_host} cannot be read (${String(e?.message || e).slice(0, 160)}): the move is not undone`); });
    if (kept.tree !== last.tree || kept.data !== last.data) throw refuse(`the home on host ${last.from_host} is not the one that was kept (${sumText(kept)}): the move is not undone`);
    // and the home they leave is listed, so that an undo of this undo can be checked the same way
    const left = await w.held(cur, () => D.sumHome(uid, cur, { signal: w.signal }));
    await mustBeStopped(uid);
    const keepUntil = txNow(() => { // the write lock from the first look to the last update; nothing is awaited in it
      const now = nowS(), until = now + keepS();
      const again = row(last.id); // the kept home's row must be as it was
      if (!again || again.state !== 'done' || again.keep_host !== last.from_host || again.keep_until <= now) throw refuse('the kept home was given up meanwhile: the move is not undone');
      mustHold(id, now, 'undo');
      hosts.assign(uid, last.from_host);
      if (made) setUserKv(uid, D.KV_PROVISIONED, { ...made, host: hosts.label(back), at: now });
      const a = run("UPDATE member_moves SET state = 'back', keep_host = 0, note = :n WHERE id = :id AND state = 'done'", { id: last.id, n: `undone by move ${id}` });
      const b = run("UPDATE member_moves SET state = 'done', done_at = :now, keep_host = :k, keep_until = :u, note = :n, entries = :e, files = :f, bytes = :b, tree = :tree, data = :data WHERE id = :id AND state = 'copying'",
        { id, now, k: last.to_host, u: until, n: `undo of move ${last.id}`, e: left.entries, f: left.files, b: left.bytes, tree: left.tree, data: left.data });
      if (!a.changes || !b.changes) throw new Error('the undo lost its lock: nothing was switched');
      return until;
    });
    D.resetCache();
    _deps.log(`move: u${uid} is back on host ${last.from_host} (move ${last.id} undone); the home on host ${last.to_host} is kept until ${new Date(keepUntil * 1000).toISOString()}`);
    return { id, from: last.to_host, to: last.from_host, keepUntil };
  } catch (err) {
    w?.stop();
    const e = w?.wanted() || err;
    if ((await endRow(id, e)) === null) { try { _deps.log(`move: the undo of u${uid}'s move ${last.id} did not happen (${e?.message || e}) and its row could NOT be written: the lock ends when it goes stale`); } catch { /* the outcome is in the row */ } }
    throw e;
  } finally { w?.stop(); }
}

/* ---- the homes that are not the member's own ---- */
// May the copy on host `hostId` be removed? Never the home the member lives in, never the target of a move that is running.
function removable(uid, hostId) {
  // an account that is gone lives nowhere (hosts.of would say "host 1" for want of a row): what is left of it is always to remove
  try { if (!get('SELECT 1 AS x FROM users WHERE id = :uid', { uid: Number(uid) })) return true; } catch { return false; }
  if (idOf(hosts.of(uid)) === Number(hostId)) return false;
  const m = hosts.moving(uid, nowS());
  if (m && (m.to_host === Number(hostId) || m.from_host === Number(hostId))) return false;
  // the record of their home names that host though their place does not: something is not as this file left it, so nothing is removed
  let made = null;
  try { made = getUserKv(uid, D.KV_PROVISIONED, null); } catch { return false; }
  const h = hosts.byId(hostId);
  return !(made && h && made.host === hosts.label(h));
}
// Remove one kept copy. -> 'removed' | 'left' (its host is stopped and was not to be started, or did not do it) | 'kept' (not removable now)
// ONE REMOVER AT A TIME. A removal runs without the move's lock (the member may be starting meanwhile), and several may want the
// same copy: the mover that gave up, the sweeper, `hosts move-clean`, an account removal, in this process or another. So a removal
// first CLAIMS the row: keep_until = minus the time of the claim, written only when the row still names that host and no claim
// younger than CLAIM_S stands. Who did not get the claim leaves the copy alone ('left'). Only the claimer clears the row, so until
// then the row keeps naming the copy and no new move to that host begins under a removal that is still on its way. A removal
// that fails gives the claim back (keep_until = now: due at once). A claimer that died is taken over after CLAIM_S.
// moveBack refuses any row whose keep_until is not in the future, a claimed one included.
export const CLAIM_S = 600;
async function dropOne(r, { wake = false } = {}) {
  const note = (n) => `note = CASE WHEN note = '' THEN ${n} ELSE note || '; ' || ${n} END`;
  const h = hosts.byId(r.keep_host);
  if (!h || h.state === 'removed') { run(`UPDATE member_moves SET keep_host = 0, keep_until = 0, ${note(':n')} WHERE id = :id AND keep_host = :h`, { id: r.id, h: r.keep_host, n: `host ${r.keep_host} is gone, and the copy with it` }); return 'removed'; }
  if (!removable(r.user_id, r.keep_host)) return 'kept';
  if (!D.homesRoot()) return 'left';
  // a target whose making was never heard of (dirty 2, never a finished move): at most an EMPTY directory there is that move's
  const emptyOnly = r.dirty === 2 && r.state !== 'done';
  let claim = 0;
  try {
    if (!wake && !(await power.at(h).ready())) return 'left';
    await power.at(h).hold(async () => {
      if (!removable(r.user_id, r.keep_host)) throw refuse('they live there now');
      // the claim, in the same tick as the last look
      const now = nowS();
      if (!run('UPDATE member_moves SET keep_until = :c WHERE id = :id AND keep_host = :h AND keep_until > :lim', { id: r.id, h: r.keep_host, c: -now, lim: -(now - CLAIM_S) }).changes) throw Object.assign(new Error('claimed'), { claimed: true });
      claim = -now;
      await (emptyOnly ? D.removeEmptyHomeOn(r.user_id, h) : D.removeHomeOn(r.user_id, h));
    }, wake ? _deps.holdMs : 20000);
  } catch (e) {
    if (e?.code === 'mam_move_refused') return 'kept';
    if (e?.claimed) return 'busy'; // somebody else is removing it: not removed by this call
    if (claim) { try { run('UPDATE member_moves SET keep_until = :now WHERE id = :id AND keep_until = :c', { id: r.id, c: claim, now: nowS() }); } catch { /* the claim ends by its age */ } }
    _deps.log(`move: removing the copy of u${r.user_id}'s home on host ${r.keep_host} FAILED: ${e?.message || e}`);
    return 'left';
  }
  // only the claimer clears: a claim that was taken over meanwhile (this removal took longer than CLAIM_S) is the other's to end
  const mine = run(`UPDATE member_moves SET keep_host = 0, keep_until = 0, ${note(':n')} WHERE id = :id AND keep_until = :c`,
    { id: r.id, c: claim, n: emptyOnly ? `an empty home on host ${r.keep_host}, if there was one, removed` : `copy on host ${r.keep_host} removed` }).changes > 0;
  return mine ? 'removed' : 'left';
}
// Remove every copy of this member's home that is not their own, now. wake = start a stopped host for it; forget = the member is being
// deleted: their rows go too once nothing lies anywhere. -> {removed: [host ids], left: [host ids]}
export async function dropKept(uid, { wake = false, forget = false } = {}) {
  const out = { removed: [], left: [], busy: 0 }; // busy = how many of `left` another remover holds the claim of
  for (const r of all('SELECT * FROM member_moves WHERE user_id = :uid AND keep_host > 0 ORDER BY id', { uid: Number(uid) })) {
    const res = await dropOne(r, { wake });
    (res === 'removed' ? out.removed : out.left).push(r.keep_host);
    if (res === 'busy') out.busy++;
  }
  if (forget && !out.left.length) run('DELETE FROM member_moves WHERE user_id = :uid', { uid: Number(uid) });
  return out;
}
// The sweeper's part: a mover that died (its lock went stale) is a failed move whose target is removed; a kept home whose time is over
// is removed. Never starts a host. -> {removed, left, stale}
// For account removal (runtime/docker.js dropHomeCopies): every copy goes, hosts are started for it, a mover that died is settled
// first (its half-made target is a copy too), and a copy that stays is an error with a sentence a member can read.
export async function dropCopies(uid) {
  uid = Number(uid);
  settleStale();
  const copyLeft = (where) => new ApiError(422, 'mam_home_copy_left', `A copy of this workspace on another machine (${where}) could not be removed yet, so nothing was removed. Please try again in a few minutes.`);
  if (hosts.moving(uid, nowS())) throw copyLeft('it is being moved right now');
  let r = await dropKept(uid, { wake: true, forget: true });
  // a copy that another remover is on (a move that just gave way to this very removal): its end is waited for, a short while
  for (let i = 0; i < 20 && r.left.length && r.busy === r.left.length; i++) { await _deps.sleep(_deps.retryMs); r = await dropKept(uid, { wake: true, forget: true }); }
  if (r.left.length) throw copyLeft(`workspace host ${r.left.join(', ')}`);
}
// A mover that died (its lock went stale) is a failed move; what it wrote on its target becomes a copy to remove. -> how many
function settleStale() {
  const now = nowS();
  let n = 0;
  try {
    for (const r of all("SELECT * FROM member_moves WHERE state = 'copying' AND beat <= :t", { t: now - hosts.MOVE_STALE_S })) {
      run("UPDATE member_moves SET state = 'failed', done_at = :now, note = 'the mover stopped before the move was over', keep_host = :k, keep_until = :now WHERE id = :id AND state = 'copying'", { id: r.id, now, k: r.dirty ? r.to_host : 0 });
      capacity.note('moves_failed'); n++;
      _deps.log(`move: the move of u${r.user_id} to host ${r.to_host} stopped half-way (its mover is gone): they stay on host ${r.from_host}${r.dirty ? `, what was written on host ${r.to_host} is removed` : ''}`);
    }
  } catch { /* a database of before the migration */ }
  return n;
}
export async function sweepKept() {
  const now = nowS(), out = { removed: 0, left: 0, stale: settleStale() };
  let rows = [];
  try {
    rows = all('SELECT * FROM member_moves WHERE keep_host > 0 AND keep_until <= :now ORDER BY id', { now });
  } catch { return out; } // a database of before the migration
  for (const r of rows) {
    const res = await dropOne(r);
    if (res === 'removed') { out.removed++; _deps.log(`move: the ${r.state === 'failed' ? 'half-made' : 'kept'} copy of u${r.user_id}'s home on host ${r.keep_host} is removed`); } else out.left++;
  }
  return out;
}

/* ---- the rebalance rule ---- */
// WHO MOVES, WHEN. Only with auto-scale on AND the rule's own setting on. One move at a time, at most `movesDay` in 24 hours (tries
// count), and only this:
//   from   a host that refused a start for room in the last hour (hosts.refused_at) and is up;
//   to     ANOTHER host that is up and answers (never started for this), with room for the member's workspace under its memory budget
//          and its member limit, and that after the move is not the fuller of the two: not by members living there, not by the
//          share of its budget in use;
//          Members living there = the rows of member_hosts and, on host 1, every member with a home and no row (hosts.livingCounts).
//   who    a member of `from` whose workspace is not running, who was not placed or moved in the last day and had no failed move in
//          the last week (a home that cannot be verified would otherwise use up a try every day), and whose LAST move did not end on
//          an entry of the home that its owner may not read (`why = 'unreadable'`: the same home fails the same way every time, so
//          the rule leaves that member alone until a move by hand has been tried again), and for whom no two moves gave way in
//          the last week (somebody whose workspace starts more often than their home takes to copy, a scheduled job say, would
//          use up a try every day); the one whose workspace has been unused the longest goes first.
// Every decision is one line in the log (a "nothing to do" only when its reason changes) and every move is counted (capacity_days).
const REFUSED_S = 3600, DAY_S = 86400;
let rebalancing = false, said = '';
function say(text) { if (text !== said) { said = text; _deps.log(`rebalance: ${text}`); } }
const lastUse = (uid) => Math.max(Number(getUserKv(uid, '_mam_sandbox_seen', 0)) || 0, Number(getUserKv(uid, '_mam_chat_seen', 0)) || 0);

// -> {uid, from, to, why} (move it) or {why} (nothing to move)
export async function decide(now = nowS()) {
  const s = settings();
  const tried = get("SELECT COUNT(*) AS n FROM member_moves WHERE by = 'rebalance' AND started_at > :t", { t: now - DAY_S }).n;
  if (tried >= s.movesDay) return { why: `the ${s.movesDay} move(s) of a day are used` };
  if (get("SELECT 1 AS x FROM member_moves WHERE state = 'copying' AND beat > :t", { t: now - hosts.MOVE_STALE_S })) return { why: 'a move is running' };
  const list = hosts.list();
  const full = list.filter((h) => Number(h.refused_at) > now - REFUSED_S).sort((a, b) => b.refused_at - a.refused_at);
  if (!full.length) return { why: 'no host refused a start for room in the last hour' };
  // what runs where: only hosts that are up and answer are looked at, none is started
  const seen = new Map();
  for (const h of list) {
    if (!(await power.at(h).ready())) continue;
    try { const l = await D.runningOn(h); seen.set(h.id, { running: new Set(l.map((r) => r.uid)), used: D.counted(l), budget: D.budgetOf(h) }); } catch { /* does not answer */ }
  }
  const counts = hosts.livingCounts(), cap = Math.floor(num(env().MAM_SANDBOX_HOST_MEMBERS_MAX, 0));
  let why = 'no other host is up with room';
  for (const f of full) {
    const sf = seen.get(f.id);
    if (!sf) { why = `host ${f.id} refused a start but is not up now`; continue; }
    const members = all('SELECT user_id, placed_at FROM member_hosts WHERE host_id = :h', { h: f.id })
      .filter((m) => !sf.running.has(m.user_id) && m.placed_at <= now - DAY_S && !hosts.moving(m.user_id, now)
        && !get("SELECT 1 AS x FROM member_moves WHERE user_id = :u AND (started_at > :t OR (state = 'failed' AND started_at > :w))", { u: m.user_id, t: now - DAY_S, w: now - 7 * DAY_S })
        && get('SELECT why FROM member_moves WHERE user_id = :u ORDER BY id DESC LIMIT 1', { u: m.user_id })?.why !== 'unreadable'
        && get("SELECT COUNT(*) AS n FROM member_moves WHERE user_id = :u AND why = 'wanted' AND started_at > :w", { u: m.user_id, w: now - 7 * DAY_S }).n < 2)
      .map((m) => ({ uid: m.user_id, used: lastUse(m.user_id) })).sort((a, b) => a.used - b.used || a.uid - b.uid);
    if (!members.length) { why = `host ${f.id} has no member who may move (stopped, and not placed or moved in the last day)`; continue; }
    for (const m of members) {
      const need = D.counted([{ uid: m.uid }]);
      let best = null;
      for (const t of list) {
        const st = seen.get(t.id);
        if (t.id === f.id || !st) continue;
        if (cap && (counts[t.id] || 0) >= cap) continue;
        if ((counts[t.id] || 0) + 1 > (counts[f.id] || 0) - 1) continue; // it would then hold more members than the host they leave
        if (st.budget) {
          if (st.used + need > st.budget) continue; // no room for their workspace
          if (sf.budget && (st.used + need) / st.budget > sf.used / sf.budget) continue; // it would then be the fuller one
        }
        const free = st.budget ? st.budget - st.used : Infinity;
        if (!best || free > best.free) best = { t, free };
      }
      if (best) return { uid: m.uid, from: f.id, to: best.t.id, why: `host ${f.id} refused a start ${Math.round((now - f.refused_at) / 60)} min ago; u${m.uid} is its member unused the longest (${m.used ? `${Math.round((now - m.used) / 3600)} h` : 'never used'}); host ${best.t.id} has room` };
    }
  }
  return { why };
}
// The sweeper calls this at every tick. -> null (the rule is off) | {moved: uid | null, why, failed?}
export async function rebalance() {
  if (!autoscale.enabled() || !settings().rebalance) return null;
  if (rebalancing) return { moved: null, why: 'a move is running' };
  rebalancing = true;
  try {
    const d = await decide();
    if (!d.uid) { say(`nothing moves: ${d.why}`); return { moved: null, why: d.why }; }
    said = '';
    try {
      const r = await moveMember(d.uid, d.to, { by: 'rebalance' });
      capacity.note('rebalanced');
      _deps.log(`rebalance: moved u${d.uid} from host ${d.from} to host ${d.to}: ${d.why}`);
      return { moved: d.uid, from: d.from, to: d.to, why: d.why, move: r.id };
    } catch (e) {
      _deps.log(`rebalance: u${d.uid} was NOT moved from host ${d.from} to host ${d.to} (${e?.message || e}): ${d.why}`);
      return { moved: null, failed: d.uid, why: String(e?.message || e) };
    }
  } catch (e) { _deps.log(`rebalance: no decision (${e?.message || e})`); return { moved: null, why: String(e?.message || e) }; } finally { rebalancing = false; }
}
export const _reset = () => { rebalancing = false; said = ''; };

// For the admin page, the CLI and a watch job: the rule's settings, the copies that lie about, the last moves.
export function status(now = nowS()) {
  let kept = [], recent = [], day = 0;
  try {
    kept = all('SELECT user_id AS uid, keep_host AS host, keep_until AS until, state FROM member_moves WHERE keep_host > 0 ORDER BY id');
    recent = all('SELECT id, user_id AS uid, from_host AS "from", to_host AS "to", by, state, started_at AS at, done_at AS doneAt, bytes, files, note FROM member_moves ORDER BY id DESC LIMIT 10');
    day = get("SELECT COUNT(*) AS n FROM member_moves WHERE by = 'rebalance' AND started_at > :t", { t: now - DAY_S }).n;
  } catch { /* a database of before the migration */ }
  return { ...settings(), movesLastDay: day, kept, recent };
}
