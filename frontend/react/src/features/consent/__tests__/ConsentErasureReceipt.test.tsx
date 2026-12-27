/**
 * CONS-G1 / CONS-G2 (docs/steward/UX_UPGRADE-consent.md) — what the operator is TOLD after a
 * GDPR erasure.
 *
 * The page used to call `toast.success('Subject data erased')` unconditionally,
 * so a fan-out in which N feature stores failed — and therefore still hold the
 * person's data — looked exactly like a clean erasure. These cases pin that a
 * partial erasure reads as a partial erasure, and that the outcome PERSISTS on
 * the page: a toast is not evidence, and this is the one action an operator may
 * later have to demonstrate they performed.
 *
 * Sabotage-witnessed (/grade-tests w9, re-probed w110): announcing/showing the partial
 * receipt as a success, painting the partial or zero-row receipt GREEN (the Notice
 * variant — asserted since w110; before that the "non-green" claims checked only text),
 * dropping the retry guidance or the foundNothing branch, re-adding a success toast, or
 * dropping the confirm body each turn a case here red.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react';
import type { SubjectErasureResult } from '../consentClient.js';
import { announce, currentAnnouncements } from '../../../ui/announce.js';

let eraseResult: SubjectErasureResult = { ok: true, consentRecord: true, erasure: { total: 4, failed: 0, keysResolved: 2 } };
const toastSuccess = vi.fn();
const toastError = vi.fn();
let confirmBody: unknown = null;

vi.mock('../consentClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listDsarRequests: vi.fn(async () => []),
  listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
  getPolicy: vi.fn(async () => ({ policy: { tenantId: 't', regulatedRegions: ['EU'], defaultMode: 'opt-in' }, legalHold: null })),
  getAccess: vi.fn(async () => ({ canManage: true })), // ADR 0849 D1 — an admin by default
  listRecords: vi.fn(async () => []),
  getSubject: vi.fn(async () => ({ record: null, erased: false })),
  deleteSubject: vi.fn(async () => eraseResult),
}));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m), warning: vi.fn(), info: vi.fn() } }));
vi.mock('../../../ui/confirm.js', () => ({
  confirm: vi.fn(async (opts: { body?: unknown }) => { confirmBody = opts.body; return true; }),
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => ({ enabled: true, locked: false, loading: false, status: 'on' as const, isBeta: false, variant: null, entitled: true, resolutionFailed: false }),
}));

import { ConsentPage } from '../ConsentPage.js';

async function erase(): Promise<void> {
  render(<ConsentPage />);
  // Flush the mount effects before dispatching — a change fired ahead of them
  // is DROPPED, not merely late.
  await act(async () => {});
  await waitFor(() => expect(screen.getAllByLabelText(/subject key/i)[0]!).toBeTruthy());
  fireEvent.change(screen.getAllByLabelText(/subject key/i)[0]!, { target: { value: 'subj-42' } });
  fireEvent.click(screen.getByRole('button', { name: /erase/i }));
}

beforeEach(() => {
  eraseResult = { ok: true, consentRecord: true, erasure: { total: 4, failed: 0, keysResolved: 2 } };
  toastSuccess.mockClear(); toastError.mockClear(); confirmBody = null;
  // The live-region values are module state: reset them so no case's announcement
  // assertion can be satisfied by an EARLIER case's (order/shuffle independence).
  announce(''); announce('', { assertive: true });
});
afterEach(cleanup);

/**
 * ADR 0657 D9 (CONS-UX-30) — the RECEIPT announces the outcome now; the three
 * outcome toasts that used to be the announcement are gone (toast + an
 * announced Notice speak through the same live region — the DS-8 double). So
 * these cases assert what is SPOKEN via the live-region seam, and that no
 * toast doubles it. The failure path (a thrown request) still toasts.
 */
describe('consent erasure — what the operator is told', () => {
  it('a clean erasure leaves a receipt naming the subject and the scope', async () => {
    await erase();
    // Persistent, not just a toast.
    const receipt = await screen.findByText(/subj-42/);
    expect(receipt).toBeTruthy();
    expect(screen.getByText(/all 4 feature store/i)).toBeTruthy();
    // Spoken once, by the receipt.
    // The announcement comes from a passive effect that can flush after findBy sees the DOM; wait for it.
    await waitFor(() => expect(currentAnnouncements().polite).toMatch(/erasure completed for "subj-42"/i));
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('a PARTIAL erasure is reported as a partial erasure, not a success', async () => {
    eraseResult = { ok: false, consentRecord: true, erasure: { total: 4, failed: 2, keysResolved: 1 } };
    await erase();
    // And the receipt says what is still out there, in as many words.
    const partial = await screen.findByText(/2 erasure step\(s\) failed/i);
    // Not dressed as a success either: the receipt is the WARNING Notice, never green.
    const notice = partial.closest('.alert');
    expect(notice?.classList.contains('warning')).toBe(true);
    expect(notice?.classList.contains('success')).toBe(false);
    expect(screen.getByText(/MAY still be held/i)).toBeTruthy();
    // The green success path must NOT fire — that was the whole defect. What
    // is spoken is the partial sentence, never the completed one.
    expect(toastSuccess).not.toHaveBeenCalled();
    await waitFor(() => expect(currentAnnouncements().polite).toMatch(/partial erasure of "subj-42"/i));
    expect(currentAnnouncements().polite).not.toMatch(/erasure completed/i);
  });

  it('a partial erasure tells the operator what to do instead of leaving them stuck', async () => {
    eraseResult = { ok: false, consentRecord: false, erasure: { total: 4, failed: 1, keysResolved: 1 } };
    await erase();
    expect(await screen.findByText(/run it again/i)).toBeTruthy();
    expect(screen.getByText(/escalate before reporting the request complete/i)).toBeTruthy();
  });

  // HIGH-2 — `failed === 0` alone must not earn the green receipt. A zero-row
  // fan-out (`foundNothing`) either found a subject with no data here, or a
  // subject whose data lives in their HOME workspace — erasure is tenant-scoped
  // by design, so the receipt must say "nothing found here", never "erased".
  it('a ZERO-ROW fan-out is a distinct non-green state, not the green receipt', async () => {
    eraseResult = { ok: true, consentRecord: false, erasure: { total: 4, failed: 0, keysResolved: 1, foundNothing: true, rowsTouched: 0 } };
    await erase();
    const zero = await screen.findByText(/found NOTHING to erase in this workspace/i);
    // "Non-green" is the claim: the receipt is the WARNING Notice, not the success one.
    const notice = zero.closest('.alert');
    expect(notice?.classList.contains('warning')).toBe(true);
    expect(notice?.classList.contains('success')).toBe(false);
    expect(screen.getByText(/home workspace/i)).toBeTruthy();
    // The green path must NOT fire — that is the lie this branch removes.
    expect(toastSuccess).not.toHaveBeenCalled();
    await waitFor(() => expect(currentAnnouncements().polite).toMatch(/found NOTHING to erase/i));
    expect(currentAnnouncements().polite).not.toMatch(/erasure completed/i);
    // And never the "all N feature store(s) reported success" sentence.
    expect(screen.queryByText(/reported success/i)).toBeNull();
  });

  it('a clean erasure with rows touched still reads green (the branch did not eat the receipt)', async () => {
    eraseResult = { ok: true, consentRecord: true, erasure: { total: 4, failed: 0, keysResolved: 2, foundNothing: false, rowsTouched: 7 } };
    await erase();
    const ok = await screen.findByText(/reported success/i);
    // …and it is still the green (success) Notice.
    expect(ok.closest('.alert')?.classList.contains('success')).toBe(true);
    // foundNothing:false must not route to the zero-row branch.
    expect(screen.queryByText(/found NOTHING/i)).toBeNull();
    await waitFor(() => expect(currentAnnouncements().polite).toMatch(/erasure completed/i));
  });

  it('CONS-G2: the confirm discloses the cascade and that it cannot be undone', async () => {
    await erase();
    await screen.findByText(/subj-42/);
    const body = String(confirmBody ?? '');
    expect(body).toMatch(/linked identity keys/i);
    expect(body).toMatch(/cannot be undone/i);
  });

  // Campaign Studio PLT-12 — sabotage: printing "ran" as rows deleted, or hiding the
  // failed store's line, reds the first; rendering the block for an older host reds
  // the second.
  it('PLT-12: the receipt lists what happened in each system, one line per store', async () => {
    eraseResult = {
      ok: false, consentRecord: true,
      erasure: {
        total: 4, failed: 1, keysResolved: 1, failedFeatures: ['emailEraser'], rowsTouched: 3,
        stores: [
          { store: 'crmEraser', outcome: 'erased', rowsTouched: 3 },
          { store: 'formsEraser', outcome: 'nothing-found', rowsTouched: 0 },
          { store: 'kbEraser', outcome: 'ran' },
          { store: 'emailEraser', outcome: 'failed' },
          { store: 'adsEraser', outcome: 'not-in-build' },
        ],
      },
    };
    await erase();
    const block = await screen.findByTestId('erasure-store-lines');
    expect(block.querySelector('summary')?.textContent).toBe('What happened in each system (5)');
    const lines = [...block.querySelectorAll('li')].map((li) => li.textContent);
    expect(lines).toEqual([
      'crmEraser: 3 rows deleted or scrubbed.',
      "formsEraser: Checked; none of this person's data was found.",
      'kbEraser: Ran without error. It does not report how many rows it changed.',
      "emailEraser: Failed. This person's data may still be there.",
      'adsEraser: Not part of this build, so it holds no data.',
    ]);
  });

  it('ADR-1328: says what Stripe still holds, outside the collapsed list, and only when it does', async () => {
    const withStore = (kept: boolean): SubjectErasureResult => ({ ok: true, consentRecord: true, erasure: { total: 1, failed: 0, keysResolved: 1, stores: [{ store: 'eraseCommerce', outcome: 'ran', ...(kept ? { keptOutside: 'stripe' as const } : {}) }] } });
    eraseResult = withStore(true);
    await erase();
    const line = await screen.findByText(/Delete the customer in Stripe to finish/);
    expect(line.closest('details')).toBeNull();
    cleanup();
    eraseResult = withStore(false);
    await erase();
    await screen.findByTestId('erasure-store-lines');
    expect(screen.queryByText(/Delete the customer in Stripe/)).toBeNull();
  });

  it('ADR-1328: a failure only the operator can settle says so, outside the collapsed list', async () => {
    const failed = (operator: boolean): SubjectErasureResult => ({ ok: false, consentRecord: true, erasure: { total: 1, failed: 1, keysResolved: 1, stores: [{ store: 'eraseCommerce', outcome: 'failed', ...(operator ? { needsOperator: 'stripe' as const } : {}) }] } });
    eraseResult = failed(true);
    await erase();
    expect((await screen.findByText(/Ask the operator of this host/)).closest('details')).toBeNull();
    cleanup();
    eraseResult = failed(false);
    await erase();
    await screen.findByTestId('erasure-store-lines');
    expect(screen.queryByText(/Ask the operator of this host/)).toBeNull();
  });

  it('PLT-12: a host that sends no store lines shows no such block', async () => {
    await erase();
    // The receipt itself rendered: without this, a crash in the block would also
    // leave no block and pass.
    expect(await screen.findByText(/all 4 feature store/i)).toBeTruthy();
    expect(screen.queryByTestId('erasure-store-lines')).toBeNull();
    cleanup();
    eraseResult = { ok: true, consentRecord: true, erasure: { total: 4, failed: 0, keysResolved: 2, stores: [] } };
    await erase();
    expect(await screen.findByText(/all 4 feature store/i)).toBeTruthy();
    expect(screen.queryByTestId('erasure-store-lines')).toBeNull();
  });
});
