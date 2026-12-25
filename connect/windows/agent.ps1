# agent.ps1 - the botjuicer computer agent for Windows (docs/design/connect-computer.md, piece 3). Windows PowerShell 5.1 = every
# Windows 10/11; nothing to download: the pump is C# compiled by Add-Type with the .NET Framework that ships with Windows.
# It dials OUT to the site (no inbound port, no firewall rule), holds one control WebSocket to the relay (server/lib/relay.js) and,
# for each `open <id>` it receives, opens one data WebSocket and pipes it to THIS machine's own sshd on 127.0.0.1:<SshPort>.
# ssh runs end to end between the member's sandbox and that sshd; the agent and the relay only carry ciphertext.
#   powershell -NoProfile -ExecutionPolicy Bypass -File agent.ps1 -Site https://example.com -MachineId 7 -TokenFile C:\ProgramData\my-ai-mind\agent.token [-SshPort 22] [-LogFile <path>]
# Installed and started by install.ps1 (a scheduled task as SYSTEM); -MachineId + the token in -TokenFile are this machine's identity (table `machines`).
# Runs until stopped; a lost control socket is redialled (1 s doubling to 30 s) and a line with no frame for 70 s counts as lost
# (the relay sends `hb` every 25 s). Every connect / disconnect / tunnel end is written with a timestamp to the console and -LogFile.
param(
  [Parameter(Mandatory = $true)][string]$Site,
  [Parameter(Mandatory = $true)][int]$MachineId,
  [Parameter(Mandatory = $true)][string]$TokenFile,
  [int]$SshPort = 22,
  [string]$LogFile = ''
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$token = (Get-Content -Raw -LiteralPath $TokenFile).Trim()

# C# 5 only (the compiler inside .NET Framework 4.x): no string interpolation, no ?., no await in catch.
Add-Type -IgnoreWarnings -TypeDefinition @'
using System;
using System.IO;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public static class MamAgent {
  static string url, token, logFile;
  static int port;
  static readonly object gate = new object();

  static void Log(string s) {
    var line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + s;
    lock (gate) {
      Console.WriteLine(line);
      if (!String.IsNullOrEmpty(logFile)) { try { File.AppendAllText(logFile, line + "\r\n"); } catch (Exception) { } }
    }
  }
  static string Flat(Exception e) {
    while (e.InnerException != null) e = e.InnerException;
    return e.GetType().Name + ": " + e.Message;
  }
  // Keep the PC awake while a tunnel is open: Windows does not count an ssh session as activity, so a PC on the default plan
  // goes to sleep after its idle timeout in the middle of the member's work (a test PC, 2026-11-22: asleep 30 minutes after the
  // last keypress). A power request (not SetThreadExecutionState, which belongs to one thread) is held from the first open
  // tunnel to the last close; it shows in `powercfg /requests`. With no tunnel the PC sleeps as its owner set it.
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct ReasonContext { public uint Version; public uint Flags; [MarshalAs(UnmanagedType.LPWStr)] public string Reason; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr PowerCreateRequest(ref ReasonContext c);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool PowerSetRequest(IntPtr h, int type);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool PowerClearRequest(IntPtr h, int type);
  static IntPtr power = IntPtr.Zero;
  static string brand = "__MAM_BRAND__";   // the name of the site: the server fills it in when it serves the installer
  static int tunnels;
  static void Awake(int d) {
    lock (gate) {
      int before = tunnels; tunnels += d;
      try {
        if (power == IntPtr.Zero) {
          var c = new ReasonContext(); c.Version = 0; c.Flags = 1; c.Reason = brand + ": a session from your workspace is open";
          power = PowerCreateRequest(ref c);
        }
        if (power == IntPtr.Zero || power == new IntPtr(-1)) return;
        if (before == 0 && tunnels > 0) PowerSetRequest(power, 1);        // 1 = PowerRequestSystemRequired
        else if (before > 0 && tunnels == 0) PowerClearRequest(power, 1);
      } catch (Exception) { }
    }
  }

  static string Age(DateTime t0) { return ((int)(DateTime.UtcNow - t0).TotalSeconds) + "s"; }

  static async Task<ClientWebSocket> Open(string extra) {
    var ws = new ClientWebSocket();
    try {
      ws.Options.SetRequestHeader("Authorization", "Bearer " + token);
      ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
      using (var cts = new CancellationTokenSource(15000)) { await ws.ConnectAsync(new Uri(url + extra), cts.Token); }
      return ws;
    } catch (Exception) { ws.Dispose(); throw; }
  }

  // relay -> sshd
  static async Task<string> PumpIn(ClientWebSocket ws, NetworkStream s, long[] n) {
    var buf = new byte[65536];
    var seg = new ArraySegment<byte>(buf);
    try {
      while (true) {
        var r = await ws.ReceiveAsync(seg, CancellationToken.None);
        if (r.MessageType == WebSocketMessageType.Close) return "closed by the relay (" + r.CloseStatus + ")";
        await s.WriteAsync(buf, 0, r.Count);
        n[0] += r.Count;
      }
    } catch (Exception e) { return Flat(e); }
  }
  // sshd -> relay
  static async Task<string> PumpOut(NetworkStream s, ClientWebSocket ws, long[] n) {
    var buf = new byte[32768];
    try {
      while (true) {
        int c = await s.ReadAsync(buf, 0, buf.Length);
        if (c == 0) return "sshd closed";
        await ws.SendAsync(new ArraySegment<byte>(buf, 0, c), WebSocketMessageType.Binary, true, CancellationToken.None);
        n[1] += c;
      }
    } catch (Exception e) { return Flat(e); }
  }

  static async Task Tunnel(string id) {
    TcpClient tcp = null; ClientWebSocket ws = null;
    var t0 = DateTime.UtcNow; var n = new long[2]; string why;
    var tag = "tunnel " + (id.Length > 8 ? id.Substring(0, 8) : id);
    Awake(1);
    try {
      tcp = new TcpClient();
      tcp.NoDelay = true;
      await tcp.ConnectAsync("127.0.0.1", port);
      ws = await Open("&data=" + id);
      Log(tag + " open");
      var s = tcp.GetStream();
      var a = PumpIn(ws, s, n);
      var b = PumpOut(s, ws, n);
      var first = await Task.WhenAny(a, b);
      why = (first == a ? "relay side: " : "ssh side: ") + first.Result;
    } catch (Exception e) { why = Flat(e); }
    if (ws != null) { try { ws.Abort(); ws.Dispose(); } catch (Exception) { } }
    if (tcp != null) { try { tcp.Close(); } catch (Exception) { } }
    Awake(-1);
    Log(tag + " closed after " + Age(t0) + " in=" + n[0] + " out=" + n[1] + ": " + why);
  }

  static async Task Control() {
    int wait = 1;
    var buf = new byte[4096];
    while (true) {
      ClientWebSocket ws = null; var t0 = DateTime.UtcNow; string why; bool was = false;
      try {
        ws = await Open("");
        was = true; t0 = DateTime.UtcNow;
        Log("connected");
        while (true) {
          WebSocketReceiveResult r;
          using (var cts = new CancellationTokenSource(70000)) { r = await ws.ReceiveAsync(new ArraySegment<byte>(buf), cts.Token); }
          if (r.MessageType == WebSocketMessageType.Close) { why = "closed by the relay (" + r.CloseStatus + " " + r.CloseStatusDescription + ")"; break; }
          var msg = Encoding.UTF8.GetString(buf, 0, r.Count);
          if (msg.StartsWith("open ")) {
            var id = msg.Substring(5).Trim();
            var t = Task.Run(() => Tunnel(id));
          }
        }
      } catch (OperationCanceledException) { why = was ? "no frame from the relay for 70 s" : "connect timed out";
      } catch (Exception e) { why = Flat(e); }
      if (ws != null) { try { ws.Abort(); ws.Dispose(); } catch (Exception) { } }
      if (was) wait = 1;
      Log((was ? "disconnected after " + Age(t0) : "connect failed") + ": " + why + "; retry in " + wait + " s");
      await Task.Delay(wait * 1000);
      wait = Math.Min(wait * 2, 30);
    }
  }

  public static void Run(string site, int machine, string tok, int sshPort, string log) {
    token = tok; port = sshPort; logFile = log;
    url = site.TrimEnd('/').Replace("https://", "wss://").Replace("http://", "ws://") + "/api/bp/v1/connect/agent?m=" + machine;
    if (brand.StartsWith("__MAM_")) brand = "botjuicer";   // run by hand from a checkout
    Log(brand + " agent: machine " + machine + " -> " + site + " (sshd on 127.0.0.1:" + sshPort + ")");
    Control().GetAwaiter().GetResult();
  }
}
'@
[MamAgent]::Run($Site, $MachineId, $token, $SshPort, $LogFile)
