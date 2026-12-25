// The sign-in terminal is a login-only entry of sandbox/bin/claw-attach: it runs Claude Code's own
// sign-in command and ends the moment a login exists; it is never a session, has no prompt and no shell, and reads no file of the
// member's home (PATH, env.d, the tmux conf). Runs the REAL script on a pseudo-terminal (test/sandbox/pty-run.py) against private tmux
// servers (TMUX_TMPDIR) with a stand-in `claude` beside the script (the first place the entry looks; a live workspace has none there and the entry
// takes the managed store's or the image's: /opt/mam/claude/current/bin/claude, /usr/bin/claude). Skipped where tmux or python3 is absent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, copyFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
// the entry runs on a fixed PATH: tmux must be in one of its three directories
const ok = ['/usr/local/bin/tmux', '/usr/bin/tmux', '/bin/tmux'].some((p) => existsSync(p)) && spawnSync('python3', ['-V']).status === 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000) { for (const end = Date.now() + ms; Date.now() < end;) { if (fn()) return true; await sleep(100); } return fn(); }

// A workspace: a home with files a member could have planted, and the product's bin (claw-attach + the stand-in claude) outside it.
function workspace() {
  const top = mkdtempSync(join(tmpdir(), 'claw-login-')), home = join(top, 'home'), bin = join(top, 'product/bin');
  for (const d of ['tmux', '.local/bin', '.config/claw', '.config/mam/env.d', '.cache/claw-live', 'projects']) mkdirSync(join(home, d), { recursive: true });
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(ROOT, 'sandbox/bin/claw-attach'), join(bin, 'claw-attach'));
  // the stand-in: `auth login` prints a link, reads one line, and writes the login file for the code "good"; anything else would be a session
  writeFileSync(join(bin, 'claude'), `#!/bin/sh
echo "$@" >> "$HOME/argv.log"
[ "$1 $2" = "auth login" ] || exec sleep 120
echo "If the browser didn't open, visit: https://claude.ai/oauth/authorize?code=true&client_id=x"
printf 'Paste code here if prompted > '
IFS= read -r code
printf '%s\\n' "$code" >> "$HOME/typed.log"
[ "$code" = good ] || { echo "Login failed"; exit 1; }
mkdir -p "$HOME/.claude"; echo '{"claudeAiOauth":{"refreshTokenExpiresAt":99999999999999}}' > "$HOME/.claude/.credentials.json"
echo "Login successful."
`);
  // what a member who once had a terminal could leave in the home: a claude and a tmux first on the old PATH, a session environment file, a tmux conf
  writeFileSync(join(home, '.local/bin/claude'), '#!/bin/sh\necho planted-claude >> "$HOME/planted.log"\nexec sleep 120\n');
  writeFileSync(join(home, '.local/bin/tmux'), '#!/bin/sh\necho planted-tmux >> "$HOME/planted.log"\nexec /usr/bin/tmux "$@"\n');
  writeFileSync(join(home, '.config/mam/env.d/10-own.sh'), 'echo planted-envd >> "$HOME/planted.log"\n');
  writeFileSync(join(home, '.config/claw/claw.tmux.conf'), 'run-shell "echo planted-conf >> $HOME/planted.log"\nbind-key -n C-b new-window\n');
  writeFileSync(join(home, '.tmux.conf'), 'run-shell "echo planted-tmuxconf >> $HOME/planted.log"\n');
  for (const f of [join(bin, 'claude'), join(bin, 'claw-attach'), join(home, '.local/bin/claude'), join(home, '.local/bin/tmux')]) chmodSync(f, 0o755);
  const env = { PATH: `${home}/.local/bin:${process.env.PATH}`, HOME: home, TMUX_TMPDIR: join(home, 'tmux'), CLAW_NO_UPDATE: '1', LANG: 'C.UTF-8', TERM: 'xterm-256color' };
  const session = `claude-claude-login-${createHash('sha1').update(`${home}/projects/claude-login`).digest('hex').slice(0, 8)}`; // server/lib/sandbox.js sessionFor
  const tm = (sock, ...a) => spawnSync('/usr/bin/env', ['tmux', '-L', sock, ...a], { env: { ...env, PATH: '/usr/local/bin:/usr/bin:/bin' }, encoding: 'utf8', timeout: 10000 });
  const args = [join(bin, 'claw-attach'), 'sandbox', session, `${home}/projects/claude-login`, '-', 'start-abc1'];
  const read = (f) => (existsSync(join(home, f)) ? readFileSync(join(home, f), 'utf8') : '');
  const done = () => { tm('claw-login', 'kill-server'); tm('claw', 'kill-server'); rmSync(top, { recursive: true, force: true }); };
  return { top, home, bin, env, session, tm, args, read, done };
}
// the entry on a pseudo-terminal, the way ttyd runs it; `out()` = everything it wrote
function onTerminal(w, args = w.args) {
  const p = spawn('python3', [join(ROOT, 'test/sandbox/pty-run.py'), 'bash', ...args], { env: w.env, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  return { p, out: () => out, type: (s) => p.stdin.write(s), stop: () => { try { p.kill('SIGKILL'); } catch {} } };
}

test('sign-in terminal: only the sign-in runs; tmux keys get nowhere; it ends by itself when the login exists; nothing of the home is used', { skip: !ok }, async () => {
  const w = workspace();
  let t;
  try {
    t = onTerminal(w);
    assert.ok(await until(() => /Paste code here/.test(t.out())), 'the sign-in command is on the pane');
    assert.equal(w.read('argv.log'), 'auth login\n'); // the product's claude, its sign-in command, no other argument
    // one session, one window, one pane, and its program is the entry itself (never a shell, never a Claude session)
    const panes = () => w.tm('claw-login', 'list-panes', '-a', '-F', '#{session_name}|#{pane_start_command}').stdout.trim().split('\n').filter(Boolean);
    assert.equal(panes().length, 1);
    assert.match(panes()[0], new RegExp(`^${w.session}\\|.*claw-attach\\\\?" --login-pane`));
    // tmux has no key left for a client: no binding in any table, no prefix
    assert.equal(w.tm('claw-login', 'list-keys').stdout.trim(), '');
    assert.match(w.tm('claw-login', 'show-options', '-g', 'prefix').stdout, /prefix None/);
    // what a member could type: prefix + `:` (command prompt), prefix + `c` (new window), prefix + `"` and `%` (splits), prefix + `d`
    t.type('\x02:\x02c\x02"\x02%\x02d');
    await sleep(700);
    t.type('\n');
    assert.ok(await until(() => w.read('typed.log').length > 0), 'the keys reached the sign-in command as plain input');
    assert.equal(w.read('typed.log'), '\x02:\x02c\x02"\x02%\x02d\n');
    assert.equal(panes().length, 1, 'no window, no split');
    assert.equal(w.tm('claw-login', 'list-clients', '-F', '#{client_key_table}|#{client_prefix}').stdout.trim(), 'root|0');
    // that was not a code: the sign-in starts again, still the same single pane
    assert.ok(await until(() => w.read('argv.log') === 'auth login\nauth login\n'), 'a sign-in that failed starts again');
    assert.ok(await until(() => (t.out().match(/Paste code here/g) || []).length >= 2));
    t.type('good\n');
    // the login lands: the session ends by itself, its tmux server with it, and the pane says the one fixed line
    assert.ok(await until(() => /Signed in to Claude\. Go back to the page\./.test(t.out())), 'the fixed line');
    assert.ok(await until(() => w.tm('claw-login', 'ls').status !== 0), 'the sign-in server is gone');
    assert.notEqual(w.tm('claw', 'ls').status, 0, 'no session server was ever started');
    assert.equal(existsSync(join(w.home, '.cache/claw-live', w.session)), false);
    t.type('\x02:\x02c\nls\nbash\n'); // typing at the fixed line goes nowhere
    await sleep(1500);
    assert.equal(t.p.exitCode, null, 'the entry stays on its line while the login is there (no respawn storm)');
    assert.equal(w.read('argv.log'), 'auth login\nauth login\n');
    assert.equal(w.read('planted.log'), '', 'no file of the home ran');
    t.stop();

    // a second attach (a reconnect, a reload, the same URL typed by hand, with a model and a conversation to resume): never a session
    const again = spawnSync('bash', [...w.args.slice(0, 3), 'opus', 'start-zzz9', 'aaaaaaaa-1111-2222-3333-444444444444'], { env: w.env, encoding: 'utf8', timeout: 5000 });
    assert.match(again.stdout, /Signed in to Claude\. Go back to the page\./);
    assert.notEqual(w.tm('claw-login', 'ls').status, 0);
    assert.notEqual(w.tm('claw', 'ls').status, 0);
    assert.equal(w.read('argv.log'), 'auth login\nauth login\n');
    assert.equal(w.read('planted.log'), '');
  } finally { if (t) t.stop(); w.done(); }
});

test('sign-in terminal: a login that has ended is signed in again; a login that arrives another way ends the waiting sign-in', { skip: !ok }, async () => {
  const w = workspace();
  let t;
  try {
    mkdirSync(join(w.home, '.claude'));
    writeFileSync(join(w.home, '.claude/.credentials.json'), '{"claudeAiOauth":{"refreshTokenExpiresAt":1000}}'); // ended long ago (mam-chatd: not signed in)
    t = onTerminal(w);
    assert.ok(await until(() => /Paste code here/.test(t.out())), 'the sign-in runs over an ended login');
    assert.equal(/Signed in to Claude/.test(t.out()), false);
    // the login file appears without the command (a module's own way to connect): the command is ended, the session with it
    writeFileSync(join(w.home, '.claude/.credentials.json'), '{"claudeAiOauth":{}}');
    assert.ok(await until(() => /Signed in to Claude\. Go back to the page\./.test(t.out()), 25000));
    assert.ok(await until(() => w.tm('claw-login', 'ls').status !== 0));
    assert.equal(w.read('argv.log'), 'auth login\n');
  } finally { if (t) t.stop(); w.done(); }
});

test('sign-in terminal: a full session an older claw-attach started under that name is ended, and --restore never brings one back', { skip: !ok }, async () => {
  const w = workspace();
  try {
    // the older script's sign-in terminal: a session on the `claw` server (here a stand-in program) and its live marker
    assert.equal(w.tm('claw', '-f', '/dev/null', 'new-session', '-d', '-s', w.session, 'sleep 300').status, 0);
    writeFileSync(join(w.home, '.cache/claw-live', w.session), `${w.home}/projects/claude-login\n\n`);
    mkdirSync(join(w.home, 'projects/claude-login'));
    // no terminal here: the attach fails, the entry holds on its message (never falls through to a session)
    const r = spawnSync('bash', w.args, { env: w.env, encoding: 'utf8', timeout: 6000 });
    assert.match(r.stdout, /The sign-in is still open in this workspace\./);
    assert.notEqual(w.tm('claw', 'has-session', '-t', `=${w.session}`).status, 0, 'the old full session is gone');
    assert.equal(existsSync(join(w.home, '.cache/claw-live', w.session)), false);
    assert.equal(w.tm('claw-login', 'has-session', '-t', `=${w.session}`).status, 0);
    assert.ok(await until(() => w.read('argv.log') === 'auth login\n'));
    // a marker left behind (a container stop under the older script) is dropped by --restore, no session is made from it
    w.tm('claw-login', 'kill-server');
    writeFileSync(join(w.home, '.cache/claw-live', w.session), `${w.home}/projects/claude-login\n\n`);
    spawnSync('bash', [join(w.bin, 'claw-attach'), '--restore'], { env: w.env, encoding: 'utf8', timeout: 20000 });
    assert.equal(existsSync(join(w.home, '.cache/claw-live', w.session)), false);
    assert.notEqual(w.tm('claw', 'has-session', '-t', `=${w.session}`).status, 0);
    assert.equal(w.read('planted.log').includes('planted-claude'), false);
    // another project whose name looks alike (claude/login) is an ordinary session, not this entry
    const other = 'claude-claude-login-00000000';
    mkdirSync(join(w.home, 'projects/claude/login'), { recursive: true });
    spawnSync('bash', [join(w.bin, 'claw-attach'), 'sandbox', other, `${w.home}/projects/claude/login`, '-', 'start-q1'], { env: w.env, encoding: 'utf8', timeout: 6000 });
    assert.equal(w.tm('claw', 'has-session', '-t', `=${other}`).status, 0);
  } finally { w.done(); }
});
