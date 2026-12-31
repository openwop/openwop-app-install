/**
 * Who may save a page, decided on the row that is written (ADR 0836 D2). One copy, for
 * every save a person makes: `PATCH /pages/:pageId`, and accepting the assistant's
 * suggestions (ADR 1368 D3). Moved out of `routes.ts` so the second can never be laxer.
 */
import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import { planExemptScopeOfRequest, type PlanExemptScope } from '../../host/operatorPlanExemption.js';
import { holdsCmsScope, requireLiveTier } from './cmsScope.js';
import { assertLocaleScopedSectionsPatch, updatePage, validateSections, type CmsLocaleGrant, type Page } from './cmsService.js';
import { asStored } from './cmsText.js';
import { liveEditGateActive } from './contentApproval.js';

/** The page-PATCH lane's live-edit refusal (a `published` page under the gate —
 *  `liveEditGateActive` carries the system-site exemption). ONE copy, shared by
 *  PATCH, confirm-source (ADR 0861 D6, grade-code CMSL2CD-2) and accepted suggestions, so
 *  the edit lanes cannot drift; `in_review` is left to the approval's version pin. */
export async function refusePublishedEditUnderGate(tenantId: string, orgId: string, current: Page, exemption: PlanExemptScope): Promise<void> {
  if (current.status === 'published' && await liveEditGateActive(tenantId, orgId, exemption)) {
    throw new OpenwopError(
      'conflict',
      'Publishing is gated on approval — edit this live page as a draft (its changes are published when the draft is approved).',
      409,
      { pageId: current.pageId, gate: 'cms-approval-gate', status: current.status },
    );
  }
}

type SaveOptions = NonNullable<Parameters<typeof updatePage>[5]>;
/** The checks of one save by the person behind `req`: the live tier, the approval gate, a
 *  translator's limits, the design right, and whether a scheduled publish stays.
 *  `sections` is what is being saved, for the translator check; undefined when unchanged. */
export function personSaveRules(
  req: Request, ctx: { tenantId: string; orgId: string }, grant: CmsLocaleGrant | null, sections: unknown, baseLocale: string,
): Pick<SaveOptions, 'authorize' | 'mayDesign' | 'keepSchedule'> {
  // Probed lazily and once: only a non-draft or scheduled page needs it, and autosave
  // runs this on every keystroke pause.
  let adminProbe: Promise<boolean> | null = null;
  const isAdmin = (): Promise<boolean> => (adminProbe ??= holdsCmsScope(req, 'host:content:publish'));
  return {
    authorize: async (current) => {
      if (current.status !== 'draft' && !(await isAdmin())) await requireLiveTier(req); // throws the canonical 403 (+ reason)
      await refusePublishedEditUnderGate(ctx.tenantId, ctx.orgId, current, planExemptScopeOfRequest(req, ctx.tenantId));
      if (grant && sections !== undefined) assertLocaleScopedSectionsPatch(current, asStored(() => validateSections(sections, baseLocale)), grant.locales);
    },
    mayDesign: () => holdsCmsScope(req, 'host:content:design'), // ADR 1365 D5
    // ADR 0836 D3 — an admin's edit keeps (re-pins) a pending scheduled publish; anyone
    // else's cancels it, visibly, in this same write.
    keepSchedule: () => isAdmin(),
  };
}
