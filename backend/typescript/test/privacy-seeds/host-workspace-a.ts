/** ADR 1227 P1 — more host workspace stores: a forgotten-fact hash, a chat
 *  tool summary, a chat display preference, a canvas idempotency row, a kanban
 *  operation receipt and work item, an org the subject created, and their
 *  workspace-root membership index row. */
import { createHash } from 'node:crypto';
import { forgetLearnedFact } from '../../src/host/subjectMemory.js';
import { recordToolSummary } from '../../src/host/chatToolSummaries.js';
import { putUiState } from '../../src/host/uiStateStore.js';
import { createCanvasForTenant } from '../../src/host/canvasSurface.js';
import * as kanban from '../../src/host/kanbanService.js';
import { createMember, createOrg } from '../../src/host/accessControlService.js';
import { personSubject } from '../../src/host/subject.js';
import { canary, subjectEvidence, type Evidence, type PrivacySeed } from './kit.js';

export const hostForgottenFactSeed: PrivacySeed = {
  id: 'host-forgotten-fact',
  owner: 'host',
  covers: ['subject-memory:forgotten'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    // The row holds the subject's memory scope and a HASH of the fact, never its
    // text, so the hash is the probe: random, not a marker, and exported. The
    // content is already in the store's normal form (lower case, one space, no
    // trailing period), so its hash is the plain sha256.
    const content = `prefers tea over coffee ${ctx.probe('subject-memory:forgotten')}`;
    await forgetLearnedFact(tenantId, personSubject(userId), content);
    const probe = createHash('sha256').update(content).digest('hex');
    return [{ namespace: 'subject-memory:forgotten', kind: 'subject', probe } satisfies Evidence];
  },
};

export const hostChatToolSummarySeed: PrivacySeed = {
  id: 'host-chat-tool-summary',
  owner: 'host',
  covers: ['chat:tool-summary'],
  async run(ctx) {
    const ok = await recordToolSummary({
      tenantId: ctx.subject.tenantId, conversationRunId: ctx.probe('tool-summary-run'), callId: 'call-1', turnMessageId: 'm1',
      toolName: 'crm.lookup', summary: `Looked up the account ${ctx.canary('chat:tool-summary')}`, actingUserId: ctx.subject.userId,
    });
    if (!ok) throw new Error('seed tool summary: not recorded');
    return [canary(ctx, 'chat:tool-summary')];
  },
};

/** `tenant-only`: survives the subject erasure, goes at teardown. */
export const hostChatUiStateSeed: PrivacySeed = {
  id: 'host-chat-ui-state',
  owner: 'host',
  covers: ['chat:ui-state'],
  async run(ctx) {
    await putUiState(ctx.subject.tenantId, ctx.subject.userId, 'conversation', ctx.probe('chat:ui-state'), 'collapsed', true);
    return [subjectEvidence(ctx, 'chat:ui-state')];
  },
};

export const hostCanvasIdemSeed: PrivacySeed = {
  id: 'host-canvas-idem',
  owner: 'host',
  covers: ['canvas:idem'],
  async run(ctx) {
    // The cached create result is the canvas view: the subject as owner, and the
    // canvas name (the probe), which the canvas export also returns.
    const c = await createCanvasForTenant(ctx.subject.tenantId, {
      canvasTypeId: 'doc', name: ctx.probe('canvas:idem'), ownerSubject: personSubject(ctx.subject.userId), idempotencyKey: ctx.probe('canvas-idem-key'),
    });
    if (!c.canvasId) throw new Error('seed canvas idem: no id');
    return [subjectEvidence(ctx, 'canvas:idem')];
  },
};

/** The receipt is `tenant-only`: it survives the subject erasure and goes at teardown. The
 *  work item is erased: who asked for it, and what it is started with when that names them. */
export const hostKanbanWorkSeed: PrivacySeed = {
  id: 'host-kanban-work',
  owner: 'host',
  covers: ['kanban:operation-receipt', 'kanban:work-item'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    // An assignment receipt: its stored result holds the previous assignee id.
    const r = await kanban.reserveKanbanOperation(tenantId, 'card.assign', ctx.probe('kanban:operation-receipt'), 'fp-1');
    if (r.kind !== 'claimed') throw new Error(`seed kanban receipt: ${r.kind}`);
    await kanban.completeKanbanOperation(r.receiptId, r.claimToken, { previousAssigneeId: userId, ref: ctx.probe('kanban:operation-receipt') });
    // A work item the subject requested, with run input they supplied.
    const board = await kanban.createBoard({ tenantId, name: 'PRV-5 intake' });
    const made = await kanban.applyBoardCommand({
      type: 'work-items.materialize', tenantId, boardId: board.id,
      scope: { kind: 'prv5.tasks' }, source: { kind: 'prv5.record', id: ctx.probe('work-source') },
      idempotencyKey: ctx.probe('work-idem'), requestedBy: userId,
      items: [{ key: 'k1', title: 'Prepare the brief', columnId: 'todo', input: { note: `call back ${userId} ${ctx.canary('kanban:work-item')}` } }],
    });
    const item = made.workItems[0];
    if (!item) throw new Error('seed kanban work item: none made');
    // The export returns a reference to the item, never its input, so its id is the probe.
    // The canary in the input is still a marker the scan after erasure must not find.
    return [subjectEvidence(ctx, 'kanban:operation-receipt'), { namespace: 'kanban:work-item', kind: 'subject', probe: item.workItemId }];
  },
};

export const hostAccessOrgSeed: PrivacySeed = {
  id: 'host-access-org',
  owner: 'host',
  covers: ['access-orgs'],
  async run(ctx) {
    await createOrg({ tenantId: ctx.subject.tenantId, createdBy: ctx.subject.userId, name: ctx.probe('access-orgs') });
    return [subjectEvidence(ctx, 'access-orgs')];
  },
};

/**
 * PENDING (batch A, harness): a workspace-root membership writes the
 * point-read index row `${tenantId}::${subject}` → memberId. `tenant-only`, so it
 * should outlive the subject erasure and go at teardown. Its member id (a hash
 * of tenant and subject) is the probe: not a marker, and the row holds it.
 * Step 5 reports the collection's TENANT INDEX marker
 * (`hostextidx:access-member-index:<tenant>:<row id>`, `ns=null`) as residue: the
 * marker key embeds the row id, which embeds the subject id, and the step-5
 * `tenant-only` exemption matches by `h.namespace` only, which is null for an
 * index key. Not registered: see PENDING_D2_A.
 */
export const hostAccessMemberIndexSeed: PrivacySeed = {
  id: 'host-access-member-index',
  owner: 'host',
  covers: ['access-member-index'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const m = await createMember({ orgId: tenantId, tenantId, subject: userId, displayName: 'PRV-5 member', roles: ['viewer'] });
    return [{ namespace: 'access-member-index', kind: 'subject', probe: m.memberId } satisfies Evidence];
  },
};
