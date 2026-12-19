#!/usr/bin/env bash
# backup-age.sh — how old is this install's newest successful backup? (ADR 1218 D4)
#
#   scripts/backup-age.sh --pack compose --dir <directory holding openwop-*.dump>
#   scripts/backup-age.sh --pack compose --container <db-backup container name>
#   scripts/backup-age.sh --pack gcp --instance openwop-app-pg --project <project id>
#   ... --tier small-team --report-to https://your-app.example   # also tell Data Health
#
# The app cannot see your database's backups. This script can, with your own
# credentials. Schedule it daily (cron, a systemd timer, or your platform's
# scheduler). Its exit code IS the alert:
#
#   0  the newest backup is at most the tier's newestBackupMaxAgeHours old (25 h),
#      or the tier is evaluation, which has no backup target;
#   1  it is older: the tier's daily recovery point is already broken;
#   2  bad usage;
#   3  it could not measure (no backup found, unreadable, a tool missing, or a
#      pack this script does not read yet).
#
# A one-line wrapper that mails the alert (cron):
#   0 6 * * * cd /srv/openwop && scripts/backup-age.sh --pack compose --container openwop-db-backup-1 \
#     || echo "backup-age exit $?" | mail -s "openwop: backup check failed" ops@example.com
#
# WHERE EACH PACK'S BACKUPS ARE
#   compose  the newest openwop-*.dump the backup sidecar wrote into the
#            `pgbackups` volume, by the time in its archive header (not the file
#            time). --dir reads a directory on this machine with pg_restore;
#            --container runs pg_restore inside the running db-backup container.
#            The sidecar runs in UTC; --backup-tz <zone> if yours does not.
#   gcp      `gcloud sql backups list`, the newest SUCCESSFUL backup's end time.
#            Needs gcloud, logged in as an account that can list the instance's
#            backups (roles/cloudsql.viewer).
#   aws, azure, fly, render   not read yet (ADR 1218 P11): exit 3.
#
# THE THRESHOLD is the tier's newestBackupMaxAgeHours, read from
# deploy/recovery-tiers.json (never typed here). The tier comes from --tier, or
# OPENWOP_RECOVERY_TIER, and defaults to small-team: every pack this script
# reads runs Postgres, where the app makes the same assumption.
#
# --report-to <app base url> posts { kind: "backup", newestBackupAt, source } to
# Data Health (POST /host/openwop-app/data-health/recovery-observations) with
# the superadmin bearer token in OPENWOP_TOKEN. Data Health then shows the
# report, and flags it when the backup, or the last report, is over 25 hours
# old. It reports a stale backup too: that is what raises the flag. A failed
# post is printed and does not change the exit code; a report that stops
# arriving turns the page to "attention" by itself after 25 hours.
# --json prints the result as one JSON object instead of a sentence.
set -euo pipefail
# Exit 1 means "stale" and nothing else (ADR 1218 D4). Any unexpected failure is
# "cannot measure" (3), never a stale verdict.
trap 'echo "backup-age: cannot measure: unexpected failure at line $LINENO" >&2; exit 3' ERR

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HELPER="$ROOT/scripts/lib/recovery-report.mjs"
TIERS_FILE="$ROOT/deploy/recovery-tiers.json"
PACK=""; DIR=""; CONTAINER=""; INSTANCE=""; PROJECT=""; REPORT_TO=""; JSON=0
TIER="${OPENWOP_RECOVERY_TIER:-}"; PITR="${OPENWOP_RECOVERY_PITR:-}"; BACKUP_TZ="UTC"

usage() { echo "backup-age: $*" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --pack)      PACK="${2:-}"; shift 2 ;;
    --dir)       DIR="${2:-}"; shift 2 ;;
    --container) CONTAINER="${2:-}"; shift 2 ;;
    --instance)  INSTANCE="${2:-}"; shift 2 ;;
    --project)   PROJECT="${2:-}"; shift 2 ;;
    --tier)      TIER="${2:-}"; shift 2 ;;
    --pitr)      PITR="${2:-}"; shift 2 ;;
    --backup-tz) BACKUP_TZ="${2:-}"; shift 2 ;;
    --targets)   TIERS_FILE="${2:-}"; shift 2 ;;
    --report-to) REPORT_TO="${2:-}"; shift 2 ;;
    --json)      JSON=1; shift ;;
    -h|--help)   sed -n '2,52p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) usage "unknown argument: $1" ;;
  esac
done

cannot() { echo "backup-age: cannot measure: $*" >&2; exit 3; }

case "$PACK" in
  compose|gcp) ;;
  aws|azure|fly|render) cannot "the $PACK pack's backups are not read by this script yet (ADR 1218 P11). Check them in your provider's console." ;;
  "") usage "--pack is required (compose or gcp)" ;;
  *) usage "--pack must be compose, gcp, aws, azure, fly or render (got '$PACK')" ;;
esac
TIER="$(printf '%s' "${TIER:-small-team}" | tr -d '[:space:]')"
[ -n "$TIER" ] || TIER="small-team"
case "$TIER" in evaluation|small-team|production) ;; *) usage "--tier must be evaluation, small-team or production (got '$TIER')" ;; esac
case "$PITR" in on|true) PITR=true ;; off|false|"") PITR=false ;; *) usage "--pitr must be on or off (got '$PITR')" ;; esac
[ -n "$BACKUP_TZ" ] || usage "--backup-tz needs a zone name, e.g. UTC"
if [ "$PACK" = compose ]; then
  { [ -n "$DIR" ] && [ -z "$CONTAINER" ]; } || { [ -z "$DIR" ] && [ -n "$CONTAINER" ]; } || usage "the compose pack needs exactly one of --dir <directory> or --container <name>"
  [ -z "$DIR" ] || [ -d "$DIR" ] || usage "directory not found: $DIR"
else
  [ -n "$INSTANCE" ] || usage "the gcp pack needs --instance <Cloud SQL instance>"
fi
command -v node >/dev/null 2>&1 || cannot "node is not on PATH (needed to read $TIERS_FILE)"

# ── the threshold, from the tiers file ──
MAX_AGE_H=""
case "$TIER" in
  production) KEY=production ;;
  small-team) if [ "$PITR" = true ]; then KEY="small-team+pitr"; else KEY="small-team"; fi ;;
  *) KEY="" ;;
esac
if [ -n "$KEY" ]; then
  [ -f "$TIERS_FILE" ] || usage "targets file not found: $TIERS_FILE"
  MAX_AGE_H="$(node "$HELPER" target "$TIERS_FILE" "$KEY" newestBackupMaxAgeHours)" || usage "no newestBackupMaxAgeHours for '$KEY' in $TIERS_FILE"
  case "$MAX_AGE_H" in ''|*[!0-9]*) usage "newestBackupMaxAgeHours for '$KEY' is not a whole number of hours: '$MAX_AGE_H'" ;; esac
fi

# ── the newest successful backup, as an ISO-8601 time ──
NEWEST=""
if [ "$PACK" = compose ]; then
  # Every dump's own header, newest first by that time. A half-written dump is
  # still named *.partial by the sidecar, so it is never read.
  if [ -n "$DIR" ]; then
    command -v pg_restore >/dev/null 2>&1 || cannot "pg_restore is not on PATH"
    list_dumps() { find "$DIR" -maxdepth 1 -type f -name 'openwop-*.dump' 2>/dev/null; }
    header() { TZ="$BACKUP_TZ" pg_restore --list "$1" 2>/dev/null; }
  else
    command -v docker >/dev/null 2>&1 || cannot "docker is not on PATH"
    list_dumps() { docker exec "$CONTAINER" sh -c "find /backups -maxdepth 1 -type f -name 'openwop-*.dump'" 2>/dev/null; }
    header() { docker exec -e TZ="$BACKUP_TZ" "$CONTAINER" pg_restore --list "$1" 2>/dev/null; }
  fi
  DUMPS="$(list_dumps || true)"
  [ -n "$DUMPS" ] || cannot "no openwop-*.dump found ($([ -n "$DIR" ] && echo "in $DIR" || echo "in /backups of $CONTAINER"))"
  NEWEST_MS=""
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    created="$(header "$f" | sed -n 's/^;[[:space:]]*Archive created at[[:space:]]*//p' | head -1 || true)"
    iso="$(node "$HELPER" archive-iso "$created" "$BACKUP_TZ" 2>/dev/null || true)"
    [ -n "$iso" ] || { echo "backup-age: skipped $(basename "$f"): its archive header is unreadable" >&2; continue; }
    if [ -z "$NEWEST" ] || [[ "$iso" > "$NEWEST" ]]; then NEWEST="$iso"; fi
  done <<<"$DUMPS"
  [ -n "$NEWEST" ] || cannot "no dump has a readable archive header"
else
  command -v gcloud >/dev/null 2>&1 || cannot "gcloud is not on PATH"
  LIST="$(gcloud sql backups list --instance "$INSTANCE" ${PROJECT:+--project "$PROJECT"} --format=json 2>/dev/null)" || cannot "gcloud sql backups list failed for instance $INSTANCE (check the account and --project)"
  NEWEST="$(printf '%s' "$LIST" | node "$HELPER" newest-gcp-backup)" || cannot "instance $INSTANCE has no SUCCESSFUL backup"
fi

AGE_S="$(node -e 'console.log(Math.floor((Date.now() - Date.parse(process.argv[1])) / 1000))' "$NEWEST")"
[[ "$AGE_S" =~ ^-?[0-9]+$ ]] || cannot "could not compute an age from the newest backup time '$NEWEST'"
AGE_H=$(( AGE_S / 3600 ))
if [ -z "$MAX_AGE_H" ]; then
  VERDICT="no-target"; CODE=0
  SENTENCE="newest backup ${NEWEST}, ${AGE_H}h old. The evaluation tier has no backup-age target."
elif [ "$AGE_S" -le $(( MAX_AGE_H * 3600 )) ]; then
  VERDICT="fresh"; CODE=0
  SENTENCE="newest backup ${NEWEST}, ${AGE_H}h old: within the ${MAX_AGE_H}h the ${TIER} tier allows."
else
  VERDICT="stale"; CODE=1
  SENTENCE="newest backup ${NEWEST}, ${AGE_H}h old: OVER the ${MAX_AGE_H}h the ${TIER} tier allows. Backups have stopped, or are failing."
fi

if [ "$JSON" -eq 1 ]; then
  printf '{"pack":"%s","tier":"%s","newestBackupAt":"%s","ageSeconds":%s,"maxAgeHours":%s,"verdict":"%s"}\n' \
    "$PACK" "$TIER" "$NEWEST" "$AGE_S" "${MAX_AGE_H:-null}" "$VERDICT"
else
  echo "backup-age ($PACK): $SENTENCE"
fi

if [ -n "$REPORT_TO" ]; then
  if node "$HELPER" post "$REPORT_TO" "{\"kind\":\"backup\",\"newestBackupAt\":\"$NEWEST\",\"source\":\"$PACK\"}"; then
    echo "backup-age: reported to Data Health" >&2
  else
    echo "backup-age: report NOT SENT to Data Health (see the line above); the exit code is the measurement's" >&2
  fi
fi
exit "$CODE"
