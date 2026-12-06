/**
 * ADR 1180 P5 (D4 step 2, DOC-7/8) — compare-and-swap checks the row version
 * as well as the text, on SQLite: a file database and the `memory://` DSN every
 * hermetic test uses. Live Postgres is `adr1180-kv-version-cas-postgres-live.test.ts`;
 * both run `_adr1180KvVersionCasSpec.ts`.
 *
 * Red when: a text ABA (A→B→A) between a collection read and its CAS lets the
 * stale CAS win; a version-guarded swap stops bumping the version or bumps it by
 * other than one; an object not read through the collection stops falling back
 * to the text compare; a caller's own put() makes its next CAS of the same object
 * fail; concurrent CAS of one read lets more than one win; or a backend without
 * wrapper that drops the version callback stops working text-only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { defineKvVersionCasSpec } from './_adr1180KvVersionCasSpec.js';

describe('ADR 1180 P5 — sqlite file', () => {
  let dir = '';
  let storage: Storage;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'adr1180-p5-'));
    storage = await openStorage(`sqlite://${join(dir, 'kv.db')}`);
  });
  afterAll(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  defineKvVersionCasSpec({ storage: () => storage, ns: 'adr1180vcf' });
});

describe('ADR 1180 P5 — memory://', () => {
  let storage: Storage;
  beforeAll(async () => { storage = await openStorage('memory://'); });
  afterAll(async () => { await storage.close(); });
  defineKvVersionCasSpec({ storage: () => storage, ns: 'adr1180vcm' });
});

describe('ADR 1180 P5 — a storage wrapper that does not forward onVersion', () => {
  it('keeps the text-only compare (the ABA is not seen, nothing breaks)', async () => {
    const storage = await openStorage('memory://');
    // The shape of the many test doubles and wrappers that intercept kvGet/kvList
    // and call the original with the key alone.
    const bare: Storage = Object.create(storage, {
      kvGet: { value: (k: string) => storage.kvGet(k) },
      kvList: { value: (p: string) => storage.kvList(p) },
    });
    initHostExtPersistence(bare);
    const c = new DurableCollection<{ id: string; n: number }>('adr1180vcb', (r) => r.id);
    await c.put({ id: 'a', n: 1 });
    const stale = (await c.get('a'))!;
    const [listed] = await c.list();
    await c.put({ id: 'a', n: 2 });
    await c.put({ id: 'a', n: 1 });
    expect(await c.compareAndSwap(stale, { id: 'a', n: 3 })).toBe(true);
    expect(await c.compareAndSwap(listed!, { id: 'a', n: 4 })).toBe(false); // text moved on
    expect(await c.get('a')).toEqual({ id: 'a', n: 3 });
    await storage.close();
  });
});
