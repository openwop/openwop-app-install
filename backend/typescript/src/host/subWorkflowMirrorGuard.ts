/**
 * The parent-side mirror of a sub-workflow child's gate is NOT a decision point.
 *
 * When a `core.subWorkflow` child stops at an approval or clarification, the node
 * returns `{status:'suspended', interrupt:{kind: <child's kind>, data:{childRunId,
 * childInterruptNodeId, childStatus}}}` (`bootstrap/nodes.ts`), and the executor opens
 * an ordinary interrupt of that kind on the PARENT. Only the host resolves it, when the
 * child has finished (`joinFinishedChildren`, `dispatchWaitAll.ts`). Before this guard,
 * any approver could resolve that mirror directly: the executor's native resume
 * marked the node completed with `{output: resumeValue}`, without the child's
 * outcome and without `outputMapping`, so the parent ran on as if the child had
 * finished while the child still waited at its own gate. A person could thereby
 * fabricate the result of a step they were never asked to approve.
 *
 * So every human and MCP resolve lane refuses it, before any claim. The real gate,
 * the child's, stays decidable, and cancel still works.
 *
 * Precision: the data marker alone could be authored on a `core.interrupt`, so the
 * refusal also requires the named child run to exist with `parentRunId` equal to
 * this interrupt's run.
 */
import { OpenwopError } from '../types.js';
import type { Storage } from '../storage/storage.js';

/** Marks the parent's wait, so the host re-runs the step instead of completing it (ADR 0964
 *  D3). In a looping run a later round's stored key ends in `#v<round>`. */
export const SUBWORKFLOW_WAIT_KEY = 'subworkflow-child';

interface MirrorShape { childRunId?: unknown; childInterruptNodeId?: unknown; childStatus?: unknown; __resumeKey?: unknown }

/** The child a parent's wait names, or null when this is not such a wait. A wait opened
 *  before the marker existed is known by its shape. The caller checks the child is real. */
export function subWorkflowChildOf(interrupt: { data?: unknown }): string | null {
  const d = (interrupt.data ?? {}) as MirrorShape;
  if (typeof d.childRunId !== 'string' || !d.childRunId || typeof d.childStatus !== 'string') return null;
  const marked = typeof d.__resumeKey === 'string' && d.__resumeKey.split('#')[0] === SUBWORKFLOW_WAIT_KEY;
  return marked || 'childInterruptNodeId' in d ? d.childRunId : null;
}

export async function assertNotSubWorkflowMirror(
  storage: Pick<Storage, 'getRun'>,
  interrupt: { runId: string; data?: unknown },
): Promise<void> {
  const childRunId = subWorkflowChildOf(interrupt);
  if (!childRunId) return;
  const child = await storage.getRun(childRunId);
  if (!child || child.parentRunId !== interrupt.runId) return;
  throw new OpenwopError(
    'conflict',
    'This step is waiting on a sub-workflow\'s own gate. Decide that gate in the sub-workflow run; this one cannot be resolved directly.',
    409,
    { reason: 'subworkflow_child_mirror', childRunId },
  );
}
