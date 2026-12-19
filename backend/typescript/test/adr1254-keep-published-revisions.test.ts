/**
 * ADR 1254 §3.0 (B1–B3) — an ever-published revision is never pruned.
 *
 * The bug: `pruneRevisions` spared only the CURRENT published revision, the head
 * and each day's newest. A contact waiting in a journey started on published
 * revision A; the author published B and kept editing; once A fell out of the
 * keep-N window on a busy day it was deleted, and the waiting run's
 * `resolveRunDefinition` silently fell back to the HEAD draft.
 *
 * Sabotage witness (B2): drop `r.publishedAt ||` from the skip in
 * `pruneRevisions` and the "A survives" case goes red (A is neither the current
 * pin, the head, nor the day's newest).
 *
 * unique-kill: backend/typescript/src/host/workflowRevisions.ts — pruneRevisions dropping the publishedAt skip, which deletes an ever-published revision a waiting run still resolves
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import {
  recordRevision,
  listRevisions,
  getRevision,
  deleteWorkflowRevisions,
  markRevisionPublished,
} from '../src/host/workflowRevisions.js';
import { resolveRunDefinition } from '../src/host/resolveRunDefinition.js';
import { recordOwnership, removeOwnership } from '../src/host/workflowOwnership.js';
import type { WorkflowDefinition } from '../src/executor/types.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TENANT = 'org:adr1254-prune';
let storage: Storage;
const cleanup: string[] = [];

beforeAll(async () => {
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-adr1254-')) });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const id of cleanup.splice(0)) {
    await deleteWorkflowRevisions(id);
    await removeOwnership(TENANT, id);
  }
});

function def(id: string, n: number): WorkflowDefinition {
  return { workflowId: id, nodes: [{ nodeId: `n${n}`, typeId: 'core.noop' }], edges: [], metadata: { name: `v${n}` } };
}

/** Publish = the ownership pin (what the promote route writes) + the write-once mark. */
async function publish(id: string, hash: string): Promise<void> {
  await recordOwnership(TENANT, id, { nodeCount: 1, publishedRevision: hash });
  expect(await markRevisionPublished(TENANT, id, hash)).toBe(true);
}

describe('ADR 1254 §3.0 — ever-published revisions survive the keep-N prune', () => {
  it('B1: A, published then superseded by B on the same day, survives 60 later revisions', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-18T09:00:00.000Z')); // one calendar day: no daily spare for A
    const id = 'adr1254-prune-a';
    cleanup.push(id);
    const hashA = (await recordRevision(TENANT, def(id, 0)))!;
    await publish(id, hashA);
    let hashB = '';
    for (let i = 1; i <= 60; i += 1) {
      vi.setSystemTime(Date.parse('2026-12-18T09:00:00.000Z') + i * 1000);
      const h = (await recordRevision(TENANT, def(id, i)))!;
      if (i === 30) { hashB = h; await publish(id, hashB); } // B replaces A as the live pin
    }
    const left = (await listRevisions(id)).map((r) => r.revisionHash);
    // The prune ran (keep 50 + spares), so survival is not just "nothing pruned".
    expect(left.length).toBeLessThan(61);
    expect(left, 'ever-published A was pruned').toContain(hashA);
    expect(left).toContain(hashB);
    // A run that started on A still resolves A, not the head draft.
    const run = { runId: 'r-a', workflowId: id, tenantId: TENANT, metadata: { definitionRevision: hashA } } as unknown as RunRecord;
    const resolved = await resolveRunDefinition(run, { getWorkflow: async () => ({ workflowId: id, definition: def(id, 60) }) });
    expect(resolved?.resolvedFrom).toBe('revision');
    expect(resolved?.definition.nodes[0]?.nodeId).toBe('n0');
  });

  it('B1 control: a never-published revision in the same position IS pruned', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-18T09:00:00.000Z'));
    const id = 'adr1254-prune-control';
    cleanup.push(id);
    const hashA = (await recordRevision(TENANT, def(id, 0)))!;
    for (let i = 1; i <= 60; i += 1) {
      vi.setSystemTime(Date.parse('2026-12-18T09:00:00.000Z') + i * 1000);
      await recordRevision(TENANT, def(id, i));
    }
    expect((await listRevisions(id)).map((r) => r.revisionHash)).not.toContain(hashA);
  });

  it('B3: markRevisionPublished is write-once; rollback + re-promote keeps the first value', async () => {
    const id = 'adr1254-mark-once';
    cleanup.push(id);
    const hashA = (await recordRevision(TENANT, def(id, 0)))!;
    expect(await markRevisionPublished(TENANT, id, hashA, '2026-12-01T00:00:00.000Z')).toBe(true);
    expect(await markRevisionPublished(TENANT, id, hashA, '2026-12-05T00:00:00.000Z')).toBe(true);
    expect((await getRevision(id, hashA))?.publishedAt).toBe('2026-12-01T00:00:00.000Z');
    // Edit past A, then roll back to it: recordRevision re-heads the EXISTING row
    // (a seq bump) — the mark must ride along, and a re-promote must not move it.
    await recordRevision(TENANT, def(id, 1));
    await recordRevision(TENANT, def(id, 0));
    const reheaded = await getRevision(id, hashA);
    expect(reheaded?.seq).toBeGreaterThan(1);
    expect(reheaded?.publishedAt).toBe('2026-12-01T00:00:00.000Z');
    expect(await markRevisionPublished(TENANT, id, hashA, '2026-12-09T00:00:00.000Z')).toBe(true);
    expect((await getRevision(id, hashA))?.publishedAt).toBe('2026-12-01T00:00:00.000Z');
  });

  it('B3: an unknown revision or a foreign tenant row is never stamped', async () => {
    const id = 'adr1254-mark-foreign';
    cleanup.push(id);
    const hashA = (await recordRevision(TENANT, def(id, 0)))!;
    expect(await markRevisionPublished(TENANT, id, 'f'.repeat(64))).toBe(false);
    expect(await markRevisionPublished('org:someone-else', id, hashA)).toBe(false);
    expect((await getRevision(id, hashA))?.publishedAt).toBeUndefined();
  });
});
