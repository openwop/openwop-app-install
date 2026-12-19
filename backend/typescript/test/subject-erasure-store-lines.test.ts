/**
 * Campaign Studio PLT-12 — the erasure result carries one line per store.
 *
 * A synthetic registry (the pattern the counting suites use), so each outcome is
 * produced by an eraser built to produce it.
 *
 * Sabotage (subjectErasure.ts), one at a time: calling a non-reporting eraser
 * `erased` reds 1; treating zero reported rows as `erased` reds 1; letting a later
 * key's success overwrite an earlier key's failure reds 2; not telling a timeout
 * from a throw reds 1; summing rows per fan-out instead of per eraser reds 2.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import {
  __resetSubjectErasers, __resetSubjectKeyResolvers, eraseSubject, registerSubjectEraser, registerSubjectKeyResolver,
} from '../src/host/subjectErasure.js';

const T = 'tenant-store-lines';

beforeAll(async () => { initHostExtPersistence(await openStorage('memory://')); });
beforeEach(() => { __resetSubjectErasers(); __resetSubjectKeyResolvers(); });
afterEach(() => { delete process.env.OPENWOP_ERASER_TIMEOUT_MS; __resetSubjectErasers(); __resetSubjectKeyResolvers(); });

describe('PLT-12 — erasure store lines', () => {
  it('1. each store gets its own outcome: erased, nothing found, ran, failed, timed out', async () => {
    process.env.OPENWOP_ERASER_TIMEOUT_MS = '40';
    registerSubjectEraser(async function crmEraser() { return { rowsTouched: 3 }; });
    registerSubjectEraser(async function emptyEraser() { return { rowsTouched: 0 }; });
    registerSubjectEraser(async function silentEraser() { /* reports nothing */ });
    registerSubjectEraser(async function brokenEraser() { throw new Error('store down'); });
    registerSubjectEraser(function stuckEraser() { return new Promise<void>(() => { /* never answers */ }); });
    const r = await eraseSubject(T, 'person@example.com');
    expect(r.stores).toEqual([
      { store: 'crmEraser', outcome: 'erased', rowsTouched: 3 },
      { store: 'emptyEraser', outcome: 'nothing-found', rowsTouched: 0 },
      { store: 'silentEraser', outcome: 'ran' },
      { store: 'brokenEraser', outcome: 'failed' },
      { store: 'stuckEraser', outcome: 'timed-out' },
    ]);
    // The lines agree with the totals the result already carried.
    expect(r.failed).toBe(2);
    expect(r.rowsTouched).toBe(3);
    expect(r.stores.filter((s) => s.outcome === 'failed' || s.outcome === 'timed-out').map((s) => s.store)).toEqual(r.failedFeatures);
  });

  it('2. across linked keys, rows add up per store and one failed key fails the store', async () => {
    registerSubjectKeyResolver(async function twoKeys(_t, key) { return [key, 'crm:linked']; });
    registerSubjectEraser(async function countingEraser(_t, key) { return { rowsTouched: key === 'crm:linked' ? 5 : 2 }; });
    registerSubjectEraser(async function otherEraser() { return { rowsTouched: 1 }; });
    registerSubjectEraser(async function flakyEraser(_t, key) { if (key !== 'crm:linked') throw new Error('first key failed'); return { rowsTouched: 9 }; });
    const r = await eraseSubject(T, 'person@example.com');
    expect(r.keysResolved).toBe(2);
    expect(r.stores).toEqual([
      { store: 'countingEraser', outcome: 'erased', rowsTouched: 7 },
      { store: 'otherEraser', outcome: 'erased', rowsTouched: 2 },
      { store: 'flakyEraser', outcome: 'failed' },
    ]);
  });

  it('3. no erasers: no lines', async () => {
    expect((await eraseSubject(T, 'person@example.com')).stores).toEqual([]);
  });
});
