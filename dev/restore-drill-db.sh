#!/usr/bin/env bash
# dev/restore-drill-db.sh — the database half of the restore drill, run ON the AWS app host (root) by dev/aws-host-sh.sh app dev/restore-drill-db.sh.
# Restores the Litestream replica (MAM_LITESTREAM_URL from /opt/mam/.env) into a SCRATCH directory /opt/mam-drill with a one-shot
# litestream container, opens the copy read-only in a throwaway app-image container without network, and prints integrity + counts next
# to the same counts read (read-only) from the live database. The live database and the app stack are never written; the scratch
# directory is removed at the end. Prints no env values.
set -u
D=/opt/mam-drill
rm -rf "$D"; mkdir -p "$D"
URL="$(grep '^MAM_LITESTREAM_URL=' /opt/mam/.env | cut -d= -f2-)"
[ -n "$URL" ] || { echo "no MAM_LITESTREAM_URL in /opt/mam/.env"; exit 1; }
LS_IMG="$(docker inspect -f '{{.Config.Image}}' mam-litestream-1 2>/dev/null || echo litestream/litestream:0.3.13)"
APP_IMG="$(docker inspect -f '{{.Config.Image}}' mam-app-1)"
t0=$(date +%s)
timeout 240s docker run --rm --network host -v "$D":/out "$LS_IMG" restore -o /out/drill.sqlite "$URL" 2>&1 | tail -5
echo "restore rc=${PIPESTATUS[0]} in $(( $(date +%s) - t0 )) s; file: $(stat -c %s "$D/drill.sqlite" 2>/dev/null || echo missing) bytes"
Q='const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1], { readOnly: true });
const one = (s) => Object.values(db.prepare(s).get())[0];
console.log(JSON.stringify({ integrity: process.argv[2] === "1" ? one("PRAGMA integrity_check") : "skipped (live)", users: one("SELECT COUNT(*) FROM users"),
  posts: one("SELECT COUNT(*) FROM posts"), newest_post: new Date(1000 * (one("SELECT MAX(updated_at) FROM posts") || 0)).toISOString(),
  newest_session: new Date(1000 * (one("SELECT MAX(last_seen) FROM sessions") || 0)).toISOString(), migrations: one("SELECT COUNT(*) FROM schema_migrations") }));'
echo "restored: $(timeout 60s docker run --rm --network none -u 0 -v "$D":/d --entrypoint node "$APP_IMG" -e "$Q" /d/drill.sqlite 1 2>&1 | grep -v '^ *at \|^$' | tail -3)"
echo "live:     $(timeout 30s docker exec mam-app-1 node -e "$Q" /data/mam.sqlite 0 2>&1 | tail -2)"
rm -rf "$D"; echo "scratch removed: $([ -e "$D" ] && echo no || echo yes)"
