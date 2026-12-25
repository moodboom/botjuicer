#!/usr/bin/env bash
# dev/mem-sample.sh — one memory / processor picture of the workspace host (run there: dev/aws-host-sh.sh sandbox dev/mem-sample.sh).
# Host totals, then per running workspace: the cgroup's memory (docker stats), processes, and the resident memory of its claude processes.
echo "== host $(date -u +%H:%M:%S) cpus=$(nproc) load=$(cut -d' ' -f1-3 /proc/loadavg)"
free -m | awk 'NR==2{print "mem_mb total="$2" used="$3" free="$4" buffcache="$6" available="$7} NR==3{print "swap_mb total="$2" used="$3}'
n=$(docker ps -q | wc -l); echo "containers running=$n"
docker stats --no-stream --format '{{.Name}} mem={{.MemUsage}} cpu={{.CPUPerc}} pids={{.PIDs}}' | sed 's/ \/ / of /' | sort
echo "== per workspace: claude processes (count, resident MB), everything else (resident MB)"
for c in $(docker ps --format '{{.Names}}' | sort); do
  id=$(docker inspect -f '{{.Id}}' "$c")
  ps -eo rss=,comm=,cgroup= | awk -v c="$c" -v id="$id" 'index($0, id){ if ($2 ~ /^claude/) {k++; kr+=$1} else {o+=$1} t+=$1 } END{printf "%s claude=%d %.0fMB other=%.0fMB total_rss=%.0fMB\n", c, k, kr/1024, o/1024, t/1024}'
done
echo "== biggest processes on the host (resident MB)"
ps -eo rss,comm --sort=-rss | awk 'NR>1 && NR<=9{printf "%.0f %s\n", $1/1024, $2}'
