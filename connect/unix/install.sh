#!/bin/sh
# install.sh - "Connect a computer" for macOS and Linux (docs/design/connect-computer.md, piece 3b). TEMPLATE: GET /c/<code>.sh
# (server/routes/connect.js) serves it with the placeholders in the assignments below filled in; the member runs
#   curl -fsSL https://<site>/c/<code>.sh | sh
# POSIX sh, no bashisms. Piped to sh, so everything that runs is inside main() and main is called on the LAST line: a download that
# is cut off is a syntax error or never reaches that line, and runs nothing. It does what install.ps1 does for Windows:
#   - a running ssh server is left exactly as it is (port, ListenAddress); a missing one is installed (Linux) or switched on (Mac:
#     Remote Login). Only an sshd this script INSTALLS gets "ListenAddress 127.0.0.1" (no new LAN / Internet exposure);
#   - the workspace's public key goes into ~/.ssh/authorized_keys of the user who runs this (never root's, never a duplicate);
#   - ~/.local/share/my-ai-mind/ gets agent.py, agent.token (mode 600), agent.log, uninstall.sh; the agent runs as THAT user, started
#     at boot (Linux: a systemd unit, or a user unit + linger without sudo; Mac: a LaunchDaemon with UserName); it dials OUT to the site;
#   - the machine registers with the site (name, ssh user, port, host key), then the agent starts.
# sudo is asked for once, up front, and only the steps that need root use it; no file in the home is ever written as root.
# Undo: sh ~/.local/share/my-ai-mind/uninstall.sh

SITE='__MAM_SITE__'
MACHINE='__MAM_MACHINE__'
TOKEN='__MAM_TOKEN__'
PUBKEY='__MAM_PUBKEY__'
PURPOSE='__MAM_MODE__'     # computer (a shell) or model (one port forward to TARGET, nothing else; docs/design/connect-model.md)
TARGET='__MAM_TARGET__'    # model mode only: host:port as seen from this machine (validated by the site: [A-Za-z0-9.-]:digits)

say() { printf '  %s\n' "$*"; }
fail() { printf '\nNot connected: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# Is something accepting connections on 127.0.0.1:<port>? (python3 is already known to be here)
probe() {
	python3 -c 'import socket,sys
s=socket.socket(); s.settimeout(2)
try:
    s.connect(("127.0.0.1", int(sys.argv[1])))
except Exception:
    sys.exit(1)' "$1" >/dev/null 2>&1
}

# The package manager of this Linux, as the word the install lines below switch on.
pkgmgr() {
	for m in apt-get dnf yum pacman zypper; do
		if have "$m"; then echo "$m"; return 0; fi
	done
	return 1
}
pkginstall() { # pkginstall <pkg manager> <package>   (as root)
	case "$1" in
		apt-get) $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y "$2" </dev/null || { $SUDO apt-get update </dev/null && $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y "$2" </dev/null; } ;;
		dnf) $SUDO dnf install -y "$2" </dev/null ;;
		yum) $SUDO yum install -y "$2" </dev/null ;;
		pacman) $SUDO pacman -S --noconfirm "$2" </dev/null ;;
		zypper) $SUDO zypper --non-interactive install "$2" </dev/null ;;
		*) return 1 ;;
	esac
}
pkgline() { # the line a person types to install <pkg>, per package manager
	case "$1" in
		apt-get) echo "sudo apt-get install $2" ;;
		dnf) echo "sudo dnf install $2" ;;
		yum) echo "sudo yum install $2" ;;
		pacman) echo "sudo pacman -S $2" ;;
		zypper) echo "sudo zypper install $2" ;;
		*) echo "install the package $2" ;;
	esac
}

sshd_bin() {
	if have sshd; then command -v sshd; elif [ -x /usr/sbin/sshd ]; then echo /usr/sbin/sshd; else return 1; fi
}
ssh_unit() { # the systemd unit of the ssh server: ssh (Debian, Ubuntu) or sshd (the rest)
	for u in ssh sshd; do
		if systemctl list-unit-files "$u.service" 2>/dev/null | grep -q "^$u.service"; then echo "$u"; return 0; fi
	done
	return 1
}
sshd_active() { # is an sshd service (or its socket) active under systemd?
	have systemctl || return 1
	for u in ssh sshd ssh.socket sshd.socket; do
		if systemctl is-active --quiet "$u" 2>/dev/null; then return 0; fi
	done
	return 1
}
sshd_port() { # the port of the ssh server's configuration (the first Port), 22 when it cannot be read
	p=''
	if b=$(sshd_bin); then
		if [ -n "$SUDO" ]; then p=$($SUDO "$b" -T 2>/dev/null | awk '$1=="port"{print $2; exit}'); else p=$("$b" -T 2>/dev/null | awk '$1=="port"{print $2; exit}'); fi
	fi
	case "$p" in ''|*[!0-9]*) p=$(awk 'tolower($1)=="port" && $2 ~ /^[0-9]+$/ {print $2; exit}' /etc/ssh/sshd_config 2>/dev/null || true) ;; esac
	case "$p" in ''|*[!0-9]*) p=22 ;; esac
	echo "$p"
}
wait_port() { # wait up to ~10 s for the ssh server to answer on 127.0.0.1
	i=0
	while [ "$i" -lt 20 ]; do
		if probe "$1"; then return 0; fi
		i=$((i + 1)); sleep 0.5 2>/dev/null || sleep 1
	done
	return 1
}

# Linux: make the ssh server we just INSTALLED listen on 127.0.0.1 only (a drop-in when sshd_config includes the directory,
# else one line appended to a fresh default file that has no ListenAddress yet). Never edits a file we did not just create blindly.
bind_local() {
	b=$(sshd_bin) || return 1
	if grep -Eqi '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/' /etc/ssh/sshd_config 2>/dev/null && [ -d /etc/ssh/sshd_config.d ]; then
		printf '# __MAM_BRAND__: this ssh server answers this computer only\nListenAddress 127.0.0.1\n' | $SUDO tee /etc/ssh/sshd_config.d/00-my-ai-mind.conf >/dev/null
		if ! $SUDO "$b" -t 2>/dev/null; then $SUDO rm -f /etc/ssh/sshd_config.d/00-my-ai-mind.conf; return 1; fi
	elif ! grep -Eqi '^[[:space:]]*ListenAddress' /etc/ssh/sshd_config 2>/dev/null; then
		printf '\n# __MAM_BRAND__: this ssh server answers this computer only\nListenAddress 127.0.0.1\n' | $SUDO tee -a /etc/ssh/sshd_config >/dev/null
		if ! $SUDO "$b" -t 2>/dev/null; then return 1; fi
	fi
	return 0
}

# Stop a previous agent of ours before its files are replaced (a second run of the installer).
stop_agent() {
	case "$OS" in
		mac) $SUDO launchctl bootout system/com.my-ai-mind.agent >/dev/null 2>&1 || true ;;
		linux)
			if [ "$ROOT" = 1 ] && have systemctl; then $SUDO systemctl stop my-ai-mind-agent.service >/dev/null 2>&1 || true; fi
			if have systemctl; then systemctl --user stop my-ai-mind-agent.service >/dev/null 2>&1 || true; fi
			;;
	esac
	if [ -f "$DIR/agent.pid" ]; then kill "$(cat "$DIR/agent.pid")" >/dev/null 2>&1 || true; rm -f "$DIR/agent.pid"; fi
}

# The systemd unit of the agent: $1 = an extra [Service] line (User=...) or '', $2 = the target that wants it.
unit_text() {
	printf '[Unit]\nDescription=__MAM_BRAND__ computer agent\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\n'
	[ -z "$1" ] || printf '%s\n' "$1"
	printf 'ExecStart="%s" "%s" --site %s --machine %s --token-file "%s" --ssh-port %s --log-file "%s"\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=%s\n' "$PY" "$DIR/agent.py" "$SITE" "$MACHINE" "$DIR/agent.token" "$PORT" "$LOG" "$2"
}

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

main() {
	set -eu
	umask 022
	printf '\n__MAM_BRAND__: connecting this computer to your workspace.\n'

	# 0. which system, who runs this
	case "$(uname -s)" in
		Darwin) OS=mac ;;
		Linux) OS=linux ;;
		*) fail "this installer is for macOS and Linux only." ;;
	esac
	USERNAME=$(id -un)
	if [ "$(id -u)" = 0 ]; then ROOT=1; SUDO=''; else ROOT=0; SUDO=sudo; fi
	HOME_DIR=${HOME:-$(cd ~ && pwd)}
	DIR="$HOME_DIR/.local/share/my-ai-mind"
	case "$USERNAME" in *[!A-Za-z0-9._-]*) fail "the account name \"$USERNAME\" has characters that cannot be used here." ;; esac

	# 1. python3 (the agent is one python3 script); nothing is changed before this passes
	if [ "$OS" = mac ] && [ "$(command -v python3 || true)" = /usr/bin/python3 ] && ! xcode-select -p >/dev/null 2>&1; then
		fail "Install Apple's command line tools first: xcode-select --install   (then run this line again)"
	fi
	if ! have python3 || ! python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 6) else 1)' >/dev/null 2>&1; then
		if [ "$OS" = mac ]; then fail "Install Apple's command line tools first: xcode-select --install   (then run this line again)"; fi
		pm=$(pkgmgr || true)
		fail "python3 (3.6 or newer) is needed first: $(pkgline "$pm" python3)   (then run this line again)"
	fi
	PY=$(command -v python3)
	have curl || fail "curl is needed."

	# 2. sudo, once, up front
	if [ "$ROOT" = 0 ]; then
		if have sudo; then
			if [ "$OS" = mac ]; then say "It asks for your Mac password once, to turn on Remote Login."
			else say "It asks for your sudo password once, to install or start the ssh server."; fi
		fi
		if have sudo && sudo -v; then ROOT=1
		elif [ "$OS" = mac ]; then fail "this needs a Mac administrator account (sudo)."
		else say "No sudo here: using what is already installed, and a per-user service."; SUDO=''
		fi
	fi
	case "$PURPOSE" in
		computer) ;;
		model) case "$TARGET" in ''|*[!A-Za-z0-9.:-]*|*:|:*) fail "this link carries no valid model address." ;; esac ;;
		*) fail "this link is not valid." ;;
	esac
	if [ "$PURPOSE" = model ]; then say "Your __MAM_BRAND__ workspace will be able to reach the model server at $TARGET on this computer, and nothing else."
	else say "Your __MAM_BRAND__ sessions will be able to work on this computer as $USERNAME."; fi

	# 3. the ssh server
	OURS=''
	if [ "$OS" = mac ]; then
		PORT=$(sshd_port)
		if ! probe "$PORT"; then
			say "Turning on Remote Login..."
			$SUDO systemsetup -setremotelogin on </dev/null >/dev/null 2>&1 || $SUDO launchctl load -w /System/Library/LaunchDaemons/ssh.plist >/dev/null 2>&1 || true
			wait_port "$PORT" || fail "Remote Login could not be turned on. Turn it on in System Settings > General > Sharing > Remote Login, then run this line again."
			OURS=mac
		else say "Remote Login is already on: left as it is."; fi
	else
		PORT=$(sshd_port)
		if probe "$PORT"; then
			say "The ssh server is already running here: left as it is."
		elif sshd_active; then
			fail "an ssh server is running here but not on 127.0.0.1 (its ListenAddress). It is left as it is; allow 127.0.0.1 in its sshd_config and run this line again."
		else
			if ! sshd_bin >/dev/null; then
				[ "$ROOT" = 1 ] || fail "there is no ssh server here and no sudo to install one."
				pm=$(pkgmgr || true)
				[ -n "$pm" ] || fail "there is no ssh server here and no known package manager: install openssh-server, then run this line again."
				say "Installing the ssh server (this can take a minute)..."
				pkginstall "$pm" openssh-server || fail "the ssh server could not be installed ($(pkgline "$pm" openssh-server))."
				OURS=installed
				say "Setting it up (this computer only, not reachable from the network)..."
				bind_local || say "(it could not be limited to this computer; its own settings stay in force)"
			else
				[ "$ROOT" = 1 ] || fail "the ssh server here is not running and there is no sudo to start it."
			fi
			if have systemctl && [ -d /run/systemd/system ] && unit=$(ssh_unit); then
				$SUDO systemctl enable "$unit" >/dev/null 2>&1 || true
				$SUDO systemctl restart "$unit" </dev/null || $SUDO systemctl restart "$unit.socket" </dev/null || fail "the ssh server could not be started."
			elif have service && { $SUDO service ssh restart </dev/null >/dev/null 2>&1 || $SUDO service sshd restart </dev/null >/dev/null 2>&1; }; then :
			else
				b=$(sshd_bin) || fail "the ssh server could not be started."
				$SUDO mkdir -p /run/sshd; $SUDO ssh-keygen -A >/dev/null 2>&1 || true
				$SUDO "$b" </dev/null || fail "the ssh server could not be started."
			fi
			PORT=$(sshd_port)
			wait_port "$PORT" || fail "the ssh server does not answer on 127.0.0.1:$PORT."
		fi
	fi
	HOSTKEY=''
	for t in ed25519 ecdsa rsa; do
		f="/etc/ssh/ssh_host_${t}_key.pub"
		if [ -r "$f" ]; then HOSTKEY=$(awk '{print $1 " " $2; exit}' "$f"); break; fi
	done
	[ -n "$HOSTKEY" ] || fail "the ssh server has no readable host key."

	# 4. the workspace's key, for the user who runs this
	say "Adding your workspace key..."
	BLOB=$(printf '%s' "$PUBKEY" | cut -d' ' -f2)
	mkdir -p "$HOME_DIR/.ssh"; chmod 700 "$HOME_DIR/.ssh"
	AK="$HOME_DIR/.ssh/authorized_keys"
	[ -e "$AK" ] || { : > "$AK"; chmod 600 "$AK"; }
	if [ "$PURPOSE" = model ]; then
		# a plain line for this key (a connected computer) already allows the forward: it stays a computer. Otherwise ONE restricted line holds
		# the targets of every model connection on this machine (sshd uses the first line that matches the key).
		if ! grep -F "$BLOB" "$AK" | grep -qv '^restrict,'; then
			OPTS=$(grep -F "$BLOB" "$AK" | grep '^restrict,' | head -n 1 | sed -n 's/^restrict,port-forwarding,\(.*\) ssh-ed25519 .*$/\1/p')
			case ",$OPTS," in *"permitopen=\"$TARGET\""*) ;; *) OPTS="${OPTS:+$OPTS,}permitopen=\"$TARGET\"" ;; esac
			AKT=$(mktemp); grep -vF "$BLOB" "$AK" > "$AKT" || true; cat "$AKT" > "$AK"; rm -f "$AKT"
			if [ -s "$AK" ] && [ "$(tail -c1 "$AK" | wc -l | tr -d ' ')" = 0 ]; then printf '\n' >> "$AK"; fi
			printf 'restrict,port-forwarding,%s %s\n' "$OPTS" "$PUBKEY" >> "$AK"
		fi
	elif ! grep -qF "$BLOB" "$AK"; then
		if [ -s "$AK" ] && [ "$(tail -c1 "$AK" | wc -l | tr -d ' ')" = 0 ]; then printf '\n' >> "$AK"; fi
		printf '%s\n' "$PUBKEY" >> "$AK"
	elif ! grep -F "$BLOB" "$AK" | grep -qv '^restrict,'; then
		# only restricted (model) lines so far: this machine becomes a computer
		AKT=$(mktemp); grep -vF "$BLOB" "$AK" > "$AKT" || true; cat "$AKT" > "$AK"; rm -f "$AKT"
		if [ -s "$AK" ] && [ "$(tail -c1 "$AK" | wc -l | tr -d ' ')" = 0 ]; then printf '\n' >> "$AK"; fi
		printf '%s\n' "$PUBKEY" >> "$AK"
	fi

	# 5. the agent
	say "Installing the __MAM_BRAND__ agent..."
	mkdir -p "$DIR"; chmod 700 "$DIR"
	stop_agent
	"$PY" -c 'import base64,sys; sys.stdout.buffer.write(base64.b64decode(sys.stdin.read()))' > "$DIR/agent.py.new" <<'MAM_AGENT_EOF'
__MAM_AGENT_B64__
MAM_AGENT_EOF
	chmod 755 "$DIR/agent.py.new"; mv "$DIR/agent.py.new" "$DIR/agent.py"
	rm -f "$DIR/agent.token"; ( umask 077; printf '%s' "$TOKEN" > "$DIR/agent.token" ); chmod 600 "$DIR/agent.token"
	LOG="$DIR/agent.log"; [ -e "$LOG" ] || { : > "$LOG"; chmod 600 "$LOG"; }

	# the service mode: decided now so uninstall.sh can name it
	MODE=nohup
	if [ "$OS" = mac ]; then MODE=launchd
	elif have systemctl && [ -d /run/systemd/system ]; then
		if [ "$ROOT" = 1 ]; then MODE=systemd-system; else MODE=systemd-user; fi
	fi
	if [ "$OS" = linux ] && [ "$MODE" = systemd-user ] && ! systemctl --user show-environment >/dev/null 2>&1; then MODE=nohup; fi
	case "$OURS" in
		mac) SSHD_NOTE="Remote Login was turned on by the installer and is still on. To turn it off: sudo systemsetup -setremotelogin off   (or System Settings > General > Sharing)." ;;
		installed) pm=$(pkgmgr || echo apt-get); case "$pm" in apt-get) rm_line="sudo apt-get remove openssh-server" ;; dnf) rm_line="sudo dnf remove openssh-server" ;; yum) rm_line="sudo yum remove openssh-server" ;; pacman) rm_line="sudo pacman -R openssh" ;; zypper) rm_line="sudo zypper remove openssh-server" ;; *) rm_line="remove the openssh-server package" ;; esac
			SSHD_NOTE="The ssh server was installed by the installer and is still here. To remove it: $rm_line   (and sudo rm -f /etc/ssh/sshd_config.d/00-my-ai-mind.conf)." ;;
		*) SSHD_NOTE='' ;;
	esac
	NOTE_LINE=''
	[ -z "$SSHD_NOTE" ] || NOTE_LINE="echo '$SSHD_NOTE'"
	cat > "$DIR/uninstall.sh" <<MAM_UNINSTALL_EOF
#!/bin/sh
# uninstall.sh - disconnect this computer from __MAM_BRAND__. Run as the same user:  sh $DIR/uninstall.sh
cd / || exit 1
DIR='$DIR'
BLOB='$BLOB'
AK='$AK'
S='$SUDO'
case '$MODE' in
	systemd-system) \$S systemctl disable --now my-ai-mind-agent.service >/dev/null 2>&1; \$S rm -f /etc/systemd/system/my-ai-mind-agent.service; \$S systemctl daemon-reload ;;
	systemd-user) systemctl --user disable --now my-ai-mind-agent.service >/dev/null 2>&1; rm -f "\$HOME/.config/systemd/user/my-ai-mind-agent.service"; systemctl --user daemon-reload ;;
	launchd) \$S launchctl bootout system/com.my-ai-mind.agent >/dev/null 2>&1; \$S rm -f /Library/LaunchDaemons/com.my-ai-mind.agent.plist ;;
	*) if [ -f "\$DIR/agent.pid" ]; then kill "\$(cat "\$DIR/agent.pid")" >/dev/null 2>&1; fi ;;
esac
if [ -f "\$AK" ]; then
	t=\$(mktemp) && grep -vF "\$BLOB" "\$AK" > "\$t"; cat "\$t" > "\$AK"; rm -f "\$t"
fi
rm -rf "\$DIR"
echo 'This computer is no longer connected to __MAM_BRAND__.'
$NOTE_LINE
MAM_UNINSTALL_EOF
	chmod 755 "$DIR/uninstall.sh"

	# 6. tell the site who this is
	say "Registering this computer..."
	NAME=''
	if [ "$OS" = mac ]; then NAME=$(scutil --get LocalHostName 2>/dev/null || true); fi
	[ -n "$NAME" ] || NAME=$(hostname -s 2>/dev/null || true)
	[ -n "$NAME" ] || NAME=$(hostname 2>/dev/null || true)
	NAME=$(printf '%s' "$NAME" | tr -cd 'A-Za-z0-9._ -')
	[ -n "$NAME" ] || NAME=computer
	# the hardware id, hashed like connect/windows/install.ps1 does (the same box booting Windows and Linux gets the SAME hash): the site
	# tells a system set up again, and another system of the same computer, from a different computer by it. Never fails the install.
	HWID=''
	if [ "$OS" = linux ]; then
		HWID=$(cat /sys/class/dmi/id/product_uuid 2>/dev/null || { [ -n "$SUDO" ] && sudo -n cat /sys/class/dmi/id/product_uuid 2>/dev/null; } || true)
	elif have ioreg; then
		HWID=$(ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null | sed -n 's/.*"IOPlatformUUID" = "\([^"]*\)".*/\1/p' | head -n 1)
	fi
	HWID=$(printf '%s' "$HWID" | tr 'A-F' 'a-f' | tr -d ' \t\r\n')
	case "$HWID" in
		????????-????-????-????-????????????) ;;
		*) HWID='' ;;
	esac
	if printf '%s' "$HWID" | grep -Eq '[^0-9a-f-]|^[0f-]*$' || [ "$HWID" = 03000200-0400-0500-0006-000700080009 ]; then HWID=''; fi
	HW=''
	if [ -n "$HWID" ]; then
		if have sha256sum; then HW=$(printf '%s' "mam-hw:$HWID" | sha256sum | cut -d' ' -f1)
		elif have shasum; then HW=$(printf '%s' "mam-hw:$HWID" | shasum -a 256 | cut -d' ' -f1); fi
	fi
	# the distribution: one computer can boot several systems under one host name, and two Linux systems are told apart by it
	FLAVOR=''
	if [ "$OS" = linux ] && [ -r /etc/os-release ]; then FLAVOR=$(. /etc/os-release 2>/dev/null; printf '%s' "${ID:-}" | tr -cd 'a-z0-9'); fi
	JSON=$(printf '{"name":"%s","ssh_user":"%s","ssh_port":%s,"host_key":"%s","flavor":"%s","hw":"%s"}' "$NAME" "$USERNAME" "$PORT" "$HOSTKEY" "$FLAVOR" "$HW")
	REPLY=$(mktemp)
	CODE=$(curl -sS -o "$REPLY" -w '%{http_code}' -X POST "$SITE/api/bp/v1/connect/register?m=$MACHINE" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data "$JSON" </dev/null) || CODE=000
	if [ "$CODE" != 200 ]; then msg=$(cat "$REPLY" 2>/dev/null | head -c 300 || true); rm -f "$REPLY"; fail "the site refused the registration (HTTP $CODE) $msg"; fi
	NAME=$("$PY" -c 'import json,sys; print(json.load(sys.stdin)["name"])' < "$REPLY") || NAME=$NAME
	rm -f "$REPLY"

	# 7. start the agent, as this user, at boot
	MARK=$(wc -c < "$LOG" | tr -d ' ')
	case "$MODE" in
		systemd-system|systemd-user)
			if [ "$MODE" = systemd-system ]; then
				unit_text "User=$USERNAME" multi-user.target | $SUDO tee /etc/systemd/system/my-ai-mind-agent.service >/dev/null
				$SUDO systemctl daemon-reload
				$SUDO systemctl enable my-ai-mind-agent.service >/dev/null 2>&1
				$SUDO systemctl restart my-ai-mind-agent.service
			else
				mkdir -p "$HOME_DIR/.config/systemd/user"
				unit_text '' default.target > "$HOME_DIR/.config/systemd/user/my-ai-mind-agent.service"
				systemctl --user daemon-reload
				systemctl --user enable my-ai-mind-agent.service >/dev/null 2>&1
				systemctl --user restart my-ai-mind-agent.service
				loginctl enable-linger "$USERNAME" >/dev/null 2>&1 || say "(it could not start at boot without a login: that needs an administrator: sudo loginctl enable-linger $USERNAME)"
			fi
			;;
		launchd)
			PL=$(mktemp)
			cat > "$PL" <<MAM_PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>com.my-ai-mind.agent</string>
	<key>UserName</key><string>$(xml "$USERNAME")</string>
	<key>ProgramArguments</key>
	<array>
		<string>$(xml "$PY")</string>
		<string>$(xml "$DIR/agent.py")</string>
		<string>--site</string><string>$(xml "$SITE")</string>
		<string>--machine</string><string>$(xml "$MACHINE")</string>
		<string>--token-file</string><string>$(xml "$DIR/agent.token")</string>
		<string>--ssh-port</string><string>$(xml "$PORT")</string>
		<string>--log-file</string><string>$(xml "$LOG")</string>
	</array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>5</integer>
	<key>StandardOutPath</key><string>/dev/null</string>
	<key>StandardErrorPath</key><string>/dev/null</string>
</dict>
</plist>
MAM_PLIST_EOF
			$SUDO cp "$PL" /Library/LaunchDaemons/com.my-ai-mind.agent.plist; rm -f "$PL"
			$SUDO chown root:wheel /Library/LaunchDaemons/com.my-ai-mind.agent.plist
			$SUDO chmod 644 /Library/LaunchDaemons/com.my-ai-mind.agent.plist
			$SUDO launchctl bootstrap system /Library/LaunchDaemons/com.my-ai-mind.agent.plist 2>/dev/null || $SUDO launchctl load -w /Library/LaunchDaemons/com.my-ai-mind.agent.plist
			;;
		*)
			say "This computer has no service manager here: the agent runs now but will NOT start again after a reboot. Run this line again after a reboot."
			nohup "$PY" "$DIR/agent.py" --site "$SITE" --machine "$MACHINE" --token-file "$DIR/agent.token" --ssh-port "$PORT" --log-file "$LOG" </dev/null >/dev/null 2>&1 &
			echo $! > "$DIR/agent.pid"
			;;
	esac

	# 8. wait for the agent to reach the site
	UP=''
	i=0
	while [ "$i" -lt 40 ] && [ -z "$UP" ]; do
		sleep 0.5 2>/dev/null || sleep 1
		if tail -c +"$((MARK + 1))" "$LOG" 2>/dev/null | grep -q ' connected$'; then UP=1; fi
		i=$((i + 1))
	done
	printf '\n'
	if [ -n "$UP" ]; then printf 'Connected: %s. You can close this window and go back to __MAM_BRAND__.\n' "$NAME"
	else printf 'Installed as %s, but the agent has not reached %s yet. It keeps trying; see %s\n' "$NAME" "$SITE" "$LOG"; fi
}

main "$@"
