/**
 * ADR 1223 P3 (D7, third and fourth cases) — the CRM merge under the fenced
 * lock, driven through the real `mergeContacts`. ONE case list, registered by:
 *
 *   - `test/adr1223-merge-fence.test.ts` on `memory://` (SQLite), in the gate;
 *   - `test/adr1223-lock-fence-two-process-postgres-live.test.ts` on a REAL
 *     Postgres, in the opt-in lane (ADR 1200), where a skip fails the file.
 *
 * Each case wraps the storage so that, right after the merge's tombstone
 * re-check (`assertTenantOpLeaseHeld('crm-merge.contact.tombstone')`, the
 * merge's second read of its lock row) RETURNS a pass, something happens that a
 * paused holder would sleep through:
 *
 *   - "refused": a thief takes the lock (new token, generation + 1). The
 *     tombstone write is refused, the source stays live, the merge answers the
 *     typed 409 `merge_lock_lost`, and once the thief lets go a re-run completes.
 *   - "cycle" (ADR 1223 Context, steps 1–4): a second merge runs to completion
 *     with the roles reversed (S into B). Without the fence the paused merge
 *     then tombstones B into S, and both contacts point at each other.
 *
 * Sabotage (ADR 1223 P3 row): dropping `{ fenced: true }` from `underMergeLock`
 * forms the cycle and reds both cases.
 */
import { describe, expect, it } from 'vitest';
import type { Storage } from '../../src/storage/storage.js';
import { initHostExtPersistence } from '../../src/host/hostExtPersistence.js';
import { createContact, getContact } from '../../src/features/crm/contactsService.js';
import { mergeContacts } from '../../src/features/crm/crmMergeService.js';
import { createActivity, listActivities } from '../../src/features/crm/entities/activities.js';
import { makeLinkValidators } from '../../src/features/crm/entities/tasks.js';
import { OpenwopError } from '../../src/types.js';

/** A storage whose read of `lockKey`, the `nth` time, runs `afterRead` before
 *  handing the (by then stale) value back to the caller. Counts fenced writes. */
function instrument(base: Storage, lockKey: string, nth: number, afterRead: () => Promise<void>): { storage: Storage; fencedWrites: () => number } {
  let reads = 0;
  let armed = true;
  let fenced = 0;
  const storage: Storage = Object.assign({}, base, {
    async kvGet(key: string, onVersion?: (v: number) => void): Promise<string | null> {
      const v = await base.kvGet(key, onVersion);
      if (armed && key === lockKey && ++reads === nth) {
        armed = false;
        await afterRead();
      }
      return v;
    },
    ...(base.kvFenced
      ? { kvFenced: (...args: Parameters<NonNullable<Storage['kvFenced']>>) => { fenced += 1; return base.kvFenced!(...args); } }
      : {}),
  });
  return { storage, fencedWrites: () => fenced };
}

/** Take `lockKey` from its holder the way a thief does: a fresh token AND the
 *  next generation. Returns the thief's token. */
async function stealLock(storage: Storage, lockKey: string): Promise<string> {
  const token = `${Date.now()}:thief-${Math.random().toString(36).slice(2)}`;
  const cur = await storage.kvGet(lockKey);
  if (!(await storage.kvCompareAndSwap(lockKey, cur, token)).swapped) throw new Error('steal lost');
  const gen = await storage.kvGet(`${lockKey}:generation`);
  if (!(await storage.kvCompareAndSwap(`${lockKey}:generation`, gen, `${Number((gen ?? '0').split(':')[0]) + 1}:thief`)).swapped) throw new Error('generation lost');
  return token;
}

/** Make the current holder's token look older than the merge lock's 5-minute
 *  TTL, so the next merge steals it (the paused holder's heartbeat stopped). */
async function ageLock(storage: Storage, lockKey: string): Promise<void> {
  const cur = await storage.kvGet(lockKey);
  if (cur === null) throw new Error('no lock to age');
  const aged = `${Date.now() - 6 * 60_000}:${cur.slice(cur.indexOf(':') + 1)}`;
  if (!(await storage.kvCompareAndSwap(lockKey, cur, aged)).swapped) throw new Error('age lost');
}

const uid = (): string => Math.random().toString(36).slice(2, 10);

export function registerMergeFenceCases(label: string, openBase: () => Promise<Storage>): void {
  describe(`ADR 1223 P3 — the CRM merge under the fenced lock (${label})`, () => {
    it('refused: a thief takes the lock after the tombstone re-check; the tombstone is refused, 409 merge_lock_lost, and a re-run completes', async () => {
      const base = await openBase();
      const T = `t-fence-${uid()}`;
      const lockKey = `crm-merge:${T}`;
      let thiefToken = '';
      const { storage } = instrument(base, lockKey, 2, async () => { thiefToken = await stealLock(base, lockKey); });
      initHostExtPersistence(storage);
      const s = await createContact({ tenantId: T, name: 'Survivor', email: `s-${uid()}@fence.test` });
      const b = await createContact({ tenantId: T, name: 'Source', email: `b-${uid()}@fence.test` });

      const err = await mergeContacts(T, s.contactId, b.contactId).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(OpenwopError);
      expect((err as OpenwopError).httpStatus).toBe(409);
      expect((err as OpenwopError).details).toMatchObject({ reason: 'merge_lock_lost', step: 'write:crm:contact' });
      expect((await getContact(b.contactId))?.mergedInto).toBeUndefined(); // the source stays live
      expect(await base.kvGet(lockKey)).toBe(thiefToken); // the stale holder did not free the thief's lock

      // The thief finishes and lets go; the merge is designed to be re-run.
      expect((await base.kvCompareAndSwap(lockKey, thiefToken, 'released')).swapped).toBe(true);
      const merged = await mergeContacts(T, s.contactId, b.contactId);
      expect(merged.contactId).toBe(s.contactId);
      expect((await getContact(b.contactId))?.mergedInto).toBe(s.contactId);
      expect((await getContact(s.contactId))?.mergedInto).toBeUndefined();
    });

    it('cycle: a reversed merge runs while the first is paused after its re-check; no contact ends up pointing at one that points back', async () => {
      const base = await openBase();
      const T = `t-cycle-${uid()}`;
      const lockKey = `crm-merge:${T}`;
      const s = { id: '' };
      const b = { id: '' };
      let second: unknown = 'not run';
      const { storage } = instrument(base, lockKey, 2, async () => {
        // X (B into S) passed its tombstone re-check and is now "paused" past the
        // TTL. Y takes the lock and merges S into B, to completion.
        await ageLock(base, lockKey);
        second = await mergeContacts(T, b.id, s.id).then((c) => c.contactId, (e: unknown) => e);
      });
      initHostExtPersistence(storage);
      s.id = (await createContact({ tenantId: T, name: 'S', email: `s-${uid()}@cycle.test` })).contactId;
      b.id = (await createContact({ tenantId: T, name: 'B', email: `b-${uid()}@cycle.test` })).contactId;

      const first = await mergeContacts(T, s.id, b.id).then((c) => c.contactId, (e: unknown) => e);
      expect(second).toBe(b.id); // Y completed: S → B
      const sRow = await getContact(s.id);
      const bRow = await getContact(b.id);
      // The fence refused X's tombstone of B, so B is the live survivor.
      expect(sRow?.mergedInto).toBe(b.id);
      expect(bRow?.mergedInto).toBeUndefined();
      expect(first).toBeInstanceOf(OpenwopError);
      expect((first as OpenwopError).details).toMatchObject({ reason: 'merge_lock_lost' });
      // The invariant, stated generally: no tombstone points at a tombstone that points back.
      for (const row of [sRow, bRow]) {
        if (!row?.mergedInto) continue;
        expect((await getContact(row.mergedInto))?.mergedInto).not.toBe(row.contactId);
      }
    });

    it('every feature-store write of a merge relinking 100 activities goes through the fence (ADR 1223 open question 3)', async () => {
      const base = await openBase();
      const T = `t-count-${uid()}`;
      const { storage, fencedWrites } = instrument(base, `crm-merge:${T}`, Number.POSITIVE_INFINITY, async () => undefined);
      initHostExtPersistence(storage);
      const orgId = `o-${uid()}`;
      const s = await createContact({ tenantId: T, name: 'S', email: `s-${uid()}@count.test` });
      const b = await createContact({ tenantId: T, name: 'B', email: `b-${uid()}@count.test` });
      const validators = makeLinkValidators(T, orgId);
      for (let i = 0; i < 100; i += 1) {
        await createActivity({ tenantId: T, orgId, kind: 'note', body: `n${i}`, contactId: b.contactId, createdBy: 'u1', validators });
      }
      const before = fencedWrites();
      expect(before).toBe(0); // nothing outside the lock is fenced
      await mergeContacts(T, s.contactId, b.contactId);
      const writes = fencedWrites() - before;
      // 100 relinked activities, each a marker + a row write, plus the merge's own.
      expect(writes).toBeGreaterThanOrEqual(200);
      const relinked = (await listActivities(T, orgId)).filter((a) => a.contactId === s.contactId);
      expect(relinked).toHaveLength(100);
      // Recorded in ADR 1223's implementation record; printed so a re-run can re-measure.
      console.info(`[adr1223] fenced writes in one merge relinking 100 activities (${label}): ${writes}`);
    });
  });
}
