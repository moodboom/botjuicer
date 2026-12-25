#!/usr/bin/env python3
"""Does ONE hung WebSocket handshake block every later WebSocket to the same origin?

Chromium's WebSocketEndpointLockManager is documented to allow only one
WebSocket handshake in flight per IP endpoint. If that is what bites the claw
terminals, a handshake that never completes should park every subsequent
WebSocket to the same endpoint indefinitely -- and closing the stalled one
should release them.

Timeline the page runs:
  t=0s   open A -> /stall   (server accepts, logs it, NEVER sends the 101)
  t=2s   open B -> /ws      (a perfectly normal handshake)
  t=4s   plain HTTP GET     (control: HTTP must be unaffected)
  t=12s  close A            -> if B connects only NOW, the lock is real
  t=20s  verdict

Server-side arrival logs are the ground truth: a request that never arrives was
blocked INSIDE the browser, which is exactly the claw symptom.

    python3 ws-endpoint-lock-test.py [port]
"""
import base64, hashlib, socket, sys, threading, time

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8100
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
t0 = time.monotonic()
held = []


def stamp():
    return f"+{time.monotonic() - t0:6.2f}s"


PAGE = """<!doctype html><meta charset=utf-8><title>WebSocket endpoint-lock test</title>
<style>body{font:15px/1.6 system-ui;margin:2rem;max-width:50rem}
#log{white-space:pre;font:13px/1.5 monospace;background:#f5f5f5;padding:1rem;border-radius:8px}
#verdict{font-size:1.3rem;font-weight:700;padding:1rem;border-radius:8px;background:#eef;margin-top:1rem}</style>
<h2>WebSocket endpoint-lock test</h2>
<p>A stalled handshake is opened first; a normal one follows 2s later. If the
normal one only connects after the stalled one is closed at t=12s, Chromium is
serialising handshakes per endpoint.</p>
<div id=log></div><div id=verdict>running&hellip;</div>
<script>
var T0=performance.now(), L=document.getElementById('log'), bOpenedAt=null, aClosedAt=null;
function dt(){return ((performance.now()-T0)/1000).toFixed(2)+'s';}
function log(m){L.textContent+='+'+dt()+'  '+m+'\\n';}
var base=(location.protocol==='https:'?'wss://':'ws://')+location.host;

log('opening A -> /stall (handshake will never complete)');
var A=new WebSocket(base+'/stall?tag=A');
A.onopen=function(){log('A OPEN  <-- unexpected, server was supposed to stall');};
A.onclose=function(){log('A closed');};
A.onerror=function(){log('A error');};

var B;
setTimeout(function(){
  log('opening B -> /ws (normal handshake)  [A.readyState='+A.readyState+']');
  B=new WebSocket(base+'/ws?tag=B');
  B.onopen=function(){bOpenedAt=(performance.now()-T0)/1000; log('B OPEN at +'+dt());};
  B.onerror=function(){log('B error');};
  B.onclose=function(){log('B closed');};
}, 2000);

setTimeout(function(){
  fetch('/control?x=1',{cache:'no-store'}).then(function(){log('control HTTP GET succeeded (HTTP unaffected)');})
   .catch(function(){log('control HTTP GET FAILED');});
}, 4000);

setTimeout(function(){
  log('B.readyState='+(B?B.readyState:'n/a')+' (0=CONNECTING,1=OPEN) -- still before closing A');
  log('closing A now');
  aClosedAt=(performance.now()-T0)/1000; A.close();
}, 12000);

setTimeout(function(){
  var v=document.getElementById('verdict');
  if(bOpenedAt===null){
    v.textContent='B NEVER connected, even after A was closed -- something else is going on.';
    v.style.background='#fee';
  } else if(aClosedAt!==null && bOpenedAt>aClosedAt){
    v.textContent='ENDPOINT LOCK CONFIRMED: B connected only after A was closed ('
      +bOpenedAt.toFixed(2)+'s vs A closed at '+aClosedAt.toFixed(2)+'s).';
    v.style.background='#fee';
  } else {
    v.textContent='NO endpoint lock: B connected at '+bOpenedAt.toFixed(2)
      +'s while A was still stalling. This is NOT the mechanism.';
    v.style.background='#efe';
  }
}, 20000);
</script>"""


def ws_accept(key):
    return base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()


def handle(conn, addr):
    try:
        req = b""
        conn.settimeout(30)
        while b"\r\n\r\n" not in req:
            c = conn.recv(4096)
            if not c:
                return
            req += c
        head = req.split(b"\r\n\r\n", 1)[0].decode(errors="replace")
        line = head.splitlines()[0]
        path = line.split()[1] if len(line.split()) > 1 else "/"
        hdrs = {}
        for h in head.splitlines()[1:]:
            if ":" in h:
                k, v = h.split(":", 1)
                hdrs[k.strip().lower()] = v.strip()
        is_ws = "sec-websocket-key" in hdrs

        if path.startswith("/stall") and is_ws:
            print(f"{stamp()}  STALL   handshake ARRIVED -- deliberately not answering", flush=True)
            held.append(conn)
            while True:                      # never send the 101
                if not conn.recv(1):         # returns when the browser gives up/closes
                    print(f"{stamp()}  STALL   client closed it", flush=True)
                    return
            return

        if path.startswith("/ws") and is_ws:
            print(f"{stamp()}  NORMAL  handshake ARRIVED  <-- if this is late, the browser held it back",
                  flush=True)
            conn.sendall((
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {ws_accept(hdrs['sec-websocket-key'])}\r\n\r\n"
            ).encode())
            print(f"{stamp()}  NORMAL  101 sent", flush=True)
            held.append(conn)
            while True:
                time.sleep(30)

        if path.startswith("/control"):
            print(f"{stamp()}  CONTROL plain HTTP GET arrived", flush=True)
            body = b"ok"
        else:
            body = PAGE.encode()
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
print(f"{stamp()}  listening on 0.0.0.0:{PORT}", flush=True)
while True:
    c, a = srv.accept()
    threading.Thread(target=handle, args=(c, a), daemon=True).start()
