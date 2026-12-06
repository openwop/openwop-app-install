/**
 * Territories — GDPR subject erasure (R2 TER2-B4).
 *
 * Territories stored three subject-keyed fields and registered NOTHING with the
 * host erasure seam, so `eraseSubject` left every one of them intact:
 *
 *   - `Territory.managerSubjectId`  — and `Territory.memberSubjectIds[]`
 *   - `Quota.repSplits[].subjectId`
 *
 * Those are not inert labels. `visibility.ts` reads exactly these fields to decide
 * which CRM rows a subject may see, so an erased person kept a live ACL edge, and
 * the attainment report kept naming them in `repSplits`. Both erasure ratchets in
 * this repo are structurally blind to a store that never registers, which is why
 * this shipped: nothing was red.
 *
 * Following ADR 0464's taxonomy: a MEMBERSHIP/manager grant is the subject's own
 * access and is DELETED (an erased person must not carry authorisation), while a
 * quota SPLIT is a structurally-needed accounting row whose amount belongs to the
 * business, so it is ANONYMIZED in place — the split survives with `ERASED_USER_REF`
 * so the territory's quota still sums to what was authored.
 */

import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { subjectKeyForms, ERASED_USER_REF, ERASED } from '../../host/subjectErasureRedaction.js';
import { createLogger } from '../../observability/logger.js';
import {
  __territoriesForErasure, __putTerritoryForErasure, __modelsForErasure, __putModelForErasure,
} from './entities/territories.js';
import { __quotasForErasure, __putQuotaForErasure } from './entities/quota.js';
import { __eraseRuleLiterals, __rulesNamingSubjectForExport } from './entities/assignment.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { invalidateTerritoryIndex } from './visibility.js';

const log = createLogger('territories.erasure');

export async function eraseSubjectTerritories(tenantId: string, subjectKey: string): Promise<void> {
  const forms = subjectKeyForms(subjectKey).forms;
  let territoriesTouched = 0;
  let splitsTouched = 0;
  let modelsTouched = 0;
  // REVIEW B3 — `visibility.ts` answers every CRM row-visibility question from a CACHED
  // `TerritoryIndex` (5-minute backstop, keyed by modelId+assignVersion). Every other
  // writer of an ACTIVE model's rows is blocked by `requirePlanningModel`, so this
  // eraser is the ONLY in-place mutator of a live ACL — and it left the cache holding
  // the membership it had just deleted. The grant was cut durably and alive for up to
  // five minutes, on each instance independently, with nothing in the logs.
  const orgsTouched = new Set<string>();

  for (const terr of await __territoriesForErasure(tenantId)) {
    const members = terr.memberSubjectIds.filter((id) => !forms.has(id));
    const managerErased = terr.managerSubjectId !== undefined && forms.has(terr.managerSubjectId);
    if (members.length === terr.memberSubjectIds.length && !managerErased) continue;
    const next = { ...terr, memberSubjectIds: members };
    if (managerErased) delete next.managerSubjectId;
    await __putTerritoryForErasure(next);
    orgsTouched.add(terr.orgId);
    territoriesTouched += 1;
  }

  // REVIEW M2 — the model's author. Anonymised in place (the model is a structural row
  // the whole hierarchy hangs off; deleting it would delete other people's territories).
  for (const m of await __modelsForErasure(tenantId)) {
    if (!forms.has(m.createdBy)) continue;
    await __putModelForErasure({ ...m, createdBy: ERASED });
    modelsTouched += 1;
  }

  for (const q of await __quotasForErasure(tenantId)) {
    if (!q.repSplits.some((s) => forms.has(s.subjectId))) continue;
    // Anonymize rather than drop: dropping the split would silently reduce the
    // territory's authored quota, turning a privacy action into a performance
    // restatement. Collapsing several erased splits onto ONE sentinel id would do
    // the same in reverse (a Map keyed by subjectId elsewhere would keep the last),
    // so the amounts are summed into a single sentinel row.
    const kept = q.repSplits.filter((s) => !forms.has(s.subjectId));
    const erasedTotal = q.repSplits.filter((s) => forms.has(s.subjectId)).reduce((sum, s) => sum + s.amount, 0);
    const existingSentinel = kept.find((s) => s.subjectId === ERASED_USER_REF);
    if (existingSentinel) existingSentinel.amount += erasedTotal;
    else kept.push({ subjectId: ERASED_USER_REF, amount: erasedTotal });
    await __putQuotaForErasure({ ...q, repSplits: kept });
    splitsTouched += 1;
  }

  // CHAN-F19 follow-up B — a rule filter literal naming the subject (user decision
  // 2026-11-22: rewrite the value, keep the rule). Assignments the rule already produced
  // hold only the rule and record ids and are left as they are.
  const ruleOrgs = await __eraseRuleLiterals(tenantId, forms, ERASED_USER_REF);
  for (const o of ruleOrgs) orgsTouched.add(o);

  for (const orgId of orgsTouched) invalidateTerritoryIndex(tenantId, orgId);

  if (territoriesTouched || splitsTouched || modelsTouched || ruleOrgs.size) {
    log.info('territory subject erasure applied', { tenantId, territoriesTouched, splitsTouched, modelsTouched, ruleOrgsTouched: ruleOrgs.size, indexesInvalidated: orgsTouched.size });
  }
}

export function registerTerritoryErasure(): void {
  registerSubjectEraser(eraseSubjectTerritories);
  registerSubjectExporter(exportSubjectTerritories, { mirrors: ['eraseSubjectTerritories'] });
  // CHAN-F19 follow-up B — a filter literal can be a person's id; this eraser rewrites it.
  declarePiiFields('crm:territory-rule', ['filter'], { maskGloballyByFieldName: false });
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSubjectTerritories`, matched the
 * SAME way (`subjectKeyForms` against `managerSubjectId`, `memberSubjectIds`,
 * a model's `createdBy`, a quota's `repSplits[].subjectId` and a rule's filter
 * literals; every model, archived ones too, this tenant only):
 *  - `territoryMemberships`: territories they manage or belong to: id, model,
 *    org, name, region, their role; other members are counted, never named, and
 *    a manager who is someone else is masked as `other-participant`;
 *  - `territoryModelsCreated`: models they created: id, org, name, state, times;
 *  - `territoryQuotaSplits`: their own split on a quota (territory, period,
 *    currency, their amount); other reps' splits and the quota total are left out;
 *  - `territoryRulesNamingThem`: assignment rules whose filter names them (id,
 *    model, territory, target), without the filter, which may name others.
 * Left out: materialized assignments (rule and record ids only). Read only.
 */
export async function exportSubjectTerritories(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const memberships = (await __territoriesForErasure(tenantId))
    .filter((t) => (t.managerSubjectId !== undefined && forms.has(t.managerSubjectId)) || t.memberSubjectIds.some((id) => forms.has(id)))
    .map((t) => {
      const manager = t.managerSubjectId !== undefined && forms.has(t.managerSubjectId);
      return {
        territoryId: t.territoryId, modelId: t.modelId, orgId: t.orgId, name: t.name, ...(t.regionId ? { regionId: t.regionId } : {}),
        role: manager ? 'manager' : 'member', member: t.memberSubjectIds.some((id) => forms.has(id)),
        ...(t.managerSubjectId !== undefined && !manager ? { managerSubjectId: 'other-participant' } : {}),
        otherMemberCount: t.memberSubjectIds.filter((id) => !forms.has(id)).length,
      };
    });
  const models = (await __modelsForErasure(tenantId))
    .filter((m) => forms.has(m.createdBy))
    .map((m) => ({ modelId: m.modelId, orgId: m.orgId, name: m.name, state: m.state, createdBy: m.createdBy, createdAt: m.createdAt, ...(m.activatedAt ? { activatedAt: m.activatedAt } : {}), ...(m.archivedAt ? { archivedAt: m.archivedAt } : {}) }));
  const splits: unknown[] = [];
  for (const q of await __quotasForErasure(tenantId)) {
    if (q.tenantId !== tenantId) continue;
    const mine = q.repSplits.filter((s) => forms.has(s.subjectId));
    if (mine.length === 0) continue;
    splits.push({ modelId: q.modelId, territoryId: q.territoryId, orgId: q.orgId, period: q.period, ...(q.currency ? { currency: q.currency } : {}), amount: mine.reduce((n, s) => n + s.amount, 0), updatedAt: q.updatedAt });
  }
  const rules = (await __rulesNamingSubjectForExport(tenantId, forms))
    .map((r) => ({ ruleId: r.ruleId, modelId: r.modelId, territoryId: r.territoryId, orgId: r.orgId, target: r.target, createdAt: r.createdAt }));
  return {
    ...(memberships.length ? { territoryMemberships: memberships } : {}),
    ...(models.length ? { territoryModelsCreated: models } : {}),
    ...(splits.length ? { territoryQuotaSplits: splits } : {}),
    ...(rules.length ? { territoryRulesNamingThem: rules } : {}),
  };
}
