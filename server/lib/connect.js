// connect.js: the pairing of "Connect a computer" (docs/design/connect-computer.md, piece 1), no HTTP in it. The member asks for a ONE-TIME CODE
// (createCode: 15 min, single use, at most 5 live per member; only its sha256 is stored) and pastes the line it forms on their computer; the
// public route GET /c/<code>.ps1 (routes/connect.js) redeems it (redeemCode): that creates the `machines` row and a 32-byte agent token
// (stored as sha256 only; the installer script is the one place it is ever shown). The installer then registers the machine
// (registerMachine: the ssh alias, user, port and sshd host key), and the relay (lib/relay.js) authenticates its agent with machineForToken.
// A machine row with no name is "not registered yet" and is invisible everywhere (list, relay) and purged after an hour.
// Every field that ends up in the sandbox's ssh config is validated here AND again in mam-ops connect_sync.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { all, get, run } from './db.js';
import { ApiError } from './posts.js';
import { limitsOf } from './tiers.js';

export const MACHINE_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const OSES = ['windows', 'mac', 'linux'];
const PUBKEY = /^ssh-ed25519 [A-Za-z0-9+/=]+( [\x21-\x7e]+)?$/;
const SSH_USER = /^[A-Za-z0-9._ -]{1,64}$/;
const HOST_KEY = [/^ssh-(ed25519|rsa) [A-Za-z0-9+/=]+$/, /^ecdsa-sha2-nistp(256|384|521) [A-Za-z0-9+/=]+$/];
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const CODE_S = 15 * 60;
const MAX_CODES = 5;
const SHORT_LEN = 6;
const TRIES = 10; // wrong short codes per client IP per window
const TRIES_S = 15 * 60;
const UNREGISTERED_S = 3600;

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
const same = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
// long_code column: the long code XORed with sha256 of the short one, so the table never holds it in clear (the hash-only rule);
// the right short code opens it (the same function closes and opens).
const mask = (short, text) => { const k = createHash('sha256').update(`mam-short:${short}`).digest(); return Buffer.from(Array.from(Buffer.from(text, 'latin1'), (b, i) => b ^ k[i % k.length])); };
const bad = (msg) => new ApiError(400, 'bp_connect_bad', msg);

// A model server's address as seen FROM its machine: host = hostname / IPv4 / localhost (letters, digits, dots, hyphens; never a shell or URL
// character), port 1-65535. Anything else is a 422; the value ends up inside an authorized_keys option and an ssh -L spec, so it is held to this.
const HOST_LABEL = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
export const MAX_MODELS = 8; // model connections per member (the sandbox's local ports are 21000 + id)
export function parseTarget(raw) {
  const m = /^([A-Za-z0-9.-]{1,253}):([0-9]{1,5})$/.exec(String(raw ?? ''));
  const port = m ? Number(m[2]) : 0;
  if (!m || !m[1].split('.').every((l) => HOST_LABEL.test(l)) || port < 1 || port > 65535) throw new ApiError(422, 'bp_connect_target', 'Give the address as host:port, for example localhost:11434.');
  return { host: m[1], port };
}

export function createCode(uid, os, pubkey, { purpose = 'computer', target = '' } = {}) {
  if (!OSES.includes(os)) throw bad('Unknown operating system.');
  if (!PUBKEY.test(String(pubkey || ''))) throw bad('Bad public key.');
  if (!['computer', 'model'].includes(purpose)) throw bad('Unknown purpose.');
  let tgt = '';
  if (purpose === 'model') { const t = parseTarget(target); tgt = `${t.host}:${t.port}`; }
  const t = now();
  run('DELETE FROM connect_codes WHERE expires <= :t', { t });
  run('DELETE FROM machines WHERE name = \'\' AND created < :t', { t: t - UNREGISTERED_S });
  const code = Array.from({ length: 20 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  const expires = t + CODE_S;
  // The short alias (6 chars, same alphabet) lets a member type the code on another PC; it resolves to the long code (long_code holds it for the 15 minutes).
  let short = '';
  for (let tries = 0; ; tries++) {
    short = Array.from({ length: SHORT_LEN }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    if (!get('SELECT 1 AS x FROM connect_codes WHERE short_hash = :s', { s: sha(short) }) || tries > 20) break;
  }
  run('INSERT INTO connect_codes (code_hash, uid, os, pubkey, expires, short_hash, long_code, purpose, target) VALUES (:h, :uid, :os, :pubkey, :expires, :s, :lc, :purpose, :tgt)', { h: sha(code), uid, os, pubkey, expires, s: sha(short), lc: mask(short, code).toString('hex'), purpose, tgt });
  run('DELETE FROM connect_codes WHERE uid = :uid AND code_hash NOT IN (SELECT code_hash FROM connect_codes WHERE uid = :uid ORDER BY expires DESC, rowid DESC LIMIT :n)', { uid, n: MAX_CODES });
  return { code, expires, short: `${short.slice(0, 3)}-${short.slice(3)}`.toUpperCase() };
}

// Single use: the row is consumed whatever happens next, except by a link of the wrong OS (the right one still works).
// redeem = { reason: 'invalid' | 'limit' } or the machine; redeemCode = the same with null for every refusal.
export function redeem(code, os = '') {
  if (!/^[a-z0-9]{20}$/.test(String(code || ''))) return { reason: 'invalid' };
  const h = sha(code);
  const row = get('SELECT * FROM connect_codes WHERE code_hash = :h', { h });
  if (!row || (os && ![].concat(os).includes(row.os))) return { reason: 'invalid' }; // os: one system or a list (the .sh door takes mac and linux)
  run('DELETE FROM connect_codes WHERE code_hash = :h', { h });
  if (row.expires <= now()) return { reason: 'invalid' };
  const model = row.purpose === 'model';
  const max = limitsOf(row.uid).machines;
  if (model ? countModels(row.uid) >= MAX_MODELS : max > 0 && get('SELECT COUNT(*) AS n FROM machines WHERE uid = :uid AND name != \'\' AND shell = 1', { uid: row.uid }).n >= max) return { reason: 'limit' };
  const token = randomBytes(32).toString('hex');
  const t = now();
  const r = run('INSERT INTO machines (uid, os, token_hash, created, shell) VALUES (:uid, :os, :th, :t, :shell)', { uid: row.uid, os: row.os, th: sha(token), t, shell: model ? 0 : 1 });
  let target = '';
  if (model) { // the connection row exists from the start; it shows up once the installer has registered the machine (name != '')
    const tg = parseTarget(row.target);
    run('INSERT INTO models_conn (uid, machine_id, target_host, target_port, created) VALUES (:uid, :m, :h, :p, :t)', { uid: row.uid, m: r.id, h: tg.host, p: tg.port, t });
    target = `${tg.host}:${tg.port}`;
  }
  return { machineId: r.id, uid: row.uid, os: row.os, token, pubkey: row.pubkey, purpose: model ? 'model' : 'computer', target };
}
// Does this code (long, os-matching) exist and still live? Reads only: the .cmd download must not consume it.
export function peekCode(code, os = '') {
  if (!/^[a-z0-9]{20}$/.test(String(code || ''))) return false;
  const row = get('SELECT os, expires FROM connect_codes WHERE code_hash = :h', { h: sha(code) });
  return !!row && row.expires > now() && (!os || [].concat(os).includes(row.os));
}

// The short alias -> the long code (not consumed), or null. Case, hyphens and spaces are ignored. Wrong guesses are counted per client
// IP in the throttle table (TRIES per TRIES_S, then { limited: true }); a right one does not count.
export function resolveShort(input, ip) {
  const key = `cshort:${String(ip || '')}`;
  const r = get('SELECT * FROM throttle WHERE key = :k', { k: key });
  const live = !!r && r.until > now();
  if (live && r.fails >= TRIES) return { limited: true };
  const s = String(input || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const row = s.length === SHORT_LEN ? get('SELECT long_code, expires FROM connect_codes WHERE short_hash = :s', { s: sha(s) }) : null;
  if (row && row.long_code && row.expires > now()) return { code: mask(s, Buffer.from(row.long_code, 'hex').toString('latin1')).toString('latin1') };
  run(`INSERT INTO throttle (key, fails, until) VALUES (:k, :f, :u)
       ON CONFLICT (key) DO UPDATE SET fails = excluded.fails, until = excluded.until`, { k: key, f: (live ? r.fails : 0) + 1, u: live ? r.until : now() + TRIES_S });
  return null;
}
export const redeemCode = (code, os = '') => { const r = redeem(code, os); return r.reason ? null : r; };

const countModels = (uid) => get('SELECT COUNT(*) AS n FROM models_conn WHERE uid = :uid', { uid }).n;
const byToken = (machineId, token) => {
  const row = get('SELECT * FROM machines WHERE id = :id', { id: Number(machineId) || 0 });
  const bearer = String(token || '');
  return row && bearer && same(sha(bearer), row.token_hash) ? row : null;
};

// The ssh alias from a free-text name: lower-case letters, digits and single hyphens, at most 31 characters ('' when nothing is left).
const slugName = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 31).replace(/-+$/g, '');
// `base`, or base-2, base-3 ... when the member already has another machine of that name. A machine is never "another" to itself, nor to
// the systems of its own computer (`ownName`: the rows that share the name being renamed).
function uniqueName(uid, id, base, ownName = '') {
  const taken = new Set(all('SELECT name FROM machines WHERE uid = :uid AND id != :id AND name != :own', { uid, id, own: ownName }).map((r) => r.name));
  let final = base;
  for (let n = 2; taken.has(final); n++) final = `${base.slice(0, 31 - String(n).length - 1).replace(/-+$/g, '')}-${n}`;
  return final;
}
const flavorOf = (f) => String(f ?? '').toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 32);
// One computer can boot several operating systems under ONE host name (2026-12-17: `ssh <name>` reaches whichever system is up). Each
// system is its own machines row (own token, host key, user, port, shell), and the rows of one computer share the name. Two rows are
// the same computer when both know the hardware id and it is equal; when one of them does not, when the systems differ (another os,
// or two Linux distributions).
const sameComputer = (a, b) => (a.hw_hash && b.hw_hash ? a.hw_hash === b.hw_hash
  : a.os !== b.os || (a.os === 'linux' && b.os === 'linux' && !!a.flavor && !!b.flavor && a.flavor !== b.flavor));

// `shell` = what the installer saw answer ssh on that machine ('cmd' | 'powershell' | 'unix'); the workspace's own sign-in probe (probeMachine)
// overwrites it. `hw` = sha256 hex of the computer's hardware id: a first registration whose hw matches another machine of the same member
// is the SAME computer set up again (Windows reinstalled): it takes that entry's name and place (-> replaced: { id, name }; the caller moves
// the projects' attachments and closes the old agent socket), instead of appearing next to it as name-2.
export const LOGIN_SHELLS = ['cmd', 'powershell', 'unix'];
export function registerMachine(machineId, token, { name, ssh_user, ssh_port, host_key, shell, hw, flavor } = {}) { // flavor: a Linux's distribution id (/etc/os-release ID), stored: it tells two Linux systems of one computer apart
  const row = byToken(machineId, token);
  if (!row) throw new ApiError(401, 'bp_connect_auth', 'bad credential');
  const user = String(ssh_user ?? '');
  const port = Number(ssh_port ?? 22);
  const key = String(host_key ?? '');
  if (!SSH_USER.test(user)) throw bad('Bad user name.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('Bad port.');
  if (!HOST_KEY.some((re) => re.test(key))) throw bad('Bad host key.');
  const loginShell = LOGIN_SHELLS.includes(shell) ? shell : '';
  const hwHash = /^[0-9a-f]{64}$/.test(String(hw ?? '')) ? String(hw) : '';
  const fl = row.os === 'linux' ? flavorOf(flavor) : '';
  // a. the same system set up again: same hardware, shell column, os and (a Linux) distribution: it takes that row's name and place
  const old = !row.name && hwHash ? get('SELECT id, name FROM machines WHERE uid = :uid AND id != :id AND name != \'\' AND hw_hash = :hw AND shell = :shell AND os = :os AND (os != \'linux\' OR flavor = :fl) ORDER BY id DESC LIMIT 1', { uid: row.uid, id: row.id, hw: hwHash, shell: row.shell, os: row.os, fl }) : null;
  if (old) {
    run('UPDATE models_conn SET machine_id = :n WHERE machine_id = :o', { n: row.id, o: old.id });
    run('DELETE FROM machines WHERE id = :o', { o: old.id });
  }
  const base = slugName(name) || 'computer';
  // b. another system of the same computer (a row of that name that is the same computer) joins it under the same name; c. else name, name-2 ...
  const sibling = !row.name && !old && all('SELECT os, hw_hash, flavor FROM machines WHERE uid = :uid AND id != :id AND name = :n AND shell = :shell', { uid: row.uid, id: row.id, n: base, shell: row.shell })
    .some((c) => sameComputer(c, { os: row.os, hw_hash: hwHash, flavor: fl }));
  const final = row.name || (old ? old.name : sibling ? base : uniqueName(row.uid, row.id, base));
  run(`UPDATE machines SET name = :name, ssh_user = :user, ssh_port = :port, host_key = :key, last_seen = :t, hw_hash = :hw, flavor = :fl,
       login_shell = :ls, env_empty = '', probed_at = 0, probe_error = '' WHERE id = :id`, { name: final, user, port, key, t: now(), hw: hwHash, fl, ls: loginShell, id: row.id });
  return { name: final, uid: row.uid, replaced: old ? { id: old.id, name: old.name } : null, sibling: !!sibling };
}

// The workspace signs in to one of the member's computers and says what answered (mam-ops connect_probe): the real end-to-end check
// (relay, agent, sshd, key) and the facts context.md states about the shell. -> null when there is nothing to say (not their computer, a
// workspace not running or not able to run the op yet), else { signed_in, error, changed } with the row updated.
// `changed` = the shell or the empty variables differ from what was stored: the caller refreshes the projects' context.md.
// Two callers at once (the agent's connect and the installer's check) share one probe and one answer.
const probingMachines = new Map();
export function probeMachine(uid, id) {
  const key = Number(id) || 0;
  if (!probingMachines.has(key)) probingMachines.set(key, probeOnce(uid, key).finally(() => probingMachines.delete(key)));
  return probingMachines.get(key);
}
async function probeOnce(uid, id) {
  const m = get('SELECT id, name, login_shell, env_empty FROM machines WHERE id = :id AND uid = :uid AND name != \'\' AND shell = 1', { id: Number(id) || 0, uid });
  if (!m) return null;
  {
    const { projectBridge } = await import('./bridge.js');
    let r;
    try {
      await syncMachines(uid); // the ssh Host block must be there before ssh can use it
      r = await projectBridge({ op: 'connect_probe', host: 'sandbox', name: m.name }, uid);
    } catch { return null; }
    if (!r || typeof r.signed_in !== 'boolean') return null;
    if (!r.signed_in) {
      run('UPDATE machines SET probed_at = :t, probe_error = :e WHERE id = :id', { t: now(), e: String(r.error || 'sign-in failed').replace(/[^\x20-\x7e]/g, ' ').slice(0, 200), id: m.id });
      return { signed_in: false, error: String(r.error || 'sign-in failed'), changed: false };
    }
    const ls = LOGIN_SHELLS.includes(r.shell) ? r.shell : m.login_shell; // an answer we could not read keeps what the installer saw
    const empty = (Array.isArray(r.env_empty) ? r.env_empty : []).filter((n) => ['TEMP', 'TMP', 'USERPROFILE'].includes(n)).join(',');
    run('UPDATE machines SET login_shell = :ls, env_empty = :ee, probed_at = :t, probe_error = \'\' WHERE id = :id', { ls, ee: empty, t: now(), id: m.id });
    return { signed_in: true, error: '', changed: ls !== m.login_shell || empty !== m.env_empty };
  }
}

export function machineForToken(machineId, token) {
  const row = byToken(machineId, token);
  return row && row.name ? row : null;
}
// The member's COMPUTERS (shell machines). A model-only machine is not one: it is in listAllMachines (the ssh config) and listModels.
export const listMachines = (uid) => all('SELECT id, name, os, flavor, ssh_user, ssh_port, host_key, created, last_seen, login_shell, env_empty, probed_at, probe_error FROM machines WHERE uid = :uid AND name != \'\' AND shell = 1 ORDER BY id', { uid });
const listAllMachines = (uid) => all('SELECT id, name, os, flavor, ssh_user, ssh_port, host_key, shell, created, last_seen FROM machines WHERE uid = :uid AND name != \'\' ORDER BY id', { uid });
export function removeMachine(uid, id) {
  const row = get('SELECT * FROM machines WHERE id = :id AND uid = :uid', { id: Number(id) || 0, uid });
  if (row) run('DELETE FROM machines WHERE id = :id', { id: row.id });
  return row || null;
}
// Rename a computer (the ssh alias): same slug and per-member uniqueness as registerMachine; null = not theirs. `id` is any one of its
// systems: all the rows that share its name are renamed together (one computer). -> { id, old, name }.
export function renameMachine(uid, id, name) {
  const row = get('SELECT * FROM machines WHERE id = :id AND uid = :uid AND name != \'\' AND shell = 1', { id: Number(id) || 0, uid });
  if (!row) return null;
  const base = slugName(typeof name === 'string' ? name : '');
  if (!base) throw new ApiError(422, 'bp_connect_name', 'Give the computer a name with letters or digits.');
  const final = uniqueName(uid, row.id, base, row.name);
  run('UPDATE machines SET name = :name WHERE uid = :uid AND name = :old AND shell = 1', { name: final, uid, old: row.name });
  return { id: row.id, old: row.name, name: final };
}
// The ids of every system of the computer that machine `id` belongs to (its own id when it is the only one), sorted.
export function systemIds(uid, id) {
  const row = get('SELECT name FROM machines WHERE id = :id AND uid = :uid AND name != \'\'', { id: Number(id) || 0, uid });
  return row ? all('SELECT id FROM machines WHERE uid = :uid AND name = :n ORDER BY id', { uid, n: row.name }).map((r) => r.id) : [];
}
export const touchMachine = (id) => { run('UPDATE machines SET last_seen = :t WHERE id = :id', { t: now(), id }); };

// ---- Connect a model (docs/design/connect-model.md): models_conn rows ----
// One row per connected model server. The connection's name is its machine's name ("name:port" when the machine serves more than one).
// Rows whose machine has not registered yet (the installer is still running) are invisible, like an unregistered machine.
const safeJson = (t) => { try { const v = JSON.parse(t); return Array.isArray(v) ? v : []; } catch { return []; } };
export function listModels(uid) {
  const rows = all(`SELECT c.id, c.machine_id, c.target_host, c.target_port, c.runtime, c.models_json, c.checked_at, c.created, m.name AS machine, m.shell
                    FROM models_conn c JOIN machines m ON m.id = c.machine_id WHERE c.uid = :uid AND m.name != '' ORDER BY c.id`, { uid });
  const per = new Map();
  for (const r of rows) per.set(r.machine_id, (per.get(r.machine_id) || 0) + 1);
  return rows.map((r) => ({ id: r.id, machine_id: r.machine_id, machine: r.machine, shell: !!r.shell, name: per.get(r.machine_id) > 1 ? `${r.machine}:${r.target_port}` : r.machine,
    host: r.target_host, port: r.target_port, target: `${r.target_host}:${r.target_port}`, runtime: r.runtime, models: safeJson(r.models_json), checked_at: r.checked_at }));
}
export const modelById = (uid, id) => listModels(uid).find((m) => m.id === Number(id)) || null;
// Way 1: the model runs on one of the member's connected computers (their key already allows the forward). null = not their computer.
export function addModel(uid, machineId, target) {
  const tg = parseTarget(target);
  const m = get('SELECT id, name, shell FROM machines WHERE id = :id AND uid = :uid AND name != \'\'', { id: Number(machineId) || 0, uid });
  if (!m) return null;
  if (!m.shell) throw new ApiError(422, 'bp_connect_shell', 'That connection only reaches the model address it was set up for.');
  const have = get('SELECT id FROM models_conn WHERE machine_id = :m AND target_host = :h AND target_port = :p', { m: m.id, h: tg.host, p: tg.port });
  if (have) return have.id;
  if (countModels(uid) >= MAX_MODELS) throw new ApiError(422, 'bp_connect_limit', `You can connect up to ${MAX_MODELS} model servers. Remove one first.`);
  return run('INSERT INTO models_conn (uid, machine_id, target_host, target_port, created) VALUES (:uid, :m, :h, :p, :t)', { uid, m: m.id, h: tg.host, p: tg.port, t: now() }).id;
}
export function setModelProbe(id, runtime, models) {
  run('UPDATE models_conn SET runtime = :rt, models_json = :mj, checked_at = :t WHERE id = :id', { rt: runtime === 'openai' ? 'openai' : 'ollama', mj: JSON.stringify(models), t: now(), id });
}
// Removes one connection; a model-only machine goes with its last one. -> the removed machine's name when the machine went too, else ''.
export function removeModel(uid, id) {
  const row = get('SELECT c.id, c.machine_id, m.name, m.shell FROM models_conn c JOIN machines m ON m.id = c.machine_id WHERE c.id = :id AND c.uid = :uid', { id: Number(id) || 0, uid });
  if (!row) return null;
  run('DELETE FROM models_conn WHERE id = :id', { id: row.id });
  let machine = '';
  if (!row.shell && !get('SELECT 1 AS x FROM models_conn WHERE machine_id = :m', { m: row.machine_id })) { run('DELETE FROM machines WHERE id = :m', { m: row.machine_id }); machine = row.name; }
  return { machine };
}

// What the sandbox needs to write the OpenCode config and run the forwards (mam-ops connect_sync -> mam-model sync).
const modelsForSync = (uid) => listModels(uid).map((m) => ({ id: m.id, name: m.name, machine: m.machine, host: m.host, port: m.port, runtime: m.runtime, models: m.models }));

// Write the member's machines into their sandbox's ssh config (mam-ops connect_sync). Callers treat it as best effort.
// Model-only machines are included (the forward needs the ssh Host block); the key they installed allows nothing but that forward.
export async function syncMachines(uid) {
  const { projectBridge } = await import('./bridge.js'); // lazy: bridge.js pulls in the sandbox runtime
  // One entry per host name: the systems of one computer share a Host block (user and port of the most recently seen row) and each
  // contributes its host key to known_hosts, so ssh accepts whichever system answers.
  const groups = new Map();
  for (const m of listAllMachines(uid)) { if (!groups.has(m.name)) groups.set(m.name, []); groups.get(m.name).push(m); }
  const machines = [...groups.values()].map((rows) => {
    const top = rows.reduce((a, b) => (b.last_seen >= a.last_seen ? b : a));
    return { name: top.name, ssh_user: top.ssh_user, ssh_port: top.ssh_port, host_key: top.host_key, ...(rows.length > 1 ? { host_keys: rows.map((r) => r.host_key) } : {}) };
  });
  return projectBridge({ op: 'connect_sync', host: 'sandbox', machines, models: modelsForSync(uid) }, uid);
}

// Ask the sandbox to discover what a connection serves (mam-ops model_probe -> mam-model probe) and store it. Throws the bridge's plain reason
// (machine offline, nothing answering) and leaves the last known list alone. One probe per connection at a time.
export const MODEL_ID = /^[A-Za-z0-9._:/-]{1,100}$/;
const probing = new Set();
export const isProbing = (id) => probing.has(Number(id));
export async function probeModel(uid, id) {
  const m = modelById(uid, id);
  if (!m) return null;
  if (probing.has(m.id)) throw new ApiError(409, 'bp_connect_busy', 'Already checking that model server.');
  probing.add(m.id);
  try {
    const { projectBridge } = await import('./bridge.js');
    const r = await projectBridge({ op: 'model_probe', host: 'sandbox', conn: m.id }, uid);
    const models = (Array.isArray(r.models) ? r.models : []).filter((x) => x && MODEL_ID.test(String(x.id)))
      .map((x) => ({ id: String(x.id), ctx: Number.isInteger(x.ctx) && x.ctx >= 1024 && x.ctx <= 10_000_000 ? x.ctx : 32768 }));
    setModelProbe(m.id, r.runtime, models);
    await syncMachines(uid); // the sandbox's OpenCode config is written from the model list: without this second sync it stays empty and no session can start (found on the first real connection, 2026-12-07)
    return { runtime: r.runtime, models };
  } finally { probing.delete(m.id); }
}
