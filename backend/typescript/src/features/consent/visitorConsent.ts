/**
 * ADR 0860 D3 — the ONE decision for every public-visitor analytics lane: the
 * beacon, the page read's experiment assignment, the funnel view/step/next routes,
 * the funnel attribution sink and the form submit's identity-link gate. It moved
 * here from `analytics/consentGate.ts` (which now delegates) so `publishing` and
 * `funnels` reach it over their existing `consent` edge.
 *
 * The rule (ADR 0857 D3, unchanged): with no token, the decision is for the
 * `sessionKey`; with a token, it is for the `visitor:` subject the token names, and
 * an erasure-tombstoned `sessionKey` stays refused (a token must not resurrect a key
 * the operator erased). New in ADR 0860: the request's region rides along, so a
 * visitor with no record falls to the region-aware default instead of the
 * unset-policy deny.
 *
 * A supplied token is validated even when the `consent` toggle is off: the same
 * request must not mean two things depending on a toggle the caller cannot see.
 */

import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import { CONSENT_CATEGORIES, isAllowed, isErasureTombstoned, type ConsentCategory } from './consentService.js';
import { verifyPublicSubjectToken } from './publicSubjectToken.js';
import { visitorRegionOf } from './visitorRegion.js';
import { registerConsentPort, type VisitorConsentContext } from '../../host/consentSeam.js';

// Core-shrink S10 (ADR 1241): the token header, its reader and the context type moved,
// unchanged, to `host/consentSeam.ts`, so core code (publishing) reads them without
// importing this feature. Re-exported here for this feature's own callers.
export { CONSENT_TOKEN_HEADER, consentTokenHeaderOf, type VisitorConsentContext } from '../../host/consentSeam.js';

/** Resolve the consent subject a request carries. Throws the typed 400 for a
 *  supplied-but-invalid token; returns `undefined` when none was supplied. */
export function resolveConsentTokenSubject(tenantId: string, consentToken: unknown): string | undefined {
  if (consentToken === undefined) return undefined;
  const invalid = (): never => {
    throw new OpenwopError(
      'validation_error',
      'Invalid `consentToken`. Omit the field, or mint a fresh token through the public consent lane and send that instead.',
      400,
      { field: 'consentToken' },
    );
  };
  // PRESENCE, not truthiness (the CONS-2 review F1 lesson): `""`, `null`, `0`
  // are supplied-and-invalid, never "absent".
  if (typeof consentToken !== 'string' || consentToken.trim().length === 0) return invalid();
  return verifyPublicSubjectToken(tenantId, consentToken.trim()) ?? invalid();
}

export function visitorConsentContextOf(req: Request, tenantId: string, consentToken: unknown): VisitorConsentContext {
  return { tokenSubject: resolveConsentTokenSubject(tenantId, consentToken), region: visitorRegionOf(req) };
}

/** Whether analytics may record for this visitor. */
export async function visitorAnalyticsAllowed(tenantId: string, sessionKey: string, ctx: VisitorConsentContext): Promise<boolean> {
  const visitor = { region: ctx.region };
  if (ctx.tokenSubject === undefined) return isAllowed(tenantId, sessionKey, 'analytics', { visitor });
  if (sessionKey && await isErasureTombstoned(tenantId, sessionKey)) return false;
  return isAllowed(tenantId, ctx.tokenSubject, 'analytics', { visitor });
}

// ADR 0951 P2 review #6: there is deliberately no replay predicate here. Whether
// a visit may be recorded is decided in one place: the upload lane requires the
// consent token's subject, and `putReplayChunk` records only under that
// subject's live strict grant generation (`getStrictGrantGeneration`). A second
// predicate here once said yes to a legacy grant the real gate refuses.

const isConsentCategory = (p: string): p is ConsentCategory => (CONSENT_CATEGORIES as readonly string[]).includes(p);

// Core-shrink S10 (ADR 1241, Q15) — this feature answers the host consent seam, so with
// consent in the build every core answer is this feature's, exactly as when core imported
// it directly.
//
// > CORRECTED 2026-12-17 (core-shrink W2d1): this used to run when THIS module loaded.
// > But the module is imported by more than the feature: analytics' consent gate
// > re-exports it, and forms and commerce import that gate, so a build that excluded
// > consent still loaded it (forms is compiled into every build) and registered the
// > port. The seam then answered with the feature's "toggle unregistered ⇒ permissive"
// > instead of Q15's deny. Now only `feature.ts` calls this, and the generated registry
// > of a distribution without consent never imports `feature.ts`.
export function registerVisitorConsentPort(): void {
  registerConsentPort({
    isAllowed: (tenantId, subjectKey, purpose) => (isConsentCategory(purpose) ? isAllowed(tenantId, subjectKey, purpose) : Promise.resolve(false)),
    visitorConsentContextOf,
    visitorAnalyticsAllowed,
  });
}
