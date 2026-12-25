#!/usr/bin/env python3
# Test helper: run a command on a pseudo-terminal (100x30), forward this process's stdin to it and its output to stdout.
# Used by the claw-attach sign-in test: tmux needs a terminal to attach to, and keys must arrive the way a member types them.
import fcntl, os, pty, select, struct, sys, termios

pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 100, 0, 0))
watch = [fd, 0]
while True:
    try:
        r, _, _ = select.select(watch, [], [], 120)
    except (OSError, ValueError):
        break
    if not r:
        break
    if 0 in r:
        d = os.read(0, 4096)
        if d:
            os.write(fd, d)
        else:
            watch = [fd]
    if fd in r:
        try:
            d = os.read(fd, 65536)
        except OSError:
            break
        if not d:
            break
        os.write(1, d)
try:
    os.kill(pid, 15)
except OSError:
    pass
