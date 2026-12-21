#!/usr/bin/env bash
# ADR 1215 D5 — build ONE upgrade fixture from a published release tag.
#
#   scripts/build-upgrade-fixture.sh <tag> [--variant 50t]
#
# Writes backend/typescript/test/fixtures/upgrade/<version>[-<variant>]/:
#   sqlite.db.gz      the release's SQLite file (VACUUM INTO, gzip -9 -n)
#   postgres.sql.gz   a plain pg_dump of the release's Postgres database; NOT committed:
#                     upload it with scripts/upgrade-fixture/pg-dumps.mjs push (P6a)
#   manifest.json     version, tag commit, schema versions, PostgreSQL major,
#                     row counts per table per backend, what was seeded, file hashes
#
# How (D5): a detached worktree at the tag, `npm ci` there, that release's own
# backend built and booted once against a fresh SQLite file and once against a
# scratch Postgres database (so its own schema and app migrations run), stopped,
# then seeded in-process through that release's own code (see
# scripts/upgrade-fixture/seed-fixture.mts for why not over HTTP), then dumped.
#
# A fixture is built once and never rebuilt: the script refuses an existing
# directory. A tag that will not build stops the script; D5's `"built": false`
# rewind form is then written by hand with the reason, never by this script.
#
# Heavy: one npm ci + one esbuild + two boots. Run it through scripts/heavy.sh,
# one build at a time.
#
# Env:
#   OPENWOP_FIXTURE_PG_ADMIN_DSN  Postgres to create the scratch database on
#                                 (default postgres://postgres@127.0.0.1:54315/postgres)
#   OPENWOP_FIXTURE_PG_BIN        directory holding psql and pg_dump
#                                 (default: the PostgreSQL 15 of Postgres.app, else PATH)
#   OPENWOP_FIXTURE_WORK_DIR      parent of the temporary work directory (default $TMPDIR)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAG="${1:-}"
shift || true
VARIANT=standard
while [ $# -gt 0 ]; do
  case "$1" in
    --variant) VARIANT="${2:-}"; shift 2 ;;
    *) echo "error: unknown argument $1" >&2; exit 2 ;;
  esac
done
case "$VARIANT" in standard|50t) ;; *) echo "error: --variant must be 50t (or omitted)" >&2; exit 2 ;; esac
if [ -z "$TAG" ] || ! git -C "$ROOT" rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  echo "usage: $0 <tag> [--variant 50t]   (the tag must exist: git fetch --tags)" >&2; exit 2
fi
VERSION="${TAG#v}"
NAME="$VERSION"; [ "$VARIANT" = standard ] || NAME="$VERSION-$VARIANT"
OUT="$ROOT/backend/typescript/test/fixtures/upgrade/$NAME"
if [ -e "$OUT" ]; then
  echo "error: $OUT exists. A fixture is built once and never rebuilt (ADR 1215 D5)." >&2; exit 1
fi
COMMIT="$(git -C "$ROOT" rev-list -n1 "$TAG")"

# shellcheck source=lib/gate-ports.sh
. "$ROOT/scripts/lib/gate-ports.sh"
PG_ADMIN="${OPENWOP_FIXTURE_PG_ADMIN_DSN:-postgres://postgres@127.0.0.1:54315/postgres}"
PG_BIN="${OPENWOP_FIXTURE_PG_BIN:-$HOME/Applications/Postgres.app/Contents/Versions/15/bin}"
if [ -x "$PG_BIN/psql" ]; then PSQL="$PG_BIN/psql"; PG_DUMP="$PG_BIN/pg_dump"; else PSQL=psql; PG_DUMP=pg_dump; fi
command -v sqlite3 >/dev/null || { echo "error: sqlite3 is required" >&2; exit 1; }
"$PSQL" "$PG_ADMIN" -Atc 'select 1' >/dev/null || { echo "error: cannot reach $PG_ADMIN" >&2; exit 1; }

WORK="$(mktemp -d "${OPENWOP_FIXTURE_WORK_DIR:-${TMPDIR:-/tmp}}/owp-upgrade-fixture-$NAME.XXXXXX")"
WT="$WORK/wt"
PGDB="owp_upgrade_fixture_$(printf '%s' "$NAME" | tr -c 'a-z0-9' '_')_$$"
PG_DSN="${PG_ADMIN%/*}/$PGDB"
BE_PID=""
cleanup() {
  if [ -n "$BE_PID" ]; then
    local pids; pids="$(gate_tree_pids "$BE_PID" 2>/dev/null || echo "$BE_PID")"
    # shellcheck disable=SC2086
    kill $pids 2>/dev/null || true; sleep 2
    # shellcheck disable=SC2086
    kill -9 $pids 2>/dev/null || true
  fi
  "$PSQL" "$PG_ADMIN" -qc "DROP DATABASE IF EXISTS \"$PGDB\" WITH (FORCE)" >/dev/null 2>&1 || true
  if [ -d "$WT" ]; then git -C "$ROOT" worktree remove --force "$WT" >/dev/null 2>&1 || true; fi
  git -C "$ROOT" worktree prune >/dev/null 2>&1 || true
  ( cd "$ROOT" && node scripts/prune-dangling-packs.mjs >/dev/null 2>&1 ) || true
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

echo "== upgrade fixture $NAME: $TAG ($COMMIT), work dir $WORK"
git -C "$ROOT" worktree add --detach "$WT" "$TAG" >/dev/null
BE="$WT/backend/typescript"

echo "== npm ci (npm 10.9.8) + build at $TAG"
( cd "$BE" && npx -y npm@10.9.8 ci --no-audit --no-fund >"$WORK/npm-ci.log" 2>&1 ) || { tail -30 "$WORK/npm-ci.log" >&2; echo "error: npm ci failed at $TAG" >&2; exit 1; }
( cd "$BE" && npm run build >"$WORK/build.log" 2>&1 ) || { tail -30 "$WORK/build.log" >&2; echo "error: the backend build failed at $TAG" >&2; exit 1; }
cp "$ROOT/scripts/upgrade-fixture/seed-fixture.mts" "$BE/src/scripts/__upgradeFixtureSeed.mts"

# Synthetic configuration only. The BYOK key is derived from a public string, so
# a later test can derive it again; it protects nothing.
BYOK_KEY="$(printf 'openwop-upgrade-fixture-byok' | shasum -a 256 | cut -d' ' -f1)"
mkdir -p "$WORK/packs" "$WORK/sqlite" "$WORK/out"
run_env() {
  env OPENWOP_MOUNT_LOCAL_PACKS=false OPENWOP_PACK_DIR="$WORK/packs" \
    OPENWOP_SESSION_SECRET=upgrade-fixture-session-secret-not-a-secret-0000 \
    OPENWOP_BYOK_ENCRYPTION_KEY="$BYOK_KEY" OPENWOP_BYOK_EPHEMERAL=false \
    OPENWOP_DEMO_MODE=false OPENWOP_LOG_LEVEL=warn "$@"
}

# Boot the release once (schema + app migrations + whatever its boot writes), then stop it.
boot_once() { # dsn, label
  local port; port="$(gate_pick_free_port 8300)"
  ( cd "$BE" && run_env OPENWOP_STORAGE_DSN="$1" PORT="$port" node lib/index.js >"$WORK/boot-$2.log" 2>&1 ) &
  BE_PID=$!
  for _ in $(seq 1 240); do
    if curl -fsS -o /dev/null "http://127.0.0.1:$port/health" 2>/dev/null; then break; fi
    kill -0 "$BE_PID" 2>/dev/null || { tail -30 "$WORK/boot-$2.log" >&2; echo "error: $TAG did not boot on $2" >&2; exit 1; }
    sleep 1
  done
  curl -fsS -o /dev/null "http://127.0.0.1:$port/health" || { tail -30 "$WORK/boot-$2.log" >&2; echo "error: $TAG never answered /health on $2" >&2; exit 1; }
  sleep 5
  # The backend's SIGTERM handler stops its daemons and drains the pool but
  # does not exit (scripts/e2e-routes.sh), so TERM, wait, then KILL the tree.
  local pids; pids="$(gate_tree_pids "$BE_PID")"
  # shellcheck disable=SC2086
  kill $pids 2>/dev/null || true
  sleep 5
  # shellcheck disable=SC2086
  kill -9 $pids 2>/dev/null || true
  wait "$BE_PID" 2>/dev/null || true
  BE_PID=""
  echo "  booted and stopped on $2 (port $port)"
}
seed() { # dsn, label
  ( cd "$BE" && run_env node node_modules/tsx/dist/cli.mjs src/scripts/__upgradeFixtureSeed.mts \
      --dsn "$1" --variant "$VARIANT" --report "$WORK/seed-$2.json" >"$WORK/seed-$2.log" 2>&1 ) \
    || { tail -30 "$WORK/seed-$2.log" >&2; echo "error: seeding failed on $2" >&2; exit 1; }
  echo "  seeded on $2"
}

echo "== SQLite"
SQLITE_FILE="$WORK/sqlite/fixture.db"
boot_once "sqlite://$SQLITE_FILE" sqlite
seed "sqlite://$SQLITE_FILE" sqlite
sqlite3 "$SQLITE_FILE" "VACUUM INTO '$WORK/out/sqlite.db'"

echo "== Postgres ($PGDB)"
"$PSQL" "$PG_ADMIN" -qc "CREATE DATABASE \"$PGDB\"" >/dev/null
boot_once "$PG_DSN" postgres
seed "$PG_DSN" postgres
"$PG_DUMP" --no-owner --no-privileges --format=plain "$PG_DSN" >"$WORK/out/postgres.sql"

echo "== row counts and versions"
for t in $(sqlite3 "$WORK/out/sqlite.db" "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"); do
  printf '%s\t%s\n' "$t" "$(sqlite3 "$WORK/out/sqlite.db" "SELECT count(*) FROM \"$t\"")"
done >"$WORK/out/sqlite.counts"
sqlite3 -separator "$(printf '\t')" "$WORK/out/sqlite.db" "SELECT key, value FROM __app_meta ORDER BY key" >"$WORK/out/sqlite.meta" 2>/dev/null || : >"$WORK/out/sqlite.meta"
SQLITE_SCHEMA="$(sqlite3 "$WORK/out/sqlite.db" 'SELECT version FROM __schema_version WHERE id = 1')"
for t in $("$PSQL" "$PG_DSN" -Atc "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename"); do
  printf '%s\t%s\n' "$t" "$("$PSQL" "$PG_DSN" -Atc "SELECT count(*) FROM public.\"$t\"")"
done >"$WORK/out/postgres.counts"
"$PSQL" "$PG_DSN" -AtF "$(printf '\t')" -c "SELECT key, value FROM __app_meta ORDER BY key" >"$WORK/out/postgres.meta" 2>/dev/null || : >"$WORK/out/postgres.meta"
PG_SCHEMA="$("$PSQL" "$PG_DSN" -Atc 'SELECT version FROM __schema_version WHERE id = 1')"
PG_SERVER="$("$PSQL" "$PG_DSN" -Atc 'SHOW server_version')"
PG_DUMP_VERSION="$("$PG_DUMP" --version)"

gzip -9 -n "$WORK/out/sqlite.db" "$WORK/out/postgres.sql"
mkdir -p "$OUT"
cp "$WORK/out/sqlite.db.gz" "$WORK/out/postgres.sql.gz" "$OUT/"

NODE_VERSION="$(node --version)" NPM_VERSION="$(cd "$BE" && npx -y npm@10.9.8 --version)" \
FX_NAME="$NAME" FX_VERSION="$VERSION" FX_TAG="$TAG" FX_COMMIT="$COMMIT" FX_VARIANT="$VARIANT" FX_OUT="$OUT" FX_WORK="$WORK" \
FX_SQLITE_SCHEMA="$SQLITE_SCHEMA" FX_PG_SCHEMA="$PG_SCHEMA" FX_PG_SERVER="$PG_SERVER" FX_PG_DUMP="$PG_DUMP_VERSION" \
node --input-type=module -e '
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, statSync } from "node:fs";
const e = process.env;
const tsv = (f) => Object.fromEntries(readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { const [k, ...v] = l.split("\t"); return [k, v.join("\t")]; }));
const counts = (f) => Object.fromEntries(Object.entries(tsv(f)).map(([k, v]) => [k, Number(v)]));
const file = (n) => { const b = readFileSync(`${e.FX_OUT}/${n}`); return { bytes: statSync(`${e.FX_OUT}/${n}`).size, sha256: createHash("sha256").update(b).digest("hex") }; };
const seeded = { sqlite: JSON.parse(readFileSync(`${e.FX_WORK}/seed-sqlite.json`, "utf8")), postgres: JSON.parse(readFileSync(`${e.FX_WORK}/seed-postgres.json`, "utf8")) };
const manifest = {
  adr: "ADR 1215 D5",
  fixture: e.FX_NAME,
  version: e.FX_VERSION,
  variant: e.FX_VARIANT,
  tag: e.FX_TAG,
  commit: e.FX_COMMIT,
  built: true,
  builtOn: new Date().toISOString().slice(0, 10),
  builder: "scripts/build-upgrade-fixture.sh",
  toolchain: { node: e.NODE_VERSION, npm: e.NPM_VERSION },
  schemaVersion: { sqlite: Number(e.FX_SQLITE_SCHEMA), postgres: Number(e.FX_PG_SCHEMA) },
  appMeta: { sqlite: tsv(`${e.FX_WORK}/out/sqlite.meta`), postgres: tsv(`${e.FX_WORK}/out/postgres.meta`) },
  postgres: { major: Number(e.FX_PG_SERVER.split(".")[0]), server: e.FX_PG_SERVER, pgDump: e.FX_PG_DUMP },
  config: {
    note: "Synthetic, public values. They protect nothing; a test derives them again to read the fixture.",
    byokEncryptionKey: "sha256 hex of the string openwop-upgrade-fixture-byok (OPENWOP_BYOK_ENCRYPTION_KEY)",
    byokEphemeral: false,
    oidcIssuer: seeded.sqlite.oidcIssuer,
  },
  seeded,
  rowCounts: { sqlite: counts(`${e.FX_WORK}/out/sqlite.counts`), postgres: counts(`${e.FX_WORK}/out/postgres.counts`) },
  files: { "sqlite.db.gz": file("sqlite.db.gz"), "postgres.sql.gz": file("postgres.sql.gz") },
};
writeFileSync(`${e.FX_OUT}/manifest.json`, JSON.stringify(manifest, null, 2) + "\n");
'
echo "== wrote $OUT"
ls -l "$OUT"
# The Postgres dump is not committed (git ignores it): it lives on the
# upgrade-fixtures release, fetched by the hash in manifest.json (ADR 1215 P6a).
echo "next: node scripts/upgrade-fixture/pg-dumps.mjs push $NAME   (then commit manifest.json and sqlite.db.gz)"
