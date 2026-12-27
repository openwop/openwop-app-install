/**
 * ADR 1169/1170 CAT-10 — DSAR erasure + access export for the HOST config stores
 * that record which operator or member last set them.
 *
 * Each of these stores was classified "operator audit attribution, purged on
 * tenant teardown" (`test/subject-erasure-coverage.test.ts` REVIEWED_EXEMPT). That
 * holds only while the WORKSPACE is deleted; a person erased from a live
 * workspace stayed named on every row. Each row is configuration the tenant (or
 * host) keeps, so the rule is the ADR 0464 anonymize-in-place one: the row
 * survives and the field naming the subject becomes `[erased]`. The one
 * exception is `workspaces:active-pref`, whose row IS the subject's own
 * preference and is deleted.
 *
 * The redaction for each store lives at its owning module (co-located with the
 * store, the ADR 0464 rule). This module is only the one eraser + its mirror
 * exporter that call them, so a DSAR's `failedFeatures` names one id for the set.
 * Every leg runs even when an earlier one throws; the first error is rethrown at
 * the end so a partial erasure is counted as failed, never as clean.
 *
 * Host-global stores (pack revocations, pack tombstones, site config) carry no
 * tenant, and the only writers are host superadmins. They are reached ONLY from
 * a tenant in `OPENWOP_SUPERADMIN_TENANTS` (`isListedSuperadminTenant`, the
 * allowlist alone; the dev-open switch does not count). The consent erase door
 * accepts any subject key, so matching by key forms in every tenant's call (the
 * first cut) let a workspace admin rewrite or read a host operator's
 * `revokedBy` / `tombstonedBy` / `updatedBy` (CAT-10 review). Membership of the
 * calling tenant is not the right test: these rows are the HOST's records, not
 * any workspace's, so only the host operator's own DSAR door erases or exports
 * them. The active-workspace pref is host-global too, but its row names a
 * tenant (`workspaceId`), so that leg is keyed to the calling tenant instead.
 */
import { registerSubjectEraser, type SubjectEraseReport } from './subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from './subjectExport.js';
import { ERASED_USER_REF, subjectKeyForms, subjectMentionForms } from './subjectErasureRedaction.js';
import { eraseAgentToolAllowlistSubject, listAgentToolAllowlistForSubjectExport } from './agentToolAllowlistService.js';
import { eraseGovernancePolicySubject, governancePolicyForSubjectExport } from './governanceService.js';
import { eraseCustomDomainSubject, listCustomDomainsForSubjectExport } from './customDomains.js';
import { eraseHostEventBindingSubject, listHostEventBindingsForSubjectExport } from './hostEventDispatcher.js';
import { eraseHeadlessAiDefaultSubject, headlessAiDefaultForSubjectExport } from './headlessAi.js';
import { erasePackRevocationSubject, listPackRevocationsForSubjectExport } from './packRevocations.js';
import { erasePackTombstoneSubject, listPackTombstonesForSubjectExport } from './packTombstones.js';
import { eraseSiteConfigSubject, siteConfigForSubjectExport } from './siteConfig/service.js';
import { eraseActiveWorkspacePrefSubject, activeWorkspacePrefsForSubjectExport } from './activeWorkspacePref.js';
import { eraseWorkspaceSsoSubject, listWorkspaceSsoForSubjectExport } from './auth/workspaceSso.js';
import { eraseA2aTaskSubject, listA2aTasksForSubjectExport } from './a2aTaskStore.js';
import { eraseWebhookRegistrantSubject, listWebhooksForSubjectExport } from './webhookRegistrants.js';
import { isListedSuperadminTenant } from './superadmin.js';

export async function eraseOperatorAttributionSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 };
  const { forms } = subjectKeyForms(subjectKey);
  const mention = subjectMentionForms(subjectKey);
  const legs: Array<() => Promise<number>> = [
    () => eraseAgentToolAllowlistSubject(tenantId, forms, mention),
    () => eraseGovernancePolicySubject(tenantId, forms),
    () => eraseCustomDomainSubject(tenantId, forms),
    () => eraseWorkspaceSsoSubject(tenantId, forms), // ADR-1345
    () => eraseHostEventBindingSubject(tenantId, forms),
    () => eraseHeadlessAiDefaultSubject(tenantId, forms),
    () => eraseA2aTaskSubject(tenantId, forms),
    () => eraseWebhookRegistrantSubject(tenantId, forms),
    () => eraseActiveWorkspacePrefSubject(tenantId, forms),
    // Host-global rows only from the host operator's own tenant (see the header).
    ...(isListedSuperadminTenant(tenantId) ? [
      () => erasePackRevocationSubject(forms),
      () => erasePackTombstoneSubject(forms),
      () => eraseSiteConfigSubject(forms),
    ] : []),
  ];
  let rowsTouched = 0;
  let firstError: unknown;
  for (const leg of legs) {
    try { rowsTouched += await leg(); } catch (err) { firstError ??= err; }
  }
  if (firstError !== undefined) throw firstError;
  return { rowsTouched };
}

/**
 * ADR 1170 — the access-export mirror of `eraseOperatorAttributionSubject`,
 * matched the SAME way per store. One section per store, present only when it
 * holds a row naming the person. Never a credential, a verification token or a
 * push config. Read only.
 */
export async function exportOperatorAttributionSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const mention = subjectMentionForms(subjectKey);
  // Host-global rows only from the host operator's own tenant (see the header).
  const hostGlobal: Array<[string, () => Promise<unknown[]>]> = isListedSuperadminTenant(tenantId) ? [
    ['packRevocations', () => listPackRevocationsForSubjectExport(forms)],
    ['packTombstones', () => listPackTombstonesForSubjectExport(forms)],
    ['siteConfig', () => siteConfigForSubjectExport(forms)],
  ] : [];
  const sections: Array<[string, () => Promise<unknown[]>]> = [
    ['agentToolAllowlistOverrides', () => listAgentToolAllowlistForSubjectExport(tenantId, forms, mention)],
    ['governancePolicy', () => governancePolicyForSubjectExport(tenantId, forms)],
    ['customDomains', () => listCustomDomainsForSubjectExport(tenantId, forms)],
    ['workspaceSso', () => listWorkspaceSsoForSubjectExport(tenantId, forms)],
    ['hostEventBindings', () => listHostEventBindingsForSubjectExport(tenantId, forms)],
    ['headlessAiDefault', () => headlessAiDefaultForSubjectExport(tenantId, forms)],
    ['a2aTasks', () => listA2aTasksForSubjectExport(tenantId, forms)],
    ['webhooks', () => listWebhooksForSubjectExport(tenantId, forms)],
    ['activeWorkspacePrefs', () => activeWorkspacePrefsForSubjectExport(tenantId, forms)],
    ...hostGlobal,
  ];
  const out: SubjectExportSections = {};
  for (const [name, rows] of sections) {
    const r = await rows();
    if (r.length) out[name] = r;
  }
  return out;
}

/** Called from `registerHostSubjectErasers()` (the one explicit boot list). */
export function registerOperatorAttributionErasure(): void {
  registerSubjectEraser(eraseOperatorAttributionSubject);
  registerSubjectExporter(exportOperatorAttributionSubject, { mirrors: ['eraseOperatorAttributionSubject'] });
}
