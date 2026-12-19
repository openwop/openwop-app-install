#!/usr/bin/env bash
# The LOCAL backup hook (ADR 1169 F6), for tests and a self-hosted Postgres:
#   OPENWOP_MIGRATION_BACKUP_CMD='bash scripts/lib/migration-backup-local.sh'
# pg_dump -Fc of OPENWOP_REHEARSAL_SOURCE_URL into OPENWOP_REHEARSAL_BACKUP_DIR
# (default $TMPDIR), VERIFIED by reading its table of contents back with
# pg_restore --list. Prints the dump's path (the backup id) as its last line.
set -euo pipefail
src="${OPENWOP_REHEARSAL_SOURCE_URL:?set OPENWOP_REHEARSAL_SOURCE_URL to the database to back up}"
dir="${OPENWOP_REHEARSAL_BACKUP_DIR:-${TMPDIR:-/tmp}}"
mkdir -p "$dir"
out="$dir/owp-backup-${MIGRATION_SHA:-nosha}-$(date -u +%Y%m%dT%H%M%SZ)-$$.dump"
# ADR 1185 RLS-6 — the same as scripts/restore-drill.sh: a table under FORCE row
# security makes a plain pg_dump refuse, and --enable-row-security alone dumps
# an enforced table EMPTY (no tenant in the session). The host marker makes the
# dump whole; it is a plain session setting and changes nothing on a database
# with no enforcing policy.
export PGOPTIONS="${PGOPTIONS:-} -c app.tenant_bypass=on"
pg_dump -Fc --no-owner --enable-row-security -f "$out" "$src"
pg_restore --list "$out" >/dev/null   # an unreadable dump is not a backup
[ -s "$out" ] || { echo "backup: $out is empty" >&2; exit 1; }
echo "$out"
