/**
 * Data-catalog audit — the `memextract:grant` eraser's ACTOR branch re-attributes
 * `grantedBy` on someone else's grant. It listed the grants and then wrote each one
 * back with a plain `put` of the LISTED copy, so a revoke landing between the list
 * and the write was overwritten back to `granted:true`: a withdrawn consent came
 * back, authorising memory writes the person had just refused.
 *
 * The interleaving is forced deterministically: `listByPrefix` is wrapped so the
 * revoke runs after the eraser has its snapshot and before it writes. RED on
 * `origin/main` before the compare-and-swap.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initHostExtPersistence, DurableCollection } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import {
  eraseExtractionGrants,
  getExtractionGrant,
  setExtractionGrant,
} from '../src/features/memory-auto-extract/grantService.js';

beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Run `between` once, after the eraser's list has returned its snapshot. */
function interleaveAfterList(between: () => Promise<void>): void {
  const orig = DurableCollection.prototype.listByPrefix;
  let fired = false;
  vi.spyOn(DurableCollection.prototype, 'listByPrefix').mockImplementation(async function <T>(this: DurableCollection<T>, idPrefix: string): Promise<T[]> {
    const snapshot = await orig.call(this, idPrefix) as T[];
    if (!fired) {
      fired = true;
      await between();
    }
    return snapshot;
  });
}

describe('memextract:grant eraser — a revoke between list and write stays revoked', () => {
  it('a revoke landing after the eraser listed the grants is NOT overwritten back to granted', async () => {
    const tenant = 't-race-revoke';
    await setExtractionGrant(tenant, 'user:owner', true, 'user:erased-admin');
    interleaveAfterList(async () => {
      // The owner withdraws consent after the eraser took its snapshot.
      await setExtractionGrant(tenant, 'user:owner', false, 'user:owner');
    });
    await eraseExtractionGrants(tenant, 'user:erased-admin');
    const g = await getExtractionGrant(tenant, 'user:owner');
    expect(g?.granted).toBe(false);
    expect(g?.grantedBy).toBe('user:owner');
  });

  it('a concurrent re-grant by the erased actor is still re-attributed, with the CURRENT granted value', async () => {
    const tenant = 't-race-regrant';
    await setExtractionGrant(tenant, 'user:owner', true, 'user:erased-admin');
    interleaveAfterList(async () => {
      await setExtractionGrant(tenant, 'user:owner', false, 'user:erased-admin');
    });
    await eraseExtractionGrants(tenant, 'user:erased-admin');
    const g = await getExtractionGrant(tenant, 'user:owner');
    expect(g?.granted).toBe(false);
    expect(g?.grantedBy).toBe('erased:subject');
  });

  it('SOUND — with no interleaving the actor is re-attributed and the grant kept', async () => {
    const tenant = 't-race-none';
    await setExtractionGrant(tenant, 'user:owner', true, 'user:erased-admin');
    await eraseExtractionGrants(tenant, 'user:erased-admin');
    const g = await getExtractionGrant(tenant, 'user:owner');
    expect(g).toMatchObject({ granted: true, grantedBy: 'erased:subject' });
  });
});
