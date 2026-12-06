/**
 * Data A+ assessment RI-3 — a CRM erasure redacts the member who created a task
 * and the member who performed a contact merge. Both rows stay (they are the
 * org's records); only the person's id goes.
 *
 * Red when: an erased member's id survives in `task.createdBy` or in
 * `merge-event.actor` (1), or in a segment's `createdBy` or a company merge's
 * `actor` (2); another member's id is touched (1, 2).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';
import { createTask, getTask } from '../src/features/crm/entities/tasks.js';
import { recordMergeEvent, listMergeEvents } from '../src/features/crm/crmMergeEventsService.js';
import { eraseCrmTaskAssignees, ERASED_VALUE } from '../src/features/crm/erasure.js';
import { createSegment, listSegments } from '../src/features/crm/segmentsService.js';
import { recordCompanyMergeEvent, listCompanyMergeEvents } from '../src/features/crm/crmCompanyMergeEventsService.js';

const validators = { validateDeal: async () => true, validateCompany: async () => true, validateContact: async () => true };

describe('RI-3 — CRM erasure reaches task creators and merge actors', () => {
  beforeAll(async () => { initHostExtPersistence(await openStorage('memory://')); });

  it('1. redacts the erased member, keeps the rows and other members', async () => {
    const T = `t-ri3-${Date.now().toString(36)}`;
    const mine = await createTask({ tenantId: T, orgId: T, title: 'mine', createdBy: 'user:erase-me', validators });
    const theirs = await createTask({ tenantId: T, orgId: T, title: 'theirs', createdBy: 'user:keep-me', validators });
    await recordMergeEvent({ tenantId: T, survivorId: 'c1', sourceId: 'c2', filledFields: {}, absorbedIdentifiers: [], refIds: {} as Parameters<typeof recordMergeEvent>[0]['refIds'], actor: 'user:erase-me' });
    await recordMergeEvent({ tenantId: T, survivorId: 'c3', sourceId: 'c4', filledFields: {}, absorbedIdentifiers: [], refIds: {} as Parameters<typeof recordMergeEvent>[0]['refIds'], actor: 'user:keep-me' });

    await eraseCrmTaskAssignees(T, 'user:erase-me');

    expect((await getTask(T, T, mine.taskId))?.createdBy).toBe(ERASED_VALUE);
    expect((await getTask(T, T, theirs.taskId))?.createdBy).toBe('user:keep-me');
    const actors = (await listMergeEvents(T)).map((e) => e.actor).sort();
    expect(actors).toEqual([ERASED_VALUE, 'user:keep-me'].sort());
  });

  it('2. RI-2: the acting member in segments and company merges is redacted by the same eraser', async () => {
    const T = `t-ri2-${Date.now().toString(36)}`;
    await createSegment({ tenantId: T, name: 'mine', filters: [], createdBy: 'user:erase-me' });
    await createSegment({ tenantId: T, name: 'theirs', filters: [], createdBy: 'user:keep-me' });
    await recordCompanyMergeEvent({ tenantId: T, orgId: T, survivorId: 'co1', sourceId: 'co2', filledFields: {}, absorbedTags: [], absorbedCustomFields: {}, refIds: {} as Parameters<typeof recordCompanyMergeEvent>[0]['refIds'], actor: 'user:erase-me' });
    await eraseCrmTaskAssignees(T, 'user:erase-me');
    expect((await listSegments(T)).map((x) => x.createdBy).sort()).toEqual([ERASED_VALUE, 'user:keep-me'].sort());
    // Census wave E (ADR 0464 §9) — a company merge's member actor takes the member marker.
    expect((await listCompanyMergeEvents(T)).map((e) => e.actor)).toEqual([ERASED_USER_REF]);
  });
});
