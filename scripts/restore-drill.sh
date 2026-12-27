#!/usr/bin/env bash
# restore-drill.sh — prove a database backup can be restored, and time it.
#
#   scripts/restore-drill.sh --source <dsn> --scratch <dsn>          # dump the source now, restore it
#   scripts/restore-drill.sh --dump <file> --scratch <dsn>           # restore an existing pg_dump file
#   scripts/restore-drill.sh --dump <file> --scratch <dsn> --source <dsn>   # ...and compare to the source
#   scripts/restore-drill.sh --dump <newest> --scratch <dsn> --tier small-team --pitr off --newest-backup
#   ... --report <file> --record deploy/drills --report-to https://your-app.example
#
# A backup that has never been restored is a hope, not a backup. This script
# restores into a SCRATCH database you name, checks that what came back is
# usable, and prints how long it took. Run it after any change to how you back
# up, and on a schedule (the Data A+ plan asks for quarterly).
#
# WHAT IT CHECKS
#   1. the dump restores with no error;
#   2. the restored database has a schema version, and (with --source) the same
#      one as the source;
#   3. (with --source) every table has the same row count as the source. A
#      source that is taking writes will differ slightly; the report lists each
#      difference so you can judge it. Use --strict to fail on any difference;
#   4. the `events` table still orders: no run has a gap or a duplicate sequence.
#
# RECOVERY TARGETS (ADR 1201)
#   With a tier (--tier, or OPENWOP_RECOVERY_TIER), the drill also passes or
#   fails against that tier's targets, read from deploy/recovery-tiers.json:
#   5. the restore took no longer than the tier's drill budget (half its RTO:
#      production 30 min, small-team 120 min). The other half of the RTO is for
#      people: noticing, deciding, repointing the app and checking it;
#   6. with --newest-backup, the dump was created no more than 25 hours ago
#      (read from the archive header, not the file time). Pass it when the dump
#      IS your newest backup: an older one means the daily RPO is already broken.
#      The header stores the dump machine's wall-clock time with no zone, so the
#      drill reads it in --backup-tz <zone> (default UTC, which is what managed
#      databases and containers run in). Set it when your backups were taken on
#      a machine in another zone. --newest-backup needs a tier.
#   Point-in-time recovery's 5-minute RPO cannot be measured by restoring a
#   dump. The report says so; prove it with your cloud's PITR restore.
#   The evaluation tier has no targets, so only checks 1-4 run.
#   The report's `targetsMet` is "all" only when every target was measured and
#   passed; "partial" when one was not measured (no --newest-backup, or the PITR
#   RPO). Tier certification (ADR 1201 D9) needs "all" for what a drill can
#   measure, so run it with --newest-backup.
#
# THE REPORT AND WHERE IT GOES (ADR 1218 D6)
#   --report <file> writes a JSON report: the verdict, the times, the schema
#   version, the tier's targets and each target's verdict, plus `appVersion`
#   (the app version recorded in the restored data), `postgresMajor` (the
#   scratch server's major version) and `databaseBytes` (the restored database's
#   size, so restore times can be compared between drills). It holds no DSN,
#   host name, password or row.
#   --record <dir> copies the report to <dir>/<UTC date>-<tier>.json and
#   regenerates the table in <dir>/README.md. Record your own drills in
#   deploy/drills/. It refuses to record a report that contains a URL or a
#   connection detail.
#   --report-to <app base url> posts the drill's verdict to Data Health
#   (POST /host/openwop-app/data-health/recovery-observations, ADR 1218 D4) with
#   the superadmin token in OPENWOP_TOKEN. Needs --tier. A failed post is
#   printed and does not change the exit code.
#
# WHAT IT DOES NOT CHECK — a database restore alone is not a full recovery:
#   - uploaded files and other objects in your bucket (back the bucket up too);
#   - the secret-wrapping key (KMS key access, or OPENWOP_BYOK_ENCRYPTION_KEY).
#     Without it every stored credential in the restored database is unreadable;
#   - your deploy configuration and env vars.
#   deploy/RESTORE.md lists all four and how to check each one.
#
# SAFETY
#   - The scratch database is DROPPED AND RECREATED. The script refuses to run
#     unless its name contains "scratch", "drill" or "restore", and refuses when
#     --scratch and --source name the same database.
#   - The source is only ever read (pg_dump, SELECT).
#
# ROW-LEVEL SECURITY (ADR 1185 ISO-6b). With OPENWOP_PG_RLS=shadow the app's
# group-1 tables have FORCE ROW LEVEL SECURITY, so their policies apply to the
# table owner too. A plain pg_dump turns row security off and then REFUSES such
# a table ("query would be affected by row-level security policy"), so this
# drill dumps with --enable-row-security. Under shadow every row is visible to
# an unscoped session, so the dump is whole, and --source compares every
# table's row count. Run --source as the app's login (the table owner) or a
# superuser. Your own logical backups need the same flag.
#
# Needs pg_dump, pg_restore and psql on PATH, at the server's major version or
# newer, and node when a tier is given. Exit 0 = the drill passed; 1 = it
# failed; 2 = bad usage.
set -euo pipefail

SOURCE=""; SCRATCH=""; DUMP=""; STRICT=0; KEEP=0; REPORT=""; RECORD_DIR=""; REPORT_TO=""
TIER="${OPENWOP_RECOVERY_TIER:-}"; PITR="${OPENWOP_RECOVERY_PITR:-}"; NEWEST=0; BACKUP_TZ="UTC"
TIERS_FILE="$(cd "$(dirname "$0")/.." && pwd)/deploy/recovery-tiers.json"
HELPER="$(cd "$(dirname "$0")" && pwd)/lib/recovery-report.mjs"
# Grade fix (data RT-7) — a value flag given last had no value; `shift 2` then
# failed under `set -e` and exited 1, which reads as a failed drill, not a usage error.
need_value() { [ $# -ge 2 ] || { echo "restore-drill: $1 needs a value" >&2; exit 2; }; }
while [ $# -gt 0 ]; do
  case "$1" in
    --source)  need_value "$@"; SOURCE="$2"; shift 2 ;;
    --scratch) need_value "$@"; SCRATCH="$2"; shift 2 ;;
    --dump)    need_value "$@"; DUMP="$2"; shift 2 ;;
    --report)  need_value "$@"; REPORT="$2"; shift 2 ;;
    --record)  need_value "$@"; RECORD_DIR="$2"; shift 2 ;;
    --report-to) need_value "$@"; REPORT_TO="$2"; shift 2 ;;
    --strict)  STRICT=1; shift ;;
    --keep)    KEEP=1; shift ;;
    --tier)    need_value "$@"; TIER="$2"; shift 2 ;;
    --pitr)    need_value "$@"; PITR="$2"; shift 2 ;;
    --newest-backup) NEWEST=1; shift ;;
    --backup-tz) need_value "$@"; BACKUP_TZ="$2"; shift 2 ;;
    --targets) need_value "$@"; TIERS_FILE="$2"; shift 2 ;;
    -h|--help) sed -n '2,78p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "restore-drill: unknown argument: $1" >&2; exit 2 ;;
  esac
done

die() { echo "restore-drill: $*" >&2; exit 2; }
[ -n "$SCRATCH" ] || die "--scratch <dsn> is required"
[ -n "$SOURCE" ] || [ -n "$DUMP" ] || die "give --source <dsn>, --dump <file>, or both"
[ -z "$DUMP" ] || [ -f "$DUMP" ] || die "dump file not found: $DUMP"
[ -z "$RECORD_DIR" ] || [ -d "$RECORD_DIR" ] || die "--record directory not found: $RECORD_DIR"
for bin in pg_dump pg_restore psql; do command -v "$bin" >/dev/null 2>&1 || die "$bin is not on PATH"; done

# ADR 1185 correction 2026-12-03 — with a table ENFORCED, a session that carries
# no tenant sees NO rows of it: `pg_dump --enable-row-security` then succeeds and
# dumps nothing, and the source row counts below read 0. The host marker makes
# every session of this drill whole. It is a plain session setting and changes
# nothing on a database with no enforcing policy.
export PGOPTIONS="${PGOPTIONS:-} -c app.tenant_bypass=on"

# ── the tier's targets (ADR 1201). A typo fails closed, as it does in the app. ──
TIER="$(printf '%s' "$TIER" | tr -d '[:space:]')"
PITR_RAW="$PITR"
case "$PITR" in on|true) PITR=true ;; off|false|"") PITR=false ;; *) die "--pitr must be on or off (got '$PITR')" ;; esac
PITR_GIVEN="$PITR"; [ -n "$PITR_RAW" ] || PITR_GIVEN=""
case "$TIER" in
  ""|evaluation|small-team|production) ;;
  *) die "--tier must be evaluation, small-team or production (got '$TIER')" ;;
esac
# Production always has point-in-time recovery. Grade fix (data RT-9): an explicit
# `--pitr off` (or OPENWOP_RECOVERY_PITR=false) with it was silently turned on; the
# app refuses that pair at boot and deploy/gcp/up.sh refuses it too, so do the same.
if [ "$TIER" = "production" ]; then
  [ "$PITR_GIVEN" != "false" ] || die "the production tier requires point-in-time recovery; drop --pitr off (or OPENWOP_RECOVERY_PITR=false), or drill --tier small-team"
  PITR=true
fi
[ "$NEWEST" -eq 0 ] || [ -n "$DUMP" ] || die "--newest-backup needs --dump <file>: a fresh dump of the source has no backup age to check"
TARGET_KEY=""
case "$TIER" in
  production) TARGET_KEY="production" ;;
  small-team) if [ "$PITR" = "true" ]; then TARGET_KEY="small-team+pitr"; else TARGET_KEY="small-team"; fi ;;
esac
# Grade fix (data RT-2) — the age is a tier target; without one it was silently skipped.
[ "$NEWEST" -eq 0 ] || [ -n "$TARGET_KEY" ] || die "--newest-backup needs --tier small-team or production (evaluation has no backup-age target)"
[ -n "$BACKUP_TZ" ] || die "--backup-tz needs a zone name, e.g. UTC or Europe/Berlin"
# ADR 1218 D4 — the route needs a tier: a drill with none states no target.
[ -z "$REPORT_TO" ] || [ -n "$TIER" ] || die "--report-to needs --tier (the report names the tier the drill was judged against)"
{ [ -z "$RECORD_DIR" ] && [ -z "$REPORT_TO" ]; } || command -v node >/dev/null 2>&1 || die "node is not on PATH (needed for --record and --report-to)"
BUDGET_MIN=""; MAX_AGE_H=""; RPO_S=""; RTO_MIN=""
if [ -n "$TARGET_KEY" ]; then
  command -v node >/dev/null 2>&1 || die "node is not on PATH (needed to read $TIERS_FILE)"
  [ -f "$TIERS_FILE" ] || die "targets file not found: $TIERS_FILE"
  read -r BUDGET_MIN MAX_AGE_H RPO_S RTO_MIN < <(node -e '
    const t = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).targets[process.argv[2]];
    if (!t) { process.exit(3); }
    console.log([t.drillRestoreBudgetMinutes, t.newestBackupMaxAgeHours, t.rpoSeconds, t.rtoMinutes].join(" "));
  ' "$TIERS_FILE" "$TARGET_KEY") || die "no targets for '$TARGET_KEY' in $TIERS_FILE"
fi

# The database name is the last path segment of the DSN, before any ?query.
db_name() { local d="${1%%\?*}"; printf '%s' "${d##*/}"; }
# The same DSN pointed at the maintenance database, to drop/create the scratch one.
admin_dsn() {
  local d="$1" q=""
  case "$d" in *\?*) q="?${d#*\?}"; d="${d%%\?*}" ;; esac
  printf '%s/postgres%s' "${d%/*}" "$q"
}

SCRATCH_DB="$(db_name "$SCRATCH")"
case "$SCRATCH_DB" in
  *scratch*|*drill*|*restore*) ;;
  *) die "refusing: the scratch database is DROPPED, so its name must contain 'scratch', 'drill' or 'restore' (got '$SCRATCH_DB')" ;;
esac
[ -z "$SOURCE" ] || [ "$SOURCE" != "$SCRATCH" ] || die "refusing: --source and --scratch are the same DSN"
case "$SCRATCH_DB" in *[!A-Za-z0-9_]*) die "scratch database name may only contain letters, digits and underscores" ;; esac

now_s() { date +%s; }
q() { psql "$1" -X -A -t -v ON_ERROR_STOP=1 -c "$2"; }

FAIL=0
note() { echo "  $*"; }
bad()  { echo "  FAIL: $*"; FAIL=1; }

echo "restore-drill: started $(date -u +%Y-%m-%dT%H:%M:%SZ)"
if [ -n "$TARGET_KEY" ]; then
  echo "  tier: $TIER$([ "$TIER" = small-team ] && echo " (point-in-time recovery $([ "$PITR" = true ] && echo on || echo off))") — restore budget ${BUDGET_MIN} min of a ${RTO_MIN}-min RTO"
elif [ "$TIER" = "evaluation" ]; then
  echo "  tier: evaluation — no recovery targets; only the data checks run"
else
  echo "  tier: none given — only the data checks run (use --tier, see deploy/RESTORE.md)"
fi
# ADR 1218 P8 (review by d9) — a DSN's own `options=` value replaces PGOPTIONS,
# so the marker above can silently not apply. Then every table under enforced
# row security dumps and counts as empty on BOTH sides, and the drill passes on
# nothing. Read the marker back from each session and refuse without it.
marker() { q "$1" "SELECT coalesce(current_setting('app.tenant_bypass', true), '')" 2>/dev/null || echo "unreadable"; }
if [ -n "$SOURCE" ]; then
  SOURCE_MARKER="$(marker "$SOURCE")"
  note "source session: app.tenant_bypass=${SOURCE_MARKER:-<unset>}"
  [ "$SOURCE_MARKER" = "on" ] || die "refusing: the source session does not read app.tenant_bypass=on, so tables under enforced row security would dump and count as empty. A DSN that carries its own options= overrides PGOPTIONS; remove it from --source."
fi
T_START="$(now_s)"
TMP_DUMP=""
cleanup() { [ -z "$TMP_DUMP" ] || rm -f "$TMP_DUMP"; }
trap cleanup EXIT

# ── 1. backup (only when no dump file was given) ──
DUMP_S=0
if [ -z "$DUMP" ]; then
  TMP_DUMP="$(mktemp -t openwop-drill.XXXXXX)"
  DUMP="$TMP_DUMP"
  echo "step 1/4: pg_dump of the source"
  t0="$(now_s)"
  pg_dump "$SOURCE" --format=custom --no-owner --no-privileges --enable-row-security --file="$DUMP"
  DUMP_S=$(( $(now_s) - t0 ))
  note "dumped in ${DUMP_S}s ($(du -h "$DUMP" | cut -f1))"
else
  echo "step 1/4: using the dump file $DUMP ($(du -h "$DUMP" | cut -f1))"
fi

# ── 2. restore into a fresh scratch database ──
echo "step 2/4: restore into '$SCRATCH_DB' (dropped and recreated)"
ADMIN="$(admin_dsn "$SCRATCH")"
t0="$(now_s)"
q "$ADMIN" "DROP DATABASE IF EXISTS \"$SCRATCH_DB\" WITH (FORCE)" >/dev/null
q "$ADMIN" "CREATE DATABASE \"$SCRATCH_DB\"" >/dev/null
RESTORE_LOG="$(mktemp -t openwop-drill-log.XXXXXX)"
if pg_restore --dbname="$SCRATCH" --no-owner --no-privileges --exit-on-error "$DUMP" >"$RESTORE_LOG" 2>&1; then
  RESTORE_S=$(( $(now_s) - t0 ))
  note "restored in ${RESTORE_S}s"
else
  RESTORE_S=$(( $(now_s) - t0 ))
  bad "pg_restore failed after ${RESTORE_S}s:"
  sed 's/^/      /' "$RESTORE_LOG" | tail -20
fi
rm -f "$RESTORE_LOG"

# ── 3. is what came back usable? ──
echo "step 3/4: verify the restored database"
RESTORED_VERSION=""; SOURCE_VERSION=""; TABLES=0; DIFFS=0
APP_VERSION=""; PG_MAJOR=""; DB_BYTES=""
SCRATCH_MARKER="$(marker "$SCRATCH")"
note "restored session: app.tenant_bypass=${SCRATCH_MARKER:-<unset>}"
[ "$SCRATCH_MARKER" = "on" ] || bad "the restored session does not read app.tenant_bypass=on, so its row counts of tables under enforced row security would read 0 (a DSN options= value overrides PGOPTIONS; remove it from --scratch)"
if [ "$FAIL" -eq 0 ]; then
  RESTORED_VERSION="$(q "$SCRATCH" "SELECT version FROM __schema_version WHERE id = 1" 2>/dev/null || true)"
  if [ -z "$RESTORED_VERSION" ]; then
    bad "the restored database has no schema version (__schema_version is missing or empty)"
  else
    note "schema version: $RESTORED_VERSION"
  fi

  # ADR 1218 D6 — what makes two drills comparable: which release wrote the
  # data, which server restored it, and how big it was.
  APP_VERSION="$(q "$SCRATCH" "SELECT value FROM __app_meta WHERE key = 'app_version'" 2>/dev/null || true)"
  PG_MAJOR="$(q "$SCRATCH" "SHOW server_version_num" 2>/dev/null || true)"
  case "$PG_MAJOR" in ''|*[!0-9]*) PG_MAJOR="" ;; *) PG_MAJOR=$(( PG_MAJOR / 10000 )) ;; esac
  DB_BYTES="$(q "$SCRATCH" "SELECT pg_database_size(current_database())" 2>/dev/null || true)"
  case "$DB_BYTES" in ''|*[!0-9]*) DB_BYTES="" ;; esac
  note "app version in the data: ${APP_VERSION:-not recorded} · PostgreSQL ${PG_MAJOR:-?} · size ${DB_BYTES:-?} bytes"

  TABLE_SQL="SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
  TABLES="$(q "$SCRATCH" "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")"
  note "tables restored: $TABLES"
  [ "$TABLES" -gt 0 ] || bad "no tables were restored"

  if [ -n "$SOURCE" ]; then
    SOURCE_VERSION="$(q "$SOURCE" "SELECT version FROM __schema_version WHERE id = 1" 2>/dev/null || true)"
    if [ "$SOURCE_VERSION" != "$RESTORED_VERSION" ]; then
      bad "schema version differs: source $SOURCE_VERSION, restored $RESTORED_VERSION"
    fi
    while IFS= read -r t; do
      [ -n "$t" ] || continue
      a="$(q "$SOURCE" "SELECT count(*) FROM \"$t\"" 2>/dev/null || echo missing)"
      b="$(q "$SCRATCH" "SELECT count(*) FROM \"$t\"" 2>/dev/null || echo missing)"
      if [ "$a" != "$b" ]; then
        DIFFS=$(( DIFFS + 1 ))
        note "row count differs in $t: source $a, restored $b"
      fi
    done < <(q "$SOURCE" "$TABLE_SQL")
    if [ "$DIFFS" -eq 0 ]; then
      note "row counts match the source in every table"
    elif [ "$STRICT" -eq 1 ]; then
      bad "$DIFFS table(s) differ from the source (--strict)"
    else
      note "$DIFFS table(s) differ. Expected if the source took writes after the dump; use --strict to fail on this."
    fi
  fi

  # The event log must still be a gapless sequence per run: 0..n-1.
  EVENT_SQL="SELECT count(*) FROM (SELECT run_id FROM events GROUP BY run_id HAVING count(*) <> max(sequence) + 1 OR min(sequence) <> 0) x"
  BROKEN="$(q "$SCRATCH" "$EVENT_SQL" 2>/dev/null || echo "")"
  # ADR 1218 (first L2 drill, 2026-12-17): the drill judges the RESTORE. Runs the
  # source already holds out of sequence are the source's condition, not the
  # restore's: with --source, the same count read from the source is reported as
  # a warning, and only breakage the restore added fails. Without --source the
  # drill cannot tell the two apart, so any broken run fails, as before.
  SOURCE_BROKEN=""
  [ -z "$SOURCE" ] || SOURCE_BROKEN="$(q "$SOURCE" "$EVENT_SQL" 2>/dev/null || echo "")"
  if [ -z "$BROKEN" ]; then
    bad "could not read the events table in the restored database"
  elif [ "$BROKEN" != "0" ] && [ -n "$SOURCE_BROKEN" ] && [ "$BROKEN" = "$SOURCE_BROKEN" ]; then
    note "WARNING: $BROKEN run(s) have a gap or duplicate in their event sequence, and the source has the same $SOURCE_BROKEN: the restore preserved them. Investigate the source; this is not a restore failure."
  elif [ "$BROKEN" != "0" ]; then
    bad "$BROKEN run(s) have a gap or duplicate in their event sequence${SOURCE_BROKEN:+ (the source has $SOURCE_BROKEN)}"
  else
    note "event log: every run is a gapless sequence"
  fi
fi

# ── 3b. the tier's targets (ADR 1201) ──
TARGET_JSON=""
add_target() { TARGET_JSON="${TARGET_JSON:+$TARGET_JSON,}{\"target\":\"$1\",\"verdict\":\"$2\",\"detail\":\"$3\"}"; }
if [ -n "$TARGET_KEY" ]; then
  echo "step 3b: check against the $TIER targets"
  BUDGET_S=$(( BUDGET_MIN * 60 ))
  if [ "$FAIL" -ne 0 ]; then
    add_target restore-time not-measured "the restore did not complete"
    note "restore time: not judged, the restore did not complete"
  elif [ "$RESTORE_S" -le "$BUDGET_S" ]; then
    add_target restore-time pass "${RESTORE_S}s within the ${BUDGET_MIN}-min budget"
    note "restore time: ${RESTORE_S}s, within the ${BUDGET_MIN}-min budget"
  else
    add_target restore-time fail "${RESTORE_S}s over the ${BUDGET_MIN}-min budget"
    bad "restore took ${RESTORE_S}s, over the $TIER budget of ${BUDGET_MIN} min (half the ${RTO_MIN}-min RTO)"
  fi
  if [ "$NEWEST" -eq 1 ]; then
    # Grade fix (FIWF-2 / code RT-1 / data RT-4) — the header holds the dump
    # machine's wall-clock fields with no zone; pg_restore turns them into a
    # time with mktime() and prints them back with strftime("%Z") in ITS zone.
    # Run it in the backup's zone so the printed wall clock is the dump's own,
    # then read that wall clock in the same zone. The abbreviation pg_restore
    # appends (CET, IST, …) is ignored: Date.parse cannot read most of them.
    CREATED="$(TZ="$BACKUP_TZ" pg_restore --list "$DUMP" 2>/dev/null | sed -n 's/^;[[:space:]]*Archive created at[[:space:]]*//p' | head -1)"
    AGE_S="$(node "$HELPER" archive-age "$CREATED" "$BACKUP_TZ" 2>/dev/null || true)"
    MAX_AGE_S=$(( MAX_AGE_H * 3600 ))
    if [ -z "$AGE_S" ]; then
      add_target newest-backup-age fail "archive creation time unreadable"
      bad "could not read when the dump was created (archive header: '${CREATED:-missing}')"
    elif [ "$AGE_S" -lt -300 ]; then
      # Grade fix (data RT-8) — a negative age passed as "fresh". More than five
      # minutes ahead means a wrong --backup-tz or a wrong clock, not a new backup.
      add_target newest-backup-age fail "created $(( -AGE_S / 60 )) min in the future"
      bad "the dump says it was created $CREATED, $(( -AGE_S / 60 )) min in the future: check --backup-tz and the clocks"
    elif [ "$AGE_S" -le "$MAX_AGE_S" ]; then
      add_target newest-backup-age pass "$(( AGE_S / 3600 ))h old, within ${MAX_AGE_H}h"
      note "newest backup: created $CREATED, $(( AGE_S / 3600 ))h ago, within ${MAX_AGE_H}h"
    else
      add_target newest-backup-age fail "$(( AGE_S / 3600 ))h old, over ${MAX_AGE_H}h"
      bad "newest backup was created $CREATED, $(( AGE_S / 3600 ))h ago: over ${MAX_AGE_H}h, so the daily RPO is already broken"
    fi
  else
    add_target newest-backup-age not-measured "pass --newest-backup with your newest backup to check its age"
  fi
  if [ "$PITR" = "true" ]; then
    add_target rpo not-measured "a dump restore cannot measure the point-in-time recovery RPO; prove it with your cloud's PITR restore"
    note "RPO ($(( RPO_S / 60 )) min with point-in-time recovery): not measured by this drill. Prove it with your cloud's PITR restore."
  fi
fi

# ── 4. report ──
TOTAL_S=$(( $(now_s) - T_START ))
echo "step 4/4: result"
if [ "$KEEP" -eq 0 ]; then
  q "$ADMIN" "DROP DATABASE IF EXISTS \"$SCRATCH_DB\" WITH (FORCE)" >/dev/null 2>&1 || true
  note "scratch database dropped (use --keep to inspect it)"
else
  note "scratch database kept: $SCRATCH_DB"
fi
VERDICT="PASS"; [ "$FAIL" -eq 0 ] || VERDICT="FAIL"
# Grade fix (code RT-3 / data RT-3) — a PASS with a target left unmeasured is
# not a tier certification: say which, in the report and the headline.
TARGETS_MET="null"; UNMEASURED=""
if [ -n "$TARGET_KEY" ]; then
  UNMEASURED="$(printf '%s' "$TARGET_JSON" | grep -o '"target":"[^"]*","verdict":"not-measured"' | sed 's/"target":"\([^"]*\)".*/\1/' | paste -sd, - | sed 's/,/, /g' || true)"
  if grep -q '"verdict":"\(not-measured\|fail\)"' <<<"$TARGET_JSON"; then TARGETS_MET='"partial"'; else TARGETS_MET='"all"'; fi
fi
note "backup ${DUMP_S}s · restore ${RESTORE_S}s · total ${TOTAL_S}s"
# --record and --report-to read the report, so write one even without --report.
REPORT_TMP=""
if [ -z "$REPORT" ] && { [ -n "$RECORD_DIR" ] || [ -n "$REPORT_TO" ]; }; then
  REPORT_TMP="$(mktemp -t openwop-drill-report.XXXXXX)"; REPORT="$REPORT_TMP"
fi
REPORT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
json_str() { [ -n "$1" ] && printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')" || printf 'null'; }
if [ -n "$REPORT" ]; then
  cat >"$REPORT" <<JSON
{
  "at": "$REPORT_AT",
  "verdict": "$VERDICT",
  "backupSeconds": $DUMP_S,
  "restoreSeconds": $RESTORE_S,
  "totalSeconds": $TOTAL_S,
  "schemaVersion": "${RESTORED_VERSION:-}",
  "sourceSchemaVersion": "${SOURCE_VERSION:-}",
  "tables": ${TABLES:-0},
  "tablesDifferingFromSource": $DIFFS,
  "comparedToSource": $([ -n "$SOURCE" ] && echo true || echo false),
  "tier": $([ -n "$TIER" ] && echo "\"$TIER\"" || echo null),
  "pitr": $([ -n "$TARGET_KEY" ] && echo "$PITR" || echo null),
  "targets": $([ -n "$TARGET_KEY" ] && echo "{\"key\":\"$TARGET_KEY\",\"drillRestoreBudgetMinutes\":$BUDGET_MIN,\"rtoMinutes\":$RTO_MIN,\"rpoSeconds\":$RPO_S,\"newestBackupMaxAgeHours\":$MAX_AGE_H}" || echo null),
  "targetChecks": [${TARGET_JSON}],
  "targetsMet": ${TARGETS_MET},
  "appVersion": $(json_str "$APP_VERSION"),
  "postgresMajor": ${PG_MAJOR:-null},
  "databaseBytes": ${DB_BYTES:-null}
}
JSON
  [ -n "$REPORT_TMP" ] || note "report written to $REPORT"
fi

# ── ADR 1218 D6: file the report, and regenerate the directory's table ──
if [ -n "$RECORD_DIR" ]; then
  # Never publish a connection detail: refuse a report that names the DSN or its host.
  host_of() { local d="${1#*://}"; d="${d#*@}"; d="${d%%[/:?]*}"; [ "${#d}" -ge 4 ] && printf '%s' "$d"; }
  if node "$HELPER" scan "$REPORT" "$SCRATCH" "${SOURCE:-}" "$(host_of "$SCRATCH" || true)" "$( [ -z "$SOURCE" ] || host_of "$SOURCE" || true)"; then
    base="${REPORT_AT%%T*}-${TIER:-untiered}"; dest="$RECORD_DIR/$base.json"; n=2
    while [ -e "$dest" ]; do dest="$RECORD_DIR/$base-$n.json"; n=$(( n + 1 )); done
    cp "$REPORT" "$dest"
    node "$HELPER" readme "$RECORD_DIR"
    note "recorded as $dest; $RECORD_DIR/README.md regenerated"
  else
    bad "not recorded: the report contains a connection detail"
    VERDICT="FAIL"
    # The report on disk said PASS before the scan ran; make it say what happened.
    rtmp="$(mktemp)" && sed 's/"verdict": "PASS"/"verdict": "FAIL"/' "$REPORT" > "$rtmp" && mv "$rtmp" "$REPORT"
  fi
fi

# ── ADR 1218 D4: tell Data Health ──
if [ -n "$REPORT_TO" ]; then
  if node "$HELPER" post "$REPORT_TO" "{\"kind\":\"drill\",\"at\":\"$REPORT_AT\",\"tier\":\"$TIER\",\"verdict\":\"$VERDICT\",\"targetsMet\":$TARGETS_MET}"; then
    note "reported to Data Health"
  else
    note "report: NOT SENT to Data Health (see the line above); the drill's verdict stands"
  fi
fi
[ -z "$REPORT_TMP" ] || rm -f "$REPORT_TMP"
if [ "$VERDICT" = "PASS" ] && [ -n "$UNMEASURED" ]; then
  echo "restore-drill: PASS (targets met: partial; not measured: $UNMEASURED)"
else
  echo "restore-drill: $VERDICT"
fi
echo "  Not covered by this drill: object storage, the secret-wrapping key, deploy config. See deploy/RESTORE.md."
[ "$FAIL" -eq 0 ]
