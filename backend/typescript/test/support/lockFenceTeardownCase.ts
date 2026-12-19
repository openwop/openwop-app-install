/**
 * ADR 1223 D5 + N1 — tenant teardown reaches the stamped lock rows, and a write
 * into an erased tenant fails closed. ONE case, registered by:
 *
 *   - `test/adr1223-lock-fence-teardown.test.ts` on `memory://` (SQLite), in the gate;
 *   - `test/adr1223-lock-fence-two-process-postgres-live.test.ts` on a REAL
 *     Postgres, in the opt-in lane (ADR 1200), where a skip fails the file.
 *
 * Tenants A and B each take a stamped `crm-merge:<t>` lock. While A's lease is
 * still open, A's tenant teardown runs as every teardown lane runs it: the SQL
 * half `deleteAllTenantData(A)`, then the host-extension half
 * `purgeTenantHostExt(A)`. It must remove A's lock row and generation row and
 * leave both of B's.
 *
 * CORRECTED 2026-12-10: the first version of this case ran `deleteAllTenantData`
 * alone and went RED. `host_ext_kv` is exempt from the SQL half
 * (`TENANT_BULK_EXEMPT_TABLES`), so the D5 stamp alone never reached the rows.
 * The rows now go through the `tenant-op-lock` purge hook
 * (`src/host/tenantOpLockPurge.ts`), which `purgeTenantHostExt` runs first. A fenced write under A's open lease is then refused
 * (`TenantOpLockLostError`: the fence row is gone, fail closed). Then a new
 * holder takes A's lock and restarts at generation 1, the stale lease's own
 * generation; the stale write is refused again, because the fence value is
 * `<n>:<holderId>`, unique per holder (ADR 1223 N1).
 *
 * Sabotage (2026-12-10, `scratchpad/fence/6728-erasure-teardown.patch`):
 * not registering the `tenant-op-lock` purge hook reds the teardown assertion
 * (A's lock row survives). Making the fence value a bare `<n>` reds the N1
 * assertion.
 */
import { describe, expect, it } from 'vitest';
import type { Storage } from '../../src/storage/storage.js';
import { DurableCollection, initHostExtPersistence, purgeTenantHostExt } from '../../src/host/hostExtPersistence.js';
import { TenantOpLockLostError, withTenantOpLock } from '../../src/host/tenantOpLock.js';
// The CRM merge's own module: importing it wires the lock-row purge hook the way
// the app does (through `tenantOpLockKey`).
import '../../src/features/crm/crmMergeService.js';
import { tenantOpLockKey } from '../../src/host/tenantOpLockPurge.js';

const uid = (): string => Math.random().toString(36).slice(2, 10);

export const TEARDOWN_CASE_TITLE = 'tenant teardown of A removes A\'s lock + generation rows, keeps B\'s, and a fenced write under A\'s open lease is refused';

export function registerTeardownCase(label: string, open: () => Promise<Storage>): void {
  describe(`ADR 1223 D5/N1 — tenant teardown and the lock rows (${label})`, () => {
    it(TEARDOWN_CASE_TITLE, async () => {
      const storage = await open();
      initHostExtPersistence(storage);
      const rows = new DurableCollection<{ id: string; by: string }>('adr1223:teardown', (r) => r.id);
      const A = `t-a-${uid()}`;
      const B = `t-b-${uid()}`;
      const keyA = tenantOpLockKey('crm-merge', A);
      const keyB = tenantOpLockKey('crm-merge', B);

      await withTenantOpLock(storage, keyB, 60_000, async () => undefined, { fenced: true, tenantId: B });
      expect(await storage.kvGet(keyB)).toBe('released');
      const genB = await storage.kvGet(`${keyB}:generation`);
      expect(genB).not.toBeNull();

      let firstRefusal: unknown = 'not tried';
      let secondRefusal: unknown = 'not tried';
      let regeneration = -1;
      await withTenantOpLock(storage, keyA, 60_000, async (lease) => {
        expect(lease.generation).toBe(1);
        await rows.put({ id: `${A}:before`, by: 'A' }); // the fence holds before teardown
        expect(await storage.kvGet(keyA)).not.toBeNull();
        expect(await storage.kvGet(`${keyA}:generation`)).not.toBeNull();

        await storage.deleteAllTenantData(A); // the SQL half
        await purgeTenantHostExt(A); // the host-extension half, purge hooks first
        // A's lock rows are gone; B's are untouched.
        expect(await storage.kvGet(keyA)).toBeNull();
        expect(await storage.kvGet(`${keyA}:generation`)).toBeNull();
        expect(await storage.kvGet(keyB)).toBe('released');
        expect(await storage.kvGet(`${keyB}:generation`)).toBe(genB);

        // A write into the erased tenant under A's still-open lease fails closed.
        firstRefusal = await rows.put({ id: `${A}:after`, by: 'stale A' }).then(() => null, (e: unknown) => e);

        // N1: a new holder restarts at generation 1, the stale lease's own number.
        await withTenantOpLock(storage, keyA, 60_000, async (fresh) => { regeneration = fresh.generation; }, { fenced: true, tenantId: A });
        secondRefusal = await rows.put({ id: `${A}:after`, by: 'stale A' }).then(() => null, (e: unknown) => e);
      }, { fenced: true, tenantId: A });

      expect(firstRefusal).toBeInstanceOf(TenantOpLockLostError);
      expect(regeneration).toBe(1);
      expect(secondRefusal).toBeInstanceOf(TenantOpLockLostError);
      expect(await rows.get(`${A}:after`)).toBeNull();
    });
  });
}
