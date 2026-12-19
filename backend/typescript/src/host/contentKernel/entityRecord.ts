/**
 * The kernel row of an entity type (ADR 0383 onward), user-authored or system.
 *
 * Core-shrink S10 (ADR 1241): the type moved here, unchanged, from the entities
 * service (which re-exports it; core-shrink W2c moved that service to
 * `host/contentKernel/entitiesService.ts` too), so the host content kernel imports no
 * feature module.
 */
export interface EntityRecord {
  /** Storage key `${typeId}|${entityId}` — typeId-prefixed for bounded per-type lists. */
  recordKey: string;
  entityId: string;
  tenantId: string;
  projectId: string;
  typeId: string;
  values: Record<string, string | number | boolean>;
  /** Taxonomy membership (ADR 0386 Phase 2) — validated term ids. */
  termIds?: string[];
  /** ADR 0407 D2 — entry-level draft. ABSENT ⇒ live (additive, every existing
   *  row unaffected — the ADR 0383 KV pattern). Draft rows are filtered from
   *  the public read + resolved section data; authed paths see them. */
  status?: 'draft';
  /** ADR 0406 D1 — sparse per-locale overlays over `localizable` string
   *  fields. Keys are BCP-47 tags; each value is a PARTIAL map validated
   *  through the same seam as `values`. ABSENT on every pre-existing row
   *  (additive). Resolution: exact → language family → base (RFC 0103 §C,
   *  `host/i18n.resolveLocalizedValues`). Never leaked on the public wire —
   *  resolved reads emit one locale's values. */
  localizations?: Record<string, Record<string, string>>;
  /** ADR 0408 — the EXTENSION channel: structured values of registered
   *  extension-kind fields (e.g. `blocks`, validated by the kind's registered
   *  validator on write) plus, for SYSTEM types, the owning feature's domain
   *  metadata (stored blind — the façade owns its semantics). `values` stays
   *  scalar so query/localization/public projection are untouched. Absent on
   *  every user-authored row. */
  ext?: Record<string, unknown>;
  /** ADR 0409 — an OPAQUE top-level org id for ORG-scoped system rows (CRM
   *  company/deal, commerce.product). The kernel never interprets it; it exists
   *  so the host-ext RI-7 org-population guard + org teardown (which probe the
   *  top-level `orgId` — `hostExtPersistence.jsonOrgId`) keep seeing org-scoped
   *  rows after they move onto the tenant-scoped kernel. Absent on user rows +
   *  tenant-scoped system rows (cms.page). */
  orgId?: string;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}
