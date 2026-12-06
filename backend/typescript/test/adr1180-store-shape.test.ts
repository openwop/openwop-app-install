/**
 * ADR 1180 P1 (DOC-1) — measuring the feature store, `host_ext_kv`, per namespace.
 *
 * Red when: a key is attributed to a shorter registered prefix than the longest
 * it starts with (colon-named collections like `workflow:ownership` collapse into
 * their parent); a key equal to a prefix minus its colon is attributed to that
 * prefix; bytes count UTF-16 units instead of UTF-8 bytes; an unregistered
 * `hostext:` key or a non-`hostext:` key keeps an id in its group; the collection
 * registry does not list a constructed collection; `measureStoreShape` totals or
 * truncation drift from the groups.
 *
 * The Postgres SQL is held to the same fixture in
 * `adr1180-store-shape-postgres-live.test.ts`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { kvGroupOf, kvPrefixRegistry } from '../src/storage/kvNamespaceStats.js';
import { DurableCollection, registeredHostExtPrefixes } from '../src/host/hostExtPersistence.js';
import { measureStoreShape } from '../src/host/storeShape.js';
import { ADR1180_EXPECTED, ADR1180_PREFIXES, expectAdr1180Shape, seedAdr1180 } from './helpers/adr1180StoreShapeFixture.js';

const opened: Array<{ storage: Storage; dir?: string }> = [];
afterEach(async () => {
  for (const o of opened.splice(0)) {
    await o.storage.close().catch(() => {});
    if (o.dir) rmSync(o.dir, { recursive: true, force: true });
  }
});

const backends: Array<[string, () => Promise<Storage>]> = [
  ['memory', async () => { const storage = await openStorage('memory://'); opened.push({ storage }); return storage; }],
  ['sqlite file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adr1180-'));
    const storage = await openStorage(`sqlite://${join(dir, 'kv.db')}`);
    opened.push({ storage, dir });
    return storage;
  }],
];

describe.each(backends)('kvNamespaceStats on %s', (_name, open) => {
  it('groups by the longest registered prefix, then hostext:<seg>:, then <seg>:, with UTF-8 byte sums', async () => {
    const storage = await open();
    await seedAdr1180(storage);
    const stats = await storage.kvNamespaceStats!(ADR1180_PREFIXES);
    expectAdr1180Shape(stats);
    expect(stats.tableBytes).toBeNull();
  });

  it('with no registered prefixes every hostext: key is unregistered by its first two segments', async () => {
    const storage = await open();
    await seedAdr1180(storage);
    const stats = await storage.kvNamespaceStats!([]);
    const adr = stats.groups.find((x) => x.keyPrefix === 'hostext:adr1180:');
    expect(adr).toMatchObject({ kind: 'unregistered', rows: 6, bytes: 2 + 4 + 6 + 1 + 10 + 1 });
    expect(stats.groups.some((x) => x.kind === 'registered')).toBe(false);
  });

  it('measureStoreShape totals every group and keeps only the top N by bytes', async () => {
    const storage = await open();
    await seedAdr1180(storage);
    const shape = await measureStoreShape(storage, { prefixes: ADR1180_PREFIXES, top: 2 });
    const all = Object.values(ADR1180_EXPECTED);
    expect(shape).toMatchObject({
      measured: true, tableBytes: null, groupCount: all.length, registeredCollections: 4,
      totalRows: all.reduce((n, g) => n + g.rows, 0), totalBytes: all.reduce((n, g) => n + g.bytes, 0),
    });
    expect(shape.top.map((g) => g.keyPrefix)).toEqual(['hostext:adr1180:ownership:deep:', 'hostext:adr1180:']);
  });
});

describe('the grouping rule and the registry', () => {
  it('kvGroupOf: longest match, id-less key, unregistered, other, no colon', () => {
    const reg = kvPrefixRegistry([...ADR1180_PREFIXES, 'not-hostext:', 'hostext::', 'hostext:no-colon']);
    expect(reg.prefixes.size).toBe(4);
    expect(kvGroupOf('hostext:adr1180:ownership:deep:x:y', reg)).toEqual({ keyPrefix: 'hostext:adr1180:ownership:deep:', kind: 'registered' });
    expect(kvGroupOf('hostext:adr1180:ownership:deep', reg)).toEqual({ keyPrefix: 'hostext:adr1180:ownership:', kind: 'registered' });
    expect(kvGroupOf('hostext:zz', reg)).toEqual({ keyPrefix: 'hostext:', kind: 'unregistered' });
    expect(kvGroupOf('runvars:r1:k', reg)).toEqual({ keyPrefix: 'runvars:', kind: 'other' });
    expect(kvGroupOf('bare-key', reg)).toEqual({ keyPrefix: '', kind: 'other' });
    expect(kvGroupOf('', reg)).toEqual({ keyPrefix: '', kind: 'other' });
  });

  it('a constructed collection, colon-named included, is in the registry', () => {
    new DurableCollection<{ id: string }>('adr1180:registry:probe', (x) => x.id);
    expect(registeredHostExtPrefixes()).toContain('hostext:adr1180:registry:probe:');
  });

  it('a backend without the method reports unmeasured, not zero-sized', async () => {
    const storage = await openStorage('memory://');
    opened.push({ storage });
    const bare: Storage = Object.create(storage, { kvNamespaceStats: { value: undefined } });
    expect(await measureStoreShape(bare, { prefixes: [] })).toMatchObject({ measured: false, top: [] });
  });
});
