/**
 * FIWF-3 (grade fix, ADR 1182 P5) — a revision write the collection schema
 * refuses under enforce must fail the seeder, not be swallowed. `recordRevision`
 * catches its own storage failures and returns null; the only thing it rejects
 * with is `HostExtValueSchemaError`, so a `.catch(() => undefined)` at a call
 * site discarded exactly the signal enforce mode exists to raise.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';

vi.mock('../src/host/workflowRevisions.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/host/workflowRevisions.js')>();
  const { HostExtValueSchemaError } = await import('../src/host/hostExtSchema.js');
  return {
    ...real,
    recordRevision: vi.fn(async () => { throw new HostExtValueSchemaError('workflow:revision', '/workflowId', 'minLength'); }),
  };
});

import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { setDurableStorage } from '../src/host/durable/durableStore.js';
import { openStorage } from '../src/storage/index.js';
import { loadWorkflowChainPacks, _resetChainRegistryForTest } from '../src/host/workflowChainPackLoader.js';
import { __resetWorkflowRegistryForTests } from '../src/host/workflowsRegistry.js';
import { HostExtValueSchemaError } from '../src/host/hostExtSchema.js';
import { seedZeroConfigWorkflows } from '../src/host/seedWorkflows.js';

beforeAll(async () => {
  const storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  setDurableStorage(storage);
  _resetChainRegistryForTest();
  __resetWorkflowRegistryForTests();
  loadWorkflowChainPacks({ roots: [join(import.meta.dirname, '../../../examples/workflow-chain-packs')] });
});

describe('FIWF-3 — the seeder does not swallow a schema refusal', () => {
  it('seeding rejects with the typed schema error', async () => {
    await expect(seedZeroConfigWorkflows('tenant-fiwf3')).rejects.toBeInstanceOf(HostExtValueSchemaError);
  });
});
