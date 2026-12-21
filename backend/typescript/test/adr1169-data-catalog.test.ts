/**
 * ADR 1169 — the data catalog: every store the app keeps, joined with what its
 * owner declared about it. This is the half that SHIPS in the white-label bundle.
 *
 * WHY THIS EXISTS. The app always knew WHICH `DurableCollection` namespaces
 * exist (they self-register), but not what each holds — owner, tenant keying,
 * personal data, retention, references. This file pins what must hold in ANY
 * tree that runs this app, upstream's or an operator's:
 *
 *  - the catalog builds and is sorted;
 *  - every namespace in the committed `docs/data-catalog.json` that the app
 *    still registers has an EQUAL entry, so an upstream declaration that changed
 *    shape is caught in an adopter's tree too;
 *  - a namespace the committed catalog does not have (an operator's own
 *    collection) PASSES and is printed as undeclared (ADR 1182 "White-label",
 *    ADR 1217 D3–D4);
 *  - declarations are validated, and two different declarations for one
 *    namespace refuse to load.
 *
 * The strict ratchet (committed catalog equals built, undeclared ceiling 0,
 * schemaless ceiling, declared-but-never-registered) is upstream-only and lives
 * in `test/steward/adr1182-data-catalog-ratchet.test.ts`, which the bundle
 * strips. Before ADR 1217 P1 it lived here, and one operator collection reddened
 * the operator's own `npm test`.
 *
 * Red when: the catalog is unsorted (1); an upstream namespace's entry differs
 * from the committed one (1b); an operator's undeclared collection is not
 * reported, or is rejected (1c); a contradictory or malformed declaration is
 * accepted (3, 4); `defineCollection` builds an index the declaration does not
 * claim, or claims one it does not build (5).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import {
  buildDataCatalog,
  declareCollection,
  defineCollection,
  collectionDeclaration,
  PURGE_HOOK_EXTERNAL_STORES,
  type CollectionDeclaration,
  type DataCatalog,
  type DataCatalogEntry,
} from '../src/host/dataCatalog.js';
import { DurableCollection, registeredTenantPurgeHookIds } from '../src/host/hostExtPersistence.js';

const CATALOG_PATH = join(import.meta.dirname, '..', '..', '..', 'docs', 'data-catalog.json');

/** An operator's own collection, declared nowhere — what an adopter feature
 *  under `src/adopter/features/` adds. Not in the committed catalog. */
const OPERATOR_NS = 'adopter-fixture:widget';

const sample = (over: Partial<CollectionDeclaration> = {}): CollectionDeclaration => ({
  owner: 'test', description: 'a test store', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: 30 }, ...over,
});

/**
 * The shipped check (ADR 1217 D4). Upstream namespaces the app still registers
 * must equal the committed entry; namespaces the committed catalog lacks are the
 * operator's and are returned, not failed. An upstream namespace the app no
 * longer registers is skipped here (an operator may drop an upstream feature);
 * the steward ratchet catches it upstream.
 */
function compareWithUpstream(built: DataCatalog, committed: DataCatalog): {
  shared: string[];
  changed: Array<{ namespace: string; built: DataCatalogEntry; committed: DataCatalogEntry }>;
  operatorOwn: DataCatalogEntry[];
} {
  const upstream = new Map(committed.entries.map((e) => [e.namespace, e]));
  const shared: string[] = [];
  const changed: Array<{ namespace: string; built: DataCatalogEntry; committed: DataCatalogEntry }> = [];
  const operatorOwn: DataCatalogEntry[] = [];
  for (const entry of built.entries) {
    if (entry.registered === false) continue;
    const want = upstream.get(entry.namespace);
    if (!want) { operatorOwn.push(entry); continue; }
    shared.push(entry.namespace);
    // Through JSON, as the committed file was written: an `undefined` field is absent there.
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(entry)), want)) changed.push({ namespace: entry.namespace, built: entry, committed: want });
  }
  return { shared, changed, operatorOwn };
}

let catalog: DataCatalog;
let committed: DataCatalog;

describe('ADR 1169 — the data catalog of a booted app (shipped, ADR 1217 D4)', () => {
  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    // The adopter case, in this tree: one operator collection nobody declared.
    new DurableCollection<{ id: string }>(OPERATOR_NS, (r) => r.id);
    catalog = buildDataCatalog();
    committed = JSON.parse(readFileSync(CATALOG_PATH, 'utf8')) as DataCatalog;
  }, 300_000);

  it('1. the catalog builds, and is sorted so the committed file diffs cleanly', () => {
    expect(catalog.version).toBe(1);
    expect(catalog.summary.namespaces).toBe(catalog.entries.length);
    const names = catalog.entries.map((e) => e.namespace);
    expect(names).toEqual([...names].sort());
  });

  it('2c. every registered tenant purge hook declares what it deletes, and each cover is declared (grade ENV-N4)', () => {
    const hooks = new Map((catalog.purgeHooks ?? []).map((h) => [h.id, h]));
    const declared = new Set(catalog.entries.filter((e) => e.declaration).map((e) => e.namespace));
    const ids = registeredTenantPurgeHookIds();
    expect(ids).toContain('priority-matrix');
    // A hook whose id is itself a declared namespace (hostEventLog, evalCounter) is declared by it.
    expect(ids.filter((id) => !hooks.has(id) && !declared.has(id)), 'purge hooks with no declarePurgeHook').toEqual([]);
    for (const h of hooks.values()) {
      expect(h.covers.filter((c) => !PURGE_HOOK_EXTERNAL_STORES.has(c) && !declared.has(c)), `${h.id} covers an undeclared store`).toEqual([]);
    }
  });

  it('1b. every upstream namespace the app still registers has an entry equal to the committed one', () => {
    const { shared, changed } = compareWithUpstream(catalog, committed);
    // Not vacuous: the core host stores are always registered.
    expect(shared.length).toBeGreaterThan(0);
    expect(shared).toContain('workflow:ownership');
    expect(changed.map((c) => c.namespace), 'upstream namespaces whose catalog entry changed').toEqual([]);
  });

  it('1c. an operator collection the upstream catalog lacks passes, and is reported as undeclared', () => {
    const { operatorOwn } = compareWithUpstream(catalog, committed);
    if (operatorOwn.length > 0) {
      process.stdout.write(`your collections, not in the upstream catalog (${operatorOwn.length}): ${operatorOwn.map((e) => `${e.namespace}${e.declared ? '' : ' (undeclared)'}`).join(', ')}\n`);
    }
    expect(operatorOwn.find((e) => e.namespace === OPERATOR_NS)).toEqual({ namespace: OPERATOR_NS, declared: false, owner: 'adopter-fixture', indexed: false });
    expect(catalog.summary.undeclared).toBeGreaterThanOrEqual(1);
  });

  it('1d. the shipped check still catches an upstream entry that changed shape', () => {
    const entry = committed.entries.find((e) => e.namespace === 'workflow:ownership');
    expect(entry).toBeDefined();
    const drifted: DataCatalog = { ...catalog, entries: catalog.entries.map((e) => (e.namespace === 'workflow:ownership' ? { ...e, indexed: !e.indexed } : e)) };
    expect(compareWithUpstream(drifted, committed).changed.map((c) => c.namespace)).toEqual(['workflow:ownership']);
  });
});

describe('ADR 1169 — declarations are validated', () => {
  it('3. an identical re-declaration is fine; a different one refuses to load', () => {
    declareCollection('t1169:same', sample());
    expect(() => declareCollection('t1169:same', sample())).not.toThrow();
    expect(() => declareCollection('t1169:same', sample({ owner: 'someone-else' }))).toThrow(/declared twice with different facts/);
    expect(collectionDeclaration('t1169:same')?.owner).toBe('test');
  });

  it('3b. a declaration with no live collection is flagged `registered: false`; a registered one carries no flag (grade-code CAT-1)', () => {
    declareCollection('t1169:typo', sample());
    const entries = buildDataCatalog().entries;
    expect(entries.find((e) => e.namespace === 't1169:typo')).toMatchObject({ declared: true, registered: false });
    expect(entries.find((e) => e.namespace === 'workflow:ownership')).not.toHaveProperty('registered');
  });

  it('4. malformed declarations are refused', () => {
    expect(() => declareCollection('t1169:pii', sample({ pii: ['email'], erasure: 'not-subject-keyed' }))).toThrow(/declares PII fields but says no row names a person/);
    expect(() => declareCollection('t1169:days', sample({ retention: { kind: 'event', days: 0 } }))).toThrow(/positive integer/);
    expect(() => declareCollection('t1169:perm', sample({ retention: { kind: 'permanent', reason: ' ' } }))).toThrow(/needs a reason/);
    expect(() => declareCollection('t1169:owner', sample({ owner: '' }))).toThrow(/owner is required/);
    expect(() => declareCollection('Not A Namespace!', sample())).toThrow(/is not a namespace/);
    // ADR 1182 P4b — an eraser is named only where an eraser is the erasure path.
    expect(() => declareCollection('t1169:eraser-mode', sample({ erasure: 'tenant-only', eraser: 'eraseX' }))).toThrow(/names eraser eraseX but erasure is 'tenant-only'/);
    expect(() => declareCollection('t1169:eraser-id', sample({ erasure: 'eraser', eraser: 'erase x' }))).toThrow(/is not an eraser id/);
  });

  it('5. defineCollection builds what it declares, and refuses a mismatch', () => {
    const c = defineCollection<{ id: string; tenantId: string }>({ name: 't1169:built', idOf: (r) => r.id, tenantOf: (r) => r.tenantId, ...sample({ tenantKey: 'indexed' }) });
    expect(c).toBeDefined();
    expect(buildDataCatalog().entries.find((e) => e.namespace === 't1169:built')).toMatchObject({ declared: true, indexed: true });
    expect(() => defineCollection<{ id: string }>({ name: 't1169:noidx', idOf: (r) => r.id, ...sample({ tenantKey: 'indexed' }) })).toThrow(/needs tenantOf/);
    expect(() => defineCollection<{ id: string; tenantId: string }>({ name: 't1169:extra', idOf: (r) => r.id, tenantOf: (r) => r.tenantId, ...sample({ tenantKey: 'field' }) })).toThrow(/tenantKey must be 'indexed'/);
  });
});
