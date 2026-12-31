/**
 * ADR 1377 — a test's rollback that cannot go to review yet, because the page has a draft with
 * somebody's changes. The page still shows the version that lost, so people are told once, the
 * test says it (`promotion.rollbackHeld`), and the sweep goes on when the draft is gone.
 * Who asked for it is not here but in the page's receipt (`askedBy`): the review names them from there.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { getExperimentRow, mutateExperimentRow } from '../../host/experiments/store.js';
import { tellPublishers } from './publisherNotice.js';
import type { Page } from './cmsService.js';

export const ROLLBACK_HELD_NOTICE = 'cms.rollback-held';
export interface HeldRollback { tenantId: string; orgId: string; pageId: string; experimentId: string; draftId: string; at: string; changed?: boolean; told?: boolean }
const keyOf = (h: Pick<HeldRollback, 'tenantId' | 'experimentId'>): string => `${encodeURIComponent(h.tenantId)}/${encodeURIComponent(h.experimentId)}`;
export const heldRollbacks = new DurableCollection<HeldRollback>('cms:rollback-held', keyOf);
declareCollection('cms:rollback-held', {
  owner: 'cms', description: "A test's rollback that waits for a page's draft to be published or discarded: tenant, org, page, test and draft", tenantKey: 'field', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'removed by the sweep once the draft is gone, or its page is' },
  schema: {
    type: 'object', additionalProperties: false,
    required: ['tenantId', 'orgId', 'pageId', 'experimentId', 'draftId', 'at'],
    properties: {
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      pageId: { type: 'string', minLength: 1 },
      experimentId: { type: 'string', minLength: 1 },
      draftId: { type: 'string', minLength: 1 },
      at: { type: 'string', minLength: 1 },
      changed: { type: 'boolean' },
      told: { type: 'boolean' },
    },
  },
});

/** Says it on the test and to people. A stop on the way is made good by the next sweep. */
export async function tellHeld(held: HeldRollback, pageTitle: string): Promise<void> {
  if (held.told) return;
  const { tenantId, orgId, experimentId, at, changed } = held;
  const pageId = changed ? held.pageId : held.draftId;
  await mutateExperimentRow(tenantId, orgId, experimentId, (e) => (e.promotion ? { ...e, promotion: { ...e.promotion, rollbackHeld: { at, pageId, ...(changed ? { changed } : {}) } } } : null));
  const test = await getExperimentRow(tenantId, orgId, experimentId);
  const why = changed
    ? 'the page has been changed since, so the earlier version was not put back over those changes. Open the page: the earlier version is in its History.'
    : 'the page has a draft with other changes, so the earlier version cannot go to review. Publish or discard that draft. If you discard it, the rollback goes on by itself.';
  if (await tellPublishers({ tenantId, orgId, pageId }, test?.createdBy, {
    once: `rollback-${changed ? 'changed' : 'held'}-${experimentId}`, type: ROLLBACK_HELD_NOTICE,
    title: `${changed ? 'Not put back' : 'Still showing the version that lost'}: ${pageTitle}`, message: `The test “${test?.name ?? ''}” was rolled back, but ${why}`,
  })) await heldRollbacks.put({ ...held, told: true });
}

export async function holdRollback(page: Page, experimentId: string, draftId: string): Promise<void> {
  const { tenantId, orgId, pageId } = page;
  const held: HeldRollback = { tenantId, orgId, pageId, experimentId, draftId, at: new Date().toISOString() };
  await tellHeld(await heldRollbacks.putIfAbsent(held) ? held : await heldRollbacks.get(keyOf(held)) ?? held, page.title);
}

/** The draft is gone, but the page no longer says what the test put there: a person's words are not written over. */
export async function holdChanged(held: HeldRollback, pageTitle: string): Promise<void> {
  const { told: _before, ...rest } = held;
  const next: HeldRollback = held.changed ? held : { ...rest, changed: true };
  if (!held.changed) await heldRollbacks.put(next);
  await tellHeld(next, pageTitle);
}

export async function endHold(tenantId: string, orgId: string, experimentId: string): Promise<void> {
  const key = keyOf({ tenantId, experimentId });
  if (!await heldRollbacks.get(key)) return;
  await mutateExperimentRow(tenantId, orgId, experimentId, (e) => {
    if (!e.promotion?.rollbackHeld) return null;
    const { rollbackHeld: _over, ...promotion } = e.promotion;
    return { ...e, promotion };
  });
  await heldRollbacks.delete(key);
}
