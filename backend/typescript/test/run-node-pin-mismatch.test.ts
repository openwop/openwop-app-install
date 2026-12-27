/**
 * grade-data D-3 — a definition records the node versions it was built against
 * (ADR 0766 D3 `expandedFrom.nodePins`, D-6 `nodePins`). A run on a host where a
 * loaded node is at a DIFFERENT version is stamped `metadata.nodePinMismatches`
 * (and logged), so it no longer runs, forks and exports silently. The stamp is
 * written once: a fork keeps its parent's record.
 *
 * Every case reads the stamp back from the STORED row (`storage.getRun`), not
 * only from the in-memory object `insertRunWithStartContext` mutated — a stamp
 * applied after the insert would pass the object read and never persist.
 *
 * Breaks it (round-1 probes, witnessed): reporting an honoured pin
 * (8fw2g2-rnp-honoured), a fork re-deriving instead of keeping its parent's
 * record (rnp-fork), and comparing a pin with the PACK's version instead of the
 * node's (KB2WF-6: every pack-node run was recorded as a mismatch).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import { _resetChainRegistryForTest, expandChain, getChain, loadWorkflowChainPacks } from '../src/host/workflowChainPackLoader.js';
import { loadPackFromManifest } from '../src/packs/tarballLoader.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { buildNodeCatalog } from '../src/host/nodeCatalogBuilder.js';
import { restorePack, tombstonePack } from '../src/host/packTombstones.js';
import type { WorkflowDefinition } from '../src/executor/types.js';
import type { RunRecord } from '../src/types.js';

let storage: Storage;
const TYPE = 'test.d3.pinned-node';

beforeAll(async () => {
  storage = await openStorage('memory://');
  getNodeRegistry().register({ typeId: TYPE, version: '1.2.0', async execute() { return { status: 'success', outputs: {} }; } });
});

const def = (metadata: Record<string, unknown>): WorkflowDefinition => ({
  workflowId: 'wf.d3', nodes: [{ nodeId: 'n1', typeId: TYPE }], edges: [], metadata,
});
const run = (runId: string, metadata: Record<string, unknown> = {}): RunRecord => {
  const now = new Date().toISOString();
  return { runId, workflowId: 'wf.d3', tenantId: 't-d3', status: 'running', inputs: {}, metadata, configurable: {}, createdAt: now, updatedAt: now };
};
/** The stamp as PERSISTED, read back from storage. */
const storedStamp = async (runId: string): Promise<unknown> => (await storage.getRun(runId))?.metadata.nodePinMismatches;

describe('run-start node pin check (grade-data D-3)', () => {
  it('stamps a chain-expansion pin the loaded module does not honour', async () => {
    const r = run('r-d3-1');
    await insertRunWithStartContext(storage, r, { admission: { plan: 'exempt:test-fixture' }, definition: def({ expandedFrom: { nodePins: { [TYPE]: '1.1.0' } } }) });
    expect(r.metadata?.nodePinMismatches).toEqual([{ typeId: TYPE, pinned: '1.1.0', installed: '1.2.0' }]);
    expect(await storedStamp('r-d3-1')).toEqual([{ typeId: TYPE, pinned: '1.1.0', installed: '1.2.0' }]);
  });

  it('reads a direct definition\'s nodePins too, and stays silent when the pin is honoured', async () => {
    const miss = run('r-d3-2');
    await insertRunWithStartContext(storage, miss, { admission: { plan: 'exempt:test-fixture' }, definition: def({ nodePins: { [TYPE]: '1.0.0' } }) });
    expect(await storedStamp('r-d3-2')).toEqual([{ typeId: TYPE, pinned: '1.0.0', installed: '1.2.0' }]);
    const ok = run('r-d3-3');
    await insertRunWithStartContext(storage, ok, { admission: { plan: 'exempt:test-fixture' }, definition: def({ nodePins: { [TYPE]: '1.2.0' } }) });
    expect(ok.metadata?.nodePinMismatches).toBeUndefined();
    // Positive control for the read-back: the row exists, it just carries no stamp.
    expect((await storage.getRun('r-d3-3'))?.runId).toBe('r-d3-3');
    expect(await storedStamp('r-d3-3')).toBeUndefined();
  });

  it('a fork keeps the parent\'s record verbatim', async () => {
    const parentRecord = [{ typeId: TYPE, pinned: '0.9.0', installed: '1.1.0' }];
    const fork = run('r-d3-4', { nodePinMismatches: parentRecord });
    await insertRunWithStartContext(storage, fork, { admission: { plan: 'exempt:test-fixture' }, definition: def({ nodePins: { [TYPE]: '1.1.0' } }), derivedFromRun: true });
    expect(fork.metadata?.nodePinMismatches).toEqual(parentRecord);
    expect(await storedStamp('r-d3-4')).toEqual([{ typeId: TYPE, pinned: '0.9.0', installed: '1.1.0' }]);
  });
});

describe('a pin is compared with the node\'s own version, not its pack\'s (KB2WF-6)', () => {
  const REPO_ROOT = join(import.meta.dirname, '../../..');
  const DRAIN = 'feature.kb.nodes.reindex-drain';
  const insert = async (runId: string, definition: WorkflowDefinition): Promise<unknown> => {
    await insertRunWithStartContext(storage, { ...run(runId), workflowId: definition.workflowId }, { admission: { plan: 'exempt:test-fixture' }, definition });
    expect((await storage.getRun(runId))?.runId, 'the row exists').toBe(runId);
    return storedStamp(runId);
  };

  it('a real in-tree chain whose node and pack versions differ records no mismatch', async () => {
    const packDir = join(REPO_ROOT, 'packs', 'feature.kb.nodes');
    const manifest = JSON.parse(readFileSync(join(packDir, 'pack.json'), 'utf8')) as { version: string; nodes: Array<{ typeId: string; version: string }> };
    const nodeVersion = manifest.nodes.find((n) => n.typeId === DRAIN)!.version;
    expect(nodeVersion, 'the case needs a pack whose version is not its node\'s').not.toBe(manifest.version);
    await loadPackFromManifest(packDir);
    // The real loaded module, not a refusal stub, and its pack version is untouched.
    const loaded = getNodeRegistry().get(DRAIN);
    expect(loaded?.executionRefusal).toBeUndefined();
    expect(loaded).toMatchObject({ version: manifest.version, nodeVersion, packOrigin: { packVersion: manifest.version } });

    _resetChainRegistryForTest();
    loadWorkflowChainPacks({ roots: [join(REPO_ROOT, 'examples', 'workflow-chain-packs')] });
    const definition = expandChain(getChain('kb.reindex')!.chain, { params: { orgId: 'o-1', collectionId: 'c-1' } });
    const expanded = definition.metadata?.expandedFrom as { nodePins?: Record<string, string> } | undefined;
    expect(expanded?.nodePins?.[DRAIN], 'the chain really pins this node').toBe(nodeVersion);
    expect(await insert('r-kb2-1', definition)).toBeUndefined();

    // Control: the same loaded node IS reported when the pin names another version,
    // and what is reported as installed is the node's version.
    expect(await insert('r-kb2-2', def({ nodePins: { [DRAIN]: '0.9.0' } }))).toEqual([{ typeId: DRAIN, pinned: '0.9.0', installed: nodeVersion }]);
    expect(await insert('r-kb2-3', def({ nodePins: { [DRAIN]: manifest.version } })), 'the pack\'s version is not the node\'s').toEqual([{ typeId: DRAIN, pinned: manifest.version, installed: nodeVersion }]);
  });

  it('the node catalog shows a loaded node at its own version after its pack is tombstoned', async () => {
    const packDir = join(REPO_ROOT, 'packs', 'feature.kb.nodes');
    const manifest = JSON.parse(readFileSync(join(packDir, 'pack.json'), 'utf8')) as { version: string; nodes: Array<{ typeId: string; version: string }> };
    const nodeVersion = manifest.nodes.find((n) => n.typeId === DRAIN)!.version;
    expect(nodeVersion).not.toBe(manifest.version);
    await loadPackFromManifest(packDir);
    initHostExtPersistence(storage);
    await tombstonePack('feature.kb.nodes', 'test');
    try {
      const row = buildNodeCatalog().find((n) => n.typeId === DRAIN);
      // `local`: the manifest row is skipped, so this row is what a template's pin meets.
      expect(row).toMatchObject({ source: 'local', version: nodeVersion });
      // A host node has no version of its own beyond the registered one.
      expect(buildNodeCatalog().find((n) => n.typeId === TYPE)).toMatchObject({ source: 'local', version: '1.2.0' });
    } finally {
      await restorePack('feature.kb.nodes');
    }
  });
});
