/**
 * ADR 1237 P5 — the per-row guard for subject erasers.
 *
 * The generated subject probe found 14 erasers that threw on ONE malformed row
 * (a string where an array was expected, an email that fails a validator). The
 * throw ended the eraser, so every later row, and every later store in that
 * feature, kept the person's data for that erasure.
 *
 * The guard (`subjectEraserRowGuard`) records a failed row and goes on. At its
 * end it throws `SubjectEraserRowError`, so the fan-out still records the eraser
 * as FAILED: the erasure reports incomplete, never success with gaps.
 *
 * Cases:
 *  1. the guard: a throwing row is recorded, the rest run, `done()` throws a typed error;
 *  2. `rewriteRowsWithCas` without a guard: good rows are rewritten, then it throws;
 *  3. `rewriteRowsWithCas` with the eraser's guard: recorded there, no throw;
 *  4. a real eraser (conversations): a malformed meta beside a good one; the good
 *     one is anonymized and the eraser throws the typed error;
 *  5. through the `eraseSubject` fan-out: the result names the eraser as failed;
 *  6. a step-guarded eraser (campaign-intel): a malformed plan fails its store,
 *     and the UTM policy store after it is still erased;
 *  7. strategy: every compare-and-swap lost (the row still names the subject) is a
 *     failed row, so the eraser throws: never success with the row unerased.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import {
  eraseSubject,
  registerSubjectEraser,
  subjectEraserRowGuard,
  SubjectEraserRowError,
  __resetSubjectErasers,
} from '../src/host/subjectErasure.js';
import { ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';
import { rewriteRowsWithCas } from '../src/host/subjectActorReattribution.js';
import * as convo from '../src/host/conversationStore.js';
import { eraseCampaignIntelSubject } from '../src/features/campaign-intel/erasure.js';
import { getUtmPolicy, setUtmPolicy } from '../src/features/campaign-intel/utmGovernance.js';
import { eraseSubjectStrategy, getStrategy } from '../src/features/strategy/strategyService.js';

const T = 'tenant-guard';
const A = 'user:alice';
const A_RAW = 'alice';

let storage: Storage;

beforeEach(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-adr1237-guard-')) });
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
});

afterEach(() => { vi.restoreAllMocks(); });

/** Write a row straight to storage, the way a corrupt or legacy row sits there. */
async function putRaw(namespace: string, id: string, row: unknown): Promise<void> {
  await storage.kvSet(`hostext:${namespace}:${id}`, JSON.stringify(row));
}

describe('ADR 1237 P5 — subjectEraserRowGuard', () => {
  it('1. records a throwing row, runs the rest, and done() throws a typed error', async () => {
    const guard = subjectEraserRowGuard('eraseWidgets');
    const done: string[] = [];
    for (const id of ['a', 'bad', 'c']) {
      await guard.row(() => {
        if (id === 'bad') throw new TypeError('x.map is not a function');
        done.push(id);
      }, id);
    }
    expect(done).toEqual(['a', 'c']);
    expect(guard.failedRows).toBe(1);
    let caught: unknown;
    try { guard.done(); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(SubjectEraserRowError);
    expect((caught as SubjectEraserRowError).eraser).toBe('eraseWidgets');
    expect((caught as SubjectEraserRowError).failedRows).toBe(1);
    expect((caught as Error).message).toMatch(/x\.map is not a function/);
  });

  it('1b. done() is silent when every row succeeded', async () => {
    const guard = subjectEraserRowGuard('eraseWidgets');
    await guard.row(() => undefined, 'a');
    expect(() => guard.done()).not.toThrow();
  });
});

type Row = { id: string; owner: string; tags?: unknown };
const rewrite = (r: Row): Row | null => {
  if ((r.tags as string[]).includes('skip')) return null; // throws on a malformed row (tags not an array)
  return r.owner === A ? { ...r, owner: ERASED_USER_REF } : null;
};

describe('ADR 1237 P5 — rewriteRowsWithCas is guarded per row', () => {
  it('2. without a guard: good rows are rewritten, then it throws once', async () => {
    const rows = new DurableCollection<Row>('adr1237-test:rows', (r) => r.id);
    await rows.put({ id: 'r1', owner: A, tags: [] });
    await rows.put({ id: 'r2', owner: A, tags: 42 });
    await rows.put({ id: 'r3', owner: A, tags: [] });
    const all = await rows.list();
    await expect(rewriteRowsWithCas(rows, (r) => r.id, all, rewrite, 'test rows')).rejects.toBeInstanceOf(SubjectEraserRowError);
    expect((await rows.get('r1'))?.owner).toBe(ERASED_USER_REF);
    expect((await rows.get('r3'))?.owner).toBe(ERASED_USER_REF);
    expect((await rows.get('r2'))?.owner).toBe(A); // the malformed row is the only one left
  });

  it('3. with the eraser\'s guard: the failure is recorded there and nothing throws', async () => {
    const rows = new DurableCollection<Row>('adr1237-test:rows2', (r) => r.id);
    await rows.put({ id: 'r1', owner: A, tags: 42 });
    await rows.put({ id: 'r2', owner: A, tags: [] });
    const guard = subjectEraserRowGuard('eraseTest');
    const touched = await rewriteRowsWithCas(rows, (r) => r.id, await rows.list(), rewrite, 'test rows', guard);
    expect(touched).toBe(1);
    expect(guard.failedRows).toBe(1);
    expect(() => guard.done()).toThrow(SubjectEraserRowError);
  });
});

describe('ADR 1237 P5 — a real eraser keeps going past a malformed row', () => {
  it('4. conversations: the good meta is anonymized, the malformed one fails alone', async () => {
    await convo.ensureConversationMeta(T, 'c-bad', { type: 'group', ownerUserId: A_RAW, participants: [convo.userRef(A_RAW)] });
    await convo.ensureConversationMeta(T, 'c-good', { type: 'group', ownerUserId: A_RAW, participants: [convo.userRef(A_RAW)] });
    // Corrupt the first one in storage: `participants` is not an array. It sorts
    // first, so before the guard it stopped the eraser ahead of `c-good`.
    const bad = await convo.getConversationMeta(T, 'c-bad');
    await putRaw('chat:conversation', `${T}:c-bad`, { ...bad, participants: 'corrupt' });

    await expect(convo.eraseSubjectConversations(T, A)).rejects.toBeInstanceOf(SubjectEraserRowError);

    const good = await convo.getConversationMeta(T, 'c-good');
    expect(good?.ownerUserId).not.toBe(A_RAW);
    expect(good?.participants.map((p) => p.subjectRef)).toEqual([ERASED_USER_REF]);
  });

  it('5. through the eraseSubject fan-out: the eraser is named as failed, never success', async () => {
    __resetSubjectErasers();
    registerSubjectEraser(convo.eraseSubjectConversations);
    await convo.ensureConversationMeta(T, 'c-bad', { type: 'group', ownerUserId: A_RAW, participants: [convo.userRef(A_RAW)] });
    await convo.ensureConversationMeta(T, 'c-good', { type: 'group', ownerUserId: A_RAW, participants: [convo.userRef(A_RAW)] });
    const bad = await convo.getConversationMeta(T, 'c-bad');
    await putRaw('chat:conversation', `${T}:c-bad`, { ...bad, participants: 'corrupt' });

    const result = await eraseSubject(T, A);

    expect(result.failedFeatures).toContain('eraseSubjectConversations');
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect((await convo.getConversationMeta(T, 'c-good'))?.participants.map((p) => p.subjectRef)).toEqual([ERASED_USER_REF]);
  });

  it('6. a step-guarded eraser: a malformed plan fails its store, the next store is still erased', async () => {
    // A legacy plan whose approval binding lacks `submitters`: the plan store's
    // matcher throws on it. The UTM policy store runs AFTER the plan store.
    await putRaw('campaign-intel:realloc-plan', `${T}::org1::p-bad`, { tenantId: T, orgId: 'org1', planId: 'p-bad', createdBy: 'someone-else', approvalBinding: {} });
    const { policy, version } = await getUtmPolicy(T, 'org1');
    await setUtmPolicy(T, 'org1', policy, version, A);

    await expect(eraseCampaignIntelSubject(T, A)).rejects.toBeInstanceOf(SubjectEraserRowError);

    const after = await storage.kvList('hostext:campaign-intel:utm-policy:');
    const row = after.map((r) => JSON.parse(r.value) as { tenantId: string; updatedBy: string }).find((r) => r.tenantId === T);
    expect(row).toBeDefined(); // non-vacuous: the policy row exists
    expect(row?.updatedBy).toBe(ERASED_USER_REF);
  });

  it('7. strategy: a row whose every CAS is lost is a failed row, never success with it unerased', async () => {
    await putRaw('strategy:record', `${T}::s1`, { id: 's1', tenantId: T, orgId: 'org1', scope: 'org', title: 'Plan', planningHorizon: 'annual', period: {}, status: 'draft', objectives: [], initiatives: [], links: [], createdBy: A, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
    // Every compare-and-swap loses, as under a writer that always wins the race.
    vi.spyOn(DurableCollection.prototype, 'compareAndSwap').mockResolvedValue(false);

    await expect(eraseSubjectStrategy(T, A)).rejects.toBeInstanceOf(SubjectEraserRowError);
    // Non-vacuous: the row is there and still names the subject, which is why it failed.
    expect((await getStrategy(T, 's1'))?.createdBy).toBe(A);
  });
});
