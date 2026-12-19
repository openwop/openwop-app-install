/**
 * ADR 1235 A4 (CAT-W4-2 / B1206-15) — the purge-hook store list names real stores.
 *
 * WHY THIS EXISTS. The teardown compare counts a purge hook's `sql:` or
 * `external:` cover as declared on the hook's word alone, so #6607 closed the
 * list (`PURGE_HOOK_EXTERNAL_STORES`): a typo throws at declaration. What was
 * left: a `sql:` name added to the list in review was not checked against a
 * table. This reads the two migration ladders' DDL (static; no database) and
 * requires each `sql:<table>` to be created by BOTH, and each `external:` entry
 * to carry an owner comment naming its ADR on its line.
 *
 * Sabotage witnesses: renaming `sql:analytics_event_outbox` to
 * `sql:analytics_event_outbx` in the list, or deleting the `// …, ADR 1168`
 * comment from `external:media-blobs`, reds this file.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PURGE_HOOK_EXTERNAL_STORES } from '../src/host/dataCatalog.js';

const SRC = join(__dirname, '..', 'src');
const read = (...p: string[]): string => readFileSync(join(SRC, ...p), 'utf8');

/** Table names a DDL source creates. */
function createdTables(ddl: string): Set<string> {
  return new Set([...ddl.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"?([a-z_][a-z0-9_]*)"?\s*\(/gi)].map((m) => (m[1] ?? '').toLowerCase()));
}

describe('ADR 1235 A4 — purge-hook store parity', () => {
  it('every sql:<table> on the closed list is a table both migration ladders create', () => {
    const sqlite = createdTables(read('storage', 'sqlite', 'schema.ts'));
    const postgres = createdTables(read('storage', 'postgres', 'schema.ts'));
    // The reader works: a table every install has is found on both ladders.
    expect(sqlite.has('host_ext_kv') && postgres.has('host_ext_kv')).toBe(true);
    const sql = [...PURGE_HOOK_EXTERNAL_STORES].filter((s) => s.startsWith('sql:')).map((s) => s.slice(4));
    expect(sql.length).toBeGreaterThan(0);
    const missing = sql.flatMap((t) => [...(sqlite.has(t) ? [] : [`${t} (sqlite)`]), ...(postgres.has(t) ? [] : [`${t} (postgres)`])]);
    expect(missing).toEqual([]);
  });

  it('every external:<store> on the closed list carries an owner comment naming its ADR', () => {
    const source = read('host', 'dataCatalog.ts');
    const external = [...PURGE_HOOK_EXTERNAL_STORES].filter((s) => s.startsWith('external:'));
    expect(external.length).toBeGreaterThan(0);
    const adrDir = join(SRC, '..', '..', '..', 'docs', 'adr');
    const adrFiles = readdirSync(adrDir);
    const uncommented = external.filter((s) => {
      const line = source.split('\n').find((l) => l.includes(`'${s}'`));
      const adr = line?.match(/\/\/\s*[a-z-]+, ADR (\d{4})\b/)?.[1];
      // The named ADR must exist, so a typo in the number is caught too.
      return !adr || !adrFiles.some((f) => f.startsWith(`${adr}-`));
    });
    expect(uncommented).toEqual([]);
    // Nothing on the list is outside the two prefixes.
    expect([...PURGE_HOOK_EXTERNAL_STORES].filter((s) => !/^(sql|external):/.test(s))).toEqual([]);
  });
});
