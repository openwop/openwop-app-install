/**
 * Campaign Studio FRM-06 — a second spam signal on the public submit that asks
 * nothing of the visitor: how long the form was open before it was sent.
 *
 * The first signal is the honeypot. The guard seam (`submitGuards.ts`) was built
 * for a CAPTCHA and ships with no provider, and a visible challenge is exactly
 * what blocks assistive technology. This one is invisible to everyone: the
 * server signs the time it handed the form out, the form sends that token back
 * untouched, and a submission that arrives sooner than a person can fill a form
 * is HELD.
 *
 * "Held" is the honeypot's posture (ADR 0584): the row is stored as
 * `flagged: 'timing'`, delivered nowhere, answered with the same 201 a clean
 * submit gets, and an operator can release it. It is never a refusal and never
 * an oracle.
 *
 * It never penalises being SLOW. A screen-reader, switch or voice user takes
 * longer, not less; there is no upper limit a person can miss while filling in
 * the form. The only clock is the lower bound.
 *
 * What it does NOT do, stated. A sender that omits the token, or replays one a
 * day old, is not held by default: a page cached for longer than a token lives,
 * or an older copy of the app still open in a tab, sends exactly that, and those
 * are real people. A form can opt into `strictSpamCheck`, which holds those too;
 * that is the operator's trade, per form. And a sender that fetches a token and
 * waits two seconds passes: this slows and sorts, it is not a wall.
 *
 * Stateless: an HMAC over the form id and the issue time with the session
 * secret. An unreadable secret issues no token and judges `unavailable`, which
 * holds nothing even on a strict form: a signing outage must not hold every lead.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readSessionSecret } from '../../middleware/cookieSession.js';

/** A submission sooner than this after the form was handed out is held. */
export const MIN_FILL_MS = 2_000;
/** `OPENWOP_FORMS_MIN_FILL_MS` overrides it (a whole number of milliseconds, 0
 *  to 60 000; 0 turns the lower bound off). Anything else keeps the default. */
function minFillMs(): number {
  const raw = process.env.OPENWOP_FORMS_MIN_FILL_MS;
  if (raw === undefined || raw.trim() === '') return MIN_FILL_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 60_000 ? n : MIN_FILL_MS;
}
/** A token older than this is `stale` (bounds how long one fetched token can be replayed). */
export const TOKEN_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
/** A token issued further in the future than this was not issued by this host. */
const MAX_SKEW_MS = 60_000;
const PREFIX = 'forms-timing:v1\u0000';

export type TimingVerdict = 'ok' | 'too_fast' | 'missing' | 'invalid' | 'stale' | 'unavailable';

function mac(formId: string, issuedAt: number): Buffer {
  return createHmac('sha256', readSessionSecret()).update(`${PREFIX}${formId}\u0000${issuedAt}`).digest();
}

/** The token a rendered form carries, or undefined when it cannot be signed. */
export function issueTimingToken(formId: string, nowMs: number = Date.now()): string | undefined {
  try { return `${nowMs.toString(36)}.${mac(formId, nowMs).toString('base64url')}`; } catch { return undefined; }
}

export function judgeTiming(formId: string, token: unknown, nowMs: number = Date.now()): TimingVerdict {
  if (token === undefined || token === null || token === '') return 'missing';
  if (typeof token !== 'string' || token.length > 128) return 'invalid';
  const dot = token.indexOf('.');
  if (dot <= 0) return 'invalid';
  const stamp = token.slice(0, dot);
  if (!/^[0-9a-z]{1,12}$/.test(stamp)) return 'invalid';
  const issuedAt = parseInt(stamp, 36);
  if (!Number.isSafeInteger(issuedAt)) return 'invalid';
  let expected: Buffer;
  try { expected = mac(formId, issuedAt); } catch { return 'unavailable'; }
  let given: Buffer;
  try { given = Buffer.from(token.slice(dot + 1), 'base64url'); } catch { return 'invalid'; }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'invalid';
  const elapsed = nowMs - issuedAt;
  if (elapsed < -MAX_SKEW_MS) return 'invalid';
  if (elapsed > TOKEN_MAX_AGE_MS) return 'stale';
  return elapsed < minFillMs() ? 'too_fast' : 'ok';
}

/** Does this verdict hold the submission? `too_fast` always; an absent, forged
 *  or day-old token only on a form that opted into the strict check. */
export function timingHolds(form: { strictSpamCheck?: boolean }, verdict: TimingVerdict): boolean {
  if (verdict === 'too_fast') return true;
  return form.strictSpamCheck === true && (verdict === 'missing' || verdict === 'invalid' || verdict === 'stale');
}

/** May a re-rendered form keep the token it was posted with? Only one this host
 *  signed and that has not expired, so the clock keeps running from the first render. */
export function timingTokenReusable(formId: string, token: unknown, nowMs: number = Date.now()): boolean {
  const v = judgeTiming(formId, token, nowMs);
  return v === 'ok' || v === 'too_fast';
}
