/**
 * Run ONE node in a REAL sub-workflow: a stored parent run with the given metadata, then
 * `dispatchSubWorkflow`, so the child gets exactly the stamps the host writes. The app must
 * be booted (storage and node packs).
 */
import { randomUUID } from 'node:crypto';
import { hostExtStorage } from '../../src/host/hostExtPersistence.js';
import { registerWorkflow } from '../../src/host/workflowsRegistry.js';
import { dispatchSubWorkflow } from '../../src/executor/subWorkflowDispatcher.js';
import { executeRun } from '../../src/executor/executor.js';
import type { HostAdapterSuite } from '../../src/host/index.js';

export async function stepInSubWorkflow(
  tenantId: string,
  parentMetadata: Record<string, unknown>,
  typeId: string,
  inputs: Record<string, unknown> = {},
): Promise<{ status: string; outputs: Record<string, unknown> | undefined; childRunId: string }> {
  const now = new Date().toISOString();
  const parentRunId = randomUUID();
  await hostExtStorage().insertRun({ runId: parentRunId, workflowId: 'wf.step.parent', tenantId, status: 'running', inputs: {}, metadata: parentMetadata, configurable: {}, createdAt: now, updatedAt: now });
  const childWorkflowId = `wf.step.${randomUUID()}`;
  registerWorkflow({ workflowId: childWorkflowId, nodes: [{ nodeId: 'step', typeId, inputs }], edges: [] });
  const out = await dispatchSubWorkflow({ parentRunId, parentTenantId: tenantId, childWorkflowId, parentNodeId: 'call' });
  const done = (await hostExtStorage().listEvents(out.childRunId)).find((e) => e.type === 'node.completed' && e.nodeId === 'step');
  return { status: out.childStatus, outputs: (done?.payload as { outputs?: Record<string, unknown> } | undefined)?.outputs, childRunId: out.childRunId };
}

/** Run ONE node in a run of its own with the given metadata, as the host stores it. */
export async function stepInRun(
  policyResolver: HostAdapterSuite['providerPolicyResolver'],
  tenantId: string,
  metadata: Record<string, unknown>,
  typeId: string,
  inputs: Record<string, unknown> = {},
): Promise<string> {
  const now = new Date().toISOString();
  const run = { runId: randomUUID(), workflowId: `wf.step.${randomUUID()}`, tenantId, status: 'pending' as const, inputs: {}, metadata, configurable: {}, createdAt: now, updatedAt: now };
  const definition = { workflowId: run.workflowId, nodes: [{ nodeId: 'step', typeId, inputs }], edges: [] };
  registerWorkflow(definition);
  await hostExtStorage().insertRun(run);
  await executeRun(hostExtStorage(), run, definition, { policyResolver });
  return run.runId;
}

/** Why a run's step failed, or `undefined` when it did not. */
export async function stepFailure(runId: string): Promise<string | undefined> {
  const failed = (await hostExtStorage().listEvents(runId)).find((e) => e.type === 'node.failed');
  return (failed?.payload as { error?: { message?: string } } | undefined)?.error?.message;
}
