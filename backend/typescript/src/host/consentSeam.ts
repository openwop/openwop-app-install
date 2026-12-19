/**
 * Consent seam (core-shrink S10, ADR 1241; user decision Q15) — the host-level
 * indirection that lets core code ask a visitor-consent question WITHOUT importing
 * the `consent` feature (that would be a core→feature up-dependency, ADR 0001). The
 * same inversion as `entitlementSeam.ts`, with one deliberate difference in the
 * default:
 *
 *   - The `consent` feature REGISTERS its port here when the feature is composed
 *     (`features/consent/feature.ts` calls `registerVisitorConsentPort()`; importing
 *     the store modules alone, as analytics, forms and commerce do, registers
 *     nothing — core-shrink W2d1). With it registered, every answer is the
 *     consent feature's own, so behaviour is identical to calling it directly —
 *     including its "toggle off ⇒ permissive" posture, which is the feature's
 *     decision, made inside the feature.
 *   - With NOTHING registered (a distribution that does not ship `consent`), the
 *     host DENIES every non-essential purpose (Q15: the user's decision, overriding
 *     the synthesis's permissive default). Only `necessary` is allowed; analytics,
 *     marketing and every strict category are refused, and a visitor carries no
 *     verified consent subject (no token can be verified without the feature).
 *
 * `hashSubjectKey` (the pure, tenant-salted subject reference every audit row uses)
 * is NOT here: core-shrink S9 moved it to `host/subjectKeyHash.ts`, its one home.
 */
import type { Request } from 'express';

/** The request header a GET lane reads a consent token from (a query parameter would
 *  land the bearer in request logs). Listed in `middleware/cors.ts`. */
export const CONSENT_TOKEN_HEADER = 'X-OpenWOP-Consent-Token';

/** The token a GET request carries in `CONSENT_TOKEN_HEADER`, or `undefined`. */
export function consentTokenHeaderOf(req: Request): string | undefined {
  const raw = req.headers[CONSENT_TOKEN_HEADER.toLowerCase()];
  return Array.isArray(raw) ? raw[0] : raw;
}

/** A visitor's region, as the consent feature resolves it from the request. */
export interface ConsentVisitorRegion { country: string; subdivision?: string }

/** What a visitor decision needs from its request, resolved ONCE (the token is
 *  validated before any store read, so its 400 is never masked as an outage). */
export interface VisitorConsentContext { tokenSubject: string | undefined; region: ConsentVisitorRegion | null }

/** The one purpose that never needs consent. Everything else is non-essential. */
export const ESSENTIAL_CONSENT_PURPOSE = 'necessary';

/** What the consent feature provides. */
export interface ConsentPort {
  /** May `subjectKey` be processed for `purpose` in this tenant? */
  isAllowed(tenantId: string, subjectKey: string, purpose: string): Promise<boolean>;
  /** Resolve a request's visitor context. Throws the feature's typed 400 for a
   *  supplied-but-invalid token. */
  visitorConsentContextOf(req: Request, tenantId: string, consentToken: unknown): VisitorConsentContext;
  /** Whether analytics may record for this visitor. */
  visitorAnalyticsAllowed(tenantId: string, sessionKey: string, ctx: VisitorConsentContext): Promise<boolean>;
}

let port: ConsentPort | null = null;

/** Called by the consent feature. A second registration replaces the first. */
export function registerConsentPort(p: ConsentPort): void { port = p; }

/** True when a consent feature has registered (the build ships it). */
export function consentPortRegistered(): boolean { return port !== null; }

/** Test-only: forget the registered port, so a test can assert the absent default. */
export function __unregisterConsentPortForTests(): ConsentPort | null {
  const was = port;
  port = null;
  return was;
}

/** May `subjectKey` be processed for `purpose`? Absent feature ⇒ only `necessary`. */
export async function isAllowed(tenantId: string, subjectKey: string, purpose: string): Promise<boolean> {
  if (port) return port.isAllowed(tenantId, subjectKey, purpose);
  return purpose === ESSENTIAL_CONSENT_PURPOSE;
}

/** A request's visitor context. Absent feature ⇒ no verified subject, unknown region. */
export function visitorConsentContextOf(req: Request, tenantId: string, consentToken: unknown): VisitorConsentContext {
  if (port) return port.visitorConsentContextOf(req, tenantId, consentToken);
  return { tokenSubject: undefined, region: null };
}

/** Whether analytics may record for this visitor. Absent feature ⇒ never (Q15). */
export async function visitorAnalyticsAllowed(tenantId: string, sessionKey: string, ctx: VisitorConsentContext): Promise<boolean> {
  if (port) return port.visitorAnalyticsAllowed(tenantId, sessionKey, ctx);
  return false;
}
