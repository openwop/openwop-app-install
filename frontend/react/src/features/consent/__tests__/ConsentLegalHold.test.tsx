/**
 * CONS-4 / CONS-UX-2 — what the operator is told about a LEGAL HOLD, and what
 * the confirm and the receipt claim about the erasure's reach.
 *
 * Two findings, one surface:
 *
 *  - a hold did not gate erasure at all, and there was no human surface for one
 *    anywhere in the product. The operator could erase a subject under
 *    litigation hold with no warning. Now the console reads the hold with the
 *    policy, states it as a blocking `Notice` with the exit named (a
 *    superadmin lifts it), and disables the irreversible control;
 *  - the confirm promised "every registered feature store" was deleted, and the
 *    success receipt said "all N feature store(s) reported success", while the
 *    shipped semantics are delete-OR-anonymize-in-place with legally-retained
 *    financial records surviving (`host/subjectErasureRedaction.ts`,
 *    `test/priv1-order-erasure.test.ts`). Nothing named what is KEPT.
 *
 * NON-VACUITY (/grade-tests w9 probes): offering Erase under a hold, hiding the hold Notice, dropping the confirm body, the receipt's
 * retained-records clause, `variant="danger"`, branching the refusal on English
 * text or on `status === 409` instead of `code === 'legal_hold'`, or toasting a
 * generic message instead of the server's — each turns a case below red.
 * CONS-UX-4 has an honest ceiling: jsdom has no cascade, so the class list is the
 * only observable of the danger variant.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react';
import type { LegalHold } from '../consentClient.js';

let legalHold: LegalHold | null = null;
const toastError = vi.fn();
const confirmFn = vi.fn(async () => true);
let confirmBody: unknown = null;

vi.mock('../consentClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listDsarRequests: vi.fn(async () => []),
  listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
  getPolicy: vi.fn(async () => ({ policy: { tenantId: 't', regulatedRegions: [], defaultMode: 'opt-in' }, legalHold })),
  getAccess: vi.fn(async () => ({ canManage: true })), // ADR 0849 D1 — an admin by default
  listRecords: vi.fn(async () => []),
  getSubject: vi.fn(async () => ({ record: null, erased: false })),
  stopSubjectCharges: vi.fn(async () => ({ ok: true, held: true, charges: 'stopped' })),
  deleteSubject: vi.fn(async () => ({ ok: true, consentRecord: true, erasure: { total: 4, failed: 0, keysResolved: 2 } })),
}));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: (m: string) => toastError(m), info: vi.fn(), warning: vi.fn() } }));
vi.mock('../../../ui/confirm.js', () => ({
  confirm: (opts: { body?: unknown }) => { confirmBody = opts.body; return confirmFn(); },
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => ({ enabled: true, locked: false, loading: false, status: 'on' as const, isBeta: false, variant: null, entitled: true, resolutionFailed: false }),
}));

import { ConsentPage } from '../ConsentPage.js';

async function mount(): Promise<void> {
  render(<ConsentPage />);
  await act(async () => {});
  await waitFor(() => expect(screen.getAllByLabelText(/subject key/i)[0]!).toBeTruthy());
}

beforeEach(() => {
  legalHold = null;
  toastError.mockClear();
  confirmFn.mockClear();
  confirmBody = null;
});
/** Click "Stop their charges" on a page that shows the hold. */
async function clickStop(): Promise<void> {
  legalHold = { reason: 'litigation', since: '2026-08-01T00:00:00.000Z' };
  await mount();
  fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Stop their charges' }));
}
afterEach(cleanup);

describe('CONS-4 — legal hold on the DSAR console', () => {
  it('states the hold, names the exit, and offers only to stop the charges (ADR 1328 D7)', async () => {
    legalHold = { reason: 'litigation: Acme v. Foo', since: '2026-08-01T00:00:00.000Z' };
    await mount();

    expect(await screen.findByText(/under legal hold/i)).toBeTruthy();
    // The REASON must reach the operator — "blocked" without why is not a
    // statement they can act on.
    expect(screen.getByText(/Acme v\. Foo/)).toBeTruthy();
    // …and the exit is named. A gate with no exit is a defect.
    expect(screen.getByText(/superadmin must lift the hold/i)).toBeTruthy();

    fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
    expect(screen.queryByRole('button', { name: /erase/i }), 'no Erase under a hold').toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Stop their charges' }));
    await waitFor(() => expect(confirmFn).toHaveBeenCalled());
    expect(String(confirmBody)).toMatch(/nothing is deleted/);
    expect(String(confirmBody)).toMatch(/No payment is refunded/);
    expect(String(confirmBody)).not.toMatch(/anonymized/i);
    // Look up is NOT blocked — a hold forbids deletion, not reading.
    expect((screen.getByRole('button', { name: /look up/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('"Stop their charges" never sends the erasure, also when the hold is lifted meanwhile (ADR 1328 D7)', async () => {
    const client = await import('../consentClient.js');
    vi.mocked(client.deleteSubject).mockClear();
    vi.mocked(client.stopSubjectCharges).mockClear();
    await clickStop();
    const done = (await screen.findByText(/nothing was deleted/i)).closest('.alert')?.textContent ?? '';
    expect(done).toMatch(/subj-42/);
    expect(done).toMatch(/charges have stopped/);
    expect(client.stopSubjectCharges).toHaveBeenCalledWith('org-1', 'subj-42');
    expect(client.deleteSubject).not.toHaveBeenCalled();

    // The page still shows the hold; the server says it is gone. The page reloads it.
    cleanup();
    vi.mocked(client.stopSubjectCharges).mockImplementationOnce(async () => {
      legalHold = null;
      throw new client.ConsentApiError(409, 'conflict', 'x', { reason: 'no_legal_hold' });
    });
    await clickStop();
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError.mock.calls.at(-1)?.[0]).toMatch(/hold was lifted, so nothing was done/);
    expect(await screen.findByRole('button', { name: /erase/i })).toBeTruthy();
    expect(client.deleteSubject).not.toHaveBeenCalled();

    // An answer this page does not know is not shown as stopped.
    cleanup();
    vi.mocked(client.stopSubjectCharges).mockResolvedValueOnce({ ok: true, held: true });
    await clickStop();
    expect((await screen.findByText(/nothing was deleted/i)).closest('.alert')?.textContent).toMatch(/could not stop their subscription charges/);
  });

  it('with no hold, Erase is live and no hold notice is rendered', async () => {
    await mount();
    expect(screen.queryByText(/under legal hold/i)).toBeNull();
    fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
    expect((screen.getByRole('button', { name: /erase/i }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('CONS-UX-2 — the confirm and the receipt name what is KEPT', () => {
  it('the confirm distinguishes deleted / anonymized-in-place / legally retained', async () => {
    await mount();
    fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
    fireEvent.click(screen.getByRole('button', { name: /erase/i }));
    await waitFor(() => expect(confirmFn).toHaveBeenCalled());

    const body = String(confirmBody);
    // All three outcomes, because the operator repeats this claim to a regulator.
    expect(body, 'the DELETED class').toMatch(/deleted/i);
    expect(body, 'the ANONYMIZED-IN-PLACE class').toMatch(/anonymized in place/i);
    expect(body, 'the LEGALLY-RETAINED class').toMatch(/retained/i);
    expect(body, 'and it names a retained example the operator can recognise').toMatch(/orders|invoices/i);
    // The old copy's claim must be GONE — it is the false one.
    expect(body).not.toMatch(/every registered feature store holding data/i);
  });

  it('the success receipt does not claim everything was destroyed', async () => {
    await mount();
    fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
    fireEvent.click(screen.getByRole('button', { name: /erase/i }));
    const receipt = await screen.findByText(/subj-42/);
    const text = receipt.textContent ?? '';
    expect(text).toMatch(/anonymized in place/i);
    expect(text).toMatch(/legally-retained/i);
  });
});

describe('CONS-UX-4 — the irreversible control is visually distinguishable', () => {
  it('Erase uses the design system\'s danger variant, not quiet+utility-class', async () => {
    await mount();
    fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
    const erase = screen.getByRole('button', { name: /erase/i });
    // `variant="danger"` compiles to `secondary u-text-danger` (ui/Button.tsx).
    // The broken combination was `btn-ghost u-text-danger`, where
    // `button.btn-ghost` (0,1,1) beats `.u-text-danger` (0,1,0) and the danger
    // colour is dead at rest AND on hover — global.css documents that exact
    // defect and pins it for `.secondary` only.
    expect(erase.className).toContain('u-text-danger');
    expect(erase.className, 'btn-ghost would kill the danger colour by specificity').not.toContain('btn-ghost');
    // The neighbouring non-destructive control must NOT look the same.
    expect(screen.getByRole('button', { name: /look up/i }).className).not.toContain('u-text-danger');
  });
});

/**
 * Review F10 — the mid-flight hold refusal must be recognised by CODE, not by
 * an English substring.
 *
 * `doErase`'s catch branched on `/legal hold/i.test(msg)`. Two defects in one
 * line, and the second is the fatal one:
 *
 *  - it is an English substring test in a 4-locale app (en / es / fr / pt-BR);
 *  - `deleteSubject` never parsed the response body, throwing the literal
 *    `` `deleteSubject returned ${res.status}` ``. So the pattern could NEVER
 *    match — in ANY locale, INCLUDING English. The hold branch was unreachable
 *    and the operator was shown a raw status string instead of the cause.
 *
 * The server has always sent `{ error: 'legal_hold', message, details }`; the
 * client discarded it. `ConsentApiError` carries the stable code through.
 */
describe('review F10 — a hold placed MID-FLIGHT is recognised by code, not English', () => {
  it('renders the localized hold message for a 409 legal_hold, whatever the message says', async () => {
    const { ConsentApiError } = await import('../consentClient.js');
    const client = await import('../consentClient.js');
    // A NON-English message body — the exact case the substring test could not
    // survive even if it had ever been reachable.
    vi.mocked(client.deleteSubject).mockRejectedValueOnce(
      new ConsentApiError(409, 'legal_hold', 'Conservation légale : effacement refusé.', { held: true, reason: 'litige' }),
    );
    await mount();
    fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
    fireEvent.click(screen.getByRole('button', { name: /erase/i }));

    // ADR 0657 D9 (CONS-UX-33) — the refusal is a DURABLE Notice on the page
    // now, not a toast: the i18n copy for the hold, not the server's raw
    // message, and it names the subject and the exit.
    const refused = await screen.findByText(/erasure refused/i);
    const notice = refused.closest('.alert');
    expect(notice?.textContent).toMatch(/under legal hold/i);
    expect(notice?.textContent).toMatch(/subj-42/);
    expect(notice?.textContent).not.toMatch(/Conservation légale/);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('ADR 1328 D7 — says what became of the charges, and claims nothing when the server did not say', async () => {
    const { ConsentApiError } = await import('../consentClient.js');
    const client = await import('../consentClient.js');
    const refusedWith = async (details: Record<string, unknown>): Promise<string> => {
      cleanup();
      vi.mocked(client.deleteSubject).mockRejectedValueOnce(new ConsentApiError(409, 'legal_hold', 'x', details));
      await mount();
      fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
      fireEvent.click(screen.getByRole('button', { name: /erase/i }));
      return (await screen.findByText(/erasure refused/i)).closest('.alert')?.textContent ?? '';
    };
    expect(await refusedWith({ held: true, charges: 'stopped' })).toMatch(/charges have stopped/);
    const retrying = await refusedWith({ held: true, charges: 'retrying' });
    expect(retrying).toMatch(/may still be charged/);
    expect(retrying).not.toMatch(/have stopped/);
    for (const silent of [{ held: true }, { held: true, charges: 'toString' }]) expect(await refusedWith(silent)).not.toMatch(/charge/i);
  });

  it('THE REGRESSION: the pre-fix error shape would have fallen through', async () => {
    // A bare `Error('deleteSubject returned 409')` — what the client actually
    // threw before this fix — must NOT be reported as a hold. This pins that
    // the branch reads the CODE and has not merely been widened to catch
    // anything 409-ish, which would misreport an unrelated conflict as a hold.
    const client = await import('../consentClient.js');
    vi.mocked(client.deleteSubject).mockRejectedValueOnce(new Error('deleteSubject returned 409'));
    await mount();
    fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
    fireEvent.click(screen.getByRole('button', { name: /erase/i }));

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError.mock.calls.at(-1)?.[0]).not.toMatch(/under legal hold/i);
    expect(screen.queryByText(/erasure refused/i)).toBeNull();

    // …and a TYPED 409 that is not a hold (an unrelated conflict) is not one either:
    // the branch keys on the code, not on the status.
    cleanup();
    toastError.mockClear();
    const { ConsentApiError } = await import('../consentClient.js');
    vi.mocked(client.deleteSubject).mockRejectedValueOnce(new ConsentApiError(409, 'conflict', 'Version conflict.', {}));
    await mount();
    fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
    fireEvent.click(screen.getByRole('button', { name: /erase/i }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError.mock.calls.at(-1)?.[0]).toBe('Version conflict.');
    expect(screen.queryByText(/erasure refused/i)).toBeNull();
  });

  it('a NON-hold failure still surfaces its own message', async () => {
    const { ConsentApiError } = await import('../consentClient.js');
    const client = await import('../consentClient.js');
    vi.mocked(client.deleteSubject).mockRejectedValueOnce(
      new ConsentApiError(500, 'internal', 'Storage unavailable.', {}),
    );
    await mount();
    fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
    fireEvent.click(screen.getByRole('button', { name: /erase/i }));

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError.mock.calls.at(-1)?.[0]).toBe('Storage unavailable.');
  });
});
