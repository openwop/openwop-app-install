/**
 * Sales Commissions — the backend feature module (ADR 0280).
 *
 * Rep incentive compensation over CRM deals (ADR 0008) + territory quota
 * attainment (ADR 0272): plans pay a rep (the deal `owner`) for won deals at a
 * percentage/fixed rate, with accelerators past a quota-attainment threshold.
 * Host-extension only — no OpenWOP RFC (rides Accepted RFC 0049 scopes).
 *
 * Ships `off` (ADR 0001 §6 — brand-new feature). `bucketUnit: 'tenant'` — a
 * shared B2B surface (ADR 0015). The `ctx.features['sales-commissions']` surface + node/
 * agent packs land in P4, so no `surface`/`requiredPacks` yet.
 *
 * @see docs/adr/0280-sales-commissions.md
 */

import type { BackendFeature } from '../types.js';
import { registerCommissionRoutes } from './routes.js';
import { buildCommissionSurface } from './surface.js';
import { registerCommissionAgentTools } from './agentTools.js';
import { registerCommissionStatementGate } from './statementApproval.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { eraseSubjectCommissions, listStatementsForSubjectExport } from './entities/statement.js';
import { erasePlanSubject, listPlansForSubjectExport } from './entities/plan.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportSalesCommissionsData } from './dataExport.js';
import { salesCommissionsDemo } from './demoSeeders.js';

/** R2 COM2-M9 — subject erasure over FOUR subject-keyed fields no ratchet can see. */
async function eraseSalesCommissionsSubject(tenantId: string, subjectKey: string): Promise<void> {
  await eraseSubjectCommissions(tenantId, subjectKey);
  await erasePlanSubject(tenantId, subjectKey);
}

export const salesCommissionsFeature: BackendFeature = {
  id: 'sales-commissions',
  demo: salesCommissionsDemo, // ADR 1241 S4 — this feature's example-data seeders
  registerRoutes: (deps) => {
    registerFeatureDataExporter('sales-commissions', exportSalesCommissionsData); // ADR 0820 §7 — read-only export, served after a plan lapse
    registerCommissionRoutes(deps);
    // CFP-1 (D9) — the advisory Commissions Analyst's READ chat tools (self-gating
    // on the `sales-commissions` toggle per call; fail-empty without an acting
    // user; statement reads subject-scoped like the route).
    registerCommissionAgentTools();
    // CFP-1 (D9) — the statement-approval DECIDE handler on the shared approvals
    // hook. Approving a statement (payout-committing) is submitted for review; this
    // gate applies draft→approved behind host:commissions:manage (replacing the
    // demolished bespoke approve mutation). Safe regardless of toggle state.
    registerCommissionStatementGate();
    // R2 COM2-M9 — subject erasure over FOUR subject-keyed fields no ratchet can see.
    // Registered unconditionally: an erasure must not depend on a toggle being on today.
    // A MODULE-LEVEL NAMED reference, for the same two reasons spelled out in
    // `host/notificationSubjectErasure.ts`: `eraseSubject` names a failed eraser
    // via `fn.name` (R2 CN-SP-6, and an inline arrow's name is `''`), and
    // `registerSubjectEraser` dedupes BY REFERENCE (so an inline closure — arrow
    // OR named expression — re-registers as a duplicate). These two were the only
    // anonymous-arrow registrations in the tree.
    registerSubjectEraser(eraseSalesCommissionsSubject);
    registerSubjectExporter(exportSalesCommissionsSubject, { mirrors: ['eraseSalesCommissionsSubject'] });
  },
  // Face 2 (ADR 0014) — the ctx.features['sales-commissions'] workflow surface (P4).
  // ADR 0820 G2 — the surface id IS the toggle id. It used to be 'commissions',
  // which no toggle carries, so `featureSurfaces.gate` read it as always-on and
  // every commission node ran ungated in any tenant, whatever the toggle or plan.
  surface: { id: 'sales-commissions', build: buildCommissionSurface },
  toggleDefault: {
    id: 'sales-commissions',
    label: 'Sales Commissions',
    description: 'Rep incentive compensation — commission plans (percentage/fixed + accelerators) over CRM won deals and territory quota attainment.',
    category: 'Sales',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'sales-commissions',
  },
  requiredPacks: [
    'feature.sales-commissions.nodes',
    'vendor.openwop-app.sales-commissions.agents',
  ],
};

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSalesCommissionsSubject`,
 * matched the SAME way (`subjectKeyForms` against a statement's `subjectId`,
 * `approvedBy`, `paidBy` and `submittedBy`; a plan's rep `assignment.ref`,
 * `createdBy` and `updatedBy`; this tenant only):
 *  - `commissionStatements`: the person's own statements (they are the rep):
 *    period, plan, currency, lines, total, attainment, status and times, the
 *    approver, payer and submitter masked as `other-participant` when someone else;
 *  - `commissionStatementActions`: another rep's statements they submitted,
 *    approved or paid: plan, period, status, their role(s) and the times. No
 *    statement id (it embeds the other rep's id), no lines or amounts;
 *  - `commissionPlansAssigned`: rep plans that pay them: name, currency, rules,
 *    window, creator and updater masked;
 *  - `commissionPlansAuthored`: other plans they created or last changed: name,
 *    assignment kind (a rep ref that is someone else is masked) and times.
 * Left out: the deal claims (deal-to-statement pointers erasure re-keys). Read only.
 */
async function exportSalesCommissionsSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const hit = (v: string | undefined): boolean => v !== undefined && forms.has(v);
  const mask = (v: string): string => (forms.has(v) ? v : 'other-participant');
  const own: unknown[] = [];
  const actions: unknown[] = [];
  for (const st of await listStatementsForSubjectExport(tenantId)) {
    const actors = {
      ...(st.submittedBy !== undefined ? { submittedBy: mask(st.submittedBy) } : {}),
      ...(st.approvedBy !== undefined ? { approvedBy: mask(st.approvedBy) } : {}),
      ...(st.paidBy !== undefined ? { paidBy: mask(st.paidBy) } : {}),
    };
    const times = { computedAt: st.computedAt, ...(st.approvedAt ? { approvedAt: st.approvedAt } : {}), ...(st.paidAt ? { paidAt: st.paidAt } : {}), updatedAt: st.updatedAt };
    if (forms.has(st.subjectId)) {
      own.push({
        statementId: st.statementId, orgId: st.orgId, planId: st.planId, period: st.period, currency: st.currency,
        lines: st.lines, total: st.total, ...(st.attainmentPct !== undefined ? { attainmentPct: st.attainmentPct } : {}),
        ...(st.excludedDeals ? { excludedDeals: st.excludedDeals } : {}), status: st.status, subjectId: st.subjectId, ...actors, ...times,
      });
    } else if (hit(st.submittedBy) || hit(st.approvedBy) || hit(st.paidBy)) {
      actions.push({ orgId: st.orgId, planId: st.planId, period: st.period, status: st.status, subjectId: 'other-participant', ...actors, ...times });
    }
  }
  const assigned: unknown[] = [];
  const authored: unknown[] = [];
  for (const p of await listPlansForSubjectExport(tenantId)) {
    const actors = { createdBy: mask(p.createdBy), ...(p.updatedBy !== undefined ? { updatedBy: mask(p.updatedBy) } : {}), createdAt: p.createdAt, updatedAt: p.updatedAt };
    if (p.assignment?.kind === 'rep' && forms.has(p.assignment.ref)) {
      assigned.push({ planId: p.planId, orgId: p.orgId, name: p.name, currency: p.currency, assignment: p.assignment, rules: p.rules, effectiveFrom: p.effectiveFrom, ...(p.effectiveTo ? { effectiveTo: p.effectiveTo } : {}), ...actors });
    } else if (forms.has(p.createdBy) || hit(p.updatedBy)) {
      const assignment = p.assignment ? { kind: p.assignment.kind, ref: p.assignment.kind === 'rep' ? mask(p.assignment.ref) : p.assignment.ref } : undefined;
      authored.push({ planId: p.planId, orgId: p.orgId, name: p.name, ...(assignment ? { assignment } : {}), ...actors });
    }
  }
  return {
    ...(own.length ? { commissionStatements: own } : {}),
    ...(actions.length ? { commissionStatementActions: actions } : {}),
    ...(assigned.length ? { commissionPlansAssigned: assigned } : {}),
    ...(authored.length ? { commissionPlansAuthored: authored } : {}),
  };
}
