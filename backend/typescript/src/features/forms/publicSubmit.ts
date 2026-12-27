/**
 * The ONE public submission path (ADR 0017, ADR 0331, ADR 0295 correction
 * 2026-12-15). Both public doors call it: the JSON API
 * (`POST /public-forms/:formId/submit`, what the SPA renderer uses) and the
 * server-rendered form on a workspace's custom domain (`siteForm.ts`). So the
 * honeypot, the submit guards, the timing signal, validation, the burst ceiling, the at-most-once
 * key, the attribution caps and the consent-gated identity link are the same
 * code whichever page the visitor used.
 */

import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import { optionalString } from '../featureRoute.js';
import { createLogger } from '../../observability/logger.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { runSubmitGuards } from './submitGuards.js';
import { overSubmitBurst } from './submitBurst.js';
import { judgeTiming, timingHolds } from './submitTiming.js';
// Cross-feature (ADR 0226): the identity link is written through its owning
// analytics service, gated by the ONE consent helper (the beacon's own gate).
import { linkSession } from '../analytics/identityLinkService.js';
// Core-shrink W2d1 (ADR 1241 P5): asks the host consent seam, never analytics' gate.
// The gate re-exports the consent feature's own decision, which reads an unregistered
// toggle as permissive; the seam denies when the feature is not composed (Q15).
import { visitorAnalyticsAllowed, visitorConsentContextOf, type VisitorConsentContext } from '../../host/consentSeam.js';
import { recordFormConversion } from './formConversion.js';
import type { AdClick, SubmissionCapture } from './submissionSinks.js';
import {
  getPublishedForm, validateValues, recordSubmission, requireShownConsentVersions, HONEYPOT_FIELD, type FormDef, type Submission,
} from './formsService.js';

const TOGGLE_ID = 'forms';
const capLog = createLogger('forms.capture');

/** FORM-2 — the per-string cap on public `meta`, matched to the analytics
 *  beacon's `MAX_STR` (`analytics/analyticsService.ts`) so the two public write
 *  paths bound the same fields the same way. */
const MAX_META_STR = 1_024;
/** FORM-2 — the CLOSED attribution allowlist. Anything else on `body.utm` is
 *  dropped: the operator's inbox and CSV export render these cells verbatim, so
 *  an open-ended copy loop let a crafted share link write arbitrary text into
 *  them. Matches the five standard UTM parameters plus `utm_id` (GA4). */
export const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id'] as const;

const CLICK_ID_RE = /^[A-Za-z0-9._~-]{1,256}$/;
const CLICK_ID_KEYS = ['gclid', 'gbraid', 'wbraid', 'fbclid'] as const;
/** Meta's window for a click: older is never sent (`buildFbc` refuses it too). */
const CLICK_MAX_AGE_MS = 90 * 86_400_000;

/**
 * ADR 1289 D9 — the ad click a public submit carries (`body.adClick`), or none. Only
 * the shapes an ad platform issues are kept, and a Meta click time must be a real
 * past moment inside Meta's 90-day window. Anything else is dropped silently: public
 * input never fails a lead.
 */
export function adClickOf(raw: unknown, nowMs = Date.now()): AdClick | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const out: AdClick = {};
  for (const k of CLICK_ID_KEYS) {
    const v = r[k];
    if (typeof v === 'string' && CLICK_ID_RE.test(v)) out[k] = v;
  }
  const at = typeof r.fbclidAt === 'number' ? r.fbclidAt : Number(r.fbclidAt);
  if (out.fbclid && Number.isInteger(at) && at <= nowMs && at > nowMs - CLICK_MAX_AGE_MS) out.fbclidAt = at;
  else delete out.fbclid;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * A published form, gated on ITS tenant's `forms` toggle. Tenant from the form,
 * never the request. Uniform 404 on missing / unpublished / feature-off.
 */
export async function resolvePublicForm(formId: string): Promise<FormDef> {
  const notFound = (): OpenwopError => new OpenwopError('not_found', 'Form not found.', 404, {});
  if (typeof formId !== 'string' || formId.length > 128) throw notFound();
  const form = await getPublishedForm(formId);
  if (!form) throw notFound();
  if (!await formsEnabledFor(form.tenantId)) throw notFound();
  return form;
}

/** Forms are on for this workspace, with no signed-in person to ask about. */
export async function formsEnabledFor(tenantId: string): Promise<boolean> {
  return (await resolveOne(TOGGLE_ID, { tenantId }))?.enabled === true;
}

/**
 * Validate and record one public submission. `body` is the JSON API's body:
 * `{ values, clientKey?, referrer?, utm?, sessionKey?, consentToken?, context?, timing? }`.
 * Throws the validation / capacity errors the API documents.
 */
/**
 * ADR 0860 correction 2026-12-15 — the key reaches the stored row only when the ONE
 * decision allows analytics. Decided before anything is kept; a refusal, a bad token
 * or an unreadable consent store means no key, and the lead is stored all the same.
 *
 * Core-shrink W2d1 (ADR 1241 P5): asked through `host/consentSeam.ts`, so a build
 * without the consent feature keeps no key and verifies no token (Q15). Exported so
 * that is testable in such a build.
 */
export async function visitorSessionDecision(
  req: Request, tenantId: string, sessionKey: string | undefined, consentToken: unknown,
): Promise<{ visitorConsent: VisitorConsentContext | undefined; sessionKey: string | undefined; refusal: string | undefined }> {
  let visitorConsent: VisitorConsentContext | undefined;
  try {
    visitorConsent = visitorConsentContextOf(req, tenantId, consentToken);
    if (sessionKey && await visitorAnalyticsAllowed(tenantId, sessionKey, visitorConsent)) return { visitorConsent, sessionKey, refusal: undefined };
    return { visitorConsent, sessionKey: undefined, refusal: 'consent' };
  } catch (err) {
    return { visitorConsent, sessionKey: undefined, refusal: err instanceof OpenwopError ? err.code : 'error' };
  }
}

export async function submitPublicForm(req: Request, form: FormDef, body: Record<string, unknown>): Promise<Submission> {
  const values = (body.values ?? {}) as Record<string, unknown>;
  // honeypot: a filled decoy ⇒ probably a bot.
  // FRMB-HP — ANY non-empty value trips the trap (bots post numbers/arrays
  // too); a plain-string check let typed payloads through as "real" leads.
  //
  // ADR 0584 (FORM-UX-1) — WHAT THIS NO LONGER DOES, and why. It used to
  // answer `200 {ok:true}` here and return, persisting NOTHING. Toward a bot
  // that reads as the right posture; toward the browser extension, password
  // manager or AT tooling that filled the hidden `_hp_ref`, it was a lead
  // destroyed while the person was shown "Thanks — your submission was
  // received" and a funnel step advanced. The "never a spam oracle" argument
  // for it does not survive reading the two responses side by side: a clean
  // submit answered `201` WITH a `submissionId` and this answered `200`
  // WITHOUT one, so the trip was already trivially detectable. Quarantining
  // is therefore strictly better on BOTH counts — the responses are now
  // byte-identical (a real oracle-free posture) and the lead survives.
  const hp = values[HONEYPOT_FIELD];
  const hpFilled = hp !== undefined && hp !== null && hp !== false && !(typeof hp === 'string' && hp.trim() === '');
  const meta: Submission['meta'] = {};
  // FORM-2 — `referrer` and `utm` are attacker-controlled strings on an
  // UNAUTHENTICATED write path, and were unbounded in key count, key length
  // and value length while the `context` field two lines below was capped
  // "because public input is never trusted to grow storage". They now take
  // the analytics posture this type's own docblock always claimed:
  // `analyticsService.ts` runs UTM through a CLOSED allowlist + a 1024-char
  // per-value cap, and caps the referrer the same way.
  const referrer = optionalString(body.referrer)?.slice(0, MAX_META_STR);
  if (referrer) meta.referrer = referrer;
  // ADR 0226 (additive): the visitor's analytics session key, bounded to the
  // same 1024-char cap the analytics beacon applies to `sessionKey`.
  const sessionKey = optionalString(body.sessionKey)?.slice(0, MAX_META_STR);
  // ADR 0860 D3 — the visitor's consent context, resolved ONCE and handed to
  // the sinks transiently (never persisted). An invalid `consentToken` must not
  // fail the capture: the sinks get `visitorConsent: null`, which each treats as
  // NOT consented, no link is written, and the refusal is logged below.
  const { visitorConsent, sessionKey: keptKey, refusal: consentRefusal } = await visitorSessionDecision(req, form.tenantId, sessionKey, body.consentToken);
  if (keptKey) meta.sessionKey = keptKey;
  if (body.utm && typeof body.utm === 'object') {
    const raw = body.utm as Record<string, unknown>;
    const utm: Record<string, string> = {};
    // The allowlist is the `utm_*` spelling the first-party renderer sends
    // (it copies `utm_`-prefixed query params verbatim), NOT analytics'
    // bare `source`/`medium` — the stored rows and the CSV export columns
    // are in this spelling and must keep reading back.
    for (const k of UTM_KEYS) {
      const v = raw[k];
      if (typeof v === 'string' && v) utm[k] = v.slice(0, MAX_META_STR);
    }
    if (Object.keys(utm).length > 0) meta.utm = utm;
  }
  // ADR 0332 (additive): bounded, opaque embed context — ≤8 string entries,
  // keys ≤64 / values ≤256 chars; anything else is silently dropped (public
  // input is never trusted to grow storage).
  if (body.context && typeof body.context === 'object') {
    const context: Record<string, string> = {};
    for (const [k, v] of Object.entries(body.context as Record<string, unknown>)) {
      if (typeof v !== 'string' || k.length > 64 || v.length > 256) continue;
      if (Object.keys(context).length >= 8) break;
      context[k] = v;
    }
    if (Object.keys(context).length > 0) meta.context = context;
  }
  // ADR 0338 §D4 — registered submit guards; a deny takes the same
  // QUARANTINE posture as the honeypot. This seam is built for CAPTCHA
  // providers, which have real false-positive rates, so "deny ⇒ discard the
  // lead and say thank-you" was the worst possible default here.
  const guardAllowed = hpFilled || (await runSubmitGuards(form, values, meta));
  let flagged: Submission['flagged'] | undefined = hpFilled ? 'honeypot' : guardAllowed ? undefined : 'guard';
  if (flagged) capLog.warn(flagged === 'honeypot' ? 'honeypot_dropped' : 'guard_denied', { formId: form.formId, tenantId: form.tenantId });
  // FRM-06 — the timing signal (`submitTiming.ts`): sent sooner than a person
  // can fill a form ⇒ held, the honeypot's posture. Judged for a submission
  // nothing else already held, so each held row names ONE control.
  if (!flagged) {
    const timing = judgeTiming(form.formId, body.timing);
    if (timingHolds(form, timing)) {
      flagged = 'timing';
      capLog.warn('timing_held', { formId: form.formId, tenantId: form.tenantId, verdict: timing });
    }
  }
  const clean = validateValues(form, values);
  // ADR 1323 D2 — a ticked consent box must carry the version of the words it showed.
  requireShownConsentVersions(form, clean, body.consentVersions);
  // ADR 0850 D5 — the per-form burst ceiling, judged only for a submission
  // that would otherwise be CLEAN, and AFTER validation (an invalid body is a
  // 400 and never counts). Over it, the row is quarantined, not refused.
  if (!flagged && overSubmitBurst(form.formId)) {
    flagged = 'burst';
    capLog.warn('submit_burst_held', { formId: form.formId, tenantId: form.tenantId });
  }
  // FRMB-IDEM — optional at-most-once key (bounded, opaque); absent keeps
  // the legacy always-append shape.
  const clientKey = typeof body.clientKey === 'string' && body.clientKey.length > 0 && body.clientKey.length <= 128 ? body.clientKey : undefined;
  // ADR 1289 D9 — an ad click rides only with a consent token the server verified.
  // The lead sink checks the advertising choice for that token's subject itself.
  const adClick = visitorConsent?.tokenSubject ? adClickOf(body.adClick) : undefined;
  const capture: SubmissionCapture = { visitorConsent: visitorConsent ?? null, ...(adClick ? { adClick } : {}) };
  const submission = await recordSubmission(form, clean, meta, clientKey, flagged, capture);
  // ADR 0236 correction 2026-12-15 — one conversion for one real submission, whichever
  // door it came through. Here and not in a sink: the lead retry sweep re-runs sinks.
  if (capture.delivered) await recordFormConversion(form, submission);
  // D4 (ADR 0226): deterministic session↔contact link. BEST-EFFORT: a link
  // failure never fails the submit (the lead is captured).
  //
  // ADR 0860 D7 — only for a contact THIS submission CREATED. An email that
  // matches an existing contact is an attach (ADR 0627 D6), and anyone can type
  // Bob's email: linking there would attach the submitter's browsing to Bob.
  // The existing contact still gets a timeline activity (the CRM sink); the
  // verified re-identification lane is the signed email click (ADR 0651 D1).
  // A `clientKey` replay returns the stored row, so the link also requires the
  // request's key to be the one that row was captured with (architect M5).
  if (sessionKey && submission.contactId) {
    const skip = (reason: string): void => capLog.info('forms_identity_link_skipped', { tenantId: form.tenantId, formId: form.formId, reason });
    // ADR 0857 D3 — the SAME decision the beacon makes (one helper), made above.
    if (!meta.sessionKey) skip(consentRefusal ?? 'consent');
    else if (submission.contactCreated !== true) skip('existing_contact');
    else if (submission.meta.sessionKey !== sessionKey) skip('replayed_submission');
    else {
      try {
        await linkSession(form.tenantId, sessionKey, submission.contactId, 'form-submit');
      } catch (err) {
        // Best-effort — the submission is already durable. Logged (review L1).
        skip(err instanceof OpenwopError ? err.code : 'error');
      }
    }
  }
  return submission;
}
