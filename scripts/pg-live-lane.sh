#!/usr/bin/env bash
#
# pg-live-lane — run every backend `*-postgres-live` test file against a REAL
# Postgres, one file at a time, each in its own scratch database (ADR 1200 §SEC-6).
#
# WHY THIS EXISTS
#
# The backend suite runs with OPENWOP_SKIP_TESTCONTAINERS=1 and no
# OPENWOP_PG_TEST_DSN (scripts/ci.sh), so every `*-postgres-live` file reports
# SKIPPED in the gate, and a skip reads as a pass. ADRs 1183, 1185, 1189 and
# 1190 each recorded their live tests as "written, not run". The OPENWOP_CI_LIVE
# block names five specific files and none of these. This lane runs all of them.
#
# CONTRACT
#
#   OPENWOP_PG_TEST_DSN   REQUIRED. A Postgres DSN whose role may CREATE and DROP
#                         databases (a superuser on a local or scratch instance —
#                         adr1185-rls-cost needs superuser to create its roles).
#                         The lane NEVER touches the named database's data: it
#                         creates `<db>_live_<pid>_<n>` beside it per file, points
#                         the test at that, and drops it afterwards (also on ^C or
#                         TERM). It never prints the DSN, only database names, and
#                         passes it to its helper in the environment, not argv.
#
#   A file FAILS the lane when any test fails, when it reports ZERO tests, or when
#   any test is SKIPPED or TODO. The last is deliberate: a live file that skips
#   inside the live lane is the H59 defect (a skip in a lane reads as a pass).
#   There is no allowlist; a file that cannot run here must be fixed or moved.
#
# USAGE
#
#   OPENWOP_PG_TEST_DSN=postgres://postgres@127.0.0.1:54315/openwop_test \
#     npm run ci:pg-live                         # every *-postgres-live file
#   npm run ci:pg-live -- test/adr1165-tenant-keys-postgres-live.test.ts  # a subset
#   npm run ci:pg-live -- --list                 # print the files and exit
#
#   Each file sees OPENWOP_PG_LIVE_SCRATCH_DB=<the scratch database's name>, so a
#   file with a scratch-name guard (adr1185-rls-cost) can tell that the lane made
#   the database for it alone.
#
#   OPENWOP_PG_LIVE_KEEP_DB=1   keep each scratch database (for debugging a red)
#   OPENWOP_PG_LIVE_NICE=<n>    nice level for each vitest run (default 10)
#   OPENWOP_PG_LIVE_REPORT_DIR=<dir>  copy each file's vitest JSON report there
#                               as <n>.json (scripts/break-it.mjs, ADR 1216 D4)
#
# OPT-IN, NOT REQUIRED. `npm run ci` runs this lane only under
# OPENWOP_CI_PG_LIVE=1. Making it required is blocked on provisioning Postgres
# on every gate machine (ADR 1200 §SEC-6); a required lane that skipped for lack
# of a database would be the H59 defect again.
#
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BE="$ROOT/backend/typescript"

list_files() {
  ( cd "$BE" && ls test/*-postgres-live.test.ts 2>/dev/null | sort )
}

if [ "${1:-}" = "--list" ]; then
  list_files
  exit 0
fi

if [ -z "${OPENWOP_PG_TEST_DSN:-}" ]; then
  echo "pg-live-lane: OPENWOP_PG_TEST_DSN is not set. This lane needs a real Postgres;" >&2
  echo "  it refuses rather than skipping, because a skipped lane reads as a pass." >&2
  exit 2
fi

if [ ! -f "$BE/node_modules/vitest/vitest.mjs" ] || [ ! -d "$BE/node_modules/pg" ]; then
  echo "pg-live-lane: backend/typescript/node_modules is missing vitest or pg — run npm ci there first." >&2
  exit 2
fi

if [ "$#" -gt 0 ]; then
  FILES=("$@")
else
  FILES=()
  while IFS= read -r f; do FILES+=("$f"); done < <(list_files)
fi
if [ "${#FILES[@]}" -eq 0 ]; then
  echo "pg-live-lane: no *-postgres-live test files found." >&2
  exit 2
fi

# The scratch-database helper. It reads the DSN from PG_LIVE_DSN, never from
# argv (argv is visible to every user in `ps`), and never prints a DSN that the
# caller would echo:
#   probe          prints "<version> superuser=<bool>"
#   create <tag>   prints the scratch database NAME, then its DSN, one per line
#   drop <name>    drops that scratch database (terminating stragglers first);
#                  it refuses any name without the lane's `_live_<pid>_<n>` suffix
PGHELP="$(mktemp "${TMPDIR:-/tmp}/pg-live-lane.XXXXXX.cjs")"
REPORT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pg-live-lane-report.XXXXXX")"
# The scratch database the loop is using right now, so an interrupted run drops
# it on the way out instead of leaving it behind.
CURRENT_DB=""
cleanup() {
  if [ -n "$CURRENT_DB" ] && [ "${OPENWOP_PG_LIVE_KEEP_DB:-0}" != "1" ]; then
    node "$PGHELP" drop "$CURRENT_DB" || echo "pg-live-lane: WARN could not drop scratch database $CURRENT_DB" >&2
    CURRENT_DB=""
  fi
  rm -f "$PGHELP"; rm -rf "$REPORT_DIR"
}
trap cleanup EXIT
# Without these, ^C or a TERM kills the script without running the EXIT trap
# in every shell, and the scratch database outlives the run.
trap 'exit 130' INT
trap 'exit 143' TERM
cat > "$PGHELP" <<'JS'
const { Client } = require(process.env.PG_MODULE);
const [, , cmd, arg] = process.argv;
const dsn = process.env.PG_LIVE_DSN;
if (!dsn) { process.stderr.write('PG_LIVE_DSN is not set\n'); process.exit(1); }
const admin = new URL(dsn); admin.pathname = '/postgres';
const base = decodeURIComponent(new URL(dsn).pathname.replace(/^\//, '')) || 'postgres';
const ident = (s) => '"' + s.replace(/"/g, '""') + '"';
const SCRATCH = /_live_\d+_\d+$/;
(async () => {
  const c = new Client({ connectionString: admin.toString() });
  await c.connect();
  try {
    if (cmd === 'create') {
      // Truncate the base, never the suffix: the suffix is what marks it scratch.
      const suffix = `_live_${process.pid}_${Number(arg)}`;
      const stem = base.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 63 - suffix.length);
      const name = stem + suffix;
      await c.query(`CREATE DATABASE ${ident(name)}`);
      const out = new URL(dsn); out.pathname = '/' + name;
      process.stdout.write(name + '\n' + out.toString() + '\n');
    } else if (cmd === 'drop') {
      if (!arg || !SCRATCH.test(arg)) throw new Error(`refusing to drop ${JSON.stringify(arg)}: not a lane scratch database`);
      await c.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [arg]);
      await c.query(`DROP DATABASE IF EXISTS ${ident(arg)}`);
    } else if (cmd === 'probe') {
      const r = await c.query("SELECT current_setting('server_version') AS v, rolsuper FROM pg_roles WHERE rolname = current_user");
      process.stdout.write(`${r.rows[0].v} superuser=${r.rows[0].rolsuper}`);
    } else throw new Error('unknown command ' + cmd);
  } finally { await c.end(); }
})().catch((e) => { process.stderr.write(String(e && e.message || e) + '\n'); process.exit(1); });
JS
export PG_MODULE="$BE/node_modules/pg"
export PG_LIVE_DSN="$OPENWOP_PG_TEST_DSN"

if ! INFO="$(node "$PGHELP" probe)"; then
  echo "pg-live-lane: cannot reach Postgres at OPENWOP_PG_TEST_DSN (see above)." >&2
  exit 2
fi
echo "pg-live-lane: Postgres $INFO, ${#FILES[@]} file(s)"

NICE="${OPENWOP_PG_LIVE_NICE:-10}"
PASS=0; FAIL=0; n=0
SUMMARY=()
for f in "${FILES[@]}"; do
  n=$((n + 1))
  if ! CREATED="$(node "$PGHELP" create "$n")"; then
    SUMMARY+=("FAIL  $f  (could not create scratch database)"); FAIL=$((FAIL + 1)); continue
  fi
  # Line 1 is the name, line 2 the DSN. The DSN goes only into the test's
  # environment; only the name is ever printed.
  { IFS= read -r SCRATCH_DB; IFS= read -r SCRATCH; } <<<"$CREATED"
  CURRENT_DB="$SCRATCH_DB"
  out="$REPORT_DIR/$n.json"
  start=$(date +%s)
  ( cd "$BE" && OPENWOP_PG_TEST_DSN="$SCRATCH" OPENWOP_PG_LIVE_SCRATCH_DB="$SCRATCH_DB" OPENWOP_SKIP_TESTCONTAINERS=1 \
      nice -n "$NICE" node node_modules/vitest/vitest.mjs run "$f" \
      --reporter=default --reporter=json --outputFile.json="$out" )
  rc=$?
  secs=$(( $(date +%s) - start ))
  # ADR 1216 D4: scripts/break-it.mjs reads the per-file vitest report (which
  # case failed, and where). The report dir is removed on exit, so a caller that
  # needs it names a directory to copy it to.
  if [ -n "${OPENWOP_PG_LIVE_REPORT_DIR:-}" ] && [ -f "$out" ]; then
    mkdir -p "$OPENWOP_PG_LIVE_REPORT_DIR" && cp "$out" "$OPENWOP_PG_LIVE_REPORT_DIR/$n.json"
  fi
  verdict="$(node -e '
    const fs = require("fs");
    let r; try { r = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { console.log("noreport 0 0 0 0"); process.exit(0); }
    console.log(["ok", r.numPassedTests, r.numFailedTests, r.numPendingTests, r.numTodoTests].join(" "));
  ' "$out")"
  read -r kind passed failed pending todo <<<"$verdict"
  if [ "$kind" != "ok" ]; then
    SUMMARY+=("FAIL  $f  (no vitest report; exit $rc, ${secs}s)"); FAIL=$((FAIL + 1))
  elif [ "$rc" -ne 0 ] || [ "$failed" -gt 0 ]; then
    SUMMARY+=("FAIL  $f  ($passed passed, $failed failed, $pending skipped; ${secs}s)"); FAIL=$((FAIL + 1))
  elif [ "$passed" -eq 0 ] || [ "$pending" -gt 0 ] || [ "$todo" -gt 0 ]; then
    SUMMARY+=("FAIL  $f  ($passed passed, $pending skipped, $todo todo — a skip in the live lane is not a pass; ${secs}s)"); FAIL=$((FAIL + 1))
  else
    SUMMARY+=("pass  $f  ($passed passed; ${secs}s)"); PASS=$((PASS + 1))
  fi
  if [ "${OPENWOP_PG_LIVE_KEEP_DB:-0}" = "1" ]; then
    echo "pg-live-lane: kept scratch database for $f: $SCRATCH_DB"
  else
    node "$PGHELP" drop "$SCRATCH_DB" || echo "pg-live-lane: WARN could not drop scratch database $SCRATCH_DB" >&2
  fi
  CURRENT_DB=""
done

echo
echo "pg-live-lane summary ($PASS passed, $FAIL failed of ${#FILES[@]}):"
for line in "${SUMMARY[@]}"; do echo "  $line"; done
[ "$FAIL" -eq 0 ]
