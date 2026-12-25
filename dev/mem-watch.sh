#!/usr/bin/env bash
# dev/mem-watch.sh — a short series of one-line samples of the workspace host while sessions work (dev/aws-host-sh.sh sandbox dev/mem-watch.sh;
# MAM_AWS_WAIT must cover it). Each line: time, load, host used / available MB, then every workspace's cgroup memory in MiB and processor %.
# Ends with the peak memory each workspace's cgroup has reached since it started (memory.peak) and the kernel's out-of-memory kills.
for i in $(seq 1 "${SAMPLES:-14}"); do
  h=$(free -m | awk 'NR==2{print "used="$3" avail="$7}')
  s=$(docker stats --no-stream --format '{{.Name}}={{.MemUsage}}/{{.CPUPerc}}' | grep sandbox-u | sed 's/mam-sandbox-//; s/MiB \/ [0-9.]*GiB//; s/GiB \/ [0-9.]*GiB/G/' | sort | tr '\n' ' ')
  echo "$(date -u +%H:%M:%S) load=$(cut -d' ' -f1 /proc/loadavg) $h | $s"
  sleep "${EVERY:-15}"
done
echo "== peak cgroup memory since start (MiB), limit, oom kills"
for c in $(docker ps --format '{{.Names}}' | grep sandbox-u | sort); do
  id=$(docker inspect -f '{{.Id}}' "$c"); d=$(find /sys/fs/cgroup -type d -name "*$id*" | head -1)
  echo "$c peak=$(( $(cat "$d/memory.peak" 2>/dev/null || echo 0) / 1048576 )) limit=$(cat "$d/memory.max") oom_kill=$(awk '$1=="oom_kill"{print $2}' "$d/memory.events")"
done
