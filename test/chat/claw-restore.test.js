// claw-attach live markers + --restore (sandbox/bin/claw-attach, sandbox/tmux/claw.tmux.conf): a session the script creates leaves
// ~/.cache/claw-live/<session>; an orderly end removes it (tmux session-closed hook); a killed tmux server (= a container stop)
// leaves it, and `claw-attach --restore` brings that session back, resuming its own interactive conversation by id (a fresh session when it has none; never `--continue`).
// Runs the REAL script against a private tmux server (TMUX_TMPDIR) and a fake `claude`; skipped where tmux is absent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, copyFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000) { for (const end = Date.now() + ms; Date.now() < end;) { if (fn()) return true; await sleep(100); } return fn(); }

test('claw-attach: live markers survive a killed tmux server and --restore continues those sessions only', { skip: !hasTmux }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'claw-restore-'));
  const env = { PATH: process.env.PATH, HOME: home, TMUX_TMPDIR: join(home, 'tmux'), CLAW_NO_UPDATE: '1', LANG: 'C.UTF-8' };
  const run = (cmd, args) => spawnSync(cmd, args, { env, encoding: 'utf8', timeout: 20000 });
  const tmux = (...a) => run('tmux', ['-L', 'claw', ...a]);
  try {
    for (const d of ['tmux', '.local/bin', '.config/claw', 'projects/a', 'projects/b', 'projects/c', '.claude/projects/' + `${home}/projects/a`.replace(/[/.]/g, '-')]) mkdirSync(join(home, d), { recursive: true });
    copyFileSync(join(ROOT, 'sandbox/tmux/claw.tmux.conf'), join(home, '.config/claw/claw.tmux.conf'));
    // the fake CLI records its argv per cwd, then stays up like a TUI
    writeFileSync(join(home, '.local/bin/claude'), '#!/bin/sh\necho "$@" >> "$HOME/argv-$(basename "$PWD")"\nexec sleep 120\n');
    chmodSync(join(home, '.local/bin/claude'), 0o755);
    writeFileSync(join(home, '.claude/projects', `${home}/projects/a`.replace(/[/.]/g, '-'), 'aaaaaaaa-1111-2222-3333-444444444444.jsonl'), `{"entrypoint":"cli","cwd":"${home}/projects/a"}\n`); // only project a has a conversation
    const attach = join(ROOT, 'sandbox/bin/claw-attach');
    // create three sessions (the final `tmux attach` fails without a terminal - the create is what is under test)
    for (const p of ['a', 'b', 'c']) run('bash', [attach, 'sandbox', `claude-${p}`, `${home}/projects/${p}`, p === 'b' ? 'sonnet' : '-']);
    for (const p of ['a', 'b', 'c']) assert.ok(existsSync(join(home, '.cache/claw-live', `claude-${p}`)), `marker for ${p}`);
    assert.equal(readFileSync(join(home, '.cache/claw-live/claude-b'), 'utf8'), `${home}/projects/b\nsonnet\n`);
    // an orderly end drops the marker
    tmux('kill-session', '-t', '=claude-c');
    assert.ok(await until(() => !existsSync(join(home, '.cache/claw-live/claude-c'))), 'the session-closed hook removed c');
    // a container stop: the server dies without hooks
    const pid = tmux('display-message', '-p', '#{pid}').stdout.trim();
    assert.match(pid, /^\d+$/);
    process.kill(Number(pid), 'SIGKILL');
    assert.ok(await until(() => tmux('ls').status !== 0), 'server gone');
    assert.ok(existsSync(join(home, '.cache/claw-live/claude-a')) && existsSync(join(home, '.cache/claw-live/claude-b')));
    rmSync(join(home, 'argv-a')); rmSync(join(home, 'argv-b'));
    // the next container start
    const r = run('bash', [attach, '--restore']);
    assert.equal(r.status, 0, r.stderr);
    const names = tmux('ls', '-F', '#{session_name}').stdout.trim().split('\n').sort();
    assert.deepEqual(names, ['claude-a', 'claude-b']);
    assert.ok(await until(() => existsSync(join(home, 'argv-a')) && existsSync(join(home, 'argv-b'))));
    assert.match(readFileSync(join(home, 'argv-a'), 'utf8'), /--permission-mode bypassPermissions --settings \{"idleCompaction":false\} --resume aaaaaaaa-1111-2222-3333-444444444444\s*$/); // has a transcript: its own conversation, by id (a key can be shared by two folders)
    assert.match(readFileSync(join(home, 'argv-b'), 'utf8'), /--model sonnet\s*$/); // no transcript: never --continue (it would exit 1)
    // (argv-<dir> is named after the fake's cwd, so the files above also prove each session started in its project dir)
    // a --continue that fails falls back to a fresh claude in the same session instead of losing it
    tmux('kill-server'); await until(() => tmux('ls').status !== 0);
    // kill-server is an orderly end: the session-closed hooks remove the markers, and their run-shell can outlive the server. Let
    // them finish first, or a late hook deletes the marker written below and --restore has nothing to restore (the old flake).
    await until(() => !existsSync(join(home, '.cache/claw-live/claude-a')) && !existsSync(join(home, '.cache/claw-live/claude-b')), 5000);
    writeFileSync(join(home, '.local/bin/claude'), '#!/bin/sh\necho "$@" >> "$HOME/argv-$(basename "$PWD")"\ncase "$*" in *--resume*) exit 1;; esac\nexec sleep 120\n');
    writeFileSync(join(home, '.cache/claw-live/claude-a'), `${home}/projects/a\n\n`);
    rmSync(join(home, 'argv-a'));
    assert.equal(run('bash', [attach, '--restore']).status, 0);
    assert.ok(await until(() => existsSync(join(home, 'argv-a')) && readFileSync(join(home, 'argv-a'), 'utf8').trim().split('\n').length === 2));
    assert.match(readFileSync(join(home, 'argv-a'), 'utf8'), /--resume aaaaaaaa-1111-2222-3333-444444444444\n--permission-mode bypassPermissions --settings \{"idleCompaction":false\}\n$/);
    assert.equal(tmux('has-session', '-t', '=claude-a').status, 0);
    writeFileSync(join(home, '.cache/claw-live/claude-b'), `${home}/projects/b\nsonnet\n`);
    assert.equal(run('bash', [attach, '--restore']).status, 0);
    // the ONLY session ending because claude exits (a member's /exit) drops its marker too (exit-empty off keeps the server for the hook)
    tmux('kill-server'); await until(() => tmux('ls').status !== 0);
    writeFileSync(join(home, '.local/bin/claude'), '#!/bin/sh\nsleep 1\n');
    run('bash', [attach, 'sandbox', 'claude-c', `${home}/projects/c`, '-']);
    assert.ok(await until(() => tmux('has-session', '-t', '=claude-c').status !== 0), 'c ended');
    assert.ok(await until(() => !existsSync(join(home, '.cache/claw-live/claude-c'))), 'its marker went with it');
    writeFileSync(join(home, '.local/bin/claude'), '#!/bin/sh\nexec sleep 120\n');
    for (const [n, body] of [['claude-a', `${home}/projects/a\n\n`], ['claude-b', `${home}/projects/b\nsonnet\n`]]) writeFileSync(join(home, '.cache/claw-live', n), body);
    assert.equal(run('bash', [attach, '--restore']).status, 0);
    // restoring twice is a no-op
    assert.equal(run('bash', [attach, '--restore']).status, 0);
    assert.equal(tmux('ls').stdout.trim().split('\n').length, 2);
  } finally {
    tmux('kill-server');
    rmSync(home, { recursive: true, force: true });
  }
});

// One conversation per task: the 6th arg is a conversation id the new session starts inside
// (`claude --resume <id>`), only when that conversation is in the home, and a plain claude after it when the resume fails.
test('claw-attach: the 6th arg resumes a conversation that exists; a missing or malformed one starts plain; a failing resume falls back', { skip: !hasTmux }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'claw-resume-'));
  const env = { PATH: process.env.PATH, HOME: home, TMUX_TMPDIR: join(home, 'tmux'), CLAW_NO_UPDATE: '1', LANG: 'C.UTF-8' };
  const run = (cmd, args) => spawnSync(cmd, args, { env, encoding: 'utf8', timeout: 20000 });
  const ID = '6ba7b810-9dad-11d1-80b4-00c04fd430c8', GONE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';
  try {
    for (const d of ['tmux', '.local/bin', 'projects/r', 'projects/m', 'projects/x', 'projects/f', '.claude/projects/-elsewhere']) mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(home, '.claude/projects/-elsewhere', ID + '.jsonl'), '{}\n'); // the chat's conversation, kept under another folder
    writeFileSync(join(home, '.local/bin/claude'), '#!/bin/sh\necho "$@" >> "$HOME/argv-$(basename "$PWD")"\nexec sleep 120\n');
    chmodSync(join(home, '.local/bin/claude'), 0o755);
    const attach = join(ROOT, 'sandbox/bin/claw-attach');
    run('bash', [attach, 'sandbox', 'claude-r', `${home}/projects/r`, '-', 'start-a1', ID]);
    run('bash', [attach, 'sandbox', 'claude-m', `${home}/projects/m`, '-', 'start-a2', GONE]);
    run('bash', [attach, 'sandbox', 'claude-x', `${home}/projects/x`, '-', 'start-a3', `${ID}; touch $HOME/pwned`]);
    assert.ok(await until(() => ['r', 'm', 'x'].every((p) => existsSync(join(home, `argv-${p}`)))));
    assert.match(readFileSync(join(home, 'argv-r'), 'utf8'), new RegExp(`--resume ${ID}\\s*$`));
    assert.doesNotMatch(readFileSync(join(home, 'argv-m'), 'utf8'), /--resume/);
    assert.doesNotMatch(readFileSync(join(home, 'argv-x'), 'utf8'), /--resume/);
    assert.ok(!existsSync(join(home, 'pwned')));
    // a resume Claude Code refuses: the session still comes up, on a plain claude
    writeFileSync(join(home, '.local/bin/claude'), '#!/bin/sh\necho "$@" >> "$HOME/argv-$(basename "$PWD")"\ncase "$*" in *--resume*) exit 1;; esac\nexec sleep 120\n');
    run('bash', [attach, 'sandbox', 'claude-f', `${home}/projects/f`, '-', 'start-a4', ID]);
    assert.ok(await until(() => existsSync(join(home, 'argv-f')) && readFileSync(join(home, 'argv-f'), 'utf8').trim().split('\n').length === 2));
    const lines = readFileSync(join(home, 'argv-f'), 'utf8').trim().split('\n');
    assert.match(lines[0], /--resume/); assert.doesNotMatch(lines[1], /--resume/);
  } finally {
    spawnSync('tmux', ['-L', 'claw', 'kill-server'], { env });
    rmSync(home, { recursive: true, force: true });
  }
});

// A rename closed the task's session; the page starts it again in the new folder with the id of the conversation that session was writing as the 6th
// arg (sandbox/bin/claw-attach): `claude --resume <id>` when that transcript is in the home, a plain claude otherwise; a malformed id never reaches the command.
test('claw-attach: a start with the closed session\'s conversation id runs claude --resume <id>; a bad id, a missing transcript and a plain start run plain claude', { skip: !hasTmux }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'claw-cont-'));
  const env = { PATH: process.env.PATH, HOME: home, TMUX_TMPDIR: join(home, 'tmux'), CLAW_NO_UPDATE: '1', LANG: 'C.UTF-8' };
  const run = (cmd, args) => spawnSync(cmd, args, { env, encoding: 'utf8', timeout: 20000 });
  const key = (p) => p.replace(/[^A-Za-z0-9]/g, '-');
  const ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  try {
    for (const d of ['tmux', '.local/bin', '.config/claw', 'projects/new-name', 'projects/bad', 'projects/gone', 'projects/plain', '.claude/projects/' + key(`${home}/projects/new-name`)]) mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(home, '.local/bin/claude'), '#!/bin/sh\necho "$@" >> "$HOME/argv-$(basename "$PWD")"\nexec sleep 120\n');
    chmodSync(join(home, '.local/bin/claude'), 0o755);
    writeFileSync(join(home, '.claude/projects', key(`${home}/projects/new-name`), ID + '.jsonl'), '{}\n'); // under the NEW folder's key, as project_relocate leaves it
    const attach = join(ROOT, 'sandbox/bin/claw-attach');
    run('bash', [attach, 'sandbox', 'claude-new-name', `${home}/projects/new-name`, 'sonnet', 'start-a1', ID]);
    run('bash', [attach, 'sandbox', 'claude-bad', `${home}/projects/bad`, '-', 'start-a2', `${ID.slice(0, 35)};touch$IFS${home}/pwned`]);
    run('bash', [attach, 'sandbox', 'claude-gone', `${home}/projects/gone`, '-', 'start-a3', '3f2504e0-4f89-41d3-9a0c-0305e82c3399']);
    run('bash', [attach, 'sandbox', 'claude-plain', `${home}/projects/plain`, '-', 'start-a4']);
    for (const p of ['new-name', 'bad', 'gone', 'plain']) assert.ok(await until(() => existsSync(join(home, 'argv-' + p))), p);
    assert.match(readFileSync(join(home, 'argv-new-name'), 'utf8'), new RegExp(`--model sonnet --resume ${ID}\\s*$`));
    for (const p of ['bad', 'gone', 'plain']) assert.doesNotMatch(readFileSync(join(home, 'argv-' + p), 'utf8'), /--resume|--continue/, p);
    assert.ok(!existsSync(join(home, 'pwned')));
  } finally { spawnSync('tmux', ['-L', 'claw', 'kill-server'], { env }); rmSync(home, { recursive: true, force: true }); }
});

// A pane left over from an earlier start must never make a folder or a session again (the folder may have been renamed or moved since).
test('claw-attach: a new start makes a missing folder; a plain attach to a missing folder holds; a start id that was honored before does not revive a gone session', { skip: !hasTmux }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'claw-stale-'));
  const env = { PATH: process.env.PATH, HOME: home, TMUX_TMPDIR: join(home, 'tmux'), CLAW_NO_UPDATE: '1', LANG: 'C.UTF-8' };
  const run = (args, ms = 20000) => spawnSync('bash', [join(ROOT, 'sandbox/bin/claw-attach'), ...args], { env, encoding: 'utf8', timeout: ms });
  const has = (n) => spawnSync('tmux', ['-L', 'claw', 'has-session', '-t', '=' + n], { env }).status === 0;
  try {
    for (const d of ['tmux', '.local/bin', '.config/claw', 'projects']) mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(home, '.local/bin/claude'), '#!/bin/sh\nexec sleep 120\n'); chmodSync(join(home, '.local/bin/claude'), 0o755);
    const A = `${home}/projects/fresh/dir`;
    run(['sandbox', 'claude-fresh', A, '-', 'start-n1']);
    assert.ok(existsSync(A) && has('claude-fresh'), 'a new start makes the folder and the session');
    // the same pane URL again, the session gone, the marker gone: nothing is made again
    spawnSync('tmux', ['-L', 'claw', 'kill-session', '-t', '=claude-fresh'], { env });
    rmSync(join(home, '.cache/claw-stop/claude-fresh.stopped'), { force: true });
    rmSync(A, { recursive: true });
    const r = run(['sandbox', 'claude-fresh', A, '-', 'start-n1'], 3000);
    assert.ok(!existsSync(A) && !has('claude-fresh'), 'a stale pane makes neither the folder nor the session');
    assert.match(r.stdout || '', /out of date/);
    // a plain attach to a folder that is gone
    const B = `${home}/projects/never/there`;
    const r2 = run(['sandbox', 'claude-never', B, '-'], 3000);
    assert.ok(!existsSync(B) && !has('claude-never')); assert.match(r2.stdout || '', /renamed or moved/);
  } finally { spawnSync('tmux', ['-L', 'claw', 'kill-server'], { env }); rmSync(home, { recursive: true, force: true }); }
});

// The start id counts as honored only once the session exists: a reconnect with the same id while the create is still running (or after a failed
// create) is a start, not a stale pane. After the session existed and was stopped, the same id holds.
test('claw-attach: the same start id twice with no session in between creates on the second call; once a session existed under that id and was stopped it holds', { skip: !hasTmux }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'claw-sid-'));
  const real = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim();
  const env = { PATH: process.env.PATH, HOME: home, TMUX_TMPDIR: join(home, 'tmux'), CLAW_NO_UPDATE: '1', LANG: 'C.UTF-8' };
  const run = (args, ms = 20000) => spawnSync('bash', [join(ROOT, 'sandbox/bin/claw-attach'), ...args], { env, encoding: 'utf8', timeout: ms });
  const has = (n) => spawnSync('tmux', ['-L', 'claw', 'has-session', '-t', '=' + n], { env }).status === 0;
  try {
    for (const d of ['tmux', '.local/bin', '.config/claw', 'projects/sid']) mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(home, '.local/bin/claude'), '#!/bin/sh\nexec sleep 120\n'); chmodSync(join(home, '.local/bin/claude'), 0o755);
    // the first create fails (tmux refuses once): no session, so the id is not yet honored
    writeFileSync(join(home, '.local/bin/tmux'), `#!/bin/sh\ncase "$*" in *new-session*) if [ ! -f "$HOME/failed-once" ]; then : > "$HOME/failed-once"; exit 1; fi;; esac\nexec ${real} "$@"\n`); chmodSync(join(home, '.local/bin/tmux'), 0o755);
    const cwd = `${home}/projects/sid`;
    run(['sandbox', 'claude-sid', cwd, '-', 'start-s1'], 3000);
    assert.ok(!has('claude-sid') && existsSync(join(home, 'failed-once')), 'the first create failed');
    assert.ok(!existsSync(join(home, '.cache/claw-stop/claude-sid.start')), 'the id is not recorded without a session');
    run(['sandbox', 'claude-sid', cwd, '-', 'start-s1']);
    assert.ok(has('claude-sid'), 'the same id again creates');
    assert.equal(readFileSync(join(home, '.cache/claw-stop/claude-sid.start'), 'utf8'), 's1', 'recorded once the session exists');
    spawnSync('tmux', ['-L', 'claw', 'kill-session', '-t', '=claude-sid'], { env });
    const r = run(['sandbox', 'claude-sid', cwd, '-', 'start-s1'], 3000);
    assert.ok(!has('claude-sid'), 'the same id after the session existed and was stopped holds'); assert.match(r.stdout || '', /out of date/);
    run(['sandbox', 'claude-sid', cwd, '-', 'start-s2']);
    assert.ok(has('claude-sid'), 'a new id starts it again');
  } finally { spawnSync('tmux', ['-L', 'claw', 'kill-server'], { env }); rmSync(home, { recursive: true, force: true }); }
});

// Review fix A4: a restore never adds `--continue`. A folder with no interactive conversation of its own starts fresh: one whose only transcript
// is a scheduled job's, and one on a key another folder shares (the conversation there is the other folder's).
test('claw-attach --restore: no --continue for a folder whose only transcript is a scheduled job\'s or belongs to the folder sharing its key', { skip: !hasTmux }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'claw-rs4-'));
  const env = { PATH: process.env.PATH, HOME: home, TMUX_TMPDIR: join(home, 'tmux'), CLAW_NO_UPDATE: '1', LANG: 'C.UTF-8' };
  const run = (cmd, args) => spawnSync(cmd, args, { env, encoding: 'utf8', timeout: 20000 });
  const tmux = (...a) => run('tmux', ['-L', 'claw', ...a]);
  const key = (p) => p.replace(/[^A-Za-z0-9]/g, '-');
  try {
    for (const d of ['tmux', '.local/bin', 'projects/job', 'projects/a.b', 'projects/a_b', 'projects/own']) mkdirSync(join(home, d), { recursive: true });
    for (const p of ['job', 'a.b', 'a_b', 'own']) mkdirSync(join(home, '.claude/projects', key(`${home}/projects/${p}`)), { recursive: true });
    writeFileSync(join(home, '.local/bin/claude'), '#!/bin/sh\necho "$@" >> "$HOME/argv-$(basename "$PWD")"\nexec sleep 120\n');
    chmodSync(join(home, '.local/bin/claude'), 0o755);
    const tr = (p, name, cwd, entry) => writeFileSync(join(home, '.claude/projects', key(`${home}/projects/${p}`), name), `{"entrypoint":"${entry}","cwd":"${home}/projects/${cwd}"}\n`);
    tr('job', 'bbbbbbbb-1111-2222-3333-444444444444.jsonl', 'job', 'sdk-cli'); // only a scheduled job's run
    tr('a.b', 'cccccccc-1111-2222-3333-444444444444.jsonl', 'a_b', 'cli'); // the key of a.b and a_b holds a_b's conversation only
    tr('own', 'dddddddd-1111-2222-3333-444444444444.jsonl', 'own', 'cli');
    mkdirSync(join(home, '.cache/claw-live'), { recursive: true });
    for (const p of ['job', 'a.b', 'own']) writeFileSync(join(home, '.cache/claw-live', `claude-${p.replace('.', '_')}`), `${home}/projects/${p}\n\n`);
    assert.equal(run('bash', [join(ROOT, 'sandbox/bin/claw-attach'), '--restore']).status, 0);
    assert.ok(await until(() => ['job', 'a.b', 'own'].every((p) => existsSync(join(home, `argv-${p}`)))));
    const argv = (p) => readFileSync(join(home, `argv-${p}`), 'utf8');
    assert.doesNotMatch(argv('job'), /--continue|--resume/, 'a job transcript is not a conversation to come back to');
    assert.doesNotMatch(argv('a.b'), /--continue|--resume/, 'the conversation on the shared key is a_b\'s');
    assert.match(argv('own'), /--resume dddddddd-1111-2222-3333-444444444444/);
    assert.equal(readFileSync(join(home, '.cache/claw-live/claude-job'), 'utf8'), `${home}/projects/job\n\n`, 'a fresh session has no conversation id in its marker');
  } finally {
    tmux('kill-server');
    rmSync(home, { recursive: true, force: true });
  }
});
