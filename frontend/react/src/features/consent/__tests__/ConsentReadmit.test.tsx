/**
 * ADR 0657 D7 — CONS-UX-24 / CONS-UX-26: the audited door back for an erased
 * subject.
 *
 * Erasure tombstones every resolved key and the tombstone out-ranks every
 * public re-subscribe path, so a person who asked to be forgotten and later
 * asks to return had NO route back — not through a form, not through the
 * preference page, not through the console. This pins the console's control:
 * where it appears (a completed erasure — including the zero-row one; and, since
 * ADR 0849 D3, a lookup that reports the subject ERASED — never a plain "no record"
 * lookup, which case 4 pins), what it demands (a
 * ≥ 20-char attestation AND the typed subject key), what it sends, and how each
 * of the three answers is rendered: re-admitted (durable, announced),
 * `not_erased` (information, never an error), refused (inside the dialog).
 *
 * Both live regions are reset per case (module state), and the CN2UX-2 case waits for
 * the re-read's own result before judging that it stayed silent (/grade-tests w110).
 *
 * Sabotage-witnessed (/grade-tests w9, re-probed w110): treating an erased lookup as "none", dropping
 * the receipt's door or adding one to a no-record lookup, either dialog gate, the
 * outcome's announce / silent re-read / re-read / focus, the not_erased toast, or the
 * 403 / validation_error branches — each reds a case below.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react';
import type { ReadmitResult, SubjectErasureResult } from '../consentClient.js';
import { announce, currentAnnouncements } from '../../../ui/announce.js';

// Every message sent to the live region, in order. The final polite value alone cannot
// show that the CN2UX-2 re-read stayed silent: the re-read resolves in a microtask,
// BEFORE the outcome Notice's passive effect speaks, so a re-read that announced would
// be overwritten and invisible. The wrapper still delegates to the real announcer.
const announceCalls = vi.hoisted((): string[] => []);
vi.mock('../../../ui/announce.js', async (orig) => {
  const real = await orig<typeof import('../../../ui/announce.js')>();
  return {
    ...real,
    announce: (message: string, opts?: { assertive?: boolean }): void => { announceCalls.push(message); real.announce(message, opts); },
  };
});

let eraseResult: SubjectErasureResult;
let readmitAnswer: ReadmitResult | Error;
const readmitSubject = vi.fn();
const getSubject = vi.fn();
const toastInfo = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock('../consentClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listDsarRequests: vi.fn(async () => []),
  listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
  getPolicy: vi.fn(async () => ({ policy: { tenantId: 't', regulatedRegions: [], defaultMode: 'opt-in' }, legalHold: null })),
  getAccess: vi.fn(async () => ({ canManage: true })), // ADR 0849 D1 — an admin by default
  listRecords: vi.fn(async () => []),
  getSubject: (...a: unknown[]) => getSubject(...a),
  deleteSubject: vi.fn(async () => eraseResult),
  readmitSubject: (...a: unknown[]) => readmitSubject(...a),
}));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m), info: (m: string) => toastInfo(m), warning: vi.fn() } }));
vi.mock('../../../ui/confirm.js', () => ({ confirm: vi.fn(async () => true) }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => ({ enabled: true, locked: false, loading: false, status: 'on' as const, isBeta: false, variant: null, entitled: true, resolutionFailed: false }),
}));

import { ConsentPage } from '../ConsentPage.js';

async function mount(): Promise<HTMLInputElement> {
  render(<ConsentPage />);
  await act(async () => {});
  await waitFor(() => expect(screen.getAllByLabelText(/subject key/i)[0]!).toBeTruthy());
  return screen.getAllByLabelText(/subject key/i)[0]! as HTMLInputElement;
}
const type = (el: HTMLElement, v: string): void => { fireEvent.change(el, { target: { value: v } }); };
const click = (name: RegExp): void => { fireEvent.click(screen.getByRole('button', { name })); };

const ATTESTATION = 'Asked by email on 11 Sep to receive the newsletter again; ticket 4821.';

/** Open the dialog from the ERASED-lookup path (ADR 0849 D3). */
async function openFromLookup(key = 'erased-1'): Promise<void> {
  const input = await mount();
  type(input, key);
  click(/look up/i);
  await screen.findByText(/^erased on /i);
  click(/re-admit subject/i);
  await screen.findByRole('dialog');
}

/** Fill both gates and submit. */
function fillAndSubmit(key = 'erased-1', attestation = ATTESTATION): void {
  type(screen.getByLabelText(/your statement that this person asked to return/i), attestation);
  type(screen.getByLabelText(new RegExp(`type ${key} to confirm`, 'i')), key);
  click(/^re-admit$/i);
}

beforeEach(() => {
  eraseResult = { ok: true, consentRecord: true, erasure: { total: 4, failed: 0, keysResolved: 2 } };
  readmitAnswer = { readmitted: true, subjectKey: 'erased-1' };
  getSubject.mockReset();
  getSubject.mockImplementation(async () => ({ record: null, erased: true, erasedAt: '2026-09-01T10:00:00.000Z' }));
  readmitSubject.mockReset();
  readmitSubject.mockImplementation(async () => { if (readmitAnswer instanceof Error) throw readmitAnswer; return readmitAnswer; });
  toastInfo.mockClear(); toastSuccess.mockClear(); toastError.mockClear();
  // The live-region values are module state that no case resets: without this the
  // two "announced" cases below can each pass on the OTHER case's "Re-admitted"
  // announcement under shuffle (/grade-tests w110).
  announce(''); announce('', { assertive: true });
  announceCalls.length = 0;
});
afterEach(cleanup);

describe('where the door back is offered', () => {
  it('ADR 0849 D3 — a lookup of an ERASED subject says so, with the date, and offers Re-admit', async () => {
    const input = await mount();
    type(input, 'erased-1');
    click(/look up/i);
    await screen.findByText(/^erased on /i);
    expect(screen.queryByText(/no consent record for that subject/i), 'erased is not "never recorded"').toBeNull();
    expect(screen.getByRole('button', { name: /re-admit subject/i })).toBeTruthy();
    // …and the hint says what it does NOT do.
    expect(screen.getByText(/no consent is granted until they opt in again/i)).toBeTruthy();
  });

  it('a completed erasure receipt offers Re-admit — including the zero-row one (the tombstone is written either way)', async () => {
    eraseResult = { ok: true, consentRecord: false, erasure: { total: 4, failed: 0, keysResolved: 1, foundNothing: true, rowsTouched: 0 } };
    const input = await mount();
    type(input, 'erased-2');
    click(/^erase$/i);
    await screen.findByText(/found NOTHING to erase/i);
    expect(screen.getByRole('button', { name: /re-admit subject/i })).toBeTruthy();
  });

  it('a PARTIAL erasure does not offer Re-admit — the operator\'s job is to finish the erasure', async () => {
    eraseResult = { ok: false, consentRecord: true, erasure: { total: 4, failed: 1, keysResolved: 1, failedFeatures: ['x'] } };
    const input = await mount();
    type(input, 'erased-3');
    click(/^erase$/i);
    await screen.findByRole('button', { name: /retry erasure/i });
    expect(screen.queryByRole('button', { name: /re-admit subject/i })).toBeNull();
  });

  it('ADR 0849 D3 — a never-recorded, never-erased subject offers no Re-admit (there is no block to lift)', async () => {
    getSubject.mockImplementation(async () => ({ record: null, erased: false }));
    const input = await mount();
    type(input, 'never-seen');
    click(/look up/i);
    await screen.findByText(/no consent record for that subject/i);
    expect(screen.queryByRole('button', { name: /re-admit subject/i })).toBeNull();
  });

  it('a lookup that FOUND a record offers no Re-admit (a live record is not a tombstone)', async () => {
    getSubject.mockImplementation(async () => ({ record: { subjectKey: 'alive', categories: { necessary: true, analytics: true, marketing: false }, ts: '2026-08-01T00:00:00.000Z' }, erased: false }));
    const input = await mount();
    type(input, 'alive');
    click(/look up/i);
    await screen.findByText(/consent for/i);
    expect(screen.queryByRole('button', { name: /re-admit subject/i })).toBeNull();
  });
});

describe('the dialog demands an attestation AND the typed key', () => {
  it('stays disarmed until the statement is ≥ 20 chars and the key is typed; then calls the route with both', async () => {
    await openFromLookup();
    const submit = screen.getByRole('button', { name: /^re-admit$/i }) as HTMLButtonElement;
    expect(submit.disabled, 'disarmed at open').toBe(true);

    // A long statement alone is not enough.
    type(screen.getByLabelText(/your statement that this person asked to return/i), ATTESTATION);
    expect(submit.disabled, 'statement without the typed key').toBe(true);

    // The typed key with a SHORT statement is not enough either.
    type(screen.getByLabelText(/your statement that this person asked to return/i), 'too short');
    type(screen.getByLabelText(/type erased-1 to confirm/i), 'erased-1');
    expect(submit.disabled, 'typed key with a 9-char statement').toBe(true);
    expect(screen.getByText(/9 of at least 20 characters/i)).toBeTruthy();

    type(screen.getByLabelText(/your statement that this person asked to return/i), ATTESTATION);
    expect(submit.disabled, 'both gates met').toBe(false);
    fireEvent.click(submit);

    await waitFor(() => expect(readmitSubject).toHaveBeenCalledTimes(1));
    expect(readmitSubject.mock.calls[0]).toEqual(['org-1', 'erased-1', ATTESTATION]);
  });

  it('the dialog says it grants nothing by itself and is audited', async () => {
    await openFromLookup();
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toMatch(/grants nothing by itself/i);
    expect(dialog.textContent).toMatch(/audit log/i);
    expect(dialog.textContent).toMatch(/asked to return/i);
  });
});

describe('the three answers', () => {
  it('re-admitted: the dialog closes and a DURABLE, announced statement says no consent was granted', async () => {
    await openFromLookup();
    fillAndSubmit();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const done = await screen.findByText(/re-admitted .*erased-1/i);
    expect(done.textContent).toMatch(/no consent was granted/i);
    // Spoken, not just shown — the outcome of an action the operator took.
    // The announcement comes from a passive effect that can flush after findBy sees the DOM; wait for it.
    await waitFor(() => expect(currentAnnouncements().polite).toMatch(/re-admitted/i));
    expect(currentAnnouncements().polite).toMatch(/no consent was granted/i);
    // No toast doubles it (same live region — DS-8).
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('CN2UX-2 — after a re-admit the erased panel is re-read, never left contradicting the outcome', async () => {
    await openFromLookup();
    getSubject.mockImplementation(async () => ({ record: null, erased: false }));
    announceCalls.length = 0;
    fillAndSubmit();
    await screen.findByText(/re-admitted .*erased-1/i);
    // The re-read LANDED: the panel now shows what the server says after the re-admit.
    // (Clearing the panel alone — `setLookup(null)` without the re-read — would also
    // remove "Erased on", so that absence cannot witness the re-read.)
    expect(await screen.findByText(/no consent record for that subject/i)).toBeTruthy();
    expect(getSubject).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/^erased on /i)).toBeNull();
    expect(screen.queryByRole('button', { name: /re-admit subject/i }), 'no door back to a door already used').toBeNull();
    // Asserted AFTER the re-read settled, against every message sent (see `announceCalls`):
    // the final polite value alone would hide a re-read that spoke first.
    await waitFor(() => expect(currentAnnouncements().polite).toMatch(/re-admitted/i));
    expect(announceCalls.filter((m) => /no consent record/i.test(m)), 'the re-read is silent; the Notice is the voice').toEqual([]);
    expect(announceCalls.some((m) => /^re-admitted/i.test(m)), 'positive control: the outcome WAS spoken').toBe(true);
    // N1 — the button the dialog returned focus to is gone; the outcome takes focus.
    await waitFor(() => {
      expect(document.activeElement, 'focus never falls to <body>').not.toBe(document.body);
      expect(document.activeElement?.getAttribute('tabindex')).toBe('-1');
      expect(document.activeElement?.textContent ?? '').toMatch(/^re-admitted/i);
    });
  });

  it('not_erased: information, not an error — no alert role, no error toast', async () => {
    readmitAnswer = { readmitted: false, reason: 'not_erased' };
    await openFromLookup();
    fillAndSubmit();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const info = await screen.findByText(/is not erased on this host/i);
    expect(info.closest('[role="alert"]'), 'must not be an alert').toBeNull();
    expect(info.closest('.inline-state--failed'), 'must not wear the failed treatment').toBeNull();
    expect(toastError).not.toHaveBeenCalled();
    // It IS spoken (the InlineState empty kind has no live region of its own).
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo.mock.calls[0]![0]).toMatch(/not erased/i);
  });

  it('403: the refusal renders INSIDE the dialog, which stays open with the statement intact', async () => {
    const { ConsentApiError } = await import('../consentClient.js');
    readmitAnswer = new ConsentApiError(403, 'forbidden', 'nope', {});
    await openFromLookup();
    fillAndSubmit();
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toMatch(/only a workspace administrator/i));
    // The attestation the operator wrote is NOT lost.
    expect((screen.getByLabelText(/your statement that this person asked to return/i) as HTMLTextAreaElement).value).toBe(ATTESTATION);
    expect(screen.queryByText(/re-admitted .*erased-1/i)).toBeNull();
  });

  it('400 validation_error names the floor; any other failure shows its message', async () => {
    const { ConsentApiError } = await import('../consentClient.js');
    readmitAnswer = new ConsentApiError(400, 'validation_error', 'attestation too short', {});
    await openFromLookup();
    fillAndSubmit();
    // The ERROR sentence, not the always-present "N of at least 20 characters" hint —
    // matching /at least 20 characters/ alone passed with the code branch removed
    // (/grade-tests w9 probe ra-400: the hint satisfied it).
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toMatch(/the statement must be at least 20 characters/i));
    expect(screen.getByRole('dialog').textContent).not.toMatch(/attestation too short/);
    cleanup();

    readmitAnswer = new ConsentApiError(500, 'internal', 'Storage unavailable.', {});
    await openFromLookup();
    fillAndSubmit();
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toMatch(/Storage unavailable\./));
  });
});
