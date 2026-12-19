/**
 * Core-shrink S10 (ADR 1241; user decision Q15) — the host consent seam.
 *
 * Core publishing asks `host/consentSeam.ts` instead of importing the consent feature.
 * Two legs:
 *   - ABSENT (a distribution that does not ship `consent`): the host DENIES every
 *     non-essential purpose. Only `necessary` passes; analytics never records; a
 *     supplied token is not verified (no subject).
 *   - PRESENT: composing the consent feature registers ITS functions on the seam, so the
 *     seam's answer is the feature's own. The live route behaviour with consent present
 *     is pinned end to end by adr0860-visitor-consent.test.ts (booted app, real store).
 *
 * `hashSubjectKey` lives in `host/subjectKeyHash.ts` (core-shrink S9), not in the
 * seam: same digest, same 16-char cut, and the consent feature re-exports the SAME
 * function.
 *
 * Sabotage that turns this red: make the absent default `return true` (or permissive
 * for any purpose), or stop `consent/feature.ts` registering its port.
 */
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  __unregisterConsentPortForTests,
  consentPortRegistered,
  consentTokenHeaderOf,
  CONSENT_TOKEN_HEADER,
  ESSENTIAL_CONSENT_PURPOSE,
  isAllowed,
  registerConsentPort,
  visitorAnalyticsAllowed,
  visitorConsentContextOf,
  type ConsentPort,
} from '../src/host/consentSeam.js';
import { hashSubjectKey } from '../src/host/subjectKeyHash.js';
import * as visitorConsent from '../src/features/consent/visitorConsent.js';
// Composing the feature registers its port (core-shrink W2d1: feature.ts, not the
// visitorConsent module, makes the call).
import '../src/features/consent/feature.js';
import { hashSubjectKey as consentHashSubjectKey, CONSENT_CATEGORIES } from '../src/features/consent/consentService.js';
import { dsarSubjectHash } from '../src/host/dsarRequestLog.js';

const req = (headers: Record<string, string> = {}): Request => ({ headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) } as unknown as Request);

/** The port the consent feature registered when its module loaded (imported above). */
let featurePort: ConsentPort | null = null;
const withAbsentFeature = async (fn: () => Promise<void> | void): Promise<void> => {
  featurePort = __unregisterConsentPortForTests();
  try { await fn(); } finally { if (featurePort) registerConsentPort(featurePort); }
};

afterEach(() => { expect(consentPortRegistered(), 'a test left the consent port unregistered').toBe(true); });

describe('host consent seam — consent feature ABSENT (Q15: deny non-essential)', () => {
  it('allows only the essential purpose', async () => {
    await withAbsentFeature(async () => {
      expect(consentPortRegistered()).toBe(false);
      expect(await isAllowed('t1', 'visitor:a', ESSENTIAL_CONSENT_PURPOSE)).toBe(true);
      const nonEssential = CONSENT_CATEGORIES.filter((c) => c !== ESSENTIAL_CONSENT_PURPOSE);
      expect(nonEssential.length, 'the purpose vocabulary is not empty').toBeGreaterThan(3);
      for (const purpose of [...nonEssential, 'some-future-purpose']) {
        expect(await isAllowed('t1', 'visitor:a', purpose), purpose).toBe(false);
      }
    });
  });

  it('never lets analytics record for a visitor, with or without a token', async () => {
    await withAbsentFeature(async () => {
      expect(await visitorAnalyticsAllowed('t1', 'sess-1', { tokenSubject: undefined, region: null })).toBe(false);
      expect(await visitorAnalyticsAllowed('t1', 'sess-1', { tokenSubject: 'visitor:x', region: { country: 'US' } })).toBe(false);
    });
  });

  it('verifies no token: the visitor carries no consent subject', async () => {
    await withAbsentFeature(() => {
      expect(visitorConsentContextOf(req({ [CONSENT_TOKEN_HEADER]: 'anything' }), 't1', 'anything')).toEqual({ tokenSubject: undefined, region: null });
    });
  });
});

describe('host consent seam — consent feature PRESENT', () => {
  it('loading the feature registers its own functions', () => {
    expect(consentPortRegistered()).toBe(true);
    const port = __unregisterConsentPortForTests();
    registerConsentPort(port!);
    expect(port!.visitorConsentContextOf).toBe(visitorConsent.visitorConsentContextOf);
    expect(port!.visitorAnalyticsAllowed).toBe(visitorConsent.visitorAnalyticsAllowed);
  });

  it('a supplied-but-invalid token gets the feature\'s typed 400 through the seam', () => {
    let thrown: unknown;
    try { visitorConsentContextOf(req(), 't1', ''); } catch (err) { thrown = err; }
    expect(thrown).toMatchObject({ code: 'validation_error', httpStatus: 400 });
    expect(visitorConsentContextOf(req(), 't1', undefined)).toEqual({ tokenSubject: undefined, region: null });
  });

  it('the seam delegates every question to the registered port', async () => {
    const calls: string[] = [];
    const fake: ConsentPort = {
      isAllowed: async (_t, _s, p) => { calls.push(`isAllowed:${p}`); return true; },
      visitorConsentContextOf: () => { calls.push('ctx'); return { tokenSubject: 'visitor:f', region: null }; },
      visitorAnalyticsAllowed: async () => { calls.push('analytics'); return true; },
    };
    const real = __unregisterConsentPortForTests();
    registerConsentPort(fake);
    try {
      expect(await isAllowed('t', 's', 'analytics')).toBe(true);
      expect(visitorConsentContextOf(req(), 't', undefined)).toEqual({ tokenSubject: 'visitor:f', region: null });
      expect(await visitorAnalyticsAllowed('t', 's', { tokenSubject: undefined, region: null })).toBe(true);
      expect(calls).toEqual(['isAllowed:analytics', 'ctx', 'analytics']);
    } finally { registerConsentPort(real!); }
  });

  it('an unknown purpose is refused by the feature adapter, not passed through', async () => {
    expect(await isAllowed('t1', 'visitor:a', 'not-a-consent-category')).toBe(false);
  });
});

describe('moved helpers are unchanged', () => {
  it('consentTokenHeaderOf reads the header, first value of a list', () => {
    expect(consentTokenHeaderOf(req({ [CONSENT_TOKEN_HEADER]: 'tok' }))).toBe('tok');
    expect(consentTokenHeaderOf({ headers: { [CONSENT_TOKEN_HEADER.toLowerCase()]: ['a', 'b'] } } as unknown as Request)).toBe('a');
    expect(consentTokenHeaderOf(req())).toBeUndefined();
    expect(visitorConsent.consentTokenHeaderOf).toBe(consentTokenHeaderOf);
    expect(visitorConsent.CONSENT_TOKEN_HEADER).toBe('X-OpenWOP-Consent-Token');
  });

  it('hashSubjectKey is the same tenant-salted 16-char digest, shared with the feature', () => {
    const want = createHash('sha256').update('tenant-1:alice@example.test').digest('hex').slice(0, 16);
    expect(hashSubjectKey('tenant-1', 'alice@example.test')).toBe(want);
    expect(consentHashSubjectKey).toBe(hashSubjectKey);
    expect(dsarSubjectHash('tenant-1', 'alice@example.test')).toBe(want);
  });
});
