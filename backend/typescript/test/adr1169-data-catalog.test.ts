/**
 * ADR 1169 — the data catalog: every store the app keeps, joined with what its
 * owner declared about it.
 *
 * WHY THIS EXISTS. The app always knew WHICH `DurableCollection` namespaces
 * exist (they self-register), but not what each holds — owner, tenant keying,
 * personal data, retention, references. Those facts were spread across
 * side-effect registrations. This file pins the catalog that joins them:
 *
 *  - the committed `docs/data-catalog.json` equals what a booted app builds, so
 *    a new store, a removed one, or a changed declaration cannot land without
 *    the catalog changing in the same PR (regenerate with
 *    `OPENWOP_UPDATE_DATA_CATALOG=1`);
 *  - the number of UNDECLARED namespaces only goes down (the ceiling below);
 *  - declarations are validated, and two different declarations for one
 *    namespace refuse to load.
 *
 * Red when: a store is added or removed without regenerating the catalog (1);
 * the undeclared count rises (2), or the count without a row schema rises (2b); a contradictory or malformed declaration is
 * accepted (3, 4); `defineCollection` builds an index the declaration does not
 * claim, or claims one it does not build (5).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import {
  buildDataCatalog,
  declareCollection,
  defineCollection,
  collectionDeclaration,
  type CollectionDeclaration,
  type DataCatalog,
} from '../src/host/dataCatalog.js';

const CATALOG_PATH = join(import.meta.dirname, '..', '..', '..', 'docs', 'data-catalog.json');

/** MEASURED 2026-11-27: the namespaces a booted app registers that nobody has
 *  declared yet. Lower it when you declare one; NEVER raise it. A new store is
 *  added with `defineCollection`, which declares it. */
const UNDECLARED_CEILING = 0;

/** ADR 1182 P5 (plan DOC-7) — MEASURED 2026-11-30: the namespaces a booted app
 *  registers whose declaration has no `schema`. Lower it when you declare one;
 *  NEVER raise it. A new store should declare its row schema. */
const SCHEMALESS_CEILING = 607;

const sample = (over: Partial<CollectionDeclaration> = {}): CollectionDeclaration => ({
  owner: 'test', description: 'a test store', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: 30 }, ...over,
});

let catalog: DataCatalog;

describe('ADR 1169 — the data catalog of a booted app', () => {
  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    catalog = buildDataCatalog();
    if (process.env.OPENWOP_UPDATE_DATA_CATALOG === '1') writeFileSync(CATALOG_PATH, `${JSON.stringify(catalog, null, 2)}\n`);
  }, 300_000);

  it('1. the committed catalog is what the app builds (regenerate with OPENWOP_UPDATE_DATA_CATALOG=1)', () => {
    const committed = JSON.parse(readFileSync(CATALOG_PATH, 'utf8')) as DataCatalog;
    // Compare namespaces first: it gives the readable diff when a store is added.
    const want = new Set(committed.entries.map((e) => e.namespace));
    const have = new Set(catalog.entries.map((e) => e.namespace));
    expect([...have].filter((n) => !want.has(n)), 'stores the app has that the committed catalog does not').toEqual([]);
    expect([...want].filter((n) => !have.has(n)), 'stores in the committed catalog that the app no longer has').toEqual([]);
    expect(catalog).toEqual(committed);
  });

  it('2. it is a real population, and the undeclared count only goes down', () => {
    expect(catalog.summary.namespaces).toBeGreaterThanOrEqual(400);
    expect(catalog.summary.undeclared).toBeLessThanOrEqual(UNDECLARED_CEILING);
    // The first declared stores are present and joined to their facts.
    for (const ns of ['workflow:ownership', 'feature-toggle', 'media:bytes']) {
      expect(catalog.entries.find((e) => e.namespace === ns), ns).toMatchObject({ declared: true });
    }
    expect(catalog.entries.find((e) => e.namespace === 'workflow:ownership')).toMatchObject({ indexed: true, declaration: { tenantKey: 'indexed' } });
    // grade-code CAT-1 — every declaration names a store that exists: a mistyped
    // `declareCollection` namespace shows up here instead of passing silently.
    expect(catalog.entries.filter((e) => e.registered === false).map((e) => e.namespace), 'declared but never registered').toEqual([]);
    // Sorted, so the committed file diffs cleanly.
    const names = catalog.entries.map((e) => e.namespace);
    expect(names).toEqual([...names].sort());
  });

  it('2b. the number of namespaces with no declared row schema only goes down (ADR 1182 P5)', () => {
    const schemaless = catalog.entries.filter((e) => !e.declaration?.schema).length;
    expect(schemaless).toBeLessThanOrEqual(SCHEMALESS_CEILING);
    // The reference consumers keep theirs.
    for (const ns of ['workflow:ownership', 'workflow:revision']) {
      expect(catalog.entries.find((e) => e.namespace === ns)?.declaration?.schema, ns).toMatchObject({ type: 'object' });
    }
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
  });

  it('5. defineCollection builds what it declares, and refuses a mismatch', () => {
    const c = defineCollection<{ id: string; tenantId: string }>({ name: 't1169:built', idOf: (r) => r.id, tenantOf: (r) => r.tenantId, ...sample({ tenantKey: 'indexed' }) });
    expect(c).toBeDefined();
    expect(buildDataCatalog().entries.find((e) => e.namespace === 't1169:built')).toMatchObject({ declared: true, indexed: true });
    expect(() => defineCollection<{ id: string }>({ name: 't1169:noidx', idOf: (r) => r.id, ...sample({ tenantKey: 'indexed' }) })).toThrow(/needs tenantOf/);
    expect(() => defineCollection<{ id: string; tenantId: string }>({ name: 't1169:extra', idOf: (r) => r.id, tenantOf: (r) => r.tenantId, ...sample({ tenantKey: 'field' }) })).toThrow(/tenantKey must be 'indexed'/);
  });
});
