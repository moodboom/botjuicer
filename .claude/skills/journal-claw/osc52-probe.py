#!/usr/bin/env python3
"""Does tmux emit OSC 52 to an attached xterm-256color client? (set-clipboard on)
Attaches a real pty client (TMUX unset — nested attach from inside claw refuses
otherwise), drives a copy-mode selection + copy-selection-and-cancel (the exact
drag-end form), and searches EVERY byte for \\e]52;. ws-probe.py can't do this:
its 4s idle timeout ends before a later copy, and it only samples 400 bytes.
NOTE `set-buffer` WITHOUT -w never emits OSC 52 — only copy-mode copies (and
set-buffer -w / load-buffer -w) do; testing with plain set-buffer reads as a
false negative. Usage: osc52-probe.py [session]  (default: a scratch session)."""
import os, pty, sys, time, select, fcntl, termios, struct, subprocess, re, base64
S = sys.argv[1] if len(sys.argv) > 1 else 'claude-osc52probe-deadbeef'
scratch = len(sys.argv) < 2
def tm(*a): return subprocess.run(['tmux', '-L', 'claw'] + list(a), capture_output=True)
if scratch:
    tm('kill-session', '-t', S); tm('new-session', '-d', '-s', S, '-x', '60', '-y', '8', 'printf "alpha beta gamma\\n"; sleep 60')
env = dict(os.environ); env.pop('TMUX', None); env['TERM'] = 'xterm-256color'
pid, fd = pty.fork()
if pid == 0:
    os.execvpe('tmux', ['tmux', '-L', 'claw', 'attach', '-t', S], env)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 8, 60, 0, 0))
out = b''; t0 = time.time(); fired = False
while time.time() - t0 < 5:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try: out += os.read(fd, 65536)
        except OSError: break
    if not fired and time.time() - t0 > 1.5:
        tm('copy-mode', '-t', S); tm('send-keys', '-t', S, '-X', 'cursor-up'); tm('send-keys', '-t', S, '-X', 'start-of-line')
        tm('send-keys', '-t', S, '-X', 'begin-selection'); tm('send-keys', '-t', S, '-X', 'end-of-line')
        tm('send-keys', '-t', S, '-X', 'copy-selection-and-cancel'); fired = True
tm('detach-client', '-s', S)
if scratch: tm('kill-session', '-t', S)
m = re.findall(rb'\x1b\]52;([a-z]*);([A-Za-z0-9+/=]*)', out)
print('client bytes=%d  osc52 frames=%d' % (len(out), len(m)))
for sel, b64 in m[:3]: print('  selection=%r text=%r' % (sel.decode(), base64.b64decode(b64).decode('utf-8', 'replace')))
sys.exit(0 if m else 1)
