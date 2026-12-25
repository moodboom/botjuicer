#!/usr/bin/env python3
# agent.py - the botjuicer computer agent for macOS and Linux (docs/design/connect-computer.md, piece 3b). One python3 script, standard
# library only (python 3.6+; macOS has it with Apple's command line tools, Linux nearly always): nothing to download, nothing to build.
# It speaks exactly what agent.ps1 speaks: it dials OUT to the site (no inbound port), holds one control WebSocket to the relay
# (server/lib/relay.js) and, for each `open <id>` it receives, opens one data WebSocket and pipes it to THIS machine's own sshd on
# 127.0.0.1:<ssh port>. ssh runs end to end between the member's sandbox and that sshd; the agent and the relay only carry ciphertext.
#   python3 agent.py --site https://example.com --machine 7 --token-file ~/.local/share/my-ai-mind/agent.token [--ssh-port 22] [--log-file <path>]
# Wire protocol (same as agent.ps1):
#   control  GET <site as wss>/api/bp/v1/connect/agent?m=<machine>             Authorization: Bearer <token>; text frames from the relay:
#            `open <32 hex>` = a dial is waiting, `hb` = heartbeat (every 25 s). A control line with no frame for 70 s counts as lost.
#   data     GET .../agent?m=<machine>&data=<32 hex>                           same bearer; binary frames both ways = the ssh bytes.
# The WebSocket client is hand-rolled (RFC 6455) over ssl + socket: handshake with the Sec-WebSocket-Accept check, masked client
# frames, continuation frames, 16- and 64-bit lengths, ping/pong, close. TLS verification is on (the default context); ws:// is
# accepted for tests. A lost control socket is redialled (1 s doubling to 30 s). The token may also come from $MAM_AGENT_TOKEN (tests).
import argparse
import base64
import hashlib
import os
import socket
import select
import ssl
import struct
import sys
import threading
import time
from urllib.parse import urlsplit

GUID = b'258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
BRAND = '__MAM_BRAND__'   # the site's name: the server fills it in when it serves the installer
if BRAND.startswith('__MAM_'):
    BRAND = 'botjuicer'   # run by hand from a checkout
USER_AGENT = (''.join(c if c.isalnum() else '-' for c in BRAND.lower()).strip('-') or 'botjuicer') + '-agent'
CONTROL_IDLE_S = 70   # the relay says `hb` every 25 s
DATA_IDLE_S = 120     # the relay pings a data socket every 25 s, so a quiet ssh session still sees frames
PING_S = 20           # our own keepalive, so an edge never sees an idle socket
MAX_MESSAGE = 32 * 1024 * 1024
CHUNK = 32768
SEND_STALL_S = 120    # a frame the relay does not take for this long = a dead line

log_file = ''
log_lock = threading.Lock()


def log(msg):
    line = '%s %s' % (time.strftime('%Y-%m-%d %H:%M:%S'), msg)
    with log_lock:
        try:
            print(line)
            sys.stdout.flush()
        except Exception:
            pass
        if log_file:
            try:
                with open(log_file, 'a') as f:
                    f.write(line + '\n')
            except Exception:
                pass


def flat(e):
    return '%s: %s' % (type(e).__name__, e)


class Closed(Exception):
    def __init__(self, code, reason):
        Exception.__init__(self, '%s %s' % (code, reason))
        self.code = code
        self.reason = reason


def xor_mask(data, mask):
    n = len(data)
    if n == 0:
        return b''
    key = (mask * (n // 4 + 1))[:n]
    return (int.from_bytes(data, 'big') ^ int.from_bytes(key, 'big')).to_bytes(n, 'big')


class WS(object):
    """One client WebSocket. send() is thread safe; recv() is for ONE reader thread."""

    def __init__(self, url, token, connect_timeout=15, idle=CONTROL_IDLE_S):
        u = urlsplit(url)
        secure = u.scheme == 'wss'
        if u.scheme not in ('ws', 'wss'):
            raise ValueError('not a ws:// or wss:// address: ' + url)
        host = u.hostname
        port = u.port or (443 if secure else 80)
        path = (u.path or '/') + ('?' + u.query if u.query else '')
        raw = socket.create_connection((host, port), connect_timeout)
        try:
            raw.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            raw.settimeout(connect_timeout)
            self.sock = ssl.create_default_context().wrap_socket(raw, server_hostname=host) if secure else raw
        except Exception:
            raw.close()
            raise
        self.wlock = threading.Lock()
        self.iolock = threading.Lock()  # every call on the socket itself: the reader and a writer never use it at the same moment
        self.buf = b''
        self.done = threading.Event()
        try:
            key = base64.b64encode(os.urandom(16))
            hostline = ('[%s]' % host if ':' in host else host) + ('' if port == (443 if secure else 80) else ':%d' % port)
            req = ('GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\n'
                   'Sec-WebSocket-Version: 13\r\nAuthorization: Bearer %s\r\nUser-Agent: %s\r\n\r\n') % (path, hostline, key.decode(), token, USER_AGENT)
            self.sock.sendall(req.encode())
            head = b''
            while b'\r\n\r\n' not in head:
                chunk = self.sock.recv(4096)
                if not chunk:
                    raise EOFError('the relay closed the connection during the handshake')
                head += chunk
                if len(head) > 65536:
                    raise ValueError('handshake answer too long')
            head, self.buf = head.split(b'\r\n\r\n', 1)
            lines = head.decode('latin-1').split('\r\n')
            status = lines[0].split(' ', 2)
            if len(status) < 2 or status[1] != '101':
                raise ConnectionError('the relay refused the connection (%s)' % lines[0])
            hdr = {}
            for ln in lines[1:]:
                if ':' in ln:
                    k, v = ln.split(':', 1)
                    hdr[k.strip().lower()] = v.strip()
            want = base64.b64encode(hashlib.sha1(key + GUID).digest()).decode()
            if hdr.get('sec-websocket-accept') != want or 'websocket' not in hdr.get('upgrade', '').lower():
                raise ConnectionError('bad WebSocket handshake answer')
            # From here the socket is NON-BLOCKING and every call on it goes through _recv_some / _send_all. One thread reads while
            # another writes (the tunnel's two pumps, the keepalive): on a socket with a timeout that made recv() fail with
            # BlockingIOError in the middle of a large transfer (one Linux PC, 2026-12-10, Python 3.14: 3 of 5 transfers of 600 MB dropped).
            self.idle = idle
            self.sock.setblocking(False)
        except Exception:
            self.abort()
            raise
        threading.Thread(target=self._keepalive, daemon=True).start()

    def _keepalive(self):
        while not self.done.wait(PING_S):
            try:
                self._frame(0x9, b'')
            except Exception:
                return

    def _frame(self, op, payload):
        mask = os.urandom(4)
        n = len(payload)
        if n < 126:
            head = struct.pack('>BB', 0x80 | op, 0x80 | n)
        elif n < 65536:
            head = struct.pack('>BBH', 0x80 | op, 0x80 | 126, n)
        else:
            head = struct.pack('>BBQ', 0x80 | op, 0x80 | 127, n)
        data = head + mask + xor_mask(payload, mask)
        with self.wlock:  # one frame at a time, whole
            self._send_all(data)

    def _wait(self, readable, timeout):
        r, w, _ = select.select([self.sock] if readable else [], [] if readable else [self.sock], [], timeout)
        if not r and not w:
            raise socket.timeout('timed out')

    def _send_all(self, data):
        view = memoryview(data)
        while view:
            try:
                with self.iolock:
                    sent = self.sock.send(view)
                view = view[sent:]
            except (ssl.SSLWantWriteError, BlockingIOError):
                self._wait(False, SEND_STALL_S)
            except ssl.SSLWantReadError:
                self._wait(True, SEND_STALL_S)

    def _recv_some(self, n):
        while True:
            try:
                with self.iolock:
                    return self.sock.recv(n)
            except (ssl.SSLWantReadError, BlockingIOError):
                self._wait(True, self.idle)
            except ssl.SSLWantWriteError:
                self._wait(False, SEND_STALL_S)

    def send_binary(self, payload):
        self._frame(0x2, payload)

    def _read(self, n):
        out = b''
        if self.buf:
            out, self.buf = self.buf[:n], self.buf[n:]
        parts = [out]
        have = len(out)
        while have < n:
            chunk = self._recv_some(min(65536, n - have))
            if not chunk:
                raise EOFError('connection closed')
            parts.append(chunk)
            have += len(chunk)
        return b''.join(parts)

    def recv(self):
        """The next whole message: (opcode, bytes) with opcode 1 = text, 2 = binary. Raises Closed when the relay closes."""
        kind = None
        parts = []
        size = 0
        while True:
            b1, b2 = self._read(2)
            fin = bool(b1 & 0x80)
            op = b1 & 0x0F
            ln = b2 & 0x7F
            if ln == 126:
                ln = struct.unpack('>H', self._read(2))[0]
            elif ln == 127:
                ln = struct.unpack('>Q', self._read(8))[0]
            mask = self._read(4) if b2 & 0x80 else None
            if ln > MAX_MESSAGE:
                raise ValueError('frame too large')
            data = self._read(ln) if ln else b''
            if mask:
                data = xor_mask(data, mask)
            if op >= 8:
                if not fin or ln > 125:
                    raise ValueError('bad control frame')
                if op == 0x9:
                    self._frame(0xA, data)
                elif op == 0x8:
                    code = struct.unpack('>H', data[:2])[0] if len(data) >= 2 else 1005
                    reason = data[2:].decode('utf-8', 'replace')
                    try:
                        self._frame(0x8, data[:2])
                    except Exception:
                        pass
                    raise Closed(code, reason)
                continue
            if op == 0:
                if kind is None:
                    raise ValueError('continuation frame with nothing to continue')
            else:
                if kind is not None:
                    raise ValueError('new message inside a fragmented one')
                kind = op
            parts.append(data)
            size += len(data)
            if size > MAX_MESSAGE:
                raise ValueError('message too large')
            if fin:
                return kind, b''.join(parts)

    def abort(self):
        self.done.set()
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass

    def close(self):
        try:
            self._frame(0x8, struct.pack('>H', 1000))
        except Exception:
            pass
        self.abort()


def drop(tcp, ws):
    """End both halves of a tunnel; shutdown first so a thread blocked in recv() on the other half wakes up."""
    if ws is not None:
        ws.abort()
    if tcp is not None:
        try:
            tcp.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            tcp.close()
        except Exception:
            pass


class Agent(object):
    def __init__(self, site, machine, token, ssh_port):
        base = site.rstrip('/')
        if base.startswith('https://'):
            base = 'wss://' + base[8:]
        elif base.startswith('http://'):
            base = 'ws://' + base[7:]
        self.url = '%s/api/bp/v1/connect/agent?m=%d' % (base, machine)
        self.site = site
        self.token = token
        self.port = ssh_port

    def tunnel(self, tid):
        t0 = time.time()
        tag = 'tunnel ' + tid[:8]
        n = [0, 0]
        tcp = None
        ws = None
        why = ''
        try:
            tcp = socket.create_connection(('127.0.0.1', self.port), 10)
            tcp.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            tcp.settimeout(None)
            ws = WS(self.url + '&data=' + tid, self.token, idle=DATA_IDLE_S)
            log(tag + ' open')
            result = []
            lock = threading.Lock()

            def finish(text):
                with lock:
                    if not result:
                        result.append(text)
                drop(tcp, ws)

            def to_ssh():  # relay -> sshd
                try:
                    while True:
                        op, data = ws.recv()
                        tcp.sendall(data)
                        n[0] += len(data)
                except Closed as e:
                    finish('relay side: closed by the relay (%s %s)' % (e.code, e.reason))
                except Exception as e:
                    finish('relay side: ' + flat(e))

            def to_relay():  # sshd -> relay
                try:
                    while True:
                        data = tcp.recv(CHUNK)
                        if not data:
                            finish('ssh side: sshd closed')
                            return
                        ws.send_binary(data)
                        n[1] += len(data)
                except Exception as e:
                    finish('ssh side: ' + flat(e))

            b = threading.Thread(target=to_relay, daemon=True)
            b.start()
            to_ssh()
            b.join(2)
            why = result[0] if result else ''
        except Exception as e:
            why = flat(e)
        drop(tcp, ws)
        log('%s closed after %ds in=%d out=%d: %s' % (tag, int(time.time() - t0), n[0], n[1], why))

    def control(self):
        wait = 1
        while True:
            ws = None
            was = False
            t0 = time.time()
            why = ''
            try:
                ws = WS(self.url, self.token, idle=CONTROL_IDLE_S)
                was = True
                t0 = time.time()
                log('connected')
                while True:
                    op, data = ws.recv()
                    if op != 1:
                        continue
                    msg = data.decode('utf-8', 'replace')
                    if msg.startswith('open '):
                        tid = msg[5:].strip()
                        threading.Thread(target=self.tunnel, args=(tid,), daemon=True).start()
            except Closed as e:
                why = 'closed by the relay (%s %s)' % (e.code, e.reason)
            except socket.timeout:
                why = 'no frame from the relay for %d s' % CONTROL_IDLE_S if was else 'connect timed out'
            except Exception as e:
                why = flat(e)
            if ws is not None:
                ws.abort()
            if was:
                wait = 1
            log('%s: %s; retry in %d s' % ('disconnected after %ds' % int(time.time() - t0) if was else 'connect failed', why, wait))
            time.sleep(wait)
            wait = min(wait * 2, 30)


def main(argv=None):
    global log_file
    ap = argparse.ArgumentParser(description='%s computer agent' % BRAND)
    ap.add_argument('--site', required=True)
    ap.add_argument('--machine', required=True, type=int)
    ap.add_argument('--token-file', default='')
    ap.add_argument('--ssh-port', type=int, default=22)
    ap.add_argument('--log-file', default='')
    a = ap.parse_args(argv)
    token = os.environ.get('MAM_AGENT_TOKEN', '')
    if not token and a.token_file:
        with open(a.token_file) as f:
            token = f.read().strip()
    if not token:
        sys.exit('agent.py: no token (--token-file, or MAM_AGENT_TOKEN)')
    log_file = a.log_file
    if log_file:
        try:
            if os.path.getsize(log_file) > 2 * 1024 * 1024:
                os.replace(log_file, log_file + '.1')
        except OSError:
            pass
    log('%s agent: machine %d -> %s (sshd on 127.0.0.1:%d)' % (BRAND, a.machine, a.site, a.ssh_port))
    Agent(a.site, a.machine, token, a.ssh_port).control()


if __name__ == '__main__':
    main()
