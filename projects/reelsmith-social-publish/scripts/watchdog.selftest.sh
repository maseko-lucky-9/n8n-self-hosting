#!/usr/bin/env bash
# Self-test for the publish watchdog (manifests/reelsmith-watchdog-cronjob.yaml).
#
# Extracts the container script from the CronJob with python3 + PyYAML and runs
# it against stub `psql`, `wget` and `date` placed first on PATH, asserting every
# alert decision. Since 2026-10-28 (ADR-0002 amendment) it reports only failed n8n
# executions (every run) and, on the 09:45 run, the sidecar being down or the cookie
# invalid; the /api/stats and "no executions" checks are gone. It also guards the sidecar Deployment's single-process shape
# (one replica, Recreate). Exits non-zero on any failed assertion.
#
#   scripts/watchdog.selftest.sh [cronjob.yaml [test-alert-job.yaml [sidecar-deployment.yaml]]]
#   WATCHDOG_SH=dash scripts/watchdog.selftest.sh   # pick the shell that runs the script (default sh)
#
# The wget stub mimics busybox wget: on a non-2xx answer it exits 1 with
# "server returned error: HTTP/1.1 <code> ..." on stderr (here followed by the
# URL, so a script that echoes wget's stderr leaks the token and fails).
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
CRON=${1:-$here/../manifests/reelsmith-watchdog-cronjob.yaml}
JOB=${2:-$here/../manifests/test/reelsmith-watchdog-test-alert-job.yaml}
SIDECAR=${3:-$here/../manifests/tiktok-sidecar-deployment.yaml}
WATCHDOG_SH=${WATCHDOG_SH:-sh}
read -r -a watchdog_sh <<< "$WATCHDOG_SH"   # a command with arguments, e.g. "bash --posix"
export LC_ALL=C

python3 -c 'import yaml' 2>/dev/null || { echo "watchdog.selftest: needs python3 with PyYAML (pip install pyyaml)"; exit 2; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"

# --- extract the script and the manifest's plain env; structural checks -------
python3 - "$CRON" "$JOB" "$SIDECAR" "$work" <<'PY'
import sys, yaml
cron_path, job_path, sidecar_path, out = sys.argv[1:5]
cron = yaml.safe_load(open(cron_path))
job = yaml.safe_load(open(job_path))
sidecar = yaml.safe_load(open(sidecar_path))
problems = []
def check(cond, what):
    if not cond:
        problems.append(what)
spec = cron["spec"]
check(spec.get("schedule") == "45 9,12,15,18,21 * * *", "CronJob schedule is not '45 9,12,15,18,21 * * *'")
check(spec.get("timeZone") == "Africa/Johannesburg", "CronJob timeZone is not Africa/Johannesburg")
check(spec.get("startingDeadlineSeconds") == 600, "startingDeadlineSeconds is not 600")
check(spec.get("concurrencyPolicy") == "Forbid", "concurrencyPolicy is not Forbid")
jt = spec["jobTemplate"]["spec"]
check(jt.get("activeDeadlineSeconds") == 300, "activeDeadlineSeconds is not 300")
pod = jt["template"]
check(pod["metadata"]["labels"].get("app.kubernetes.io/component") == "reelsmith-watchdog",
      "pod label app.kubernetes.io/component is not reelsmith-watchdog (NetworkPolicies key on it)")
container = pod["spec"]["containers"][0]
script = container["args"][0]
check("apk " not in script, "script installs packages at runtime (apk)")
jpod = job["spec"]["template"]
jcontainer = jpod["spec"]["containers"][0]
check(jcontainer.get("command") == container.get("command") and jcontainer.get("args") == container.get("args"),
      "test-alert Job script drifted from the CronJob script")
check(jcontainer.get("image") == container.get("image"), "test-alert Job image differs from the CronJob image")
check({e["name"]: e.get("value") for e in jcontainer.get("env", [])}.get("TEST_ALERT") == "1",
      "test-alert Job does not set TEST_ALERT=1")
check(jpod["metadata"]["labels"].get("app.kubernetes.io/component") == "reelsmith-watchdog",
      "test-alert Job pod label is not reelsmith-watchdog")
# The sidecar is the single gatekeeper: one process, never two pods at once.
check(sidecar["spec"].get("replicas") == 1, "sidecar Deployment replicas is not 1")
check((sidecar["spec"].get("strategy") or {}).get("type") == "Recreate",
      "sidecar Deployment strategy is not Recreate (a rolling update runs two gatekeepers)")
if problems:
    print("\n".join("FAIL [manifest] " + p for p in problems))
    sys.exit(1)
with open(out + "/watchdog.sh", "w") as f:
    f.write(script)
with open(out + "/manifest.env", "w") as f:
    for e in container["env"]:
        if "value" in e:
            f.write("%s=%s\n" % (e["name"], e["value"]))
PY

# --- stubs ---------------------------------------------------------------------
cat > "$work/bin/psql" <<'SH'
#!/bin/sh
# Stub psql: records argv and timeout env, answers $STUB_PSQL_OUT or fails with $STUB_PSQL_RC.
{
  printf 'PGCONNECT_TIMEOUT=%s\n' "${PGCONNECT_TIMEOUT:-}"
  printf 'PGOPTIONS=%s\n' "${PGOPTIONS:-}"
  for a in "$@"; do printf 'ARG %s\n' "$a"; done
} >> "$STUB_DIR/psql.calls"
echo call >> "$STUB_DIR/psql.count"
if [ "${STUB_PSQL_RC:-0}" != 0 ]; then
  printf '%s\n' "${STUB_PSQL_ERR:-psql: error: connection to server at \"postgres-service\" failed: timeout expired}" >&2
  exit "$STUB_PSQL_RC"
fi
if [ -n "${STUB_PSQL_WARN:-}" ]; then printf '%s\n' "$STUB_PSQL_WARN" >&2; fi
printf '%s\n' "${STUB_PSQL_OUT-0|0}"
SH

cat > "$work/bin/wget" <<'SH'
#!/bin/sh
# Stub busybox wget.
out=- post= url= t=
while [ $# -gt 0 ]; do
  case $1 in
    -q) ;;
    -T) t=$2; shift ;;
    -O) out=$2; shift ;;
    --post-data) post=$2; shift ;;
    -*) echo "stub wget: unexpected option $1" >&2; exit 99 ;;
    *) url=$1 ;;
  esac
  shift
done
printf 'T=%s\n' "$t" >> "$STUB_DIR/wget.timeouts"
case $url in
  https://api.telegram.org/bot*/sendMessage)
    n=0
    [ -f "$STUB_DIR/telegram.count" ] && n=$(wc -l < "$STUB_DIR/telegram.count" | tr -d ' ')
    printf '%s' "$post" > "$STUB_DIR/telegram.post.$n"
    echo call >> "$STUB_DIR/telegram.count"
    code=${STUB_TG:-200}; body='{"ok":true}' ;;
  */healthz/session\?account=*)
    echo call >> "$STUB_DIR/sidecar.count"
    code=${STUB_SESSION:-200}; body='{"valid":true,"http_status":200,"checked_at":"2026-10-17T12:45:01+02:00"}' ;;
  */api/stats\?account=*)
    echo call >> "$STUB_DIR/sidecar.count"
    code=${STUB_STATS:-200}
    body=${STUB_STATS_BODY-'{"posted_today":1,"cap":3,"last_success_at":"2026-10-17T12:00:09+02:00","hours_since_success":2.7,"paused_until":null,"posting_enabled":true,"timeout_base_s":240,"timeout_per_mb_s":1.5}'} ;;
  *) echo "stub wget: unexpected URL" >&2; exit 98 ;;
esac
case $code in
  200) [ "$out" = - ] && printf '%s' "$body"; exit 0 ;;
  000) echo "wget: can't connect to remote host (127.0.0.1): Connection refused" >&2; exit 1 ;;
  *) echo "wget: server returned error: HTTP/1.1 $code Stub ($url)" >&2; exit 1 ;;
esac
SH

cat > "$work/bin/date" <<'SH'
#!/bin/sh
# Stub date: "+%H" answers $FAKE_HOUR (and records TZ); anything else is the real date.
for a in "$@"; do
  if [ "$a" = +%H ]; then printf 'TZ=%s\n' "${TZ:-}" >> "$STUB_DIR/date.calls"; printf '%s\n' "$FAKE_HOUR"; exit 0; fi
done
exec /bin/date "$@"
SH
chmod +x "$work/bin/psql" "$work/bin/wget" "$work/bin/date"

# --- harness -------------------------------------------------------------------
FAKE_TOKEN='123456789:FAKE-token_DO-NOT-LEAK'
manifest_env=()
while IFS= read -r line; do manifest_env+=("$line"); done < "$work/manifest.env"
runs=0
state=
fails=0
checks=0
CASE=
OUT=
RC=0

pass() { checks=$((checks + 1)); }
fail() { checks=$((checks + 1)); fails=$((fails + 1)); echo "FAIL [$CASE] $*"; }

# run CASE [VAR=value ...]: fresh stub state, healthy defaults, then the overrides.
run() {
  CASE=$1; shift
  runs=$((runs + 1)); state="$work/state.$runs"; mkdir "$state"
  set +e
  OUT=$(env -i PATH="$work/bin:/usr/local/bin:/usr/bin:/bin" HOME="$work" LC_ALL=C STUB_DIR="$state" \
    "${manifest_env[@]}" TG_TOKEN="$FAKE_TOKEN" TG_CHAT=4242 PGPASSWORD=stub-db-password FAKE_HOUR=15 \
    "$@" "${watchdog_sh[@]}" "$work/watchdog.sh" 2>&1)
  RC=$?
  set -e
  # Every run: no secret and no Telegram URL in the job log.
  case $OUT in *"$FAKE_TOKEN"*|*api.telegram.org*|*stub-db-password*) fail "output leaks the token, URL or DB password: $OUT" ;; *) pass ;; esac
  case $OUT in *"stub wget: unexpected"*) fail "script called wget in an unexpected way: $OUT" ;; *) pass ;; esac
  # Every line of the job log is a JSON object with a level.
  if printf '%s\n' "$OUT" | python3 -c 'import json, sys
for line in sys.stdin.read().splitlines():
    row = json.loads(line)
    assert row["level"] in ("info", "warning", "error") and row["time"] and row["msg"]' 2>/dev/null; then pass
  else fail "a log line is not JSON with a level: $OUT"; fi
}

count() { if [ -f "$state/$1" ]; then wc -l < "$state/$1" | tr -d ' '; else echo 0; fi; }
expect_rc() { if [ "$RC" = "$1" ]; then pass; else fail "exit $RC, want $1; output: $OUT"; fi; }
expect_sends() {
  local n; n=$(count telegram.count)
  if [ "$n" = "$1" ]; then pass; else fail "$n Telegram message(s), want $1; output: $OUT"; fi
}
expect_count() {
  local n; n=$(count "$1")
  if [ "$n" = "$2" ]; then pass; else fail "$1 = $n, want $2"; fi
}
# Decoded text of the single message sent in this run.
message() {
  [ -f "$state/telegram.post.0" ] || { echo ""; return; }
  python3 -c 'import sys, urllib.parse
q = urllib.parse.parse_qs(sys.stdin.read(), keep_blank_values=True)
print(q.get("text", [""])[0], end="")' < "$state/telegram.post.0"
}
expect_msg() {
  local m; m=$(message)
  case $m in *"$1"*) pass ;; *) fail "message lacks '$1': '$m'" ;; esac
}
expect_msg_is() {
  local m; m=$(message)
  if [ "$m" = "$1" ]; then pass; else fail "message is '$m', want '$1'"; fi
}
expect_no_msg() {
  local m; m=$(message)
  case $m in *"$1"*) fail "message contains '$1': '$m'" ;; *) pass ;; esac
}
# The message is one line of allowlisted characters, the body is fully encoded,
# and chat_id is the numeric id.
expect_clean_message() {
  local f="$state/telegram.post.0"
  [ -f "$f" ] || { fail "no message to inspect"; return; }
  if python3 - "$f" <<'PY'
import re, sys, urllib.parse
raw = open(sys.argv[1]).read()
assert re.fullmatch(r"chat_id=4242&text=[A-Za-z0-9._%-]+", raw), "body not fully encoded: %r" % raw
text = urllib.parse.parse_qs(raw)["text"][0]
assert re.fullmatch(r"[A-Za-z0-9 .,;:()/_-]+", text), "text outside the allowlist: %r" % text
PY
  then pass; else fail "message failed the sanitisation check"; fi
}
expect_out() { case $OUT in *"$1"*) pass ;; *) fail "output lacks '$1': $OUT" ;; esac; }
# expect_level LEVEL TEXT: the line holding TEXT is logged at LEVEL.
expect_level() {
  case $(printf '%s\n' "$OUT" | grep -F -- "$2" || true) in
    '{"level":"'"$1"'",'*) pass ;;
    *) fail "'$2' is not logged as $1: $OUT" ;;
  esac
}
# No finding and no fatal line: nothing above info.
expect_quiet() { case $OUT in *'"level":"error"'*|*'"level":"warning"'*) fail "unexpected error or warning: $OUT" ;; *) pass ;; esac; }
psql_args() { cat "$state/psql.calls" 2>/dev/null || true; }
expect_sql() { case $(psql_args) in *"$1"*) pass ;; *) fail "psql call lacks '$1'" ;; esac; }
expect_sql_count() {
  local n; n=$(psql_args | { grep -oF -- "$1" || true; } | wc -l | tr -d ' ')
  if [ "$n" = "$2" ]; then pass; else fail "psql call has '$1' $n time(s), want $2"; fi
}

# --- cases ---------------------------------------------------------------------
# Healthy run off the 09:45 run: no alert, no sidecar calls, 4h error window, timeouts set.
run healthy_15
expect_rc 0; expect_sends 0; expect_out "ok: no alert"; expect_count sidecar.count 0; expect_count psql.count 1
expect_quiet
expect_sql "interval '4 hours'"
# Both aggregates (failed count, latest failed id) use the full status filter.
expect_sql_count "status IN ('error','crashed','canceled'))" 2
expect_sql "\"workflowId\"='SKLkX5qUDYLlWTxo'"
expect_sql "PGCONNECT_TIMEOUT=10"; expect_sql "statement_timeout=10000"
case $(cat "$state/date.calls") in TZ=SAST-2) pass ;; *) fail "hour not read in SAST" ;; esac

# Healthy 09:45 run: ONE sidecar call (the session probe, 10 s timeout), 13h error window, no alert.
# /api/stats is no longer read.
run healthy_09 FAKE_HOUR=09
expect_rc 0; expect_sends 0; expect_out "ok: no alert"; expect_count sidecar.count 1; expect_sql "interval '13 hours'"
if [ "$(sort -u "$state/wget.timeouts")" = "T=10" ]; then pass; else fail "a wget call lacks -T 10"; fi

# (a) failed executions alert on every run, with count and latest id.
for h in 12 15 18 21 09; do
  run "errors_$h" FAKE_HOUR=$h STUB_PSQL_OUT='2|1234'
  expect_rc 0; expect_sends 1; expect_msg "Reelsmith watchdog: 2 failed execution(s) of workflow SKLkX5qUDYLlWTxo"
  expect_msg "latest id 1234"; expect_clean_message
done
expect_msg "in the last 13h"   # the last loop run is the 09 run
run errors_window_15 STUB_PSQL_OUT='1|9'
expect_msg "in the last 4h"

# A database failure alerts on every run.
run db_down_15 STUB_PSQL_RC=2
expect_rc 0; expect_sends 1; expect_msg "n8n database query failed"
expect_level error '"msg":"n8n database query failed: psql: error: connection to server at postgres-service failed: timeout expired'
expect_level warning "(psql exit 2)"

# The reason reaches the log, with no address and never the password.
run db_auth_15 STUB_PSQL_RC=2 STUB_PSQL_ERR='psql: error: connection to server at "postgres-service" (127.0.0.1), port 5432 failed: FATAL:  no pg_hba.conf entry for host "fe80::1ff:fe23:4567:890a%eth0"'
expect_level error "no pg_hba.conf entry for host addr"
case $OUT in *127.0.0.*|*fe80*) fail "an address reached the log: $OUT" ;; *) pass ;; esac
run db_password_15 STUB_PSQL_RC=2 STUB_PSQL_ERR='psql: error: bad stub-db-password'
expect_level error "n8n database query failed: text withheld"
# A psql warning above a good answer raises no alert.
run db_warning_15 STUB_PSQL_WARN='WARNING:  database "n8n" has a collation version mismatch'
expect_rc 0; expect_sends 0; expect_quiet

# (b) cookie expired: 09:45 run only.
run cookie_401_09 FAKE_HOUR=09 STUB_SESSION=401
expect_rc 0; expect_sends 1; expect_msg "cookie expired - run make refresh-cookies with ACCOUNT reelsmith"; expect_clean_message
expect_level error '"msg":"cookie expired'
run cookie_401_15 STUB_SESSION=401
expect_rc 0; expect_sends 0; expect_count sidecar.count 0

# (b) sidecar down (no answer), TikTok unreachable from the sidecar (502), no cookie (503),
# any other session status.
run sidecar_unreachable_09 FAKE_HOUR=09 STUB_SESSION=000
expect_rc 0; expect_sends 1; expect_msg_is "Reelsmith watchdog: daily: sidecar down (session check HTTP 000)"
expect_level error '"msg":"sidecar down'
run session_502_09 FAKE_HOUR=09 STUB_SESSION=502
expect_rc 0; expect_sends 1; expect_msg "sidecar cannot reach TikTok (session check HTTP 502)"; expect_no_msg "sidecar down"; expect_no_msg "cookie"
run no_cookie_503_09 FAKE_HOUR=09 STUB_SESSION=503
expect_rc 0; expect_sends 1; expect_msg "no cookie on the sidecar - run make refresh-cookies with ACCOUNT reelsmith (session check HTTP 503)"
expect_no_msg "sidecar down"; expect_no_msg "cookie expired"
expect_level error '"msg":"no cookie on the sidecar'
run session_404_09 FAKE_HOUR=09 STUB_SESSION=404
expect_rc 0; expect_sends 1; expect_msg "sidecar session check failed (HTTP 404)"; expect_no_msg "sidecar down"
run session_500_09 FAKE_HOUR=09 STUB_SESSION=500
expect_rc 0; expect_sends 1; expect_msg "sidecar session check failed (HTTP 500)"

# Dropped checks stay dropped: a stale or paused sidecar, and an empty n8n, are not reported.
STALE_STATS='{"posted_today":0,"cap":3,"last_success_at":null,"hours_since_success":99,"paused_until":"2026-10-18T09:00:00+02:00","posting_enabled":true}'
run dropped_stats_09 FAKE_HOUR=09 STUB_STATS=500 STUB_STATS_BODY="$STALE_STATS"
expect_rc 0; expect_sends 0; expect_out "ok: no alert"; expect_count sidecar.count 1
run dropped_no_executions_09 FAKE_HOUR=09 STUB_PSQL_OUT='0|0'
expect_rc 0; expect_sends 0; expect_out "ok: no alert"

# Everything at once: the 09:45 run sends exactly ONE combined message ...
ALL_BAD=(STUB_PSQL_OUT='1|77' STUB_SESSION=401)
run digest_combined_09 FAKE_HOUR=09 "${ALL_BAD[@]}"
expect_rc 0; expect_sends 1; expect_clean_message
expect_msg_is "Reelsmith watchdog: 1 failed execution(s) of workflow SKLkX5qUDYLlWTxo in the last 13h, latest id 77; daily: cookie expired - run make refresh-cookies with ACCOUNT reelsmith"
expect_level error '"msg":"1 failed execution(s)'
# ... and the other runs report only the failed execution, never the sidecar.
for h in 12 15 18 21; do
  run "digest_skipped_$h" FAKE_HOUR=$h "${ALL_BAD[@]}"
  expect_rc 0; expect_sends 1; expect_msg "1 failed execution(s)"; expect_no_msg "daily"; expect_no_msg "cookie"
  expect_count sidecar.count 0
done

# TEST_ALERT=1: exactly one test message, no checks, exit 0 (even with every condition bad).
run test_alert TEST_ALERT=1 FAKE_HOUR=09 "${ALL_BAD[@]}"
expect_rc 0; expect_sends 1; expect_msg "test alert"; expect_no_msg "failed execution"
expect_count psql.count 0; expect_count sidecar.count 0; expect_clean_message
run test_alert_send_fails TEST_ALERT=1 STUB_TG=500
expect_rc 1; expect_out "telegram send failed (HTTP 500)"

# Sanitisation: hostile values never reach the message.
run hostile_psql_15 STUB_PSQL_OUT='3|9"; <b>HOSTILE</b>'
expect_sends 1; expect_msg "n8n database query failed"; expect_no_msg "HOSTILE"; expect_clean_message
run multiline_psql_15 STUB_PSQL_OUT="$(printf '0|0\nnot a row')"
expect_sends 1; expect_msg "n8n database query failed"; expect_clean_message
run three_fields_psql_15 STUB_PSQL_OUT='1|2|3'
expect_sends 1; expect_msg "n8n database query failed"
run hostile_wf_id WF_ID="x';HOSTILE"
expect_rc 1; expect_sends 0; expect_count psql.count 0; expect_out "WF_ID is missing or malformed"
run hostile_chat TG_CHAT='42&text=evil'
expect_rc 1; expect_sends 0; expect_out "TG_CHAT is missing or not a numeric chat id"; case $OUT in *evil*) fail "chat id echoed" ;; *) pass ;; esac
run token_newline TG_TOKEN="$(printf '123:abc\nevil')"
expect_rc 1; expect_sends 0; expect_out "TG_TOKEN is missing or malformed"

# A failed send exits 1 and prints only the HTTP status (the stub's stderr carries the URL).
run send_fails_400 STUB_PSQL_OUT='1|5' STUB_TG=400
expect_rc 1; expect_out "FATAL: telegram send failed (HTTP 400)"
expect_level error "FATAL: telegram send failed"
run send_fails_unreachable STUB_PSQL_OUT='1|5' STUB_TG=000
expect_rc 1; expect_out "FATAL: telegram send failed (HTTP 000)"

echo "watchdog selftest ($WATCHDOG_SH): $((checks - fails))/$checks checks passed"
[ "$fails" -eq 0 ]
