#!/usr/bin/env bash
# ADR 1218 D8 / P7 — qualify the Compose pack at `small-team`, locally, at no cost.
#
#   scripts/qualify-compose.sh [--steps install,upgrade,drill] [--fixture 0.1.0]
#                              [--project openwop-qual] [--web-port 18480] [--db-port 15480]
#                              [--min-free-mb 2048] [--evidence-dir docs/qualification/packs/compose]
#
# The three D8 steps, each in a FRESH stack under its own Compose project name:
#   install  the base + backup files (small-team), built from this checkout; the
#            app reaches readiness; `doctor.mjs` exits 0 or names only checks the
#            tier does not cover (TIER_NOT_COVERED below).
#   upgrade  the upgrade fixture (ADR 1215 D5) loaded into the stack's empty
#            database BEFORE the backend first starts, then the current release
#            started on it, and every data conversion done (doctor's report).
#   drill    `restore-drill.sh --tier small-team --newest-backup` against the
#            backup sidecar's newest dump, restored into a scratch database on
#            the stack's own Postgres.
# One evidence file per step: <evidence-dir>/<date>-small-team-<step>.json.
# It records counts, versions and verdicts only: never a secret, never a DSN.
#
# Isolation (it shares a Docker engine with other work):
#   - every `docker compose` call names this script's project (`-p`), so its
#     containers, network and volumes are its own; teardown is
#     `docker compose -p <project> down -v` for that project only;
#   - it never prunes, and never stops or removes a container it did not start;
#   - it refuses if the project already has containers, if the engine's free
#     memory is below --min-free-mb, or if a port it needs is taken;
#   - ports bind to 127.0.0.1 only; secrets are generated per run into a 0600
#     file under a temp directory that is deleted on exit.
# Any Docker engine (Docker Desktop, Colima, Linux) with Compose v2.
#
# Needs on the host: docker (Compose v2), curl, node, and PostgreSQL client tools
# (pg_dump, pg_restore, psql) of major 16 or newer for the drill step.
#
# Exit: 0 every requested step passed · 1 a step failed · 2 refused before starting.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_DIR="$ROOT/deploy/compose"
STEPS="install,upgrade,drill"
FIXTURE="0.1.0"
PROJECT="openwop-qual"
WEB_PORT=18480
DB_PORT=15480
MIN_FREE_MB=2048
EVIDENCE_DIR="$ROOT/docs/qualification/packs/compose"
READY_TIMEOUT_S=900
CONVERSION_TIMEOUT_S=1200

die() { echo "qualify-compose: $*" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --steps) STEPS="${2:-}"; shift 2 ;;
    --fixture) FIXTURE="${2:-}"; shift 2 ;;
    --project) PROJECT="${2:-}"; shift 2 ;;
    --web-port) WEB_PORT="${2:-}"; shift 2 ;;
    --db-port) DB_PORT="${2:-}"; shift 2 ;;
    --min-free-mb) MIN_FREE_MB="${2:-}"; shift 2 ;;
    --evidence-dir) EVIDENCE_DIR="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,35p' "$0"; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done

# ── refusals, before anything starts ──
case "$PROJECT" in openwop-qual*) ;; *) die "--project must start with 'openwop-qual' so its teardown can never match another stack (got '$PROJECT')" ;; esac
case "$PROJECT" in *[!a-z0-9_-]*) die "--project may only contain lowercase letters, digits, '-' and '_'" ;; esac
for s in ${STEPS//,/ }; do case "$s" in install|upgrade|drill) ;; *) die "unknown step '$s' (install, upgrade, drill)" ;; esac; done
for bin in docker curl node; do command -v "$bin" >/dev/null 2>&1 || die "$bin is not on PATH"; done
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required (docker compose version failed)"
# The loopback port override uses the `!override` tag, Compose 2.24 or newer.
DCV="$(docker compose version --short 2>/dev/null | sed -E 's/^v//')"
node -e 'const [a,b]=process.argv[1].split(".").map(Number); process.exit(a>2||(a===2&&b>=24)?0:1)' "${DCV:-0.0}" || die "Docker Compose $DCV is too old; 2.24 or newer is required"
docker info >/dev/null 2>&1 || die "the Docker engine is not reachable"
case ",$STEPS," in *,drill,*)
  for bin in pg_dump pg_restore psql; do command -v "$bin" >/dev/null 2>&1 || die "$bin is not on PATH (needed for the drill step; PostgreSQL 16+ client tools)"; done
  PGMAJ="$(pg_dump --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
  [ "${PGMAJ:-0}" -ge 16 ] || die "pg_dump is major $PGMAJ; the stack runs PostgreSQL 16, so the drill needs client tools of 16 or newer"
;; esac
FIXTURE_DIR="$ROOT/backend/typescript/test/fixtures/upgrade/$FIXTURE"
case ",$STEPS," in *,upgrade,*)
  # The Postgres dump is a release asset fetched by its manifest hash (ADR 1215 P6a).
  [ -f "$FIXTURE_DIR/manifest.json" ] && node "$ROOT/scripts/upgrade-fixture/pg-dumps.mjs" fetch "$FIXTURE" >/dev/null || die "could not fetch the Postgres dump of upgrade fixture $FIXTURE (see the error above)"
  [ -f "$FIXTURE_DIR/postgres.sql.gz" ] || die "no upgrade fixture $FIXTURE (ADR 1215 D5; v0.1.0 is ADR 1215 P6). Built: $(ls "$ROOT/backend/typescript/test/fixtures/upgrade" | tr '\n' ' ')"
;; esac

if [ -n "$(docker compose -p "$PROJECT" ps -a -q 2>/dev/null)" ]; then
  die "project '$PROJECT' already has containers; remove them yourself (with docker compose, project $PROJECT) or pass another --project"
fi
for p in "$WEB_PORT" "$DB_PORT"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then die "port $p on 127.0.0.1 is in use; pass --web-port / --db-port"; fi
done

# Free memory = the engine's total minus what running containers use now.
FREE_MB="$(node -e '
const total = Number(process.argv[1]) / 1048576;
const unit = { b: 1 / 1048576, kib: 1 / 1024, kb: 1 / 1024, mib: 1, mb: 1, gib: 1024, gb: 1024 };
let used = 0;
for (const line of process.argv[2].split("\n")) {
  const m = /^\s*([\d.]+)\s*([a-z]+)/i.exec(line.split("/")[0] ?? "");
  if (m) used += Number(m[1]) * (unit[m[2].toLowerCase()] ?? 0);
}
process.stdout.write(String(Math.floor(total - used)));
' "$(docker info --format '{{.MemTotal}}')" "$(docker stats --no-stream --format '{{.MemUsage}}' 2>/dev/null || true)")"
[ "$FREE_MB" -ge "$MIN_FREE_MB" ] || die "refusing: the Docker engine has about ${FREE_MB} MB free, below the ${MIN_FREE_MB} MB floor (--min-free-mb). Nothing was started."
echo "qualify-compose: project $PROJECT, ports 127.0.0.1:$WEB_PORT (web) and :$DB_PORT (db), ~${FREE_MB} MB free"

# ── per-run secrets and files ──
WORK="$(mktemp -d -t openwop-qual.XXXXXX)"
chmod 700 "$WORK"
ENV_FILE="$WORK/.env"
ADMIN_TOKEN="$(node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))')"
PG_PASS="$(node -e 'process.stdout.write(require("crypto").randomBytes(18).toString("hex"))')"
umask 077
cat > "$ENV_FILE" <<ENV
POSTGRES_PASSWORD=$PG_PASS
OPENWOP_BYOK_ENCRYPTION_KEY=$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')
OPENWOP_SESSION_SECRET=$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64"))')
OPENWOP_ADMIN_TOKEN=$ADMIN_TOKEN
OPENWOP_RECOVERY_TIER=small-team
WEB_PORT=$WEB_PORT
ENV
# The db port, on loopback only, for the drill's client tools; and the web port
# on loopback only (the base file publishes it on every interface).
cat > "$WORK/qualify.override.yml" <<YML
services:
  db:
    ports: !override
      - '127.0.0.1:$DB_PORT:5432'
  web:
    ports: !override
      - '127.0.0.1:$WEB_PORT:80'
YML
umask 022

dc() { docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f "$COMPOSE_DIR/docker-compose.yml" -f "$COMPOSE_DIR/docker-compose.backup.yml" -f "$WORK/qualify.override.yml" "$@"; }
teardown() { dc down -v --remove-orphans >/dev/null 2>&1 || true; }
cleanup() { teardown; rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

RELEASE="$(node -p 'require(process.argv[1]).version' "$ROOT/backend/typescript/package.json")"
COMMIT="$(git -C "$ROOT" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
DATE="$(date -u +%Y-%m-%d)"
ENGINE="$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)"
mkdir -p "$EVIDENCE_DIR"
URL="http://127.0.0.1:$WEB_PORT/api"
FAILED=0

# Attention checks the small-team tier does not cover (D8 step 1): configuration
# states the page and the ADR 1217 D6 banner show, the same set ADR 1242 D5 exempts.
TIER_NOT_COVERED="object-storage/none secret-wrapping/local media-bytes/in-database"

wait_ready() {
  local t0; t0=$(date +%s)
  until [ "$(curl -s -o /dev/null -w '%{http_code}' "$URL/readiness")" = "200" ]; do
    [ $(( $(date +%s) - t0 )) -lt "$READY_TIMEOUT_S" ] || return 1
    sleep 5
  done
}

# doctor --json → "<exit> <attention ids…>" (ids as check/code)
doctor_summary() {
  local out rc=0
  out="$(node "$ROOT/scripts/doctor.mjs" --url "$URL" --token "$ADMIN_TOKEN" --json 2>/dev/null)" || rc=$?
  printf '%s' "$out" > "$WORK/doctor.json"
  printf '%s ' "$rc"
  node -e 'try { const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(r.checks.filter((c) => c.status === "attention").map((c) => c.id + "/" + c.code).join(" ")); } catch {}' "$WORK/doctor.json"
}

# evidence <step> <verdict> <seconds> <json fields…>
evidence() {
  local step="$1" verdict="$2" secs="$3" extra="$4" file="$EVIDENCE_DIR/$DATE-small-team-$step.json"
  node -e '
const [file, step, verdict, secs, extra, release, commit, engine, project] = process.argv.slice(1);
const doc = { pack: "compose", tier: "small-team", step, verdict, at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  release, commit, dockerEngine: engine, project, seconds: Number(secs), ...JSON.parse(extra) };
require("fs").writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
' "$file" "$step" "$verdict" "$secs" "$extra" "$RELEASE" "$COMMIT" "$ENGINE" "$PROJECT"
  echo "  evidence: ${file#"$ROOT"/} ($verdict)"
  [ "$verdict" = "PASS" ] || FAILED=1
}

json_list() { node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1).filter(Boolean)))' "$@"; }

# ── step 1: fresh install ──
step_install() {
  echo "step install: fresh small-team stack"
  local t0 ready=false rc ids uncovered=() summary
  t0=$(date +%s)
  dc up -d --build --wait db >/dev/null
  dc up -d --build >/dev/null
  if wait_ready; then ready=true; fi
  summary="$(doctor_summary)"; rc="${summary%% *}"; ids="${summary#* }"
  for id in $ids; do case " $TIER_NOT_COVERED " in *" $id "*) ;; *) uncovered+=("$id") ;; esac; done
  local verdict=FAIL
  if $ready && { [ "$rc" = 0 ] || { [ "$rc" = 1 ] && [ ${#uncovered[@]} -eq 0 ]; }; }; then verdict=PASS; fi
  evidence install "$verdict" $(( $(date +%s) - t0 )) "{\"ready\":$ready,\"doctorExit\":$rc,\"attention\":$(json_list $ids),\"attentionNotCoveredByTier\":$(json_list "${uncovered[@]:-}")}"
  teardown
}

# ── step 2: upgrade from the fixture ──
step_upgrade() {
  echo "step upgrade: fixture $FIXTURE → $RELEASE"
  local t0 ready=false done=false rc pending="" summary
  t0=$(date +%s)
  dc up -d --wait db >/dev/null
  gunzip -c "$FIXTURE_DIR/postgres.sql.gz" | dc exec -T db psql -q -v ON_ERROR_STOP=1 -U openwop -d openwop >/dev/null
  dc up -d --build >/dev/null
  if wait_ready; then
    ready=true
    local t1; t1=$(date +%s)
    while :; do
      node "$ROOT/scripts/doctor.mjs" --url "$URL" --token "$ADMIN_TOKEN" --json > "$WORK/doctor.json" 2>/dev/null || true
      pending="$(node -e 'try { const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(r.conversions.jobs.filter((j) => j.status !== "done" && j.status !== "not-applicable").length)); } catch { process.stdout.write("unreadable"); }' "$WORK/doctor.json")"
      [ "$pending" = "0" ] && { done=true; break; }
      [ $(( $(date +%s) - t1 )) -lt "$CONVERSION_TIMEOUT_S" ] || break
      sleep 15
    done
  fi
  summary="$(doctor_summary)"; rc="${summary%% *}"
  local verdict=FAIL
  if $ready && $done; then verdict=PASS; fi
  evidence upgrade "$verdict" $(( $(date +%s) - t0 )) "{\"fixture\":\"$FIXTURE\",\"oldestSupported\":$([ "$FIXTURE" = 0.1.0 ] && echo true || echo false),\"ready\":$ready,\"conversionsDone\":$done,\"conversionsPending\":\"$pending\",\"doctorExit\":$rc}"
  teardown
}

# ── step 3: restore drill from the backup sidecar's newest dump ──
step_drill() {
  echo "step drill: restore-drill.sh --tier small-team --newest-backup"
  local t0 ready=false dump="" drc=0
  t0=$(date +%s)
  dc up -d --build >/dev/null
  if wait_ready; then ready=true; fi
  # The sidecar dumps once at start, then every interval.
  local t1; t1=$(date +%s)
  while [ -z "$dump" ] && [ $(( $(date +%s) - t1 )) -lt 300 ]; do
    dump="$(dc exec -T db-backup sh -c 'ls -1t /backups/openwop-*.dump 2>/dev/null | head -1' || true)"
    [ -n "$dump" ] || sleep 5
  done
  if [ -n "$dump" ]; then
    dc cp "db-backup:$dump" "$WORK/newest.dump" >/dev/null
    local base="postgres://openwop:$PG_PASS@127.0.0.1:$DB_PORT"
    bash "$ROOT/scripts/restore-drill.sh" --source "$base/openwop?sslmode=disable" --scratch "$base/openwop_restore_drill?sslmode=disable" \
      --dump "$WORK/newest.dump" --tier small-team --newest-backup --report "$WORK/drill.json" 2>&1 | sed -E 's#postgres(ql)?://[^ ]*#<dsn>#g' || drc=$?
  fi
  local verdict=FAIL targets='"not-run"'
  if [ -f "$WORK/drill.json" ]; then
    targets="$(node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(JSON.stringify(r.targetsMet ?? null))' "$WORK/drill.json")"
    if node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(r.verdict === "PASS" && r.targetsMet === "all" ? 0 : 1)' "$WORK/drill.json"; then verdict=PASS; fi
  fi
  local drill='null'
  [ ! -f "$WORK/drill.json" ] || drill="$(node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const keep = ["verdict","restoreSeconds","totalSeconds","schemaVersion","tables","targetChecks","targetsMet","postgresMajor","databaseBytes"]; process.stdout.write(JSON.stringify(Object.fromEntries(keep.filter((k) => k in r).map((k) => [k, r[k]]))))' "$WORK/drill.json")"
  evidence drill "$verdict" $(( $(date +%s) - t0 )) "{\"ready\":$ready,\"backupFound\":$([ -n "$dump" ] && echo true || echo false),\"targetsMet\":$targets,\"drill\":$drill}"
  teardown
}

for s in ${STEPS//,/ }; do "step_$s"; done
[ "$FAILED" -eq 0 ] && echo "qualify-compose: every requested step passed" || echo "qualify-compose: a step FAILED; see the evidence files"
exit "$FAILED"
