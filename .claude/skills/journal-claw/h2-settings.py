#!/usr/bin/env python3
"""Read a server's HTTP/2 SETTINGS frame, stdlib only.

The one that matters here is SETTINGS_ENABLE_CONNECT_PROTOCOL (0x8, RFC 8441):
if the edge advertises it, Chrome bootstraps WebSockets as streams on the
EXISTING h2 connection and no per-connection pool limit applies. If it is
absent, every WebSocket needs its own HTTP/1.1 connection.
"""
import socket, ssl, sys, struct

NAMES = {1: "HEADER_TABLE_SIZE", 2: "ENABLE_PUSH", 3: "MAX_CONCURRENT_STREAMS",
         4: "INITIAL_WINDOW_SIZE", 5: "MAX_FRAME_SIZE", 6: "MAX_HEADER_LIST_SIZE",
         8: "ENABLE_CONNECT_PROTOCOL"}
PREFACE = b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"

if len(sys.argv) < 2: sys.exit("usage: h2-settings.py <host> [port]")
host = sys.argv[1]
port = int(sys.argv[2]) if len(sys.argv) > 2 else 443

ctx = ssl.create_default_context()
ctx.set_alpn_protocols(["h2", "http/1.1"])
if len(sys.argv) > 3 and sys.argv[3] == "noverify":
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE

raw = socket.create_connection((host, port), timeout=8)
s = ctx.wrap_socket(raw, server_hostname=host)
alpn = s.selected_alpn_protocol()
print(f"{host}:{port}  ALPN={alpn}")
if alpn != "h2":
    print("  -> no HTTP/2; WebSockets here are HTTP/1.1 by definition")
    sys.exit(0)

s.sendall(PREFACE + struct.pack(">I", 0)[1:] + bytes([4, 0]) + struct.pack(">I", 0))

def read(n):
    b = b""
    while len(b) < n:
        c = s.recv(n - len(b))
        if not c:
            raise EOFError
        b += c
    return b

seen_connect_protocol = False
for _ in range(6):
    hdr = read(9)
    ln = int.from_bytes(hdr[0:3], "big")
    typ, flags = hdr[3], hdr[4]
    body = read(ln) if ln else b""
    if typ == 4 and not (flags & 0x1):  # SETTINGS, not the ACK
        print("  server SETTINGS:")
        for i in range(0, len(body), 6):
            sid = int.from_bytes(body[i:i+2], "big")
            val = int.from_bytes(body[i+2:i+6], "big")
            print(f"    {NAMES.get(sid, hex(sid)):<26} = {val}")
            if sid == 8 and val == 1:
                seen_connect_protocol = True
        break

print("  RFC 8441 (WebSocket over h2): " +
      ("SUPPORTED — no dedicated connection per socket"
       if seen_connect_protocol else
       "NOT advertised — every WebSocket needs its own HTTP/1.1 connection"))
s.close()
