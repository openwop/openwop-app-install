#!/usr/bin/env bash
# restore-drill.sh — prove a database backup can be restored, and time it.
#
#   scripts/restore-drill.sh --source <dsn> --scratch <dsn>          # dump the source now, restore it
#   scripts/restore-drill.sh --dump <file> --scratch <dsn>           # restore an existing pg_dump file
#   scripts/restore-drill.sh --dump <file> --scratch <dsn> --source <dsn>   # ...and compare to the source
#   scripts/restore-drill.sh --dump <newest> --scratch <dsn> --tier small-team --pitr off --newest-backup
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

SOURCE=""; SCRATCH=""; DUMP=""; STRICT=0; KEEP=0; REPORT=""
TIER="${OPENWOP_RECOVERY_TIER:-}"; PITR="${OPENWOP_RECOVERY_PITR:-}"; NEWEST=0; BACKUP_TZ="UTC"
TIERS_FILE="$(cd "$(dirname "$0")/.." && pwd)/deploy/recovery-tiers.json"
while [ $# -gt 0 ]; do
  case "$1" in
    --source)  SOURCE="${2:-}"; shift 2 ;;
    --scratch) SCRATCH="${2:-}"; shift 2 ;;
    --dump)    DUMP="${2:-}"; shift 2 ;;
    --report)  REPORT="${2:-}"; shift 2 ;;
    --strict)  STRICT=1; shift ;;
    --keep)    KEEP=1; shift ;;
    --tier)    TIER="${2:-}"; shift 2 ;;
    --pitr)    PITR="${2:-}"; shift 2 ;;
    --newest-backup) NEWEST=1; shift ;;
    --backup-tz) BACKUP_TZ="${2:-}"; shift 2 ;;
    --targets) TIERS_FILE="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,60p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "restore-drill: unknown argument: $1" >&2; exit 2 ;;
  esac
done

die() { echo "restore-drill: $*" >&2; exit 2; }
[ -n "$SCRATCH" ] || die "--scratch <dsn> is required"
[ -n "$SOURCE" ] || [ -n "$DUMP" ] || die "give --source <dsn>, --dump <file>, or both"
[ -z "$DUMP" ] || [ -f "$DUMP" ] || die "dump file not found: $DUMP"
for bin in pg_dump pg_restore psql; do command -v "$bin" >/dev/null 2>&1 || die "$bin is not on PATH"; done

# ── the tier's targets (ADR 1201). A typo fails closed, as it does in the app. ──
TIER="$(printf '%s' "$TIER" | tr -d '[:space:]')"
case "$PITR" in on|true) PITR=true ;; off|false|"") PITR=false ;; *) die "--pitr must be on or off (got '$PITR')" ;; esac
case "$TIER" in
  ""|evaluation|small-team|production) ;;
  *) die "--tier must be evaluation, small-team or production (got '$TIER')" ;;
esac
# Production always has point-in-time recovery (the app refuses PITR=false on it).
[ "$TIER" != "production" ] || PITR=true
[ "$NEWEST" -eq 0 ] || [ -n "$DUMP" ] || die "--newest-backup needs --dump <file>: a fresh dump of the source has no backup age to check"
TARGET_KEY=""
case "$TIER" in
  production) TARGET_KEY="production" ;;
  small-team) if [ "$PITR" = "true" ]; then TARGET_KEY="small-team+pitr"; else TARGET_KEY="small-team"; fi ;;
esac
# Grade fix (data RT-2) — the age is a tier target; without one it was silently skipped.
[ "$NEWEST" -eq 0 ] || [ -n "$TARGET_KEY" ] || die "--newest-backup needs --tier small-team or production (evaluation has no backup-age target)"
[ -n "$BACKUP_TZ" ] || die "--backup-tz needs a zone name, e.g. UTC or Europe/Berlin"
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
if [ "$FAIL" -eq 0 ]; then
  RESTORED_VERSION="$(q "$SCRATCH" "SELECT version FROM __schema_version WHERE id = 1" 2>/dev/null || true)"
  if [ -z "$RESTORED_VERSION" ]; then
    bad "the restored database has no schema version (__schema_version is missing or empty)"
  else
    note "schema version: $RESTORED_VERSION"
  fi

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
  BROKEN="$(q "$SCRATCH" "SELECT count(*) FROM (SELECT run_id FROM events GROUP BY run_id HAVING count(*) <> max(sequence) + 1 OR min(sequence) <> 0) x" 2>/dev/null || echo "")"
  if [ -z "$BROKEN" ]; then
    bad "could not read the events table in the restored database"
  elif [ "$BROKEN" != "0" ]; then
    bad "$BROKEN run(s) have a gap or duplicate in their event sequence"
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
    AGE_S="$(node -e '
      const raw = process.argv[1].trim();
      const tz = process.argv[2];
      const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(raw);
      if (!m) process.exit(3);
      const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
      // The zone offset at an instant: format it in the zone, read it back as UTC.
      const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
      const offsetAt = (t) => {
        const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
        return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
      };
      let at = wall - offsetAt(wall);
      at = wall - offsetAt(at); // once more, for a wall clock near a DST change
      if (Number.isNaN(at)) process.exit(3);
      console.log(Math.round((Date.now() - at) / 1000));
    ' "$CREATED" "$BACKUP_TZ" 2>/dev/null || true)"
    MAX_AGE_S=$(( MAX_AGE_H * 3600 ))
    if [ -z "$AGE_S" ]; then
      add_target newest-backup-age fail "archive creation time unreadable"
      bad "could not read when the dump was created (archive header: '${CREATED:-missing}')"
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
if [ -n "$REPORT" ]; then
  cat >"$REPORT" <<JSON
{
  "at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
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
  "targetsMet": ${TARGETS_MET}
}
JSON
  note "report written to $REPORT"
fi
if [ "$VERDICT" = "PASS" ] && [ -n "$UNMEASURED" ]; then
  echo "restore-drill: PASS (targets met: partial; not measured: $UNMEASURED)"
else
  echo "restore-drill: $VERDICT"
fi
echo "  Not covered by this drill: object storage, the secret-wrapping key, deploy config. See deploy/RESTORE.md."
[ "$FAIL" -eq 0 ]
