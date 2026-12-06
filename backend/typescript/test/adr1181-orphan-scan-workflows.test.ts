/**
 * ADR 1181 (grade-workflows) — the orphan scan resolves a workflow id the way the
 * runtime does.
 *
 * WHY THIS EXISTS. Chain-backed workflows are registered in memory only
 * (`host/chainBackedWorkflows.ts`): they have no stored `wfreg:` row. A scan that
 * reads stored rows alone reports every revision, budget, eval set, debug pin and
 * ownership row of a chain-backed workflow as an orphan. On Data Health that is a
 * false count; once a delete engine (REF-2) acts on the scan it would delete the
 * revision rows that let a paused run resume across a chain-version bump.
 *
 * Red when: a reference to a chain-backed workflow is counted as an orphan (1); a
 * workflow id the host catalog resolves (a host-pinned id) is counted as an
 * orphan (2); an unknown workflow id stops being an orphan (1, 2); a workflow
 * reference whose ids never resolve while the registry holds workflows is counted
 * as orphans instead of `suspect` (3).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { CollectionDeclaration, ReferenceDeclaration } from '../src/host/dataCatalog.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { _resetChainRegistryForTest, loadWorkflowChainPacks } from '../src/host/workflowChainPackLoader.js';
import { getChainBackedWorkflow, registerChainBackedWorkflow, _resetChainBackedWorkflowsForTest } from '../src/host/chainBackedWorkflows.js';
import { scanOrphans, type CatalogEntryLike, type OrphanScanReport } from '../src/host/orphanScan.js';

const CHAIN_ID = 'test.orphan-scan.chain-backed';
const PINNED_ID = 'test.orphan-scan.host-pinned';

const decl = (references: ReferenceDeclaration[]): CollectionDeclaration => ({
  owner: 'test', description: 'a test store', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: 30 }, references,
});
const put = (s: Storage, ns: string, id: string, row: Record<string, unknown>): Promise<void> => s.kvSet(`hostext:${ns}:${id}`, JSON.stringify(row));
const ref = (r: OrphanScanReport, source: string) => {
  const hit = r.references.find((x) => x.source === source);
  if (!hit) throw new Error(`no result for ${source}`);
  return hit;
};
const entries: CatalogEntryLike[] = [
  { namespace: 't:rev', declaration: decl([{ field: 'workflowId', target: 'wfreg', onDelete: 'cascade' }]) },
  { namespace: 't:budget', declaration: decl([{ field: 'workflowId', target: 'wfreg', onDelete: 'unlink' }]) },
  { namespace: 't:wrongkey', declaration: decl([{ field: 'workflowId', target: 'wfreg', onDelete: 'cascade' }]) },
];

let storage: Storage;
let root: string;
beforeAll(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  root = mkdtempSync(join(tmpdir(), 'owp-orphan-wf-'));
  mkdirSync(join(root, 'p'));
  writeFileSync(join(root, 'p', 'pack.json'), JSON.stringify({
    name: 'vendor.test.orphan-scan', version: '1.0.0', kind: 'workflow-chain', engines: { openwop: '>=1.0.0 <3.0.0' },
    chains: [{
      chainId: CHAIN_ID, version: '1.0.0', label: 'Orphan scan', description: 'fixture',
      parameters: { type: 'object', properties: {} },
      dag: { nodes: [{ id: 'a', typeId: 'core.flow.noop@1.0.0' }], edges: [] },
    }],
  }));
  _resetChainRegistryForTest();
  _resetChainBackedWorkflowsForTest();
  const { errors } = loadWorkflowChainPacks({ roots: [root] });
  if (errors.length) throw new Error(JSON.stringify(errors));
  registerChainBackedWorkflow(CHAIN_ID);
  if (!getChainBackedWorkflow(CHAIN_ID)) throw new Error('chain-backed workflow did not register');

  await storage.kvSet('wfreg:stored-1', JSON.stringify({ workflowId: 'stored-1' }));
  await put(storage, 't:rev', 'r1', { id: 'r1', workflowId: CHAIN_ID });
  await put(storage, 't:rev', 'r2', { id: 'r2', workflowId: 'stored-1' });
  await put(storage, 't:rev', 'r3', { id: 'r3', workflowId: 'wf-gone' });
  await put(storage, 't:budget', 'b1', { id: 'b1', workflowId: CHAIN_ID });
  await put(storage, 't:budget', 'b2', { id: 'b2', workflowId: PINNED_ID });
  // 25 references none of which resolve, while the registry holds workflows.
  for (let i = 0; i < 25; i += 1) await put(storage, 't:wrongkey', `k${i}`, { id: `k${i}`, workflowId: `tenant-A::wf-${i}` });
});
afterAll(async () => {
  _resetChainBackedWorkflowsForTest();
  _resetChainRegistryForTest();
  await storage.close();
  rmSync(root, { recursive: true, force: true });
});

describe('ADR 1181 — workflow references resolve through the runtime registry', () => {
  it('1. a chain-backed workflow (no stored row) is live; an unknown id is still an orphan', async () => {
    const r = await scanOrphans(storage, { entries, rowsPerSource: 100 });
    expect(ref(r, 't:rev')).toMatchObject({ status: 'orphans', checked: 3, orphans: 1, sampleIds: ['r3'] });
    // Without the host catalog, the host-pinned id has nothing to resolve it.
    expect(ref(r, 't:budget')).toMatchObject({ status: 'orphans', checked: 2, orphans: 1, sampleIds: ['b2'] });
  });

  it('2. an id the host workflow catalog resolves is live when the catalog is passed', async () => {
    const asked: string[] = [];
    const workflowCatalog = {
      async getWorkflow(id: string) { asked.push(id); return id === PINNED_ID ? { workflowId: id } : null; },
    };
    const r = await scanOrphans(storage, { entries, rowsPerSource: 100, workflowCatalog });
    expect(ref(r, 't:budget')).toMatchObject({ status: 'clean', orphans: 0 });
    expect(ref(r, 't:rev')).toMatchObject({ status: 'orphans', orphans: 1, sampleIds: ['r3'] });
    // The chain-backed and stored ids never reach the catalog.
    expect(asked).not.toContain(CHAIN_ID);
    expect(asked).not.toContain('stored-1');
  });

  it('3. workflow ids that never resolve while the registry holds workflows are suspect, not orphans', async () => {
    const r = await scanOrphans(storage, { entries, rowsPerSource: 100 });
    expect(ref(r, 't:wrongkey')).toMatchObject({ status: 'suspect', orphans: 0, sampleIds: [] });
  });
});
