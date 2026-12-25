#!/usr/bin/env python3
"""Raw ttyd WebSocket probe (stdlib only): token fetch, `tty` subprotocol handshake, init JSON, then a dump of what the server
sends. 101 + `started process` in ttyd's log + a live screen dump = the whole chain is healthy (journal-claw skill "Triage rule").

Two ways in:
  via the edge (what a browser does; needs a cookie session - `claw-probe.sh` mints a throwaway one on the host):
    ws-probe.py --base http://localhost:<edge port>/claw --cookie 'mam_sess=…' --host-header app.example.com \
                --arg sandbox --arg claude-<project>-<id> --arg /home/mam/projects/<project>
  straight at the sandbox's ttyd (bypasses Caddy/nginx + the authz gate; the credential is ttyd's -c, see `ps` in the sandbox):
    ws-probe.py --base http://<sandbox ip>:7681 --basic 'mam:<credential>' --arg sandbox --arg … --arg …

The args are what the SPA puts in the ttyd URL (`?arg=` repeated): the host, the tmux session name, the cwd - claw-attach's argv.
An existing session name attaches a 2nd tmux client for the probe's lifetime; an unknown one is refused ("invalid session").
Exit codes: 1 token refused, 2 handshake not 101, 3 no screen output, 0 = healthy."""
import argparse, base64, json, os, socket, sys, urllib.error, urllib.parse, urllib.request

ap = argparse.ArgumentParser()
ap.add_argument('--base', required=True, help='http://host:port[/claw] - where /token and /ws live')
ap.add_argument('--cookie', default='', help='Cookie header value (edge mode)')
ap.add_argument('--basic', default='', help='user:password for ttyd -c (direct mode)')
ap.add_argument('--host-header', default='', help='Host header (the site name when going through the edge)')
ap.add_argument('--arg', action='append', default=[], help='one ?arg= value; repeat (host, session, cwd)')
ap.add_argument('--seconds', type=float, default=4, help='how long to read output after the init message')
o = ap.parse_args()

u = urllib.parse.urlsplit(o.base)
host, port, prefix = u.hostname, u.port or 80, u.path.rstrip('/')
hdr = {}
if o.cookie: hdr['Cookie'] = o.cookie
if o.basic: hdr['Authorization'] = 'Basic ' + base64.b64encode(o.basic.encode()).decode()
if o.host_header: hdr['Host'] = o.host_header

# 1. token
try:
    r = urllib.request.urlopen(urllib.request.Request(f'http://{host}:{port}{prefix}/token', headers=hdr), timeout=5)
    tok = json.loads(r.read())['token']; print('TOKEN', r.status, 'ok')
except urllib.error.HTTPError as e:
    print('TOKEN refused', e.code, e.read()[:120]); sys.exit(1)
except Exception as e:
    print('TOKEN failed', e); sys.exit(1)

# 2. WS handshake (tty subprotocol)
qs = '&'.join('arg=' + urllib.parse.quote(a, safe='') for a in o.arg)
key = base64.b64encode(os.urandom(16)).decode()
s = socket.create_connection((host, port), timeout=10)
lines = [f'GET {prefix}/ws?{qs} HTTP/1.1', f'Host: {o.host_header or f"{host}:{port}"}']
lines += [f'{k}: {v}' for k, v in hdr.items() if k != 'Host']
lines += ['Upgrade: websocket', 'Connection: Upgrade', f'Sec-WebSocket-Key: {key}', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Protocol: tty']
s.sendall(('\r\n'.join(lines) + '\r\n\r\n').encode())
resp = b''
while b'\r\n\r\n' not in resp:
    c = s.recv(4096)
    if not c: break
    resp += c
head, data = (resp.split(b'\r\n\r\n', 1) + [b''])[:2]
status = head.decode(errors='replace').splitlines()[0] if head else '(connection closed before any response)'
print('HANDSHAKE:', status)
if b' 101 ' not in head:
    print(head.decode(errors='replace')[:400]); sys.exit(2)

def send_frame(payload: bytes, opcode=1):
    mask = os.urandom(4); ln = len(payload)
    h = bytes([0x80 | opcode]) + (bytes([0x80 | ln]) if ln < 126 else bytes([0x80 | 126]) + ln.to_bytes(2, 'big'))
    s.sendall(h + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

# 3. init message: JSON_DATA with the token (ttyd protocol)
send_frame(json.dumps({'AuthToken': tok, 'columns': 120, 'rows': 40}).encode())

# 4. read frames: '0' = OUTPUT, '1' = SET_WINDOW_TITLE, '2' = SET_PREFERENCES; 0x8 = close
s.settimeout(o.seconds)
total, sample, closed = 0, b'', None
# recv() returns b'' for ever once the peer has closed the TCP connection without a WebSocket close frame. The loops below would then spin at
# 100% CPU for ever. EOF ends the read.
class Eof(Exception): pass
def more():
    b = s.recv(65536)
    if not b: raise Eof()
    return b
try:
    while total < 200000:
        while len(data) < 2: data += more()
        b1, b2 = data[0], data[1]; ln = b2 & 0x7F; off = 2
        if ln == 126:
            while len(data) < 4: data += more()
            ln = int.from_bytes(data[2:4], 'big'); off = 4
        elif ln == 127:
            while len(data) < 10: data += more()
            ln = int.from_bytes(data[2:10], 'big'); off = 10
        while len(data) < off + ln: data += more()
        payload, data = data[off:off + ln], data[off + ln:]
        op = b1 & 0x0F
        if op == 8:
            closed = int.from_bytes(payload[:2], 'big') if len(payload) >= 2 else '?'; break
        if payload[:1] == b'1': print('TITLE:', payload[1:].decode(errors='replace'))
        elif payload[:1] == b'2': print('PREFERENCES:', payload[1:].decode(errors='replace')[:120])
        elif payload[:1] == b'0':
            total += len(payload) - 1
            if len(sample) < 600: sample += payload[1:601]
except socket.timeout:
    pass
except Eof:
    print('SERVER CLOSED the connection (no close frame)')
if closed is not None: print('SERVER CLOSED, code:', closed)
print(f'OUTPUT BYTES: {total}')
print('SAMPLE:', repr(sample[:300]))
try: send_frame(b'', opcode=8); s.close()
except Exception: pass
sys.exit(0 if total > 0 else 3)
