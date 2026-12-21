/**
 * Per-tenant pack enablement STORE (ADR 0194 Phase 3 / ADR 0022 alt. 4).
 *
 * A sparse DENY store: a row exists ONLY for a pack the tenant has disabled —
 * default is everything-enabled with zero rows. Keyed `${tenantId}:${packName}`
 * so reads are a per-tenant prefix lookup, never a cross-tenant scan.
 *
 * Host-owned since core-shrink S10 (ADR 1241 P5 Wave 2). It used to live in the
 * `marketplace` feature, which registered the `host/packVisibility` resolver at
 * module load. Once marketplace became an optional package, a build without it
 * would have silently stopped honouring every workspace's saved deny rows and
 * lost the rows' eraser. Now `host/packVisibility` reads this store directly
 * (its default resolver), the subject eraser and exporter for the rows register
 * from the host boot list (`host/hostSubjectErasers.ts`), and the marketplace
 * console is only the curation UI and its routes. The namespace keeps its
 * `marketplace:` name: renaming a durable namespace is a data migration, and the
 * name is only a key. Curation gates AUTHORING surfaces only (palette,
 * new-definition registration, AI author); runs/replay never consult it.
 *
 * @see docs/adr/0194-feature-dependency-graph-and-lifecycle.md §Phase 3
 */

import { packNameForms, packStorageName } from '../executor/agentIdAliases.js';
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { registerSubjectEraser } from './subjectErasure.js';
import { subjectKeyForms } from './subjectErasureRedaction.js';
import { registerSubjectExporter, type SubjectExportSections } from './subjectExport.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.packEnablement');

interface PackDisable {
  /** `${tenantId}:${packName}` — deterministic, idempotent upserts. */
  id: string;
  tenantId: string;
  packName: string;
  disabledAt: string;
  disabledBy: string;
}

// MPL-7 — TENANT-INDEXED so the ADR 0464 subject eraser can enumerate a tenant's
// rows. Reads here already prefix on `${tenantId}:`; the index is what erasure
// and tenant teardown need. Self-healing backfill, no re-key, no migration.
const store = new DurableCollection<PackDisable>('marketplace:pack-disable', (r) => r.id, undefined, (r) => r.tenantId);
declareCollection('marketplace:pack-disable', { // ADR 1169 P2
  owner: 'host', description: 'A per-workspace deny row hiding one pack from authoring surfaces, with when and by whom it was disabled', tenantKey: 'indexed', pii: ['disabledBy'], erasure: 'eraser', eraser: 'erasePackEnablementSubject', retention: { kind: 'permanent', reason: 'kept until the pack is re-enabled' },
});

// ADR 0763 — keyed by the pack's storage spelling, so the renamed agent packs
// share one disable row with their pre-rename name.
const keyOf = (tenantId: string, packName: string): string => `${tenantId}:${packStorageName(packName)}`;

/** Pack names this tenant has disabled (empty = everything enabled). */
export async function disabledPacks(tenantId: string): Promise<Set<string>> {
  const rows = await store.listByPrefix(`${tenantId}:`);
  // Both spellings answer `has()` — a row disabled under the old name still
  // disables the renamed pack (ADR 0763).
  return new Set(rows.flatMap((r) => [...packNameForms(r.packName)]));
}

/** Disable (idempotent) — deterministic key, so a retry never duplicates. */
export async function disablePack(tenantId: string, packName: string, by: string): Promise<void> {
  await store.put({
    id: keyOf(tenantId, packName),
    tenantId,
    packName,
    disabledAt: new Date().toISOString(),
    disabledBy: by,
  });
}

/** Re-enable (idempotent) — deleting the deny row restores the default. */
export async function enablePack(tenantId: string, packName: string): Promise<boolean> {
  return store.delete(keyOf(tenantId, packName));
}

/** Test-only: clear the store. */
export async function __clearPackEnablement(): Promise<void> {
  await store.__clear();
}

/** What an erased actor becomes (the marketplace eraser's `ERASED_VALUE`). */
const ERASED_VALUE = 'erased:subject';

/**
 * MPL-7 — subject erasure for the deny rows (moved here from
 * `features/marketplace/erasure.ts` with the store). ANONYMIZE, DO NOT DELETE:
 * the row is a per-TENANT curation DENY that exists only for a pack the workspace
 * deliberately hid. Deleting it would silently RE-ENABLE that pack for the
 * workspace (deletion becomes a grant). Only `disabledBy` is a subject field, so
 * only `disabledBy` goes. It records an APP USER id, so only an exact match on a
 * `subjectKeyForms` spelling of the key can reach it (never an email or contact
 * id, which would over-erase on a coincidence). Idempotent: the second run
 * rewrites the tombstone to itself.
 */
async function erasePackEnablementSubject(tenantId: string, subjectKey: string): Promise<void> {
  if (!tenantId || !subjectKey) return;
  const { forms } = subjectKeyForms(subjectKey);
  let anonymized = 0;
  for (const d of await store.listForTenantIndexed(tenantId)) {
    if (!forms.has(d.disabledBy)) continue;
    await store.put({ ...d, disabledBy: ERASED_VALUE });
    anonymized += 1;
  }
  if (anonymized > 0) log.info('pack_enablement_subject_erased', { tenantId, rows: anonymized });
}

/** ADR 1170 P2 — the access-export mirror: packs the person hid for the workspace,
 *  and when. Same section name as before the move (`marketplacePackDisables`). */
async function exportPackEnablementSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const disables = (await store.listForTenantIndexed(tenantId))
    .filter((d) => d.tenantId === tenantId && forms.has(d.disabledBy))
    .map((d) => ({ packName: d.packName, disabledBy: d.disabledBy, disabledAt: d.disabledAt }));
  return disables.length ? { marketplacePackDisables: disables } : {};
}

/** Registered from the host eraser boot list (`host/hostSubjectErasers.ts`). */
export function registerPackEnablementErasure(): void {
  registerSubjectEraser(erasePackEnablementSubject);
  registerSubjectExporter(exportPackEnablementSubject, { mirrors: ['erasePackEnablementSubject'] });
}
