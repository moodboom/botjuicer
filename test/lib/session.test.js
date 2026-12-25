import { addUser, fakeReply, freshDb } from '../helpers.js';
import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const S = await import('../../server/lib/session.js');
const now = () => Math.floor(Date.now() / 1000);
beforeEach(() => { mock.timers.reset(); db.run('DELETE FROM sessions'); });

test('safeEqual: equal strings true, different/empty/null false', () => {
  assert.equal(S.safeEqual('abc', 'abc'), true);
  assert.equal(S.safeEqual('abc', 'abd'), false);
  assert.equal(S.safeEqual('abc', 'abcd'), false);
  assert.equal(S.safeEqual('', ''), false);
  assert.equal(S.safeEqual(null, undefined), false);
  assert.equal(S.safeEqual(12, '12'), true);
});

test('createSession stores the row, 64-hex id, 20-alnum csrf, cookie set', async () => {
  const u = await addUser();
  const r = fakeReply();
  const s = S.createSession(r, u.id, 'UA/1');
  assert.match(s.id, /^[0-9a-f]{64}$/);
  assert.match(s.csrf, /^[a-zA-Z0-9]{20}$/);
  assert.equal(s.user_id, u.id);
  assert.equal(s.ua, 'UA/1');
  assert.equal(r.cookies[0].name, S.COOKIE);
  assert.equal(r.cookies[0].value, s.id);
});

test('cookie attributes: httpOnly, lax, path /, 30-day maxAge, secure false for http base', async () => {
  const r = fakeReply();
  S.createSession(r, null);
  assert.deepEqual(r.cookies[0].opts, { httpOnly: true, sameSite: 'lax', path: '/', secure: false, maxAge: 30 * 24 * 3600 });
});

test('anonymous session has user_id null; ua is truncated to 200 chars', () => {
  const s = S.createSession(fakeReply(), null, 'x'.repeat(500));
  assert.equal(s.user_id, null);
  assert.equal(s.ua.length, 200);
});

test('destroySession deletes the row and clears the cookie; tolerates a missing id', () => {
  const r = fakeReply();
  const s = S.createSession(fakeReply(), null);
  S.destroySession(r, s.id);
  assert.equal(db.get('SELECT * FROM sessions WHERE id = :id', { id: s.id }), undefined);
  assert.deepEqual(r.cleared[0], { name: S.COOKIE, opts: { path: '/' } });
  S.destroySession(fakeReply(), undefined);
});

test('destroyUserSessions drops only that user\'s sessions', async () => {
  const a = await addUser(), b = await addUser();
  S.createSession(fakeReply(), a.id); S.createSession(fakeReply(), a.id); S.createSession(fakeReply(), b.id);
  S.destroyUserSessions(a.id);
  assert.equal(db.all('SELECT * FROM sessions').length, 1);
});

const attach = (cookie) => {
  const req = { cookies: cookie === undefined ? {} : { [S.COOKIE]: cookie } };
  const reply = fakeReply();
  S.attachSession(req, reply, () => {});
  return { req, reply };
};

test('attachSession: valid cookie sets req.session and req.user', async () => {
  const u = await addUser();
  const s = S.createSession(fakeReply(), u.id);
  const { req } = attach(s.id);
  assert.equal(req.session.id, s.id);
  assert.equal(req.user.id, u.id);
});

test('attachSession: anonymous session gives session without user', () => {
  const s = S.createSession(fakeReply(), null);
  const { req } = attach(s.id);
  assert.equal(req.session.id, s.id);
  assert.equal(req.user, null);
});

test('attachSession: no cookie, malformed id, unknown id all give null/null', () => {
  for (const c of [undefined, 'short', 'z'.repeat(64), 'a'.repeat(64)]) {
    const { req } = attach(c);
    assert.equal(req.session, null);
    assert.equal(req.user, null);
  }
});

test('attachSession: deleted user gives session but null user', async () => {
  const u = await addUser();
  const s = S.createSession(fakeReply(), u.id);
  db.run('PRAGMA foreign_keys = OFF');
  db.run('DELETE FROM users WHERE id = :id', { id: u.id });
  db.run('PRAGMA foreign_keys = ON');
  assert.equal(attach(s.id).req.user, null);
});

test('TTL: a session idle for more than 30 days is rejected', () => {
  const s = S.createSession(fakeReply(), null);
  db.run('UPDATE sessions SET last_seen = :t WHERE id = :id', { t: now() - 30 * 24 * 3600 - 5, id: s.id });
  assert.equal(attach(s.id).req.session, null);
});

test('TTL: a session just inside 30 days is accepted', () => {
  const s = S.createSession(fakeReply(), null);
  db.run('UPDATE sessions SET last_seen = :t WHERE id = :id', { t: now() - 29 * 24 * 3600, id: s.id });
  assert.ok(attach(s.id).req.session);
});

test('sliding touch: fresh session is not rewritten and sets no cookie', () => {
  const s = S.createSession(fakeReply(), null);
  const { reply } = attach(s.id);
  assert.equal(reply.cookies.length, 0);
});

test('sliding touch: after a minute last_seen advances and the cookie is refreshed', () => {
  const s = S.createSession(fakeReply(), null);
  db.run('UPDATE sessions SET last_seen = :t WHERE id = :id', { t: now() - 61, id: s.id });
  const { reply } = attach(s.id);
  assert.equal(reply.cookies.length, 1);
  assert.ok(db.get('SELECT last_seen FROM sessions WHERE id = :id', { id: s.id }).last_seen >= now() - 1);
  // a second request right after does not touch again
  assert.equal(attach(s.id).reply.cookies.length, 0);
});

test('sliding touch: exactly 60 s old touches, 59 s does not', () => {
  const s = S.createSession(fakeReply(), null);
  db.run('UPDATE sessions SET last_seen = :t WHERE id = :id', { t: now() - 59, id: s.id });
  assert.equal(attach(s.id).reply.cookies.length, 0);
  db.run('UPDATE sessions SET last_seen = :t WHERE id = :id', { t: now() - 60, id: s.id });
  assert.equal(attach(s.id).reply.cookies.length, 1);
});

test('purgeSessions deletes only sessions idle past the TTL', () => {
  const old = S.createSession(fakeReply(), null), fresh = S.createSession(fakeReply(), null);
  db.run('UPDATE sessions SET last_seen = :t WHERE id = :id', { t: now() - 31 * 24 * 3600, id: old.id });
  S.purgeSessions();
  assert.equal(db.get('SELECT * FROM sessions WHERE id = :id', { id: old.id }), undefined);
  assert.ok(db.get('SELECT * FROM sessions WHERE id = :id', { id: fresh.id }));
});

test('purgeSessions: an anonymous session (no user) goes after 24 h, a signed-in one of the same age stays', async () => {
  const mem = await addUser();
  const anon = S.createSession(fakeReply(), null), anonNew = S.createSession(fakeReply(), null), member = S.createSession(fakeReply(), mem.id);
  for (const x of [anon, member]) db.run('UPDATE sessions SET created_at = :t WHERE id = :id', { t: now() - 25 * 3600, id: x.id });
  S.purgeSessions();
  assert.equal(db.get('SELECT * FROM sessions WHERE id = :id', { id: anon.id }), undefined);
  assert.ok(db.get('SELECT * FROM sessions WHERE id = :id', { id: anonNew.id }));
  assert.ok(db.get('SELECT * FROM sessions WHERE id = :id', { id: member.id }));
});

test('installSession decorates the request and adds the onRequest hook', () => {
  const calls = { dec: [], hooks: [] };
  S.installSession({ decorateRequest: (...a) => calls.dec.push(a[0]), addHook: (...a) => calls.hooks.push(a[0]) });
  assert.deepEqual(calls.dec, ['session', 'user']);
  assert.deepEqual(calls.hooks, ['onRequest']);
});
