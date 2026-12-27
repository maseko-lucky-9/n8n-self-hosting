#!/usr/bin/env bash
# Checks the rendered chart: exporter collector off, and every backup line has a level.
set -euo pipefail
chart=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

render() { helm template n8n "$chart" -f "$chart/values-live.yaml" "$@"; }

render --show-only templates/postgres-statefulset.yaml >"$tmp/pg.yaml"
grep -F 'args: ["--no-collector.wal"]' "$tmp/pg.yaml" >/dev/null || fail "exporter wal collector is on"

mkdir "$tmp/bin"
cat >"$tmp/bin/pg_dump" <<'EOF'
#!/bin/sh
[ -z "${PG_DUMP_FAIL:-}" ] || exit 3
echo "-- dump"
EOF
chmod +x "$tmp/bin/pg_dump"

# Lines of the script block in the named container.
script() {
  awk -v want="- name: $1" '
    index($0, want) { c = 1 }
    c && /^ +- \|$/ { s = 1; next }
    s && /^ +resources:/ { exit }
    s { print }'
}

# run FILE: executes the script against a scratch backup directory.
run() {
  rm -rf "$tmp/backups" && mkdir "$tmp/backups"
  sed "s#/backups#$tmp/backups#g" "$1" >"$tmp/run.sh"
  rc=0
  PATH="$tmp/bin:$PATH" POSTGRES_DB=n8n POSTGRES_USER=u bash "$tmp/run.sh" >"$tmp/out" 2>&1 || rc=$?
}

# every line is JSON with time, level and msg
all_levelled() {
  local re='^\{"time":"[0-9-]+T[0-9:]+Z","level":"(info|warning|error)","component":"backup","msg":"[^"]*"\}$'
  [[ -s "$tmp/out" ]] || fail "$1: no output"
  if grep -Ev "$re" "$tmp/out"; then fail "$1: line without a level"; fi
}

for off in false true; do
  render --set backup.offCluster.enabled=$off --show-only templates/backup-cronjob.yaml >"$tmp/cron.yaml"
  script pg-backup <"$tmp/cron.yaml" >"$tmp/backup.sh"

  run "$tmp/backup.sh"
  [[ $rc -eq 0 ]] || fail "offCluster=$off: good backup exited $rc"
  all_levelled "offCluster=$off success"
  if grep -F '"level":"error"' "$tmp/out"; then fail "offCluster=$off: success logged an error"; fi

  PG_DUMP_FAIL=1 run "$tmp/backup.sh"
  [[ $rc -eq 3 ]] || fail "offCluster=$off: failed dump exited $rc, want 3"
  all_levelled "offCluster=$off failure"
  grep -F '"level":"error"' "$tmp/out" >/dev/null || fail "offCluster=$off: failed dump not logged as error"
done

script rclone-upload <"$tmp/cron.yaml" >"$tmp/upload.sh"
run "$tmp/upload.sh"
[[ $rc -eq 1 ]] || fail "upload without a dump exited $rc, want 1"
all_levelled "upload failure"
grep -F '"level":"error"' "$tmp/out" >/dev/null || fail "missing dump not logged as error"

echo "PASS: log levels"
