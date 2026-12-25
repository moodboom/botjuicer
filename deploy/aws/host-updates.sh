#!/bin/bash
# deploy/aws/host-updates.sh: automatic security updates on an AWS host of the deploy (Amazon Linux 2023). Runs ON the host as root,
# sent by dev/app-deploy.sh and dev/sandbox-host-deploy.sh at every deploy; idempotent, and quick once it is set up.
#
#   - Amazon Linux 2023 pins its repositories to the release the machine was installed from: no update is ever offered until
#     /etc/dnf/vars/releasever says `latest`.
#   - dnf-automatic installs SECURITY updates only, once a day (06:00 UTC, plus up to 5 minutes). A machine that was off at that hour
#     (the workspace host is stopped while idle) runs it right after its next start.
#   - Docker keeps containers running while its own service restarts (live-restore): the docker package restarts the service when it is
#     updated, which without this would end every workspace (or the app) at the hour of the update.
#   - A new kernel is used from the next boot. The workspace host boots at every wake; the app host has to be restarted by hand
#     (the last line printed says when one is due).
#
#   host-updates.sh          # set up, print the state
#   host-updates.sh now      # the same, then run the update once and wait for it
set -euo pipefail

[ "$(cat /etc/dnf/vars/releasever 2>/dev/null || true)" = latest ] || echo latest > /etc/dnf/vars/releasever
rpm -q dnf-automatic >/dev/null 2>&1 || dnf install -y -q dnf-automatic >/dev/null

conf="$(mktemp)"
cat > "$conf" <<'CONF'
# written by deploy/aws/host-updates.sh (botjuicer): security updates only, installed without asking, never a reboot
[commands]
upgrade_type = security
random_sleep = 0
download_updates = yes
apply_updates = yes
reboot = never

[emitters]
emit_via = stdio

[base]
debuglevel = 1
CONF
cmp -s "$conf" /etc/dnf/automatic.conf || install -m 644 "$conf" /etc/dnf/automatic.conf
rm -f "$conf"

d=/etc/systemd/system/dnf-automatic-install.timer.d
if [ ! -f "$d/mam.conf" ]; then
	mkdir -p "$d"
	printf '[Timer]\nRandomizedDelaySec=5m\nPersistent=true\n' > "$d/mam.conf"
	systemctl daemon-reload
fi
systemctl is-enabled -q dnf-automatic-install.timer 2>/dev/null || systemctl enable -q dnf-automatic-install.timer
systemctl is-active -q dnf-automatic-install.timer || systemctl start dnf-automatic-install.timer

if [ "$(docker info -f '{{.LiveRestoreEnabled}}' 2>/dev/null)" != true ]; then
	python3 - <<'PY'
import json, os
p = '/etc/docker/daemon.json'
c = json.load(open(p)) if os.path.exists(p) and open(p).read().strip() else {}
c['live-restore'] = True
text = json.dumps(c, indent=2) + '\n'
open(p, 'w').write(text)
PY
	systemctl reload docker   # read without a restart: running containers are not touched
	for i in $(seq 1 20); do [ "$(docker info -f '{{.LiveRestoreEnabled}}' 2>/dev/null)" = true ] && break; sleep 0.5; done
fi

if [ "${1:-}" = now ]; then
	# not `systemctl start` and wait: an update of systemd or D-Bus itself cuts that wait off while the run goes on
	rpm -qa | sort > /run/mam-rpm-before
	systemctl start --no-block dnf-automatic-install.service
	st=activating
	for i in $(seq 1 900); do
		sleep 2
		st="$(systemctl show dnf-automatic-install.service -p ActiveState --value 2>/dev/null || echo activating)"
		[ "$st" = inactive ] || [ "$st" = failed ] && break
	done
	n="$(rpm -qa | sort | comm -13 /run/mam-rpm-before - | wc -l)"; rm -f /run/mam-rpm-before
	echo "security updates: run ended '$st' ($(systemctl show dnf-automatic-install.service -p Result --value 2>/dev/null)), $n package(s) changed"
fi

next="$(systemctl show dnf-automatic-install.timer -p NextElapseUSecRealtime --value)"
last="$(systemctl show dnf-automatic-install.service -p ExecMainExitTimestamp --value)"
boot=no; dnf -q needs-restarting -r >/dev/null 2>&1 || boot=YES
echo "security updates: automatic (next run ${next:-unknown}; last ${last:-never}); docker keeps containers through its restart: $(docker info -f '{{.LiveRestoreEnabled}}' 2>/dev/null); restart of this machine due for a new kernel or library: $boot"
