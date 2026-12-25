// sandbox.js: the member sandbox as the rest of the app sees it - the virtual claw host `sandbox`, the session naming rule,
// and the runtime (lib/runtime/: one docker container per member, docs/design/portable-runtime.md) re-exported under one roof.
import { createHash } from 'node:crypto';
import { configured, provision } from './runtime/index.js';
import { delUserKv, getUserKv, setUserKv } from './db.js';

// "This member's sandbox is being restarted on purpose" (cli.js `sandbox restart`): user kv `_mam_sandbox_updating` {at}, set before
// the stop and cleared once the new container answers. The SPA asks `GET claw/sandbox/updating` when a terminal loses its connection
// and, while this is true, covers the pane with "Updating your workspace" instead of ttyd's raw reconnect prompt, then reloads the
// terminal itself. Self-expiring (UPDATING_TTL_S) so a crashed restart can never leave the cover up.
export const UPDATING_TTL_S = 180;
export const markUpdating = (uid) => setUserKv(uid, '_mam_sandbox_updating', { at: Math.floor(Date.now() / 1000) });
export const clearUpdating = (uid) => delUserKv(uid, '_mam_sandbox_updating');
export function isUpdating(uid, now = Math.floor(Date.now() / 1000)) {
  const u = getUserKv(uid, '_mam_sandbox_updating', null);
  return !!u && now - (Number(u.at) || 0) <= UPDATING_TTL_S;
}

export { configured, describe, ensure, stop, running, images, preflight } from './runtime/index.js';

export const SANDBOX_HOST = 'sandbox'; // the virtual host name the SPA sees
export const SANDBOX_HOME = '/home/mam';

// Eager provisioning after email verification: fire and forget, never blocks or fails the caller.
export function provisionSoon(uid) {
  if (!configured()) return null;
  return provision(uid).catch((e) => { console.error(`provisioning sandbox for uid=${uid} failed: ${e.message}`); });
}

// The Connect Claude step's sign-in terminal is a session of this pseudo-project. It is plumbing, never a project or a mind:
// kept out of project lists, the sessions list, minds and bp_project_hosts, and closed once the login lands (clawLive.closeLoginSession).
export const LOGIN_PROJECT = 'claude-login';

// A project's full path as a sandbox directory (W3): /home/mam/projects/<fullPath>, nested like
// ~/development/<fullPath> on the LAN, so a/website and b/website never collide. Strict by construction: 1..MAX_DEPTH segments,
// each starts with an alphanumeric (no ".." and no dot-leading segment) and uses [A-Za-z0-9._-] only; no empty segment, no "//".
export const MAX_PROJECT_DEPTH = 6;
export const MAX_PATH_CHARS = 300;
const MAX_SEGMENT_BYTES = 240; // a file name is at most 255 bytes: room for a "-NN" suffix and ".git"
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
// Letters and digits of any script, NFC, marks inside a word. ALWAYS accepted, whatever MAM_NATIVE_FOLDER_NAMES says: the switch only gates
// what the generator MAKES (lib/folderName.js); turning it off must never lock a member out of the folders made while it was on.
// Characters that print as nothing (variation selectors, joiners, Hangul fillers: Default_Ignorable_Code_Point) are never part of a name:
// "日\uFE0F本" and "日本" would be two folders that look the same.
const NATIVE_SEGMENT = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}._-]{0,99}$/u;
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\u115f\u1160\u3164\uffa0]/u;
const segmentOk = (s) => SEGMENT.test(s) || (NATIVE_SEGMENT.test(s) && !INVISIBLE.test(s) && s === s.normalize('NFC') && Buffer.byteLength(s) <= MAX_SEGMENT_BYTES);
export function validProjectPath(p) {
  if (typeof p !== 'string' || p.length > MAX_PATH_CHARS) return false;
  const segs = p.split('/');
  return segs.length <= MAX_PROJECT_DEPTH && segs.every(segmentOk);
}
// Why a path is refused, in the member's words (a folder the tree gives a task: its name, how deep it sits, how long the whole path is).
export function pathProblem(p) {
  const s = String(p ?? ''), segs = s.split('/');
  if (segs.length > MAX_PROJECT_DEPTH) return `This task sits ${segs.length} levels deep, and folders can go ${MAX_PROJECT_DEPTH} deep: move it higher up in the tree and try again.`;
  if (s.length > MAX_PATH_CHARS) return `The folder names of this task and the tasks above it add up to ${s.length} characters (at most ${MAX_PATH_CHARS}): give one of them a shorter name and try again.`;
  return 'A name in this path does not give a usable folder name: give the task a name with letters or digits and try again.';
}

// The SECOND SEAT (2026-11-27, docs/design/second-seat.md): a project's second top-level session works in its OWN full clone of the repo,
// OUTSIDE the projects root so project discovery never lists it as a project. This is the ONE place the server derives the paths (the
// sandbox side is seat_dir()/hub_dir() in sandbox/bin/mam-ops; keep in step). Seat 1 is the project directory itself. A project with no
// remote gets a bare hub at hubDir() for the two clones to share.
export const SEATS_ROOT = `${SANDBOX_HOME}/.local/share/mam/seats`;
export const HUBS_ROOT = `${SANDBOX_HOME}/.local/share/mam/hubs`;
export const validSeat = (n) => n === 1 || n === 2;
export const seatNum = (v) => (Number(v) === 2 ? 2 : 1); // a client's `seat` field: anything but 2 is seat 1
export function seatDir(project, seat = 1) {
  if (!validProjectPath(project)) throw new Error('invalid project path');
  if (!validSeat(seat)) throw new Error('invalid seat');
  return seat === 1 ? `${SANDBOX_HOME}/projects/${project}` : `${SEATS_ROOT}/${seat}/${project}`;
}
export function hubDir(project) {
  if (!validProjectPath(project)) throw new Error('invalid project path');
  return `${HUBS_ROOT}/${project}.git`;
}

// mam_sandbox_session(): claw session name (`claude-<segments joined by "-">-<8hex sha1(cwd)>`; the hash keeps a/b-c and a-b/c
// apart, and a top-level project keeps its pre-W3 name) + cwd under /home/mam/projects. Seat 2 uses the same rule on its own cwd
// (seatDir), so it gets its own name with no new naming scheme.
export function sessionFor(project, seat = 1) {
  const cwd = seatDir(project, seat);
  return { name: `claude-${project.replace(/\//g, '-').replace(/[^A-Za-z0-9._-]/g, '')}-${createHash('sha1').update(cwd).digest('hex').slice(0, 8)}`, cwd };
}

// bp_claw_project_from_cwd(): a session's cwd -> the project's full path. Sandbox projects are EXACT (the whole path under
// /home/mam/projects, checked first so a project literally named development/x is not misread); LAN-style clones live at
// <home>/development/<project>. A second-seat clone (SEATS_ROOT/2/<project>) maps to its project too; seatFromCwd says which seat.
export function projectFromCwd(cwd) {
  const c = String(cwd || '');
  const seats = SEATS_ROOT + '/2/';
  if (c.startsWith(seats)) return c.slice(seats.length).replace(/^\/+|\/+$/g, '');
  const pre = SANDBOX_HOME + '/projects/';
  if (c.startsWith(pre)) return c.slice(pre.length).replace(/^\/+|\/+$/g, '');
  const i = c.indexOf('/development/');
  return i !== -1 ? c.slice(i + '/development/'.length).replace(/^\/+|\/+$/g, '') : '';
}
// 2 when the cwd is inside a second-seat clone, else 1.
export const seatFromCwd = (cwd) => (String(cwd || '').startsWith(SEATS_ROOT + '/2/') ? 2 : 1);
