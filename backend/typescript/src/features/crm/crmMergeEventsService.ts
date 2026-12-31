/**
 * CRM merge-event audit (ADR 0264 / CDP-B) — a durable snapshot of what each
 * contact merge did: which survivor fields it filled (and their new values), which
 * identifiers it absorbed, and the source it tombstoned. Purely additive + read-only
 * for consumers — it makes merges auditable/inspectable and is the substrate a
 * future `unmergeContacts` replays. Capturing it is best-effort: a snapshot failure
 * must never fail the (already-committed) merge.
 */
import { declareCollection } from '../../host/dataCatalog.js';
import { randomUUID } from 'node:crypto';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { createLogger } from '../../observability/logger.js';
import type { ContactIdentifier } from './contactIdentityService.js';
import type { ContactRefIds } from './entities/activities.js';

export interface MergeEvent {
  mergeEventId: string;
  tenantId: string;
  survivorId: string;
  sourceId: string;
  /** survivor fields the merge filled (were blank) → the value taken from source. */
  filledFields: Record<string, string>;
  /** identifiers absorbed onto the survivor (incl. the source's email as an identifier). */
  absorbedIdentifiers: ContactIdentifier[];
  /** ADR 1245 D5 — the absorbed identifiers the survivor ALREADY held before the
   *  merge (both contacts had them). ABSENT on events recorded before ADR 1245 D5:
   *  for those, which absorbed identifiers were shared is unknown. */
  survivorHeldIdentifiers?: ContactIdentifier[];
  /** the source's deal/task/activity ids captured PRE-merge — the exact refs an
   *  unmerge restores to the source (ADR 0264). */
  refIds: ContactRefIds;
  actor: string;
  mergedAt: string;
  /** set once an unmerge has consumed this event (idempotency + audit trail). */
  unmergedAt?: string;
}

const log = createLogger('features.crm.merge-events');

const store = new DurableCollection<MergeEvent>('crm:merge-event', (e) => e.mergeEventId, undefined, (e) => e.tenantId);
declareCollection('crm:merge-event', { // ADR 1169 P2
  owner: 'crm', description: 'An audit snapshot of one contact merge: survivor, source, filled fields, absorbed identifiers, refs and the acting user', tenantKey: 'indexed', pii: ['filledFields', 'absorbedIdentifiers', 'survivorHeldIdentifiers', 'actor'], erasure: 'eraser', eraser: 'eraseCrmSubject', retention: { kind: 'permanent', reason: 'the substrate an unmerge replays; an erasure tombstones the filled fields and identifiers' },
});

export async function recordMergeEvent(input: {
  tenantId: string; survivorId: string; sourceId: string;
  filledFields: Record<string, string>; absorbedIdentifiers: ContactIdentifier[]; survivorHeldIdentifiers?: ContactIdentifier[]; refIds: ContactRefIds; actor: string;
}): Promise<void> {
  const row: MergeEvent = {
    mergeEventId: `merge:${randomUUID()}`,
    tenantId: input.tenantId,
    survivorId: input.survivorId,
    sourceId: input.sourceId,
    filledFields: input.filledFields,
    absorbedIdentifiers: input.absorbedIdentifiers,
    ...(input.survivorHeldIdentifiers ? { survivorHeldIdentifiers: input.survivorHeldIdentifiers } : {}),
    refIds: input.refIds,
    actor: input.actor,
    mergedAt: new Date().toISOString(),
  };
  // Still best-effort — the merge already committed, and a lost audit row must not
  // fail it. But no longer SILENT (ADR 1024 D5.6, `CDP2WF-14`): this row is what an
  // unmerge replays and what the erasure walk follows from a survivor to its merged-
  // away contacts, so losing it made a merge irreversible AND partly unerasable with
  // nothing in any log. One retry, then an error a person can find.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await store.put(row);
      return;
    } catch (err) {
      if (attempt === 2) {
        log.error('crm_merge_event_lost', {
          tenantId: input.tenantId, survivorId: input.survivorId, sourceId: input.sourceId, mergeEventId: row.mergeEventId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

/** Merge events for a tenant (newest first) — the auditability read. */
export async function listMergeEvents(tenantId: string, limit = 100): Promise<MergeEvent[]> {
  return (await store.listForTenantIndexed(tenantId)).sort((a, b) => b.mergedAt.localeCompare(a.mergedAt)).slice(0, limit);
}

/** ADR 1296 D2 — every absorbed contact id → the contact that absorbed it, from the
 *  merges still in force, in one read. Follow it repeatedly for a chain (A→B→C). */
export async function mergedContactMap(tenantId: string): Promise<Map<string, string>> {
  const live = (await store.listForTenantIndexed(tenantId)).filter((e) => e.tenantId === tenantId && !e.unmergedAt);
  return new Map(live.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt)).map((e) => [e.sourceId, e.survivorId] as const));
}

export async function getMergeEvent(tenantId: string, mergeEventId: string): Promise<MergeEvent | null> {
  const ev = await store.get(mergeEventId);
  return ev && ev.tenantId === tenantId ? ev : null;
}

/** ADR 0464 §11 — replace the owner one merge filled in, when that member was erased
 *  while the merge ran. The key stays, because an unmerge reads it. */
export async function eraseMergeEventOwner(tenantId: string, ids: { survivorId: string; sourceId: string }, owner: string, marker: string): Promise<void> {
  for (const first of await store.listForTenantIndexed(tenantId)) {
    if (first.survivorId !== ids.survivorId || first.sourceId !== ids.sourceId) continue;
    let ev: MergeEvent | null = first;
    for (let attempt = 0; ev && ev.filledFields.owner === owner; attempt += 1) {
      if (attempt === 8) throw new Error('the merge record kept changing while its owner was erased');
      if (await store.compareAndSwap(ev, { ...ev, filledFields: { ...ev.filledFields, owner: marker } })) break;
      ev = await store.get(first.mergeEventId);
    }
  }
}

/** Mark a merge event consumed by an unmerge (idempotency: a second unmerge no-ops). */
export async function consumeMergeEvent(tenantId: string, mergeEventId: string): Promise<void> {
  const ev = await getMergeEvent(tenantId, mergeEventId);
  if (ev && !ev.unmergedAt) await store.put({ ...ev, unmergedAt: new Date().toISOString() });
}
