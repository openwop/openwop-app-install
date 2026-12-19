/**
 * UX_UPGRADE-entities R2 (ENT2-M1) — subject erasure for the entity kernel's
 * ATTRIBUTION fields.
 *
 * `entities` is subject-signalled and registered no eraser, so `eraseSubject`
 * fanned out to every registered feature and silently skipped this one. What it
 * skipped is narrow but real: `createdBy` on entity types, `createdBy`/`updatedBy`
 * on entity records — fields this codebase already classifies itself:
 * the anonymous-wire projection strips them because they are "member subjects
 * (PII-adjacent — MUST NOT reach the public wire)" (`entitiesService.ts`, ADR
 * 0407 D2). A field the public wire must not carry is a field a DSAR must reach.
 *
 * WHAT THIS DELIBERATELY DOES NOT TOUCH: `values`. An entity record's values
 * are the tenant's OWN data model — a "Customers" type's row may BE a person's
 * record — but only that data model knows which fields are personal. A generic
 * eraser guessing at value keys would either miss (false completeness) or
 * destroy business data (a "customer since" date is not PII; an "assigned rep"
 * might be a name). Erasing a person who exists AS AN ENTITY is the tenant's
 * kernel-level record deletion, driven by whoever understands the schema —
 * flagged in `UX_UPGRADE-entities.md` as the operator-facing boundary, not
 * silently half-covered here.
 *
 * Core-shrink W2c (ADR 1241): moved into the host content kernel and registered
 * by `host/hostSubjectErasers.ts`, so a build without the `entities` product still
 * erases the authors of kernel rows (cms pages, crm rows, products, …).
 *
 * Anonymize, never delete (the documents precedent): types and records are org
 * infrastructure; the author identifier is the personal data. Idempotent;
 * tenant-scoped via each collection's tenant index.
 */

import { DurableCollection } from '../../host/hostExtPersistence.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { subjectKeyForms, ERASED } from '../../host/subjectErasureRedaction.js';
import { createLogger } from '../../observability/logger.js';
import type { EntityTypeRecord, EntityRecord } from './entitiesService.js';

const log = createLogger('features.entities.erasure');

// The same collection names/keys as entitiesService — this module writes the
// SAME rows; kept here so the erasure seam does not widen the service surface.
const types = new DurableCollection<EntityTypeRecord>('entity:type', (t) => t.typeId, undefined, (t) => t.tenantId);
const records = new DurableCollection<EntityRecord>('entity:record', (e) => e.recordKey, undefined, (e) => e.tenantId);

export async function eraseEntitiesSubject(tenantId: string, subjectKey: string): Promise<void> {
  if (!tenantId || !subjectKey) return;
  // `subjectKeyForms` — the host's linked-identity expansion (the service-desk
  // eraser's pattern), so a DSAR keyed on any linked form of the subject matches.
  const { forms } = subjectKeyForms(subjectKey);
  let touched = 0;

  const tenantTypes = await types.listForTenantIndexed(tenantId);
  for (const t of tenantTypes) {
    if (!forms.has(t.createdBy)) continue;
    await types.put({ ...t, createdBy: ERASED });
    touched += 1;
  }

  // ADR 1110 P3 — every row of the tenant, one type and one page at a time: a type can
  // hold millions of rows (commerce.product), so the tenant is never read whole. Every
  // row's key starts with its type's id, and the type id embeds the tenant. Walking the
  // tenant's types is complete: a type with rows cannot be deleted (`deleteEntityType`
  // refuses), and a namespace purge deletes rows before types. This write
  // bypasses the declared-index hooks on purpose: no index projection carries
  // `createdBy` or `updatedBy` (systemIndex.ts), so no marker changes.
  for (const t of tenantTypes) {
    let afterId: string | undefined;
    for (;;) {
      const page = await records.listByPrefixPage(`${t.typeId}|`, { ...(afterId !== undefined ? { afterId } : {}), limit: 500 });
      for (const r of page.items) {
        if (r.tenantId !== tenantId) continue;
        const created = forms.has(r.createdBy);
        const updated = forms.has(r.updatedBy);
        if (!created && !updated) continue;
        await records.put({
          ...r,
          ...(created ? { createdBy: ERASED } : {}),
          ...(updated ? { updatedBy: ERASED } : {}),
        });
        touched += 1;
      }
      if (!page.lastId) break;
      afterId = page.lastId;
    }
  }

  log.info('entities_subject_erased', { tenantId, rows: touched, values: 'untouched-by-design' });
}

/** Registered from `feature.ts` so the wiring is greppable and testable. */
export function registerEntitiesErasure(): void {
  registerSubjectEraser(eraseEntitiesSubject);
  registerSubjectExporter(exportEntitiesSubject, { mirrors: ['eraseEntitiesSubject'] }); // ADR 1170 P2
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseEntitiesSubject`, walking the
 * SAME rows the SAME way (this tenant's types, then each type's records by page;
 * `subjectKeyForms` on the attribution fields):
 *  - `entityTypesCreated`: each entity type the person created (its name, not its
 *    field schema).
 *  - `entityRecordsAttributed`: each record they created or last updated, by id;
 *    the other attribution is `other-participant` when it is someone else.
 * Not the record `values`: the eraser leaves them alone because only the tenant's
 * data model knows which are personal (the module docstring). Read only.
 */
export async function exportEntitiesSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const tenantTypes = (await types.listForTenantIndexed(tenantId)).filter((t) => t.tenantId === tenantId)
    .sort((a, b) => a.typeId.localeCompare(b.typeId));
  const typesOut = tenantTypes.filter((t) => forms.has(t.createdBy))
    .map((t) => ({ typeId: t.typeId, projectId: t.projectId, name: t.name, displayName: t.displayName, createdBy: t.createdBy, createdAt: t.createdAt }));
  const recordsOut: unknown[] = [];
  for (const t of tenantTypes) {
    let afterId: string | undefined;
    for (;;) {
      const page = await records.listByPrefixPage(`${t.typeId}|`, { ...(afterId !== undefined ? { afterId } : {}), limit: 500 });
      for (const r of page.items) {
        if (r.tenantId !== tenantId) continue;
        const created = forms.has(r.createdBy);
        const updated = forms.has(r.updatedBy);
        if (!created && !updated) continue;
        recordsOut.push({
          recordKey: r.recordKey, typeId: r.typeId, entityId: r.entityId, projectId: r.projectId,
          createdBy: created ? r.createdBy : 'other-participant', updatedBy: updated ? r.updatedBy : 'other-participant',
          createdAt: r.createdAt, updatedAt: r.updatedAt,
        });
      }
      if (!page.lastId) break;
      afterId = page.lastId;
    }
  }
  return {
    ...(typesOut.length ? { entityTypesCreated: typesOut } : {}),
    ...(recordsOut.length ? { entityRecordsAttributed: recordsOut } : {}),
  };
}
