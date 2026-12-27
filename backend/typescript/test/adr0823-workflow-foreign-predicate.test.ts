/**
 * ADR 0823 D1/D5 — the cross-tenant predicate itself, below the HTTP witness.
 *
 * The route test proves the launchers ask it; this proves what it answers,
 * including the two branches no route can reach: a store that THROWS (must
 * propagate, never answer "foreign" — a resume would read that as a permanent
 * "workflow gone") and a process with no host-ext store bound at all.
 *
 * Tracker TST-BLO-3. Sabotage-witnessed (w62): red when an owned id is not
 * short-circuited, another tenant's authorship is ignored, the shared-id exit is
 * removed, a store error is swallowed, or the no-store test exit is removed.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { deletableOwnedWorkflowIds, getOwned, isWorkflowForeignTo, purgeTenantOwnedWorkflowDefs, recordOwnership } from '../src/host/workflowOwnership.js';
import { cadenceWorkflowId, subWorkflowId } from '../src/host/workflowId.js';

describe('ADR 0823 — isWorkflowForeignTo', () => {
  beforeEach(async () => {
    __resetHostExtPersistence();
    initHostExtPersistence(await openStorage('memory://'));
  });
  afterAll(() => { __resetHostExtPersistence(); });

  it('owned → not foreign; owned by another tenant → foreign; unowned (host) → not foreign', async () => {
    await recordOwnership('org:a', 'wf-pred-a', { name: 'a', nodeCount: 1 });
    expect(await isWorkflowForeignTo('org:a', 'wf-pred-a')).toBe(false);
    expect(await isWorkflowForeignTo('org:b', 'wf-pred-a')).toBe(true);
    expect(await isWorkflowForeignTo('org:b', 'wf-pred-unowned-host-def')).toBe(false);
  });

  it('a dual-owned id is not foreign to either owner', async () => {
    await recordOwnership('org:a', 'wf-pred-dual', { name: 'd', nodeCount: 1 });
    await recordOwnership('org:b', 'wf-pred-dual', { name: 'd', nodeCount: 1 });
    expect(await isWorkflowForeignTo('org:a', 'wf-pred-dual')).toBe(false);
    expect(await isWorkflowForeignTo('org:b', 'wf-pred-dual')).toBe(false);
    expect(await isWorkflowForeignTo('org:c', 'wf-pred-dual')).toBe(true);
  });

  const singleOwner = ['kb.reindex:org:a:o:c', 'crm-ops.gmail-sync:gmailsync:1', 'knowledge-sync.run:1', subWorkflowId('org:a', 'x.child', '1.0.0'), cadenceWorkflowId('org:a', 'x.chain')];

  it('an id that can have only one owner: its sole owner runs it; with two rows nobody does', async () => {
    for (const id of singleOwner) {
      await recordOwnership('org:a', id, { name: 'a', nodeCount: 1 });
      expect(await isWorkflowForeignTo('org:a', id), id).toBe(false);
      await recordOwnership('org:b', id, { name: 'b', nodeCount: 1 });
      expect(await isWorkflowForeignTo('org:a', id), id).toBe(true);
      expect(await isWorkflowForeignTo('org:b', id), id).toBe(true);
    }
  });

  it('a purge deletes the definition of a one-owner id even when a second row exists, and keeps an ordinary co-owned one', async () => {
    for (const id of [...singleOwner, 'wf-purge-dual']) {
      await recordOwnership('org:a', id, { name: 'a', nodeCount: 1 });
      await recordOwnership('org:b', id, { name: 'b', nodeCount: 1 });
    }
    // The teardown compare reads this list before the purge, so the two must agree.
    expect((await deletableOwnedWorkflowIds('org:b')).sort()).toEqual([...singleOwner].sort());
    const deleted: string[] = [];
    await purgeTenantOwnedWorkflowDefs('org:b', (id) => { deleted.push(id); });
    expect(deleted.sort()).toEqual([...singleOwner].sort());
    // The other workspace's row is not this purge's to remove.
    for (const id of singleOwner) expect(await getOwned('org:a', id), id).not.toBeNull();
  });

  it('a SHARED id is never foreign, even when only another tenant holds a row', async () => {
    await recordOwnership('org:a', 'wf.seed.pred-shared', { name: 's', nodeCount: 1 });
    expect(await isWorkflowForeignTo('org:b', 'wf.seed.pred-shared')).toBe(false);
    expect(await isWorkflowForeignTo('org:b', 'walkthrough.chat.first-message')).toBe(false);
  });

  it('D5 — a store error PROPAGATES; it is never answered as "foreign" or "not foreign"', async () => {
    __resetHostExtPersistence();
    const broken = new Proxy({} as Storage, {
      get: () => () => { throw new Error('db down'); },
    });
    initHostExtPersistence(broken);
    await expect(isWorkflowForeignTo('org:b', 'wf-pred-a')).rejects.toThrow('db down');
    // The shared short-circuit needs no store, so it still answers.
    expect(await isWorkflowForeignTo('org:b', 'wf.seed.x')).toBe(false);
  });

  it('D5 — a test process with no store bound has no rows, so nothing is foreign', async () => {
    __resetHostExtPersistence();
    expect(await isWorkflowForeignTo('org:b', 'wf-pred-a')).toBe(false);
  });
});
