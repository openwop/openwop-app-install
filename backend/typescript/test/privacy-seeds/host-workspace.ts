/** ADR 1227 P1 — host workspace stores: the subject's org membership, a board
 *  and a card, a scheduled job, a memory note, a knowledge binding and a canvas. */
import * as kanban from '../../src/host/kanbanService.js';
import { registerJob } from '../../src/host/schedulingService.js';
import { addSubjectNote } from '../../src/host/subjectMemory.js';
import { setSubjectKnowledge } from '../../src/host/subjectKnowledge.js';
import { createCanvasForTenant, snapshotCanvas } from '../../src/host/canvasSurface.js';
import { createMember, createOrg, deactivateMember } from '../../src/host/accessControlService.js';
import { personSubject } from '../../src/host/subject.js';
import { seedMembersPath } from '../helpers/seedMember.js';
import { canary, expectStatus, subjectEvidence, type PrivacySeed } from './kit.js';

export const hostMembersSeed: PrivacySeed = {
  id: 'host-members',
  owner: 'host',
  covers: ['access-members'],
  async run(ctx) {
    const { orgId, userId, email } = ctx.subject;
    const r = await ctx.admin.post(seedMembersPath(orgId), { displayName: ctx.canary('access-members'), subject: userId, email, roles: ['viewer'] });
    expectStatus('seed member', r, 201);
    return [canary(ctx, 'access-members')];
  },
};

/** ADR 0815 D7 — in a second org: in the subject's own, `hostMembersSeed` keeps them active. */
export const hostDeactivatedMembersSeed: PrivacySeed = {
  id: 'host-deactivated-members',
  owner: 'host',
  covers: ['access-deactivated-members'],
  async run(ctx) {
    const { tenantId, userId, email } = ctx.subject;
    const { orgId } = await createOrg({ tenantId, createdBy: 'user:privacy-seed', name: ctx.probe('access-deactivated-members') });
    const m = await createMember({ tenantId, orgId, subject: userId, email, displayName: ctx.canary('access-deactivated-members') });
    if (!(await deactivateMember(m.memberId))) throw new Error('seed: the member was not deactivated');
    return [canary(ctx, 'access-deactivated-members')];
  },
};

export const hostKanbanSeed: PrivacySeed = {
  id: 'host-kanban',
  owner: 'host',
  covers: ['kanban:board', 'kanban:card'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const board = await kanban.createBoard({ tenantId, name: ctx.probe('kanban:board'), ownerUserId: userId });
    await kanban.createCard({
      boardId: board.id, columnId: 'todo', title: 'Follow up', description: `call back ${ctx.canary('kanban:card')}`,
      createdBy: userId, assigneeId: userId,
    });
    return [subjectEvidence(ctx, 'kanban:board'), canary(ctx, 'kanban:card')];
  },
};

export const hostSchedulerSeed: PrivacySeed = {
  id: 'host-scheduler',
  owner: 'host',
  covers: ['scheduler:job'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    // Disabled at creation: the booted app runs its scheduler, and the seed must
    // not start runs. Erasure reaches a disabled job the same way.
    const r = await registerJob({ jobId: ctx.probe('scheduler:job'), tenantId, cronExpr: '0 0 1 1 *', ownerUserId: userId, enabled: false });
    if (!r.ok) throw new Error(`seed job: ${r.error.code}`);
    return [subjectEvidence(ctx, 'scheduler:job')];
  },
};

export const hostMemorySeed: PrivacySeed = {
  id: 'host-memory',
  owner: 'host',
  covers: ['subject-memory:note', 'subject-knowledge'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    await addSubjectNote(tenantId, personSubject(userId), `prefers mornings ${ctx.canary('subject-memory:note')}`);
    await setSubjectKnowledge(tenantId, personSubject(userId), { collectionIds: [ctx.probe('subject-knowledge')] });
    return [canary(ctx, 'subject-memory:note'), subjectEvidence(ctx, 'subject-knowledge')];
  },
};

export const hostCanvasSeed: PrivacySeed = {
  id: 'host-canvas',
  owner: 'host',
  covers: ['canvas', 'canvas:version'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const c = await createCanvasForTenant(tenantId, { canvasTypeId: 'doc', name: ctx.probe('canvas'), ownerSubject: personSubject(userId) });
    if (!c.canvasId) throw new Error('seed canvas: no id');
    // The version export lists ids, not state, so the probe is the canvas id.
    await snapshotCanvas({ tenantId, canvasId: ctx.probe('canvas:version'), state: { v: 1 }, version: 1 }, userId, { force: true });
    return [subjectEvidence(ctx, 'canvas'), subjectEvidence(ctx, 'canvas:version')];
  },
};
