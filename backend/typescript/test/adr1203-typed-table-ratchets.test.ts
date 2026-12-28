/**
 * ADR 1203 — the two source ratchets of P13 (plan DOC-8).
 *
 * D1 — the handle is the only caller: outside the adapters and tests, only
 * `host/typedTables.ts` may call a `table*` storage method. A feature that
 * called `storage.tableQuery(...)` directly would skip the handle's id and
 * tenant checks, its `onDeleted` cascade and the retention dry run.
 *
 * D5 — registry coverage: every module that walks the `DurableCollection`
 * registry (an accessor of `HOSTEXT_COLLECTIONS` in `hostExtPersistence.ts`)
 * must also walk the typed-table registry (`registeredTypedTables`), or be
 * named below with the reason it does not need to yet. A new lifecycle path
 * then cannot forget typed tables, which would mint orphans once a domain
 * moves.
 *
 * Red when: a `table*` call appears outside the handle; a new module walks the
 * collection registry without a typed-table answer; an allowlisted module no
 * longer walks the registry (a stale entry: remove it).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(process.cwd(), 'src');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

const files = walk(SRC).map((f) => ({ rel: relative(SRC, f).split(sep).join('/'), text: readFileSync(f, 'utf8') }));

const TABLE_CALL = /\.\s*(tableGet|tableInsert|tablePut|tableDelete|tableQuery|tableCount|tablePurgeBefore)\s*\(/g;

/** The accessors that walk `HOSTEXT_COLLECTIONS`. */
const COLLECTION_REGISTRY_ACCESSORS = [
  'registeredHostExtPrefixes', 'hostExtTenantOfRaw', 'registeredTenantNamespaces',
  'hostExtNamespacesWithSeveralHandles', 'registeredHostExtNamespaces',
  'hostExtNamespaceIndexed', 'hostExtCollectionForPrefix', 'countOrgHostExtRows',
  'purgeTenantHostExt',
];

/**
 * Modules that walk the collection registry and do not walk the typed-table
 * registry, each with its ADR 1203 D5 answer. SHRINK-ONLY: the first DOC-9 PR
 * wires the "with the first table" rows and removes them from this list.
 */
const NO_TYPED_TABLE_WALK: Readonly<Record<string, string>> = {
  'host/accessControlService.ts': 'Org-delete guard: counts `orgColumn` rows on every typed table. Wired with the first DOC-9 table; P13 has none in production.',
  'host/retentionSweepDaemon.ts': 'Tenant teardown: typed rows are deleted by `deleteAllTenantData` (tenant_id introspection). The ADR 1191 `table:` step comes with the first DOC-9 table.',
  'host/tenantWipe.ts': 'Tenant teardown: as `host/retentionSweepDaemon.ts`.',
  'host/storageGrowthGauge.ts': 'Namespace growth (ADR 1221 P6): measures rows and bytes per host_ext_kv namespace. A typed table is its own table, so its size is measured per table, which comes with the first DOC-9 table; none is in production.',
  'host/kvAgeOut.ts': 'Not applicable: key-value age-out is replaced by `TypedTable.purgeBefore` (D5).',
  'host/retentionClassSweep.ts': 'Class sweep (ADR 1221 P3): deletes expired `host_ext_kv` rows by namespace. A typed table ages out through `TypedTable.purgeBefore` (D5), and a class for one comes with the first DOC-9 table; none is in production.',
  'host/orphanCleanup.ts': 'Orphan cleanup (ADR 1222 D5): reads and deletes `host_ext_kv` rows of references the data catalog declares. The catalog has no typed table yet (see `host/dataCatalog.ts`), so none can be cleaned here; that comes with the first DOC-9 table. Orphan cleanup (ADR 1222 P7b): deletes or unlinks the `host_ext_kv` rows the orphan scan found, reading `hostExtNamespaceIndexed` to delete through the marker. A typed table\'s reference to another typed table (`onDelete` not `keep`) is a database foreign key and cannot dangle (`storage/typedTable.ts`). Its references into `host_ext_kv` stay catalog-only, so cleaning them means reading typed rows here; that comes with the first DOC-9 table, and none is in production. Added 2026-12-25 when #7644 landed without this answer.',
  'host/storeShape.ts': 'Store measurement: `surfaceRowStats` gains typed tables with the first DOC-9 table.',
  'host/dataCatalog.ts': 'Data catalog: `table:<name>` entries (`store: "table"`) come with the first DOC-9 table.',
  'proofline/collect.ts': 'Host manifest (ADR 1237): reports the collection registry; a typed-table section and its kit rule come with the first DOC-9 table (none is registered in production). This row comes off when that table lands.',
  'host/hostExtIndexes.ts': 'Not applicable: builds and drops the declared `hek_i_*` indexes of `host_ext_kv` (ADR 1220 D3); a typed table gets its indexes from its numbered migration (D2).',
  'host/backfill/kvNamespaceBackfill.ts': 'Not applicable: stamps `ns`/`tenant_id` on `host_ext_kv`; a typed table has tenant_id NOT NULL from its first row.',
  'host/tenantIndexAgreement.ts': 'Not applicable: compares `host_ext_kv` rows by their `tenant_id` stamp with the `hostextidx:` markers of indexed collections (ADR 1220 D5 / P10); a typed table keeps no markers, since it has tenant_id NOT NULL and reads by that column. Added 2026-12-26 when #7765 landed without this answer.',
};

function importsFromHostExtPersistence(text: string): string[] {
  const names: string[] = [];
  for (const m of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"][^'"]*hostExtPersistence\.js['"]/g)) {
    for (const part of m[1]!.split(',')) {
      const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!.trim();
      if (name) names.push(name);
    }
  }
  for (const m of text.matchAll(/\{([^}]*)\}\s*=\s*await\s+import\(\s*['"][^'"]*hostExtPersistence\.js['"]\s*\)/g)) {
    for (const part of m[1]!.split(',')) names.push(part.trim().split(':')[0]!.trim());
  }
  return names;
}

describe('ADR 1203 D1 — only the TypedTable handle calls the tables port', () => {
  it('finds the handle\'s own calls (a floor, so a broken pattern cannot pass)', () => {
    const handle = files.find((f) => f.rel === 'host/typedTables.ts')!;
    expect([...handle.text.matchAll(TABLE_CALL)].length).toBeGreaterThanOrEqual(7);
  });

  it('no other module under src/ calls a table* storage method', () => {
    const offenders = files
      .filter((f) => f.rel !== 'host/typedTables.ts')
      .flatMap((f) => [...f.text.matchAll(TABLE_CALL)].map((m) => `${f.rel}: ${m[1]}`));
    expect(offenders).toEqual([]);
  });
});

describe('ADR 1203 D5 — every collection-registry walker answers for typed tables', () => {
  const walkers = files
    .filter((f) => f.rel !== 'host/hostExtPersistence.ts')
    .map((f) => ({ rel: f.rel, uses: importsFromHostExtPersistence(f.text).filter((n) => COLLECTION_REGISTRY_ACCESSORS.includes(n)), typed: /\bregisteredTypedTables\b/.test(f.text) }))
    .filter((w) => w.uses.length > 0);

  it('finds the walkers (a floor)', () => {
    expect(walkers.length).toBeGreaterThanOrEqual(5);
  });

  it('each walker also walks registeredTypedTables, or is allowlisted with a reason', () => {
    const missing = walkers.filter((w) => !w.typed && !NO_TYPED_TABLE_WALK[w.rel]).map((w) => `${w.rel} (${w.uses.join(', ')})`);
    expect(missing).toEqual([]);
  });

  it('the allowlist has no stale entry and no empty reason', () => {
    const live = new Set(walkers.filter((w) => !w.typed).map((w) => w.rel));
    expect(Object.keys(NO_TYPED_TABLE_WALK).filter((rel) => !live.has(rel))).toEqual([]);
    expect(Object.entries(NO_TYPED_TABLE_WALK).filter(([, why]) => why.trim().length < 20).map(([rel]) => rel)).toEqual([]);
  });
});
