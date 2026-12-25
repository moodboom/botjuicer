# install.ps1 - "Connect a Windows PC" (docs/design/connect-computer.md, piece 3). TEMPLATE: GET /c/<code>.ps1 (server/routes/connect.js)
# serves it with the __MAM_*__ placeholders filled in; the member runs   powershell -c "irm https://<site>/c/<code>.ps1 | iex"
# ASCII only. Two stages: this outer part runs as the member (no rights needed), says what will happen, and starts the inner
# part elevated (the one UAC prompt). The inner part, as administrator:
#   - Windows' own OpenSSH server: installed when missing. An sshd that is ALREADY RUNNING is left exactly as it is (port, listen
#     address, default shell); one we install or start is bound to 127.0.0.1 only (no new LAN / Internet exposure) with PowerShell
#     as its default shell. A service "sshd" that is another program (Cygwin, Git for Windows, an old OpenSSH) is used from its
#     own folders when it runs, and never started or changed; NOT YET RUN on such a machine;
#   - the workspace's public key into administrators_authorized_keys AND the member's own .ssh\authorized_keys (sshd reads the
#     first for an administrator, the second for a standard user);
#   - C:\ProgramData\my-ai-mind\ (agent.ps1, agent.token readable by SYSTEM + Administrators only, uninstall.ps1) and the scheduled
#     task "my-ai-mind agent" (SYSTEM, at startup): the agent dials OUT to the site, nothing listens for the Internet;
#   - registers the machine (name, ssh user, port, host key, the shell that answers ssh, a hash of the hardware id so that Windows
#     set up again on the same PC replaces its earlier entry) with the site, then starts the agent;
#   - asks the site for the end-to-end check (GET connect/check: the agent's socket, then the member's workspace signs in) and says
#     the result with the registered name. Exit code of the inner part: 0 connected, 2 installed but not working, 1 not installed.
# Whatever listens on port 22 decides which SSH server this is (a Cygwin sshd under another service name, or started by hand).
# Undo: powershell -ExecutionPolicy Bypass -File C:\ProgramData\my-ai-mind\uninstall.ps1   (as administrator)
& {
$ErrorActionPreference = 'Stop'
# The computer's name: its DNS host name (what the network calls it, e.g. from the router) when the network's DNS server has one for
# its main IPv4 address, else the NetBIOS name Windows shows. First label only; an IP address or localhost does not count.
$computer = $env:COMPUTERNAME
try {
  $sock = New-Object Net.Sockets.Socket([Net.Sockets.AddressFamily]::InterNetwork, [Net.Sockets.SocketType]::Dgram, [Net.Sockets.ProtocolType]::Udp)
  try { $sock.Connect('192.0.2.1', 53); $ip = $sock.LocalEndPoint.Address.ToString() } finally { $sock.Close() } # no packet is sent: this only picks the interface of the default route
  # Ask the network's DNS SERVER for the name of that address (a PTR query, DNS only). Not [Net.Dns]::GetHostEntry: for one of the PC's
  # own addresses Windows answers that from itself with the NetBIOS name and never asks the network (a PC registered under its
  # generated DESKTOP-... name although the LAN's DNS has another name for it, 2026-12-17).
  $label = ''
  try {
    $ptr = Resolve-DnsName -Name $ip -Type PTR -DnsOnly -QuickTimeout -ErrorAction Stop | Where-Object { $_.NameHost } | Select-Object -First 1
    if ($ptr) { $label = ([string]$ptr.NameHost).Split('.')[0] }
  } catch { }
  if ($label -and $label -ne 'localhost' -and $label -notmatch '^\d+$' -and -not [Net.IPAddress]::TryParse($label, [ref]$null)) { $computer = $label }
} catch { }
$mam = @{
  Site = '__MAM_SITE__'; Machine = '__MAM_MACHINE__'; Token = '__MAM_TOKEN__'; PubKey = '__MAM_PUBKEY__'; AgentB64 = '__MAM_AGENT_B64__'; Mode = '__MAM_MODE__'; Target = '__MAM_TARGET__'
  User = $env:USERNAME; Profile = $env:USERPROFILE; Computer = $computer
}
$body = @'
param([string]$ParamsFile, [switch]$Pause)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Step($t) { Write-Host ('  ' + $t) }
$ok = $false
try {
  $p = Get-Content -Raw -LiteralPath $ParamsFile | ConvertFrom-Json
  Remove-Item -LiteralPath $ParamsFile -Force
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $utf8 = New-Object Text.UTF8Encoding $false
  $dir = Join-Path $env:ProgramData 'my-ai-mind'
  $sshDir = Join-Path $env:ProgramData 'ssh'
  $cfg = Join-Path $sshDir 'sshd_config'
  $task = 'my-ai-mind agent'

  # 1. the SSH server. Windows' own OpenSSH server keeps its config, host keys and administrators_authorized_keys in
  #    C:\ProgramData\ssh. A service "sshd" that is ANOTHER program (Cygwin, Git for Windows, an old hand-installed OpenSSH) has
  #    none of that there: it is used as it is, from its own folders, or the run stops with a sentence that names it. It is never
  #    started, stopped or configured from here (starting a stopped one would start the wrong program).
  $own = Join-Path $env:WINDIR 'System32\OpenSSH\sshd.exe'
  $svc = Get-Service sshd -ErrorAction SilentlyContinue
  $running = [bool]($svc -and $svc.Status -eq 'Running')
  $cmd = ''; $exe = ''; $unixRoot = ''
  if ($svc) {
    try { $cmd = [Environment]::ExpandEnvironmentVariables([string](Get-CimInstance Win32_Service -Filter "Name='sshd'").PathName) } catch { }
    if ($cmd -match '^\s*"?([^"]*?\\sshd\.exe)') { $exe = $Matches[1] }
    elseif ($cmd -and $running) { # a wrapper (Cygwin's cygrunsrv): take the program that is running
      $pr = Get-CimInstance Win32_Process -Filter "Name='sshd.exe'" | Where-Object { $_.ExecutablePath } | Select-Object -First 1
      if ($pr) { $exe = [string]$pr.ExecutablePath }
    }
  }
  # Whatever LISTENS on port 22 now decides, not the service name: Cygwin's sshd is often the service "cygsshd", and one started by
  # hand is no service at all. Installing Windows' own server next to it would put two programs on one port.
  $viaSvc = $true
  try {
    $l = Get-NetTCPConnection -State Listen -LocalPort 22 -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($l) {
      $lexe = [string](Get-CimInstance Win32_Process -Filter ('ProcessId=' + $l.OwningProcess)).ExecutablePath
      if ($lexe -and $lexe -ne $own -and $lexe -ne $exe) { $exe = $lexe; $cmd = $lexe; $running = $true; $viaSvc = $false }
    }
  } catch { }
  $other = [bool]($cmd -and $exe -ne $own)
  if ($other) {
    $found = ''
    if ($exe) {
      $d0 = Split-Path -Parent $exe; $d1 = Split-Path -Parent $d0; $d2 = if ($d1) { Split-Path -Parent $d1 } else { '' }
      $cands = @($d0)
      foreach ($r in @($d1, $d2)) { if ($r) { $cands += (Join-Path $r 'etc\ssh'); $cands += (Join-Path $r 'etc') } }
      $cands += $sshDir
      foreach ($c in $cands) { if (Test-Path -LiteralPath (Join-Path $c 'sshd_config')) { $found = $c; break } }
    }
    $what = if ($exe) { $exe } else { $cmd }
    $undo = if ($viaSvc) { ' uninstall it (or remove its service: sc.exe delete sshd), then get a new line in __MAM_BRAND__ and try again.' } else { ' stop and uninstall it, then get a new line in __MAM_BRAND__ and try again.' }
    $as = if ($viaSvc) { ' as the Windows service sshd' } else { ' on port 22' }
    if ($found -eq $sshDir) { $other = $false } # an OpenSSH for Windows installed by hand: same folders as Windows' own
    elseif (-not $running) { throw ('Another SSH server is installed here as the Windows service sshd (' + $what + ') but it is not running. Start it, or' + $undo) }
    elseif (-not $found) { throw ('Another SSH server is running here' + $as + ' (' + $what + ') and its settings were not found. To use Windows'' own OpenSSH server instead,' + $undo) }
    else {
      $sshDir = $found; $cfg = Join-Path $sshDir 'sshd_config'
      if ($sshDir -match '^(.+)\\etc(\\ssh)?$') { $unixRoot = $Matches[1] }
      Step ('Another SSH server is already running here (' + $exe + '): used as it is.')
    }
  }
  $ours = -not $running
  if (-not $svc -and -not $other) {
    Step 'Installing the Windows OpenSSH server (this can take a minute or two)...'
    $cap = Get-WindowsCapability -Online -Name 'OpenSSH.Server*' | Select-Object -First 1
    if (-not $cap) { throw 'This Windows has no OpenSSH server to install.' }
    Add-WindowsCapability -Online -Name $cap.Name | Out-Null
    $svc = Get-Service sshd
  }
  if ($ours) {
    Step 'Setting up the OpenSSH server (this computer only, not reachable from the network)...'
    if (-not (Test-Path -LiteralPath $cfg)) { Start-Service sshd; Stop-Service sshd } # the first start writes the default config and the host keys
    $lines = @(Get-Content -LiteralPath $cfg)
    if (-not ($lines -match '^\s*ListenAddress\s')) { [IO.File]::WriteAllLines($cfg, [string[]](@('ListenAddress 127.0.0.1') + $lines), $utf8) }
    if (-not (Get-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -ErrorAction SilentlyContinue)) {
      if (-not (Test-Path 'HKLM:\SOFTWARE\OpenSSH')) { New-Item -Path 'HKLM:\SOFTWARE\OpenSSH' -Force | Out-Null }
      New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value (Join-Path $PSHOME 'powershell.exe') -PropertyType String -Force | Out-Null
    }
    Set-Service sshd -StartupType Automatic
    Start-Service sshd
  } elseif (-not $other) { Step 'The OpenSSH server is already running here: left as it is.' }
  $port = 22
  foreach ($l in @(Get-Content -LiteralPath $cfg)) { if ($l -match '^\s*Port\s+(\d+)') { $port = [int]$Matches[1]; break } }
  $hostKeyFile = ''
  foreach ($k in @('ed25519', 'ecdsa', 'rsa')) { $f = Join-Path $sshDir ('ssh_host_' + $k + '_key.pub'); if (Test-Path -LiteralPath $f) { $hostKeyFile = $f; break } }
  if (-not $hostKeyFile) { throw ('The SSH server has no host key in ' + $sshDir + '.') }
  $hostKey = ((Get-Content -LiteralPath $hostKeyFile -TotalCount 1).Trim() -split '\s+')[0..1] -join ' '
  # the agent reaches the server on 127.0.0.1: say so now when it does not answer there (another ListenAddress, another port)
  $answers = $false
  for ($i = 0; $i -lt 10 -and -not $answers; $i++) {
    $tcp = New-Object Net.Sockets.TcpClient
    try { $answers = $tcp.ConnectAsync('127.0.0.1', $port).Wait(1000) -and $tcp.Connected } catch { } finally { $tcp.Close() }
    if (-not $answers) { Start-Sleep -Milliseconds 500 }
  }
  if (-not $answers) { throw ('The SSH server on this computer does not answer on 127.0.0.1 port ' + $port + ' (settings: ' + $cfg + ').') }

  # 2. the workspace's key
  Step 'Adding your workspace key...'
  $blob = ($p.PubKey -split ' ')[1]
  function Add-Key($file, [switch]$Lock) {
    $new = -not (Test-Path -LiteralPath $file)
    $cur = if ($new) { '' } else { [IO.File]::ReadAllText($file) }
    if (-not $cur.Contains($blob)) {
      if ($cur.Length -gt 0 -and -not $cur.EndsWith("`n")) { $cur += "`r`n" }
      $d = Split-Path -Parent $file
      if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
      $line = $p.PubKey
      if ($p.Mode -eq 'model') { $line = 'restrict,port-forwarding,permitopen="' + $p.Target + '" ' + $p.PubKey } # model mode: no shell, one port forward
      [IO.File]::WriteAllText($file, $cur + $line + "`r`n", $utf8)
    }
    if ($new -and $Lock) { & icacls.exe $file /inheritance:r /grant '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null }
  }
  $adminKeys = Join-Path $sshDir 'administrators_authorized_keys'
  $userKeys = Join-Path (Join-Path $p.Profile '.ssh') 'authorized_keys'
  $keyFiles = @($userKeys)
  if (-not $other) { Add-Key $adminKeys -Lock; $keyFiles += $adminKeys } # only Windows' own server reads this one
  Add-Key $userKeys
  if ($unixRoot) { # Cygwin / MSYS keep a home of their own (<root>\home\<user>) unless set up to use the Windows profile
    $unixHome = Join-Path (Join-Path $unixRoot 'home') $p.User
    if (Test-Path -LiteralPath $unixHome) { $f = Join-Path (Join-Path $unixHome '.ssh') 'authorized_keys'; Add-Key $f; $keyFiles += $f }
  }

  # 3. the agent
  Step 'Installing the __MAM_BRAND__ agent...'
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue }
  [IO.File]::WriteAllBytes((Join-Path $dir 'agent.ps1'), [Convert]::FromBase64String($p.AgentB64))
  $tok = Join-Path $dir 'agent.token'
  if (Test-Path -LiteralPath $tok) { Remove-Item -LiteralPath $tok -Force }
  [IO.File]::WriteAllText($tok, $p.Token, $utf8)
  & icacls.exe $tok /inheritance:r /grant '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null
  $un = @(
    '# uninstall.ps1 - disconnect this computer from __MAM_BRAND__ (run as administrator). The OpenSSH server itself is left installed.',
    ('$blob = ''' + $blob + ''''),
    ('Unregister-ScheduledTask -TaskName ''' + $task + ''' -Confirm:$false -ErrorAction SilentlyContinue'),
    ('foreach ($f in @(' + (($keyFiles | ForEach-Object { '''' + $_ + '''' }) -join ', ') + ')) {'),
    '  if (Test-Path -LiteralPath $f) { $keep = @(Get-Content -LiteralPath $f | Where-Object { $_ -notlike (''*'' + $blob + ''*'') }); [IO.File]::WriteAllLines($f, [string[]]$keep, (New-Object Text.UTF8Encoding $false)) }',
    '}',
    ('Remove-Item -LiteralPath ''' + $dir + ''' -Recurse -Force'),
    'Write-Host ''This computer is no longer connected to __MAM_BRAND__.'''
  )
  [IO.File]::WriteAllLines((Join-Path $dir 'uninstall.ps1'), [string[]]$un, $utf8)

  # 4. tell the site who this is, then start the agent
  Step 'Registering this computer...'
  # what answers ssh here (the workspace checks it again by signing in): a Unix-style server brings its own shell; Windows' own
  # uses HKLM\SOFTWARE\OpenSSH DefaultShell, cmd when that is not set
  $shell = 'cmd'
  if ($unixRoot) { $shell = 'unix' }
  elseif (-not $other) {
    $ds = [string](Get-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -ErrorAction SilentlyContinue).DefaultShell
    if ($ds -match '(powershell|pwsh)\.exe$') { $shell = 'powershell' } elseif ($ds -match '(bash|sh|zsh)\.exe$') { $shell = 'unix' }
  } else { $shell = '' }
  # this computer's hardware id (hashed): Windows set up again on the same PC replaces its earlier connection instead of adding a second one
  $hw = ''
  try {
    $uuid = ([string](Get-CimInstance Win32_ComputerSystemProduct).UUID).Trim().ToLower()
    if ($uuid -match '^[0-9a-f-]{36}$' -and $uuid -notmatch '^(0|f|-)+$' -and $uuid -ne '03000200-0400-0500-0006-000700080009') {
      $hw = -join ([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes('mam-hw:' + $uuid)) | ForEach-Object { $_.ToString('x2') })
    }
  } catch { }
  $reg = @{ name = $p.Computer; ssh_user = $p.User; ssh_port = $port; host_key = $hostKey; shell = $shell; hw = $hw } | ConvertTo-Json
  $r = Invoke-RestMethod -Method Post -Uri ($p.Site + '/api/bp/v1/connect/register?m=' + $p.Machine) -Headers @{ Authorization = 'Bearer ' + $p.Token } -ContentType 'application/json' -Body $reg
  $log = Join-Path $dir 'agent.log'
  $arg = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $dir 'agent.ps1') + '" -Site ' + $p.Site + ' -MachineId ' + $p.Machine + ' -TokenFile "' + $tok + '" -SshPort ' + $port + ' -LogFile "' + $log + '"'
  $a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
  $t = New-ScheduledTaskTrigger -AtStartup
  $s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $task -Action $a -Trigger $t -Settings $s -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
  $mark = if (Test-Path -LiteralPath $log) { (Get-Item -LiteralPath $log).Length } else { 0 }
  Start-ScheduledTask -TaskName $task
  $up = $false
  for ($i = 0; $i -lt 40 -and -not $up; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Path -LiteralPath $log) { $txt = [IO.File]::ReadAllText($log); if ($txt.Length -gt $mark -and $txt.Substring($mark).Contains(' connected')) { $up = $true } }
  }
  # 5. the end-to-end check: the site says whether it has this computer's agent, and has the member's workspace sign in to it
  #    (relay -> agent -> the SSH server -> the key). 'unknown' = the workspace is not running now: nothing more to say.
  $chk = $null
  if ($up) {
    Step 'Checking the connection from your workspace...'
    try { $chk = Invoke-RestMethod -Method Get -Uri ($p.Site + '/api/bp/v1/connect/check?m=' + $p.Machine) -Headers @{ Authorization = 'Bearer ' + $p.Token } -TimeoutSec 75 } catch { }
  }
  $as = $r.name
  if ($r.replaced) { $as += ' (it replaces this computer''s earlier connection)' }
  Write-Host ''
  if (-not $up -or ($chk -and -not $chk.connected)) {
    Write-Host ('Installed as ' + $as + ', but NOT CONNECTED: the agent has not reached ' + $p.Site + ' yet. It keeps trying; see ' + $log) -ForegroundColor Yellow
    $code = 2
  } elseif ($chk -and $chk.signin -eq 'failed') {
    Write-Host ('Connected as ' + $as + ', but your workspace could NOT sign in to this computer: ' + $chk.error) -ForegroundColor Yellow
    Write-Host ('The SSH server here: ' + $(if ($exe) { $exe } else { $own }) + ' (settings: ' + $cfg + ').') -ForegroundColor Yellow
    $code = 2
  } else {
    $how = if ($chk -and $chk.signin -eq 'ok') { ' Your workspace signed in to it.' } else { '' }
    Write-Host ('Connected: ' + $as + '.' + $how + ' You can close this window and go back to __MAM_BRAND__.') -ForegroundColor Green
    $code = 0
  }
  $ok = $true
} catch {
  Write-Host ''
  Write-Host ('Not connected: ' + $_.Exception.Message) -ForegroundColor Red
  $code = 1
}
if ($Pause) { if ($code -eq 0) { Start-Sleep -Seconds 4 } else { Read-Host 'Press Enter to close' | Out-Null } }
exit $code
'@

Write-Host ''
Write-Host '__MAM_BRAND__: connecting this computer to your workspace.'
if ($mam.Mode -eq 'model') { Write-Host ('Your __MAM_BRAND__ workspace will be able to reach the model server at ' + $mam.Target + ' on this PC, and nothing else.') }
else { Write-Host 'Your __MAM_BRAND__ sessions will be able to work on this PC as an ADMINISTRATOR.' }
$tmp = Join-Path $env:TEMP ('mam-connect-' + [Guid]::NewGuid().ToString('N'))
try {
  [IO.File]::WriteAllText($tmp + '.ps1', $body)
  [IO.File]::WriteAllText($tmp + '.json', ($mam | ConvertTo-Json))
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $psExe = Join-Path $PSHOME 'powershell.exe' # the full path: the bare name is looked up by the shell, and that lookup can fail
  if ($admin) {
    & $psExe -NoProfile -ExecutionPolicy Bypass -File ($tmp + '.ps1') -ParamsFile ($tmp + '.json')
  } else {
    Write-Host 'This window is not an administrator window. Windows will now ask for permission: choose Yes.'
    $run = Start-Process $psExe -Verb RunAs -Wait -PassThru -WorkingDirectory $env:SystemRoot -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + $tmp + '.ps1" -ParamsFile "' + $tmp + '.json" -Pause')
    if ($run.ExitCode -eq 0) { Write-Host 'Done. Go back to __MAM_BRAND__.' -ForegroundColor Green }
    elseif ($run.ExitCode -eq 2) { Write-Host 'Installed, but not working yet: see the other window''s message.' -ForegroundColor Yellow }
    else { Write-Host 'Not connected. Get a new line in __MAM_BRAND__ and try again.' -ForegroundColor Yellow }
  }
} catch {
  # the permission prompt was refused, or Windows would not start an administrator window from here (a standard account, a policy,
  # a window that cannot elevate): say the way that always works
  Write-Host ('Not connected: Windows did not start the administrator step (' + $_.Exception.Message + ').') -ForegroundColor Yellow
  Write-Host 'Get a new line in __MAM_BRAND__, then right-click the Start button, choose "Terminal (Admin)" (Windows 10: "Windows PowerShell (Admin)") and paste the line there.'
} finally {
  Remove-Item -LiteralPath ($tmp + '.ps1'), ($tmp + '.json') -Force -ErrorAction SilentlyContinue
}
}
