#!/usr/bin/env bash
# The LOCAL rehearsal hook (ADR 1169 F6), against a Postgres on 127.0.0.1:5432:
#   OPENWOP_MIGRATION_REHEARSAL_CMD='bash scripts/lib/migration-rehearsal-local.sh'
# Given MIGRATION_BACKUP_ID (a pg_dump -Fc file, from migration-backup-local.sh):
#   1. create a scratch database owp_rehearsal_<sha8>_<ts> and name it in
#      MIGRATION_SCRATCH_FILE (the guard reports it, and keeps it on failure);
#   2. pg_restore the backup into it;
#   3. run the real applyMigrations against it (apply-pg-migrations.mjs);
#   4. run scripts/check-migration-integrity.mjs;
#   5. drop the scratch database on success (OPENWOP_REHEARSAL_KEEP=1 keeps it),
#      KEEP it on failure for the fixer.
# The time budget is enforced by the guard, which kills this process group.
set -euo pipefail
ROOT="${MIGRATION_ROOT:?run through scripts/migration-guard.mjs}"
backup="${MIGRATION_BACKUP_ID:?no backup id}"
host="${OPENWOP_REHEARSAL_PGHOST:-127.0.0.1}"; port="${OPENWOP_REHEARSAL_PGPORT:-5432}"
user="${OPENWOP_REHEARSAL_PGUSER:-${PGUSER:-$USER}}"
scratch="owp_rehearsal_$(printf '%s' "${MIGRATION_SHA:-nosha}" | cut -c1-8)_$(date -u +%Y%m%d%H%M%S)_$$"
[ -f "$backup" ] || { echo "rehearsal: backup file $backup not found" >&2; exit 1; }
createdb -h "$host" -p "$port" -U "$user" "$scratch"
[ -n "${MIGRATION_SCRATCH_FILE:-}" ] && printf 'postgres://%s@%s:%s/%s\n' "$user" "$host" "$port" "$scratch" > "$MIGRATION_SCRATCH_FILE"
url="postgres://$user@$host:$port/$scratch"
echo "  scratch   $url"
pg_restore --no-owner -d "$url" "$backup"
( cd "$ROOT/backend/typescript" && node --import tsx "$ROOT/scripts/lib/apply-pg-migrations.mjs" "$url" )
node "$ROOT/scripts/check-migration-integrity.mjs"
if [ "${OPENWOP_REHEARSAL_KEEP:-0}" != 1 ]; then
  dropdb -h "$host" -p "$port" -U "$user" "$scratch"
  [ -n "${MIGRATION_SCRATCH_FILE:-}" ] && : > "$MIGRATION_SCRATCH_FILE"
  echo "  scratch   dropped (rehearsal passed)"
fi
