// W3: the nested sandbox project path rules - validProjectPath (strict), sessionFor, projectFromCwd (exact for nested paths).
import { test } from 'node:test';
import assert from 'node:assert/strict';
const S = await import('../../server/lib/sandbox.js');

test('validProjectPath accepts group/name nests up to the depth bound', () => {
  for (const p of ['notes', 'the-workshop/website', 'a/b/c', 'a.b/c_d-e', 'x1/y.z/w', 'claude-login', 'a/b/c/d/e/f', 'a/ü', '日本語/x']) assert.equal(S.validProjectPath(p), true, p);
});

test('validProjectPath refuses traversal, dot-leading segments, empty segments, odd characters and too-deep paths', () => {
  const bad = ['', '/', '/abs', 'a/', '/a', 'a//b', '..', '../x', 'a/../b', 'a/..', 'a/./b', '.', '.hidden', 'a/.hidden', 'a/.git', '-rf', 'a/-b',
    'a b', 'a/b c', 'a\\b', 'a/b;rm', 'a/$(x)', 'a/b\nc', 'a/b%2e%2e', 'a/b:c', 'a/b/c/d/e/f/g', 'x'.repeat(101), ('a/'.repeat(5) + 'b').padEnd(301, 'b')];
  for (const p of bad) assert.equal(S.validProjectPath(p), false, JSON.stringify(p));
  // "b.." is a harmless literal name (not a traversal component) - but ".." alone and dot-leading names stay refused
  assert.equal(S.validProjectPath('a/b..'), true);
  for (const v of [null, undefined, 7, {}, ['a']]) assert.equal(S.validProjectPath(v), false);
});

test('sessionFor throws on an invalid path and nests the cwd; same-basename projects get distinct dirs and names', () => {
  assert.throws(() => S.sessionFor('../etc'), /invalid project path/);
  assert.throws(() => S.sessionFor('a/../b'), /invalid project path/);
  const a = S.sessionFor('a-better-software/website'), b = S.sessionFor('the-workshop/website');
  assert.notEqual(a.cwd, b.cwd); assert.notEqual(a.name, b.name);
  assert.equal(a.cwd, '/home/mam/projects/a-better-software/website');
  assert.match(a.name, /^claude-a-better-software-website-[0-9a-f]{8}$/);
  assert.match(a.name, /^[A-Za-z0-9._-]+$/); // valid for tmux, claw-attach and the exec channel's session regex
  assert.equal(S.sessionFor('claude-login').cwd, '/home/mam/projects/claude-login'); // the sign-in pseudo-project stays top level
});

test('projectFromCwd returns the exact full path for nested sandbox dirs and LAN-style clones', () => {
  assert.equal(S.projectFromCwd('/home/mam/projects/the-workshop/website'), 'the-workshop/website');
  assert.equal(S.projectFromCwd('/home/mam/projects/the-workshop/website/'), 'the-workshop/website');
  assert.equal(S.projectFromCwd('/home/mam/projects/development/x'), 'development/x'); // not misread as a LAN clone
  assert.equal(S.projectFromCwd('/home/u/development/grp/proj'), 'grp/proj');
  assert.equal(S.projectFromCwd('/home/mam'), '');
  assert.equal(S.projectFromCwd(undefined), '');
  for (const p of ['x/website', 'p', 'a/b/c']) assert.equal(S.projectFromCwd(S.sessionFor(p).cwd), p);
});

test('second seat: seatDir/hubDir sit outside the projects root, sessionFor(.., 2) is its own session, projectFromCwd/seatFromCwd map it back', () => {
  assert.equal(S.seatDir('grp/proj'), '/home/mam/projects/grp/proj');
  assert.equal(S.seatDir('grp/proj', 2), '/home/mam/.local/share/mam/seats/2/grp/proj');
  assert.equal(S.hubDir('grp/proj'), '/home/mam/.local/share/mam/hubs/grp/proj.git');
  assert.throws(() => S.seatDir('grp/proj', 3), /invalid seat/);
  assert.throws(() => S.seatDir('../x', 2), /invalid project path/);
  const one = S.sessionFor('grp/proj'), two = S.sessionFor('grp/proj', 2);
  assert.deepEqual(S.sessionFor('grp/proj', 1), one); // seat 1 is exactly the old session
  assert.notEqual(one.name, two.name);
  assert.match(two.name, /^claude-grp-proj-[0-9a-f]{8}$/); // the SAME naming rule on the seat's own cwd
  assert.equal(two.cwd, S.seatDir('grp/proj', 2));
  for (const p of ['x/website', 'p', 'a/b/c']) {
    assert.equal(S.projectFromCwd(S.sessionFor(p, 2).cwd), p);
    assert.equal(S.projectFromCwd(S.sessionFor(p, 2).cwd + '/sub/dir'), p + '/sub/dir');
    assert.deepEqual([S.seatFromCwd(S.sessionFor(p, 2).cwd), S.seatFromCwd(S.sessionFor(p).cwd), S.seatFromCwd('')], [2, 1, 1]);
  }
  assert.deepEqual([S.seatNum(2), S.seatNum('2'), S.seatNum(1), S.seatNum('x'), S.seatNum(undefined)], [2, 2, 1, 1, 1]);
});
