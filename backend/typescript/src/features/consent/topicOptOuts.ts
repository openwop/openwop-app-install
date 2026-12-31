/**
 * ADR 0905 D7 — subscription-topic opt-outs (the ASM-group port), owned by CONSENT.
 *
 * A row says "this subject does not want marketing about this org's topic". It can only
 * NARROW: `isAllowed(…, {topic})` applies it after the ordinary decision, so a topic can
 * exclude a recipient but never re-include one the `marketing.email` decision refused —
 * one evaluator, no second consent meaning. Topics are opt-out only (no opt-in topics,
 * architect E5). Topic DEFINITIONS are the email feature's; here a `topicId` is opaque
 * and consent never imports email.
 *
 * Narrowing is honoured whatever the `consent` toggle says (a recipient's stated refusal
 * holds like a suppression does). Rows are kept until erasure (a refusal must persist);
 * an erasure deletes them, which is safe because the erasure tombstone already denies all
 * marketing. A CRM merge UNIONS the source's opt-outs onto the survivor; an unmerge leaves
 * the survivor's copies (narrowing-safe residual: it can only exclude). Deleting a contact
 * keeps its opt-outs under its address (`byAddress`), because importing the address again
 * makes a new contact id; an erasure removes those too.
 */
import { assertNotErased, isErasureTombstoned } from './consentService.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { onCrmRecordMerged } from '../../host/crmRecordLifecycle.js';

export interface TopicOptOut {
  tenantId: string; orgId: string; subjectKey: string; topicId: string;
  source: string; at: string;
  /** `subjectKey` is a lower-cased email address, not a contact id: the refusal a deleted
   *  contact left behind, applied to the next contact with that address. */
  byAddress?: true;
}

const key = (tenantId: string, orgId: string, subjectKey: string, topicId: string): string =>
  JSON.stringify([tenantId, orgId, subjectKey, topicId]);
/** An address row is keyed address first, so a new contact reads its own few rows by prefix. */
const addressPrefix = (tenantId: string, email: string): string => `${JSON.stringify(['address', tenantId, email]).slice(0, -1)},`;
const keyOfRow = (r: TopicOptOut): string => (r.byAddress
  ? JSON.stringify(['address', r.tenantId, r.subjectKey, r.orgId, r.topicId])
  : key(r.tenantId, r.orgId, r.subjectKey, r.topicId));
const optOuts = new DurableCollection<TopicOptOut>('consent:topic-optout', (r) => keyOfRow(r), undefined, (r) => r.tenantId);
declareCollection('consent:topic-optout', { // ADR 1169 P2
  owner: 'consent', description: 'The opt-out of one subject (a contact, or the address of a deleted contact) from one email topic in one client org', tenantKey: 'indexed', pii: ['subjectKey'], erasure: 'eraser', eraser: 'eraseTopicOptOuts', retention: { kind: 'permanent', reason: 'kept until the subject opts back in, is erased, or the topic is deleted' }, references: [{ field: 'topicId', target: 'email:topic', onDelete: 'cascade' }],
});
declarePiiFields('consent.topic-optout', ['subjectKey'], { maskGloballyByFieldName: false });

/** Is the subject opted out of this topic? A point read. */
export async function isTopicOptedOut(tenantId: string, orgId: string, subjectKey: string, topicId: string): Promise<boolean> {
  if (!tenantId || !orgId || !subjectKey || !topicId) return false;
  const row = await optOuts.get(key(tenantId, orgId, subjectKey, topicId));
  return !!row && row.tenantId === tenantId && row.orgId === orgId && row.subjectKey === subjectKey;
}

/** Opt a subject out of (or back into) a topic. Removing an opt-out only re-allows the
 *  TOPIC dimension; it never grants consent (`isAllowed` still decides the rest). */
export async function setTopicOptOut(tenantId: string, orgId: string, subjectKey: string, topicId: string, optedOut: boolean, source: string): Promise<void> {
  await assertNotErased(tenantId, subjectKey);
  const id = key(tenantId, orgId, subjectKey, topicId);
  if (optedOut) await optOuts.put({ tenantId, orgId, subjectKey, topicId, source, at: new Date().toISOString() });
  else await optOuts.delete(id);
  // DSAR may have completed after the first barrier but before this write.
  // Its PII-free tombstone remains authoritative even after its delete sweep.
  if (await isErasureTombstoned(tenantId, subjectKey)) {
    await optOuts.delete(id);
    await assertNotErased(tenantId, subjectKey);
  }
}

/** The subject's opted-out topic ids in one org (for the preference centre prefill). */
export async function listTopicOptOuts(tenantId: string, orgId: string, subjectKey: string, topicIds: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const t of topicIds) if (await isTopicOptedOut(tenantId, orgId, subjectKey, t)) out.add(t);
  return out;
}

async function rowsForSubject(tenantId: string, subjectKey: string): Promise<TopicOptOut[]> {
  const email = normalizeAddress(subjectKey);
  return (await optOuts.listForTenantIndexed(tenantId)).filter((r) => r.tenantId === tenantId && r.subjectKey === (r.byAddress ? email : subjectKey));
}

const normalizeAddress = (raw: string): string => raw.trim().toLowerCase();
const emailsIn = (values: readonly string[]): string[] => [...new Set(values.map(normalizeAddress).filter((v) => v.includes('@')))];
async function rowsForAddresses(tenantId: string, addresses: readonly string[]): Promise<TopicOptOut[]> {
  if (!tenantId) return [];
  const out: TopicOptOut[] = [];
  for (const email of emailsIn(addresses)) {
    out.push(...(await optOuts.listByPrefix(addressPrefix(tenantId, email))).filter((r) => r.byAddress === true && r.tenantId === tenantId && r.subjectKey === email));
  }
  return out;
}

/** A contact is about to be deleted, lose these addresses, or leave its client: keep its topic
 *  opt-outs under them. Only the address, the org, the topic, the date and `source` (which of
 *  those it was) are kept. Throws when one cannot be written. */
export async function keepTopicOptOutsForAddresses(tenantId: string, subjectKey: string, addresses: readonly string[], source: string): Promise<void> {
  const emails = emailsIn(addresses);
  if (!tenantId || !subjectKey || emails.length === 0) return;
  for (const r of await rowsForSubject(tenantId, subjectKey)) {
    for (const email of emails) {
      if (await isErasureTombstoned(tenantId, email)) continue; // an erased address keeps nothing
      await optOuts.put({ tenantId, orgId: r.orgId, subjectKey: email, topicId: r.topicId, source, at: r.at, byAddress: true });
    }
  }
}

/** A contact is gaining these addresses: it starts with the topic opt-outs kept under them.
 *  The kept rows stay until the person opts back in (`setTopicOptOut` + `clearAddressTopicOptOut`),
 *  is erased, or the topic is deleted, so a second delete and re-import holds too. */
export async function applyAddressTopicOptOuts(tenantId: string, subjectKey: string, addresses: readonly string[]): Promise<void> {
  for (const r of await rowsForAddresses(tenantId, addresses)) await setTopicOptOut(tenantId, r.orgId, subjectKey, r.topicId, true, r.source);
}

/** The person opted back into this topic: drop the refusal kept under their addresses. */
export async function clearAddressTopicOptOut(tenantId: string, orgId: string, topicId: string, addresses: readonly string[]): Promise<void> {
  for (const r of await rowsForAddresses(tenantId, addresses)) if (r.orgId === orgId && r.topicId === topicId) await optOuts.delete(keyOfRow(r));
}

/** Erasure by contact: the rows kept under the person's addresses. Returns how many went. */
export async function eraseTopicOptOutsForAddresses(tenantId: string, addresses: readonly string[]): Promise<number> {
  const rows = await rowsForAddresses(tenantId, addresses);
  for (const r of rows) await optOuts.delete(keyOfRow(r));
  return rows.length;
}

/** The access-export mirror of `eraseTopicOptOutsForAddresses`. Read only. */
export async function exportTopicOptOutsForAddresses(tenantId: string, addresses: readonly string[]): Promise<Array<Omit<TopicOptOut, 'tenantId' | 'byAddress'>>> {
  return (await rowsForAddresses(tenantId, addresses)).map((r) => ({ orgId: r.orgId, subjectKey: r.subjectKey, topicId: r.topicId, source: r.source, at: r.at }));
}

/** Subject erasure — throws after doing all it can, so `eraseSubject` counts a failure. */
export async function eraseTopicOptOuts(tenantId: string, subjectKey: string): Promise<void> {
  let failed = 0;
  for (const r of await rowsForSubject(tenantId, subjectKey)) {
    try { await optOuts.delete(keyOfRow(r)); } catch { failed += 1; }
  }
  if (failed > 0) throw new Error(`topic opt-out erasure incomplete: ${failed} row(s) could not be deleted`);
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseTopicOptOuts`, matched the SAME
 * way (`subjectKey` exactly, this tenant's index).
 *  - `topicOptOuts`: org, topic id, source and when. Read only.
 */
export async function exportTopicOptOuts(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const out = (await rowsForSubject(tenantId, subjectKey))
    .map((r) => ({ orgId: r.orgId, subjectKey: r.subjectKey, topicId: r.topicId, source: r.source, at: r.at }));
  return out.length ? { topicOptOuts: out } : {};
}

/** Topic deletion (catalog batch 8 orphan): a deleted topic's opt-outs had no
 *  reader left and were never removed. Topic ids are random (`etopic:<uuid>`), so
 *  no later topic can inherit them, and deleting them cannot re-subscribe anyone. */
export async function deleteTopicOptOutsForTopic(tenantId: string, orgId: string, topicId: string): Promise<number> {
  let n = 0;
  for (const r of await optOuts.listForTenantIndexed(tenantId)) {
    if (r.tenantId !== tenantId || r.orgId !== orgId || r.topicId !== topicId) continue;
    await optOuts.delete(keyOfRow(r));
    n += 1;
  }
  return n;
}

/** Registered at consent boot, toggle-independently (like the consent eraser). */
export function registerTopicOptOutLifecycle(): void {
  registerSubjectEraser(eraseTopicOptOuts);
  registerSubjectExporter(exportTopicOptOuts, { mirrors: ['eraseTopicOptOuts'] });
  onCrmRecordMerged('consent-topic-optout-merge', async ({ tenantId, entity, sourceId, survivorId }) => {
    if (entity !== 'contact' || !sourceId || !survivorId || sourceId === survivorId) return;
    for (const r of await rowsForSubject(tenantId, sourceId)) {
      if (!(await isTopicOptedOut(tenantId, r.orgId, survivorId, r.topicId))) {
        try { await setTopicOptOut(tenantId, r.orgId, survivorId, r.topicId, true, 'crm-merge'); }
        catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'subject_erased') throw error;
        }
      }
    }
  });
}

/** Test-only. */
export async function __resetTopicOptOuts(): Promise<void> { await optOuts.__clear(); }

// Core-shrink W2d1 — register on load, beside the store: this module is compiled into
// every build that can write these rows (consentService imports it), including one that
// leaves the consent FEATURE out, so its eraser must not wait for `feature.ts`.
// Idempotent (the eraser/exporter by reference, the merge hook by key).
registerTopicOptOutLifecycle();

/** ADR 1227 P5 (PRV-7) — the workspace's topic opt-outs, for the business export. */
export async function exportTopicOptOutsBusinessData(tenantId: string): Promise<FeatureDataSections> {
  return { topicOptOuts: (await optOuts.listForTenantIndexed(tenantId)).filter((r) => r.tenantId === tenantId) };
}
