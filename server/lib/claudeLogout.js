// claudeLogout.js: ⚙ Settings "Log out of Claude" - a separate action from the app's log out (2026-10-30: the app
// sign-out protects the app while sandbox sessions keep running). The member's Claude login lives only in their sandbox
// (/home/mam/.claude/.credentials.json), so this DELETES that file there (never reads it) and stops the warm chat bridges
// holding the token in memory. A stopped sandbox can't be reached: the request is kept as user_kv `_mam_claude_logout`
// (ISO stamp) and flushed the next time the status route or a chat turn finds the task up; until then the member counts
// as signed out (`_mam_claude_login` false). claudeSessions() is the pre-flight survey behind the settings warning.
import { delUserKv, getUserKv, setUserKv } from './db.js';
import { memberMode } from './chatd.js';
import { exec as _e, tmuxSessions } from './exec.js';
import { LOGIN_PROJECT, SANDBOX_HOME, projectFromCwd, sessionFor } from './sandbox.js';
import { chatdAttention, chatdStatus } from '../chat/remote.js';

const flushing = new Set(); // uids with an exec in flight (the wizard polls every 3 s; one exec at a time)

export const claudeLogoutPending = (uid) => !!getUserKv(uid, '_mam_claude_logout', null);

// Record the sign-out and try to carry it out now. Never throws. -> true = done in the sandbox, false = pending.
export async function requestClaudeLogout(uid) {
  if (!memberMode() || !uid) return true;
  const at = new Date().toISOString();
  setUserKv(uid, '_mam_claude_logout', at);
  setUserKv(uid, '_mam_claude_login', { logged_in: false, at });
  delUserKv(uid, '_mam_login_closed'); // the next login gets its sign-in terminal closed again
  return flushClaudeLogout(uid).catch(() => false);
}

// What would a Claude sign-out cut off? -> { running, exact, sessions:[{name, project, state}], chats_busy }.
// sessions = the member's claude-* terminal sessions whose pane is running Claude (not a bare shell), minus the sign-in
// terminal itself; state = the claw-attention hook's working|asking|idle ('' unknown). exact=false when the exec channel
// failed and the list is the attention files alone (they can outlive their session).
const SHELLS = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', '']);
export async function claudeSessions(uid) {
  const att = await chatdAttention(uid);
  const st = await chatdStatus(uid);
  if (!st.running) return { running: false, exact: true, sessions: [], chats_busy: 0 };
  const stateOf = new Map(att.sessions.map((a) => [a.key, a.state]));
  const login = sessionFor(LOGIN_PROJECT).name;
  const live = await tmuxSessions(uid);
  const project = (n, cwd) => projectFromCwd(cwd) || n.replace(/^claude-/, '').replace(/-[0-9a-f]{8}$/, ''); // the cwd is exact for nested paths; the name is the fallback
  const sessions = live
    ? live.filter((t) => t.name !== login && !SHELLS.has(t.cmd)).map((t) => ({ name: t.name, project: project(t.name, t.cwd), state: stateOf.get(t.name) || '' }))
    : att.sessions.filter((a) => a.key !== login).map((a) => ({ name: a.key, project: project(a.key), state: a.state }));
  let busy = 0;
  try { busy = (st.chats || []).filter((c) => c.busy).length; } catch { /* older chatd */ }
  return { running: true, exact: !!live, sessions, chats_busy: busy };
}

// Carry out a pending sign-out in the RUNNING task. true = done (or nothing pending); false = still pending.
export async function flushClaudeLogout(uid) {
  if (!claudeLogoutPending(uid)) return true;
  if (flushing.has(uid)) return false;
  flushing.add(uid);
  try {
    await _e(`rm -f ${SANDBOX_HOME}/.claude/.credentials.json\npkill -f bp-claude-bridge || true`, uid);
    delUserKv(uid, '_mam_claude_logout');
    return true;
  } catch { return false; } finally { flushing.delete(uid); }
}
