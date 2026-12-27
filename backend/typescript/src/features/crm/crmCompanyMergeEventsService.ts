/**
 * CRM COMPANY merge-event audit (GEN-7) — the company-side sibling of the ADR 0264
 * contact merge-event (`crmMergeEventsService.ts`). A durable snapshot of what each
 * company merge did: which survivor scalar fields it filled, which tags + customField
 * keys it absorbed, and the source's deal/task/activity refs captured PRE-merge. It
 * makes company merges auditable and is the substrate `unmergeCompanies` replays.
 *
 * A SEPARATE collection (not a generalized `MergeEvent`): the contact event has
 * required contact-shaped fields (identifiers, `ContactRefIds`); companies carry
 * tags/customFields/no-identifiers. This is the sibling-entity pattern (like
 * `mergeCompanies` mirrors `mergeContacts`), not a second system. Capture is
 * best-effort — a snapshot failure must never fail the already-committed merge.
 */
import { declareCollection } from '../../host/dataCatalog.js';
import { randomUUID } from 'node:crypto';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { tombstoneSubjectFields } from '../../host/subjectFieldTombstone.js';
import type { CompanyRefIds } from './entities/activities.js';

export interface CompanyMergeEvent {
  mergeEventId: string;
  tenantId: string;
  orgId: string;
  survivorId: string;
  sourceId: string;
  /** survivor scalar fields the merge filled (were blank) → the value taken from source (e.g. domain, industry). */
  filledFields: Record<string, string>;
  /** tags added to the survivor by the merge (present on source, absent on survivor). */
  absorbedTags: string[];
  /** customField key → the value the merge wrote onto the survivor (keys the survivor gained from source). */
  absorbedCustomFields: Record<string, string | number | boolean>;
  /** the source's deal/task/activity ids captured PRE-merge — the exact refs an unmerge restores. */
  refIds: CompanyRefIds;
  actor: string;
  mergedAt: string;
  /** set once an unmerge has consumed this event (idempotency + audit trail). */
  unmergedAt?: string;
}

// `tenantOf` for the tenant-scoped list read (matches the contact sibling) + GEN-6 teardown reach.
const store = new DurableCollection<CompanyMergeEvent>('crm:company-merge-event', (e) => e.mergeEventId, undefined, (e) => e.tenantId);
declareCollection('crm:company-merge-event', { // ADR 1169 P2
  owner: 'crm', description: 'An audit snapshot of one company merge: survivor, source, fields, tags and refs absorbed, and the acting user', tenantKey: 'indexed', pii: ['actor'], erasure: 'eraser', eraser: 'eraseCrmTaskAssignees', retention: { kind: 'permanent', reason: 'the substrate an unmerge replays; no code deletes it' },
});

/** Census wave E (ADR 0464 §9, user decision 2026-11-26) — the member who ran a merge is
 *  erased: `actor` becomes the erased marker and the event is kept as the merge audit (an
 *  unmerge still reads its refs). Called by `eraseCrmTaskAssignees`. */
export async function eraseCompanyMergeEventActors(tenantId: string, forms: ReadonlySet<string>): Promise<number> {
  return tombstoneSubjectFields(store, (e) => e.mergeEventId, tenantId, forms, ['actor']);
}

export async function recordCompanyMergeEvent(input: {
  tenantId: string; orgId: string; survivorId: string; sourceId: string;
  filledFields: Record<string, string>; absorbedTags: string[];
  absorbedCustomFields: Record<string, string | number | boolean>; refIds: CompanyRefIds; actor: string;
}): Promise<void> {
  try {
    await store.put({
      mergeEventId: `cmerge:${randomUUID()}`,
      tenantId: input.tenantId,
      orgId: input.orgId,
      survivorId: input.survivorId,
      sourceId: input.sourceId,
      filledFields: input.filledFields,
      absorbedTags: input.absorbedTags,
      absorbedCustomFields: input.absorbedCustomFields,
      refIds: input.refIds,
      actor: input.actor,
      mergedAt: new Date().toISOString(),
    });
  } catch {
    /* best-effort — the merge already committed; a lost audit row must not fail it */
  }
}

/** Company merge events for a tenant (newest first) — the auditability read. */
export async function listCompanyMergeEvents(tenantId: string, limit = 100): Promise<CompanyMergeEvent[]> {
  return (await store.listForTenantIndexed(tenantId)).sort((a, b) => b.mergedAt.localeCompare(a.mergedAt)).slice(0, limit);
}

export async function getCompanyMergeEvent(tenantId: string, mergeEventId: string): Promise<CompanyMergeEvent | null> {
  const ev = await store.get(mergeEventId);
  return ev && ev.tenantId === tenantId ? ev : null;
}

/** Stamp an event consumed (idempotency: a second unmerge no-ops on `unmergedAt`). */
export async function consumeCompanyMergeEvent(tenantId: string, mergeEventId: string): Promise<void> {
  const ev = await store.get(mergeEventId);
  if (ev && ev.tenantId === tenantId && !ev.unmergedAt) {
    await store.put({ ...ev, unmergedAt: new Date().toISOString() });
  }
}

/** ADR 1170 P2 — the read half of `scrubCompanyMergeActor`: the company merges
 *  this person performed (which companies, when, undone or not). The filled
 *  fields, tags, custom fields and ref ids are company data, not theirs, and are
 *  left out. Read only. */
export async function companyMergesBy(tenantId: string, matches: (id: string) => boolean): Promise<Array<Pick<CompanyMergeEvent, 'mergeEventId' | 'orgId' | 'survivorId' | 'sourceId' | 'actor' | 'mergedAt' | 'unmergedAt'>>> {
  return (await store.listForTenantIndexed(tenantId))
    .filter((row) => row.tenantId === tenantId && typeof row.actor === 'string' && matches(row.actor))
    .sort((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.mergeEventId.localeCompare(b.mergeEventId))
    .map((row) => ({ mergeEventId: row.mergeEventId, orgId: row.orgId, survivorId: row.survivorId, sourceId: row.sourceId, actor: row.actor, mergedAt: row.mergedAt, ...(row.unmergedAt ? { unmergedAt: row.unmergedAt } : {}) }));
}

/** Data A+ assessment RI-2 — redact an erased member's id in `actor`; the row
 *  stays (the org's record). Called by the CRM member eraser. Returns rows changed. */
export async function scrubCompanyMergeActor(tenantId: string, matches: (id: string) => boolean, marker: string): Promise<number> {
  let n = 0;
  for (const row of await store.listForTenantIndexed(tenantId)) {
    const v = row.actor;
    if (typeof v === 'string' && v !== marker && matches(v)) { await store.put({ ...row, actor: marker }); n += 1; }
  }
  return n;
}
