/** ADR 1227 P2 — seeds for documents, prompts, goals, proposals and strategy.
 *  Each writes through the feature's own service, as the subject. Free text that
 *  stays with the org after erasure (a document's content, a strategy's title) holds
 *  only the probe, so its evidence is `subject`; a store whose eraser deletes the
 *  subject's row (a private prompt's body, a goal) holds the canary. */
import { addVersion, createDocument, createTemplate } from '../../src/features/documents/documentsService.js';
import { createEntry } from '../../src/features/prompts/promptLibraryService.js';
import { createGoal } from '../../src/features/goals/goalsService.js';
import { createProposalFromAcceptedPattern } from '../../src/features/proposals/proposalsService.js';
import { createStrategy } from '../../src/features/strategy/strategyService.js';
import { canary, subjectEvidence, type PrivacySeed } from './kit.js';

export const documentsSeed: PrivacySeed = {
  id: 'documents',
  owner: 'documents',
  covers: ['documents:doc', 'documents:version', 'documents:template'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const doc = await createDocument({
      tenantId, orgId, title: ctx.probe('documents:doc'), kind: 'memo', createdBy: userId,
      provenance: { producedBy: { kind: 'user', id: userId } },
    });
    await addVersion(tenantId, orgId, doc.documentId, { content: ctx.probe('documents:version'), producedBy: { kind: 'user', id: userId } });
    await createTemplate({ tenantId, orgId, name: ctx.probe('documents:template'), kind: 'memo', promptBody: 'Write a memo.', createdBy: userId });
    return [subjectEvidence(ctx, 'documents:doc'), subjectEvidence(ctx, 'documents:version'), subjectEvidence(ctx, 'documents:template')];
  },
};

export const promptsSeed: PrivacySeed = {
  id: 'prompts',
  owner: 'prompts',
  covers: ['prompts:entry', 'prompts:entry-version'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    // A private entry is the subject's alone, so the eraser deletes it and its body.
    await createEntry(tenantId, orgId, userId, {
      name: ctx.probe('prompts:entry'), visibility: 'private',
      template: { kind: 'user', text: `Draft a note. ${ctx.canary('prompts:entry-version')}` },
    });
    return [subjectEvidence(ctx, 'prompts:entry'), canary(ctx, 'prompts:entry-version')];
  },
};

export const goalsSeed: PrivacySeed = {
  id: 'goals',
  owner: 'goals',
  covers: ['goals'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    await createGoal({
      objective: `Ship the report ${ctx.canary('goals')}`,
      completion: { check: 'verifier', verifierRef: 'prv5:goal' }, continuation: { mode: 'manual' }, bounds: { maxLoopIterations: 3 },
      owner: { tenant: tenantId, principal: userId },
    });
    return [canary(ctx, 'goals')];
  },
};

export const proposalsSeed: PrivacySeed = {
  id: 'proposals',
  owner: 'proposals',
  covers: ['proposals'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    await createProposalFromAcceptedPattern(tenantId, {
      suggestionId: ctx.probe('proposals'), toolSequence: ['openwop:echo'], count: 3, exampleRunIds: [],
    }, userId);
    return [subjectEvidence(ctx, 'proposals')];
  },
};

export const strategySeed: PrivacySeed = {
  id: 'strategy',
  owner: 'strategy',
  covers: ['strategy:record'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await createStrategy(tenantId, orgId, userId, { title: ctx.probe('strategy:record'), ownerUserId: userId });
    return [subjectEvidence(ctx, 'strategy:record')];
  },
};
