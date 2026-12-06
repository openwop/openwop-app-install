/**
 * Grade-data (catalog batch 7, ADR 1169): the online-eval day buckets
 * (`workflow:eval-online`) cascade with their eval set and their workflow.
 *
 * WHY THIS EXISTS. Declaring the store showed nothing deleted it: a deleted eval
 * set's daily counts stayed forever, and a new eval set reusing the id would have
 * read them back as its own history. Red when: deleting an eval set leaves its
 * buckets (1), it deletes a sibling set's buckets (1), or deleting a workflow
 * leaves its buckets or touches another workflow's or tenant's (2), or a fork
 * leaves buckets under the old id, moves another tenant's, or the eval-set
 * delete after the fork leaves any bucket under either id (3, grade-workflows).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { deleteEvalSet, putEvalSet, type WorkflowEvalSet } from '../src/host/workflowEvalSets.js';
import { listOnlineBuckets, type OnlineEvalBucket } from '../src/host/workflowEvalOnline.js';
import { deleteRegisteredWorkflow, runWorkflowForkHooks } from '../src/host/workflowsRegistry.js';

// A test-side handle on the same namespace, to seed rows the scorer would write.
const seed = new DurableCollection<OnlineEvalBucket>('workflow:eval-online', (r) => r.key, undefined, (r) => r.tenantId);

function bucket(tenantId: string, workflowId: string, evalSetId: string, day: string): OnlineEvalBucket {
  return {
    key: `${tenantId}:${encodeURIComponent(workflowId)}:${evalSetId}:${day}`,
    tenantId, workflowId, evalSetId, day,
    evaluated: 3, passed: 2, failed: 1, judged: 0, judgeSkipped: 0, sampledOut: 0, failures: [], updatedAt: new Date().toISOString(),
  } as OnlineEvalBucket;
}

function evalSet(tenantId: string, workflowId: string, evalSetId: string): WorkflowEvalSet {
  return {
    key: `${tenantId}:${encodeURIComponent(workflowId)}:${evalSetId}`,
    tenantId, workflowId, evalSetId, name: evalSetId, requiredForPromote: false, cases: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  } as unknown as WorkflowEvalSet;
}

async function settled(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 50; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 20)); }
}

beforeAll(async () => { initHostExtPersistence(await openStorage('memory://')); });

describe('online-eval buckets cascade', () => {
  it('1. deleting an eval set deletes its buckets and only its buckets', async () => {
    await putEvalSet(evalSet('t1', 'wf.a', 'es1'));
    await putEvalSet(evalSet('t1', 'wf.a', 'es2'));
    for (const day of ['2026-11-01', '2026-11-02']) {
      await seed.put(bucket('t1', 'wf.a', 'es1', day));
      await seed.put(bucket('t1', 'wf.a', 'es2', day));
    }
    expect(await listOnlineBuckets('t1', 'wf.a', 'es1')).toHaveLength(2);
    await deleteEvalSet('t1', 'wf.a', 'es1');
    expect(await listOnlineBuckets('t1', 'wf.a', 'es1')).toHaveLength(0);
    expect(await listOnlineBuckets('t1', 'wf.a', 'es2')).toHaveLength(2);
  });

  it('2. deleting a workflow deletes its buckets, not another workflow\'s or tenant\'s', async () => {
    await seed.put(bucket('t1', 'wf/b', 'es1', '2026-11-01'));
    await seed.put(bucket('t1', 'wf/c', 'es1', '2026-11-01'));
    await seed.put(bucket('t2', 'wf/b', 'es1', '2026-11-01'));
    deleteRegisteredWorkflow('wf/b', ['t1']);
    await settled(async () => (await listOnlineBuckets('t1', 'wf/b', 'es1')).length === 0);
    expect(await listOnlineBuckets('t1', 'wf/b', 'es1')).toHaveLength(0);
    expect(await listOnlineBuckets('t1', 'wf/c', 'es1')).toHaveLength(1);
    // The caller named the owning tenant: another tenant's same-id rows are untouched.
    expect(await listOnlineBuckets('t2', 'wf/b', 'es1')).toHaveLength(1);
  });

  it('3. a fork moves the buckets with their eval set, so the later eval-set delete leaves none under either id', async () => {
    await putEvalSet(evalSet('t1', 'wf.fork', 'es1'));
    await putEvalSet(evalSet('t2', 'wf.fork', 'es1'));
    for (const day of ['2026-11-01', '2026-11-02']) await seed.put(bucket('t1', 'wf.fork', 'es1', day));
    await seed.put(bucket('t2', 'wf.fork', 'es1', '2026-11-01'));

    const res = await runWorkflowForkHooks('t1', 'wf.fork', 'wf.fork~t1', ['workflow:eval-set', 'workflow:eval-online']);
    expect(res.failed).toEqual([]);
    expect(res.repointed['workflow:eval-online']).toBe(2);
    expect(await listOnlineBuckets('t1', 'wf.fork', 'es1')).toHaveLength(0);
    const moved = await listOnlineBuckets('t1', 'wf.fork~t1', 'es1');
    expect(moved.map((b) => [b.workflowId, b.day, b.evaluated])).toEqual([
      ['wf.fork~t1', '2026-11-01', 3], ['wf.fork~t1', '2026-11-02', 3],
    ]);
    // Tenant scoping: another tenant's same-id buckets stay on the shared id.
    expect(await listOnlineBuckets('t2', 'wf.fork', 'es1')).toHaveLength(1);

    // The eval set moved to the fork id, so its delete is keyed by the fork id.
    await deleteEvalSet('t1', 'wf.fork~t1', 'es1');
    expect(await listOnlineBuckets('t1', 'wf.fork~t1', 'es1')).toHaveLength(0);
    expect(await listOnlineBuckets('t1', 'wf.fork', 'es1')).toHaveLength(0);
    expect(await listOnlineBuckets('t2', 'wf.fork', 'es1')).toHaveLength(1);
  });
});
