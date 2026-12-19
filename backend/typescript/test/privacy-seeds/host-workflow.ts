/** ADR 1227 P1 — host workflow stores: a budget, a debug pin, an eval set and
 *  an eval result, and a revision the subject saved; and a compensation
 *  obligation they started, with a reason that names them. */
import { putWorkflowBudget } from '../../src/host/workflowBudgets.js';
import { putDebugPin } from '../../src/host/workflowDebugPins.js';
import { newEvalResultRow, putEvalResult, putEvalSet, validateEvalSetBody } from '../../src/host/workflowEvalSets.js';
import { recordRevision } from '../../src/host/workflowRevisions.js';
import { recordObligation, resolveObligation } from '../../src/host/compensationLedger.js';
import { canary, subjectEvidence, type PrivacySeed } from './kit.js';

export const hostWorkflowSeed: PrivacySeed = {
  id: 'host-workflow',
  owner: 'host',
  covers: ['workflow:budget', 'workflow:debug-pin', 'workflow:eval-set', 'workflow:eval-result', 'workflow:revision'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    await putWorkflowBudget(tenantId, ctx.probe('workflow:budget'), { dailyUsd: 5, hardCap: true, updatedBy: userId });
    // A pin is debug state the subject made; its output may quote them, so the
    // eraser deletes it.
    await putDebugPin({ tenantId, workflowId: ctx.probe('pin-workflow'), nodeId: 'n1', output: { text: `draft reply ${ctx.canary('workflow:debug-pin')}` }, createdBy: userId });
    const workflowId = ctx.probe('eval-workflow');
    const evalSetId = 'es1';
    await putEvalSet(validateEvalSetBody(
      { name: ctx.probe('workflow:eval-set'), cases: [{ caseId: 'c1', assertions: [{ kind: 'status', value: 'completed' }] }] },
      { tenantId, workflowId, evalSetId, createdBy: userId },
    ));
    await putEvalResult(newEvalResultRow({ tenantId, workflowId, evalSetId, resultId: ctx.probe('workflow:eval-result'), revisionHash: 'h1', caseIds: ['c1'], startedBy: userId }));
    const rev = await recordRevision(tenantId, { workflowId: ctx.probe('workflow:revision'), nodes: [{ nodeId: 'a', typeId: 'core.noop' }], edges: [], metadata: { name: 'Weekly report' } }, { createdBy: userId });
    if (!rev) throw new Error('seed workflow revision: not recorded');
    return [
      subjectEvidence(ctx, 'workflow:budget'),
      canary(ctx, 'workflow:debug-pin'),
      subjectEvidence(ctx, 'workflow:eval-set'),
      subjectEvidence(ctx, 'workflow:eval-result'),
      subjectEvidence(ctx, 'workflow:revision'),
    ];
  },
};

export const hostCompensationSeed: PrivacySeed = {
  id: 'host-compensation',
  owner: 'host',
  covers: ['compensation:obligation'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const o = await recordObligation({
      tenantId, runId: ctx.probe('compensation-run'), forwardLogicalInvocationId: 'inv-1', compensationOrdinal: 1,
      effectKind: 'payment', shape: 'forward-effect', resultDigest: 'r1', contractDigest: 'c1',
    });
    // The operator's reason names the person the refund is owed to: the export
    // returns reasons that name them, and the eraser redacts every reason.
    await resolveObligation({
      tenantId, inverseActionId: o.inverseActionId, to: 'started', startedBy: userId,
      reason: `refund owed to ${userId} ${ctx.canary('compensation:obligation')}`,
    });
    return [canary(ctx, 'compensation:obligation')];
  },
};
