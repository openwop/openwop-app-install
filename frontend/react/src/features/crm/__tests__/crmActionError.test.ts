/**
 * CRM-UX-14 — `crmActionError` is the ONE place a failed CRM write becomes
 * words for the user. The server's sentence is developer material: it goes to
 * `console.warn` and never to the toast. The HTTP status is what the UI can
 * name in the user's language.
 *
 * Sabotage that turns it red (wave-4 /grade-tests probes, 6/6 witnessed): a
 * status mapping returning null; the 5xx range narrowed to 500; the
 * console.warn dropped; the caller's fallback key ignored; `revertedErr`
 * dropping the reason; a non-transport error mapped to a status sentence.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import i18n from '../../../i18n/index.js';
import { CrmRequestError } from '../crmRequestError.js';
import { deleteContact, updateContactFields } from '../crmClient.js';
import { contactSourceLabel, crmActionError, crmActionReason, revertedErr } from '../crmUiHelpers.js';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('../../../ui/toast.js', () => ({ toast: { error: toastError, success: vi.fn() } }));

const WIRE = 'deleteContact returned 403 (subject lacks crm:write)';

beforeEach(() => { toastError.mockClear(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('crmActionError — status → localized copy, never the wire string', () => {
  const cases: Array<[number, string]> = [
    [400, 'httpBadRequest'],
    [403, 'httpForbidden'],
    [404, 'httpNotFound'],
    [409, 'httpConflict'],
    [413, 'httpTooLarge'],
    [422, 'httpUnprocessable'],
    [429, 'httpTooMany'],
    [500, 'httpServerError'],
    [502, 'httpServerError'],
    [503, 'httpServerError'],
  ];
  for (const [status, key] of cases) {
    it(`${status} → crm:${key}`, () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const out = crmActionError(new CrmRequestError(WIRE, status), 'deleteFailed');
      expect(out).toBe(i18n.t(`crm:${key}`));
      expect(out).not.toContain('returned');
      expect(out).not.toContain('crm:write');
    });
  }

  it('a contact whose refusal has nowhere to be kept: the change says why and what to do', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'conflict', message: 'wire', details: { reason: 'suppression_list_full' } }), { status: 409 })));
    try {
      for (const change of [() => deleteContact('c1'), () => updateContactFields('c1', { email: 'new@x.test' })]) {
        const err = await change().then(() => null, (e: unknown) => e);
        const out = crmActionError(err, 'deleteFailed');
        expect(out).toBe(i18n.t('crm:deleteRefusalListFull'));
        expect(out).toMatch(/asked not to be contacted.*Release holds/);
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it('a status the user cannot act on (401, 418) falls back to the caller\'s own key', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(crmActionError(new CrmRequestError(WIRE, 401), 'deleteFailed')).toBe(i18n.t('crm:deleteFailed'));
    expect(crmActionError(new CrmRequestError(WIRE, 418), 'addFailed')).toBe(i18n.t('crm:addFailed'));
  });

  it('a plain Error (network drop, non-transport throw) falls back too — the message is NOT surfaced', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = crmActionError(new Error('Failed to fetch'), 'saveFailed');
    expect(out).toBe(i18n.t('crm:saveFailed'));
    expect(out).not.toContain('Failed to fetch');
  });

  it('a non-Error throw falls back and does not crash', () => {
    expect(crmActionError('nope', 'actionFailed')).toBe(i18n.t('crm:actionFailed'));
    expect(crmActionError(undefined, 'actionFailed')).toBe(i18n.t('crm:actionFailed'));
  });

  it('the wire string reaches console.warn — the developer still gets the truth', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    crmActionError(new CrmRequestError(WIRE, 403), 'deleteFailed');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[crm]'), WIRE);
  });

  it('crmActionReason returns null when there is nothing status-specific to say', () => {
    expect(crmActionReason(new Error('x'))).toBeNull();
    expect(crmActionReason(new CrmRequestError('x', 401))).toBeNull();
    expect(crmActionReason(new CrmRequestError('x', 409))).toBe(i18n.t('crm:httpConflict'));
  });
});

describe('revertedErr — the optimistic-revert shape (CRM-UX-19 shares it with the board)', () => {
  it('leads with the status reason and ends on the reverted fact', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    revertedErr(new CrmRequestError(WIRE, 409));
    expect(toastError).toHaveBeenCalledTimes(1);
    const msg = toastError.mock.calls[0]![0] as string;
    expect(msg).toBe(`${i18n.t('crm:httpConflict')} — ${i18n.t('crm:changeReverted')}`);
    expect(msg).not.toContain('returned');
  });

  it('with no status-specific reason it says only that the change was reverted', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    revertedErr(new Error('Failed to fetch'));
    expect(toastError).toHaveBeenCalledWith(i18n.t('crm:changeReverted'));
  });
});

// #7812 — the Contacts list printed the stored leadSource verbatim, so people
// read `form:social` and a feature's own id.
describe('contactSourceLabel — a stored source reads as words', () => {
  it.each([
    ['booking', 'Booking page'],            // a host id with a catalog name
    ['anon-widget', 'Chat widget'],
    ['form:social', 'Form: Social'],        // <kind>:<detail>, kind named
    ['form', 'Form'],
    ['casavoga-party', 'Casavoga party'],   // an id no catalog names: put into words, not hidden
    ['partner_referral.2026', 'Partner referral 2026'],
    ['Trade show', 'Trade show'],           // a person's own text is left alone
    ['Webinar', 'Webinar'],
    ['referral', 'referral'],
    ['unknown:thing', 'unknown:thing'],     // an unnamed kind is not guessed at
    ['  ', ''],
  ])('%s → %s', (stored, shown) => {
    expect(contactSourceLabel(stored)).toBe(shown);
  });

  it('is empty for a contact with no source', () => {
    expect(contactSourceLabel(undefined)).toBe('');
    expect(contactSourceLabel(null)).toBe('');
  });

  it('a catalog string for an id wins — how a distribution names an id it writes', () => {
    i18n.addResource('en', 'crm', 'contactSource_casavoga-party', 'Party invitation');
    try {
      expect(contactSourceLabel('casavoga-party')).toBe('Party invitation');
    } finally {
      const bundle = i18n.getResourceBundle('en', 'crm') as Record<string, string>;
      delete bundle['contactSource_casavoga-party'];
    }
  });
});
