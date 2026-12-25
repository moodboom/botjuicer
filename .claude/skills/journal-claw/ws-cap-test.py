#!/usr/bin/env python3
"""Measure a browser's per-origin WebSocket connection cap. Stdlib only.

Serves a page that opens N WebSockets to THIS origin at once and reports how
many actually reach onopen. The server counts arrivals independently, so a
socket queued inside the browser (never sent) is distinguishable from one the
server refused.

    python3 ws-cap-test.py [port]      # then browse to http://<host>:<port>/

Run it on the LAN so no CDN/proxy sits in the middle: whatever number comes back
is the browser's own limit, which is what we are trying to pin down.
"""
import base64, hashlib, socket, sys, threading, time

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8099
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
N = 40

arrivals = []          # (index, monotonic time) as the server sees them
held = []              # keep sockets alive so the pool stays occupied
lock = threading.Lock()
t0 = time.monotonic()

PAGE = """<!doctype html><meta charset=utf-8><title>WebSocket cap test</title>
<style>body{font:16px/1.5 system-ui;margin:2rem;max-width:44rem}
b{font-size:2.2rem}#log{white-space:pre;font:13px monospace;margin-top:1rem;color:#555}
.big{padding:1rem;background:#f4f4f4;border-radius:8px;margin:1rem 0}</style>
<h2>WebSocket cap test</h2>
<p>Opening <b id=n>%d</b> WebSockets to this origin at once&hellip;</p>
<div class=big>opened: <b id=ok>0</b> &nbsp; failed: <b id=err>0</b> &nbsp; still pending: <b id=pend>0</b></div>
<p id=verdict></p><div id=log></div>
<script>
var N=%d, ok=0, err=0, pend=N, opened=[], socks=[];
function paint(){document.getElementById('ok').textContent=ok;
 document.getElementById('err').textContent=err;
 document.getElementById('pend').textContent=pend;}
for(var i=0;i<N;i++)(function(i){
  var w=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws?i='+i);
  socks.push(w);
  w.onopen=function(){ok++;pend--;opened.push(i);paint();};
  w.onerror=function(){err++;pend--;paint();};
})(i);
setTimeout(function(){
  var v=document.getElementById('verdict');
  v.innerHTML='<b>'+ok+'</b> of '+N+' opened. '+
    (pend>0? '<b>'+pend+' never connected at all</b> (queued inside the browser — that count is the cap being hit).'
           : 'No queueing — the browser opened them all.');
  document.getElementById('log').textContent='opened indexes: '+opened.join(',');
},10000);
</script>"""


def ws_accept(key):
    return base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()


def handle(conn):
    try:
        conn.settimeout(15)
        req = b""
        while b"\r\n\r\n" not in req:
            c = conn.recv(4096)
            if not c:
                return
            req += c
        head = req.split(b"\r\n\r\n", 1)[0].decode(errors="replace")
        line = head.splitlines()[0]
        hdrs = {}
        for h in head.splitlines()[1:]:
            if ":" in h:
                k, v = h.split(":", 1)
                hdrs[k.strip().lower()] = v.strip()

        if "upgrade" in hdrs.get("connection", "").lower() and "sec-websocket-key" in hdrs:
            idx = line.split("i=")[-1].split()[0] if "i=" in line else "?"
            conn.sendall((
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {ws_accept(hdrs['sec-websocket-key'])}\r\n\r\n"
            ).encode())
            with lock:
                arrivals.append((idx, time.monotonic() - t0))
                held.append(conn)
                n = len(arrivals)
            print(f"  ws #{n:>3} arrived (client index {idx}) at +{time.monotonic()-t0:5.2f}s",
                  flush=True)
            while True:            # hold it open; the pool must stay occupied
                time.sleep(30)

        body = (PAGE % (N, N)).encode()
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n"
                     b"Cache-Control: no-store\r\nContent-Length: "
                     + str(len(body)).encode() + b"\r\nConnection: close\r\n\r\n" + body)
        conn.close()
    except Exception:
        try:
            conn.close()
        except Exception:
            pass


srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("0.0.0.0", PORT))
srv.listen(128)
print(f"listening on 0.0.0.0:{PORT} — browse to http://<this-host>:{PORT}/  (Ctrl-C to stop)",
      flush=True)
try:
    while True:
        c, _ = srv.accept()
        threading.Thread(target=handle, args=(c,), daemon=True).start()
except KeyboardInterrupt:
    print(f"\nTOTAL WEBSOCKETS THE BROWSER ACTUALLY SENT: {len(arrivals)} of {N}")
