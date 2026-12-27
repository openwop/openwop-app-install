/**
 * Brand subject erasure (ADR 0891 D8; ADR 0464 store ledger). A brand is org
 * configuration that campaigns, briefs and publishing resolve by id, so it is never
 * deleted on erasure. What goes is the person in it: `createdBy`,
 * `governance.allowedEditors`, the audit trail's `actor` (and the editor lists inside
 * its governance diffs), a font's `attestedBy`, and the workspace-identity pointer's
 * `setBy` (ADR 1193; the pointer itself is workspace config and stays).
 *
 * The app brand (`brand:host-app`) lives in the reserved `host:site` tenant, which no
 * subject's DSAR names, and its audit rows record the super-admin who edited it (D9).
 * So a call for a `user:` id also scrubs that tenant's brand stores. Only a `user:` id:
 * it is globally unique, while a principal id is not issuer-qualified (`oidc:<sub>`
 * from two issuers can be two people), and scrubbing another tenant's rows by one
 * would erase the attribution of someone who never asked.
 *
 * The tombstone matches no actor: the creator branch of a `partial` lock stops
 * applying, while org admins and the remaining listed editors are unaffected.
 */
import { declarePiiFields } from '../../host/dataClassification.js';
import { registerSubjectEraser, subjectEraserRowGuard, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { subjectKeyForms, ERASED_USER_REF, freeTextMentionForms, mentionsSubject } from '../../host/subjectErasureRedaction.js';
import { SYSTEM_SITE_TENANT } from '../../host/systemSite.js';
import { createLogger } from '../../observability/logger.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { eraseBrandStoreSubject, listBrandRowsForSubjectExport } from './brandService.js';
import { eraseBrandFontSubject, listBrandFontAttestationsForSubjectExport } from './brandFonts.js';
import { eraseWorkspaceIdentitySubject } from './workspaceIdentity.js';
import { eraseBrandProposalSubject, listBrandProposalsForSubjectExport } from './ruleImport.js';
import { ERASED } from '../../host/subjectErasureRedaction.js';

const log = createLogger('brand.erasure');

export async function eraseBrandSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 }; // never an unscoped sweep
  const forms = subjectKeyForms(subjectKey).forms;
  let rowsTouched = 0;
  const tenants = tenantId !== SYSTEM_SITE_TENANT && subjectKey.startsWith('user:') ? [tenantId, SYSTEM_SITE_TENANT] : [tenantId];
  // ADR 1237 P5 — one store's failure is recorded and the next store still runs.
  const guard = subjectEraserRowGuard('eraseBrandSubject');
  for (const t of tenants) {
    rowsTouched += (await guard.row(() => eraseBrandStoreSubject(t, forms, ERASED_USER_REF), 'eraseBrandStoreSubject')) ?? 0;
    rowsTouched += (await guard.row(() => eraseBrandFontSubject(t, forms, ERASED_USER_REF), 'eraseBrandFontSubject')) ?? 0;
    rowsTouched += (await guard.row(() => eraseWorkspaceIdentitySubject(t, forms, ERASED_USER_REF), 'eraseWorkspaceIdentitySubject')) ?? 0; // ADR 1193 — the pointer's `setBy`
    // ADR 1291 — imported rule proposals: who imported or decided them, and a quote or value naming the person.
    const mention = freeTextMentionForms(forms);
    rowsTouched += (await guard.row(() => eraseBrandProposalSubject(t, forms, ERASED_USER_REF, (v) => mentionsSubject(v, mention), ERASED), 'eraseBrandProposalSubject')) ?? 0;
  }
  if (rowsTouched > 0) log.info('brand_subject_erased', { tenantId, rowsTouched });
  guard.done();
  return { rowsTouched };
}

export function registerBrandErasure(): void {
  registerSubjectEraser(eraseBrandSubject);
  registerSubjectExporter(exportBrandSubject, { mirrors: ['eraseBrandSubject'] });
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseBrandSubject`, matched the SAME
 * way (`subjectKeyForms` against `createdBy`, `governance.allowedEditors`, an
 * audit row's `actor` and the editor lists inside its governance diffs, and a
 * font's `attestedBy`). A brand is org configuration, so what comes back is the
 * person's ATTRIBUTION on it:
 *  - `brandsAttributed`: brands they created or are a listed editor of: id, org,
 *    name, status, lock level and times, `createdBy` masked as
 *    `other-participant` when it is someone else, and `listedEditor`. Other
 *    editors are counted, never named;
 *  - `brandAuditEntries`: guardrail changes they made (or that added or removed
 *    them as an editor): audit id, brand, time, the changed field NAMES, and the
 *    actor masked when it is someone else. Never the before/after values;
 *  - `brandFontAttestations`: fonts they attested the rights for (brand, role,
 *    family, time), never the font bytes.
 * Tenant-scoped like every exporter: the app brand in the reserved `host:site`
 * tenant, which the eraser also scrubs for a `user:` id, is not exported here.
 * Left out: voice, positioning, phrases, channel rules, identity and locks.
 * Read only.
 */
export async function exportBrandSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const mention = freeTextMentionForms(forms);
  const mask = (v: string): string => (forms.has(v) ? v : 'other-participant');
  const namesSubject = (value: unknown): boolean => {
    const eds = value && typeof value === 'object' ? (value as { allowedEditors?: unknown }).allowedEditors : undefined;
    return Array.isArray(eds) && eds.some((id) => typeof id === 'string' && forms.has(id));
  };
  const valueMentions = (c: { field: string; from: unknown; to: unknown }): boolean =>
    c.field !== 'governance' && (mentionsSubject(c.from, mention) || mentionsSubject(c.to, mention));
  const { brands, audit } = await listBrandRowsForSubjectExport(tenantId);
  const brandRows = brands
    .filter((b) => forms.has(b.createdBy) || b.governance.allowedEditors.some((id) => forms.has(id)))
    .map((b) => {
      const listed = b.governance.allowedEditors.some((id) => forms.has(id));
      return {
        brandId: b.id, orgId: b.orgId, name: b.name, status: b.status, lockLevel: b.governance.lockLevel,
        createdBy: mask(b.createdBy), listedEditor: listed,
        otherEditorCount: b.governance.allowedEditors.filter((id) => !forms.has(id)).length,
        createdAt: b.createdAt, updatedAt: b.updatedAt,
      };
    });
  const auditRows = audit
    .filter((r) => forms.has(r.actor) || r.changes.some((c) => (c.field === 'governance' && (namesSubject(c.from) || namesSubject(c.to)))
      || valueMentions(c)))
    .map((r) => {
      // ADR 1169/1170 CAT-9 — a diff value that mentions the person is the
      // person's data and comes back; other values stay out (field names only).
      // Governance diffs are left to the editor-list rule above: their values
      // hold OTHER editors' ids, which are never exported.
      const mentioning = r.changes.filter(valueMentions);
      return {
        auditId: r.auditId, brandId: r.brandId, actor: mask(r.actor), changedAt: r.changedAt, fields: r.changes.map((c) => c.field),
        ...(mentioning.length ? { valuesMentioningYou: mentioning.map((c) => ({ field: c.field, from: c.from, to: c.to })) } : {}),
      };
    });
  const fontRows = await listBrandFontAttestationsForSubjectExport(tenantId, forms);
  const proposalRows = await listBrandProposalsForSubjectExport(tenantId, forms, (v) => mentionsSubject(v, mention));
  return {
    ...(brandRows.length ? { brandsAttributed: brandRows } : {}),
    ...(auditRows.length ? { brandAuditEntries: auditRows } : {}),
    ...(fontRows.length ? { brandFontAttestations: fontRows } : {}),
    ...(proposalRows.length ? { brandRuleProposals: proposalRows } : {}),
  };
}

// Census wave G — the editor, and editor ids in governance diffs; eraseBrandStoreSubject tombstones them.
declarePiiFields('brand:audit', ['actor', 'changes'], { maskGloballyByFieldName: false });

// ADR 1291 — who imported or decided a proposed rule, and the quote and value (they can name a person); eraseBrandProposalSubject scrubs them.
declarePiiFields('brand:rule-proposal', ['createdBy', 'decidedBy', 'quote', 'value'], { maskGloballyByFieldName: false });

// Census wave G — the member who attested the font licence; eraseBrandFontSubject tombstones it.
declarePiiFields('brand:font', ['attestedBy'], { maskGloballyByFieldName: false });
