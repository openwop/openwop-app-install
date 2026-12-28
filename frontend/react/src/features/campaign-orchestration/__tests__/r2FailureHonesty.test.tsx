/**
 * UX_UPGRADE-campaign-orchestration ROUND 2 — the failure-honesty and
 * money-truth set.
 *
 *  - CO-SP-1 (Blocker): a failed dispatch-ledger read must render as a FAILURE,
 *    never "No live ad dispatches yet" — the rows are real paused platform
 *    campaigns with budgets.
 *  - CO-SP-2: a failed briefs read must not render "No briefs found".
 *  - CO-SP-3: a failed status change must be VISIBLE from the detail view.
 *  - CO-SP-4: switching org in the finalize modal must reset the brief
 *    selection (the old `cur || …` kept org A's brief while org B rendered).
 *  - CO-SP-7: the campaign's planned budget renders WITH its ISO currency —
 *    JPY proves the decimals derive from the currency, not a bare `/100`.
 *  - CO-SP-12: kernel-less briefs are listed but not selectable.
 *
 * Selection claims (CO-SP-4/12) are asserted through the SUBMIT
 * (`finalizeBrief` argument), never `select.value`: a controlled <select> whose
 * state matches no option displays the first enabled option, so a stale org-A
 * briefId reads as org B's brief in the DOM (w31 probe rf-org-switch-reset was
 * vacuous against the DOM read). Sabotage: restoring the `cur || …` selection
 * without the reset reds CO-SP-4; preselecting `''` or `b[0]` reds CO-SP-12;
 * mapping a failed ledger read to `[]` reds CO-SP-1.
 *
 * Since ADR 0941 D5 the detail is its own route (`CampaignDetailPage`), so the
 * list and the detail are mounted as the app routes them and a row click opens
 * the detail; its other sections (ledger, command, variants, autonomy) are
 * mocked out and own their tests. Wave 113 (`w113g4-co-*`) re-probed every
 * claim on that route.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// ADR 1154 D9 (correction 2026-12-22): the campaign page is always guided, so it
// reads where the campaign stands (and the brief's personas) on every open.
vi.mock('../progressClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getCampaignProgress: async (campaignId: string) => ({
    campaignId, status: 'draft', current: 'plan', next: 'set-goal',
    steps: ['brief', 'plan', 'create', 'review', 'launch', 'measure'].map((step) => ({ step, state: 'not-started' })),
    detail: { preflight: { status: 'unknown' }, plans: { status: 'unavailable' }, reviewWindows: { status: 'ok', value: { count: 0 } }, runs: { status: 'ok', value: { count: 0 } } },
  }),
  listCampaignLabelOptions: async () => ({ personas: [], stages: [], tones: [] }),
}));
vi.mock('../CampaignLedgerSection.js', () => ({ CampaignLedgerSection: () => null })); // own tests: campaignLedgerSection.test.tsx
vi.mock('../autonomy/AutonomyPolicyPanel.js', () => ({ default: () => null })); // own tests: autonomyPolicyPanel.test.tsx
vi.mock('../autonomy/VetoWindowsSection.js', () => ({ default: () => null })); // own tests: vetoWindowsSection.test.tsx
vi.mock('../CommandSection.js', () => ({ CommandSection: () => null })); // own tests: commandSection.test.tsx
vi.mock('../CampaignVariantsSection.js', () => ({ CampaignVariantsSection: () => null })); // own tests: campaignVariantsSection.test.tsx
import { render, screen, cleanup, fireEvent, act, within, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type * as CS from '../campaignStudioClient.js';
import type { AdDispatch, BriefRef, CampaignLinks, MarketingCampaign, MessagingKernel, OrgRef } from '../campaignStudioClient.js';
import { i18n } from '../../../i18n/index.js';

// Typed against the real client, so a fixture that drifts from the SSoT fails tsc.
const listCampaigns = vi.fn<typeof CS.listCampaigns>();
const listDispatches = vi.fn<typeof CS.listDispatches>();
const listBriefs = vi.fn<typeof CS.listBriefs>();
const listOrgs = vi.fn<typeof CS.listOrgs>();
const updateCampaign = vi.fn<typeof CS.updateCampaign>();
const finalizeBrief = vi.fn<typeof CS.finalizeBrief>();

vi.mock('../campaignStudioClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    getCampaignOwner: vi.fn(async () => ({ owner: null, canAssign: false })),
    // ADR 1154 D9 (correction 2026-12-22): the always-guided overview reads the campaign workspace ("Decided so far").
    getCampaignWorkspace: vi.fn(async (id: string) => ({
      // A neutral row: no budget, goal or channels, so nothing here repeats a fact the case asserts.
      campaign: { id, tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Workspace row', status: 'draft', channels: [], personaIds: [], createdBy: 'u1', createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-01T08:00:00.000Z' },
      brief: null, productionPlan: null,
    })),
    listCampaigns: (...a: Parameters<typeof CS.listCampaigns>) => listCampaigns(...a),
    listDispatches: (...a: Parameters<typeof CS.listDispatches>) => listDispatches(...a),
    listAdChanges: vi.fn(async () => ({ changes: [], truncated: false, campaignsNotRead: 0 })), // own cases: dispatchLedger.test.tsx
    listBriefs: (...a: Parameters<typeof CS.listBriefs>) => listBriefs(...a),
    listOrgs: () => listOrgs(),
    deleteCampaign: vi.fn(async () => {}),
    // ADR 0941 D5 — the detail is its own route; it reads the campaign by id.
    // A missing id rejects as the real route does (404 → "not found"), never `undefined`.
    getCampaign: async (id: string): Promise<MarketingCampaign> => {
      const found = (await listCampaigns()).find((c) => c.id === id);
      if (!found) throw new Error('Campaign not found');
      return found;
    },
    getCampaignLinks: vi.fn(async () => ({
      products: { status: 'ok', items: [] }, project: { status: 'ok', items: [] },
      assets: { status: 'ok', items: [] }, runs: { status: 'ok', items: [] }, emailSends: { status: 'ok', items: [] },
      adDispatches: { status: 'ok', items: [] }, plans: { status: 'ok', items: [] }, opsAssets: { status: 'ok', items: [] }, assetTotal: 0,
    } satisfies CampaignLinks)),
    updateCampaign: (...a: Parameters<typeof CS.updateCampaign>) => updateCampaign(...a),
    finalizeBrief: (...a: Parameters<typeof CS.finalizeBrief>) => finalizeBrief(...a),
  };
});
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// ADR 0571 — the ledger's delivery read; its own tests: dispatchDelivery.test.tsx.
vi.mock('../resultsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getCampaignResults: vi.fn(async () => ({ campaignId: 'x', sections: {} })) }));

import { CampaignStudioPage } from '../CampaignStudioPage.js';
import { CampaignDetailPage } from '../CampaignDetailPage.js';
import { CampaignStudioError } from '../campaignStudioClient.js';

/** The list and the detail as the app routes them (ADR 0941 D5): a row opens the detail route. */
function renderCampaigns(): void {
  render(
    <MemoryRouter initialEntries={['/campaigns']}>
      <Routes>
        <Route path="/campaigns" element={<CampaignStudioPage />} />
        <Route path="/campaign-studio/campaigns/:campaignId" element={<CampaignDetailPage />} />
        <Route path="/campaign-studio/campaigns/:campaignId/:step" element={<CampaignDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const CAMPAIGN: MarketingCampaign = {
  id: 'camp-1', tenantId: 't1', orgId: 'org-a', briefId: 'brief-a1', name: 'Spring push', status: 'active',
  channels: ['ad_variants'], objective: 'Grow trials', personaIds: [], createdBy: 'u1',
  createdAt: '2026-07-01T08:00:00.000Z', updatedAt: '2026-07-02T08:00:00.000Z',
};

const KERNEL: MessagingKernel = {
  headline: 'h', supportingStatement: 's', proofPoints: ['p'], primaryCta: 'go', secondaryCta: 'see',
  tone: 'warm', channelTones: {}, sourceDocIds: [], generatedAt: '2026-07-01T00:00:00.000Z',
};

const ORGS: OrgRef[] = [{ orgId: 'org-a', name: 'Acme' }, { orgId: 'org-b', name: 'Borealis' }];
// The kernel-less draft is FIRST, so a "preselect the first brief" regression
// would pick it and be caught by the submit assertion below.
const BRIEFS_A: BriefRef[] = [
  { id: 'brief-a2', name: 'Draft brief', status: 'draft' }, // no kernel — not selectable
  { id: 'brief-a1', name: 'Alpha brief', status: 'confirmed', kernel: KERNEL },
];
const BRIEFS_B: BriefRef[] = [
  { id: 'brief-b1', name: 'Boreal brief', status: 'confirmed', kernel: KERNEL },
];

async function openPage(): Promise<void> {
  renderCampaigns();
  await act(async () => {});
}

/** ADR 1154 D9 (correction 2026-12-22): the campaign page is always guided, so
 *  the dispatch ledger and the ad change history are on the Launch step. A row
 *  opens the campaign's overview; the rail opens Launch from there. */
async function toLaunchStep(): Promise<void> {
  const rail = await screen.findByRole('navigation', { name: 'Campaign steps' });
  fireEvent.click(within(rail).getByRole('link', { name: /Launch/ }));
}

/** A row opens the campaign's overview (its facts, the header's status menu);
 *  `'launch'` then opens the Launch step, where the dispatch ledger is. */
async function openDetail(step?: 'launch'): Promise<void> {
  await openPage();
  fireEvent.click(await screen.findByRole('button', { name: /spring push/i }));
  await screen.findByRole('heading', { name: 'Spring push', level: 1 });
  if (step === 'launch') {
    await toLaunchStep();
    await screen.findByText(/Launch state/i);
  }
}

beforeEach(() => {
  listCampaigns.mockReset().mockResolvedValue([CAMPAIGN]);
  listDispatches.mockReset().mockResolvedValue([]);
  listBriefs.mockReset().mockResolvedValue(BRIEFS_A);
  listOrgs.mockReset().mockResolvedValue(ORGS);
  updateCampaign.mockReset().mockResolvedValue(CAMPAIGN);
  // A full campaign, as the route returns it (the old `{ id, name }` was not one).
  finalizeBrief.mockReset().mockResolvedValue({ ...CAMPAIGN, id: 'camp-9', name: 'New' });
});
afterEach(cleanup);

describe('a budget or spend-cap alert sent before 2026-12-26 (ADR 0952 D4)', () => {
  function Where(): JSX.Element { const l = useLocation(); return <div data-testid="where">{l.pathname + l.search}</div>; }
  it('opens Campaign Intelligence with its staged action, not the campaign list', async () => {
    render(
      <MemoryRouter initialEntries={['/campaigns?tab=campaign-intelligence&org=org-a&campaign=camp-1&stage=pause']}>
        <Routes>
          <Route path="/campaigns" element={<CampaignStudioPage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    expect((await screen.findByTestId('where')).textContent).toBe('/campaign-intelligence?org=org-a&campaign=camp-1&stage=pause');
    expect(listCampaigns).not.toHaveBeenCalled();
  });
});

describe('CO-SP-1 — a failed ledger read is a failure, not an empty ledger', () => {
  it('renders the failure copy and never the empty copy', async () => {
    listDispatches.mockRejectedValue(new Error('boom'));
    await openDetail('launch');
    expect(await screen.findByText(/Couldn't load the dispatch ledger/)).toBeTruthy();
    expect(screen.queryByText(/No live ad dispatches yet/)).toBeNull();
  });

  it('polarity: a SUCCESSFUL empty read still renders the designed empty copy', async () => {
    listDispatches.mockResolvedValue([]);
    await openDetail('launch');
    expect(await screen.findByText(/No live ad dispatches yet/)).toBeTruthy();
    expect(screen.queryByText(/Couldn't load the dispatch ledger/)).toBeNull();
  });

  // ADR 0571 — the hint now says which fact is which (what we asked vs what the platform said).
  it('a real row also states what its statuses mean, with ad-set/ad ids', async () => {
    listDispatches.mockResolvedValue([{
      platform: 'meta', platformCampaignId: 'mc-9', platformAdSetId: 'as-9', platformAdId: 'ad-9',
      createdAt: '2026-07-02T09:30:00.000Z',
    } satisfies AdDispatch]);
    await openDetail('launch');
    expect(await screen.findByText(/what this app last asked the platform for/)).toBeTruthy();
    expect(screen.getByText('Created paused')).toBeTruthy();
    expect(screen.getByText('mc-9')).toBeTruthy();
    expect(screen.getByText('as-9')).toBeTruthy();
    expect(screen.getByText('ad-9')).toBeTruthy();
  });
});

describe('CO-SP-2/12 — the finalize picker is honest about briefs', () => {
  it('a failed briefs read shows the failure, not "No briefs found"', async () => {
    listBriefs.mockRejectedValue(new Error('boom'));
    await openPage();
    fireEvent.click(await screen.findByRole('button', { name: /finalize a brief/i }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/Couldn't load briefs/)).toBeTruthy();
    expect(within(dialog).queryByText('No briefs found')).toBeNull();
  });

  it('kernel-less briefs are listed but disabled; the ready brief is preselected', async () => {
    await openPage();
    fireEvent.click(await screen.findByRole('button', { name: /finalize a brief/i }));
    const dialog = await screen.findByRole('dialog');
    const notReady = await within(dialog).findByRole('option', { name: /Draft brief/ }) as HTMLOptionElement;
    expect(notReady.disabled).toBe(true);
    // The preselection is STATE, so assert what the state does: the submit is
    // enabled and finalizes the ready brief. (A DOM `select.value` read is not
    // evidence — React's controlled <select> shows a fallback option when the
    // state matches none.)
    const submit = within(dialog).getByRole('button', { name: /^Finalize$/ }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(finalizeBrief).toHaveBeenCalledTimes(1));
    expect(finalizeBrief).toHaveBeenCalledWith('brief-a1');
  });
});

describe('CO-SP-3 — a finalize failure renders INSIDE the dialog', () => {
  it('the submit error appears in the modal, which stays open', async () => {
    finalizeBrief.mockRejectedValue(new Error('finalize exploded'));
    await openPage();
    fireEvent.click(await screen.findByRole('button', { name: /finalize a brief/i }));
    const dialog = await screen.findByRole('dialog');
    await act(async () => {});
    fireEvent.click(within(dialog).getByRole('button', { name: /^Finalize$/ }));
    // The failure renders inside the dialog (Modal's error region), not behind
    // the scrim.
    expect(await within(dialog).findByText('finalize exploded')).toBeTruthy();
    // …and the dialog is still the open one (it did not close behind the error).
    expect(screen.getByRole('dialog')).toBe(dialog);
  });
});

describe('ADR-1346 — a full plan says so, with the way to the plan', () => {
  const full = (): CampaignStudioError => {
    const details = { reason: 'plan_limit_reached', limitKey: 'activeCampaigns', limit: 2, count: 2 };
    return new CampaignStudioError('SERVER ENGLISH', details);
  };
  const LIMIT = 'Active campaign limit reached: this workspace uses 2 of the 2 in your plan. Complete or archive a campaign, or change your plan.';

  it('in the finalize dialog', async () => {
    finalizeBrief.mockRejectedValue(full());
    await openPage();
    fireEvent.click(await screen.findByRole('button', { name: /finalize a brief/i }));
    const dialog = await screen.findByRole('dialog');
    await act(async () => {});
    fireEvent.click(within(dialog).getByRole('button', { name: /^Finalize$/ }));
    expect(await within(dialog).findByText(LIMIT)).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'See your plan' }).getAttribute('href')).toBe('/billing');
    expect(within(dialog).queryByText('SERVER ENGLISH')).toBeNull();
  });

  it('when an ended campaign is brought back', async () => {
    listCampaigns.mockResolvedValue([{ ...CAMPAIGN, status: 'completed' }]);
    updateCampaign.mockRejectedValue(full());
    await openDetail();
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'active' } });
    expect(await screen.findByText(LIMIT)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'See your plan' }).getAttribute('href')).toBe('/billing');
  });
});

describe('CO-SP-4 — switching org resets the brief selection', () => {
  it('org B never inherits org A\'s briefId', async () => {
    listBriefs.mockImplementation(async (orgId?: string) => (orgId === 'org-b' ? BRIEFS_B : BRIEFS_A));
    await openPage();
    fireEvent.click(await screen.findByRole('button', { name: /finalize a brief/i }));
    const dialog = await screen.findByRole('dialog');
    const briefSelect = within(dialog).getByLabelText(/Brief/) as HTMLSelectElement;
    await act(async () => {});
    expect(briefSelect.value).toBe('brief-a1');
    fireEvent.change(within(dialog).getByLabelText(/Organization/), { target: { value: 'org-b' } });
    await act(async () => {});
    // The selection followed the org — it is org B's ready brief, never a
    // leftover org A id that would finalize the wrong org's brief. The DOM value
    // alone cannot prove that (a stale 'brief-a1' state matches no org-B option,
    // so React displays brief-b1 anyway) — the submit is the evidence.
    expect(briefSelect.value).toBe('brief-b1');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Finalize$/ }));
    await waitFor(() => expect(finalizeBrief).toHaveBeenCalledTimes(1));
    expect(finalizeBrief).toHaveBeenCalledWith('brief-b1');
    expect(finalizeBrief).not.toHaveBeenCalledWith('brief-a1');
  });
});

describe('CO-SP-3 — a failed status change is visible from the detail view', () => {
  it('renders the error in the detail branch', async () => {
    updateCampaign.mockRejectedValue(new Error('status write failed'));
    await openDetail();
    fireEvent.change(screen.getByLabelText(/Status/), { target: { value: 'paused' } });
    expect(await screen.findByText('status write failed')).toBeTruthy();
    // The write that failed is the one the operator asked for.
    expect(updateCampaign).toHaveBeenCalledWith('camp-1', { status: 'paused' });
  });
});

describe('CO-SP-7 — the planned budget renders with its own currency', () => {
  it('a JPY budget renders whole (no /100 misread) via the currency formatter', async () => {
    listCampaigns.mockResolvedValue([{ ...CAMPAIGN, budget: { totalMinor: 500000, currency: 'JPY' } }]);
    await openDetail();
    // JPY has zero decimals: 500000 minor units IS ¥500,000 — a bare /100
    // would have shown 5,000.
    // The POSITIVE assertion discriminates: a /100 render would show ¥5,000.
    expect(await screen.findByText(/¥500,000/)).toBeTruthy();
  });

  it('a currencyless budget renders raw minor units and says so — no symbol, no /100', async () => {
    listCampaigns.mockResolvedValue([{ ...CAMPAIGN, budget: { totalMinor: 250000 } }]);
    await openDetail();
    expect(await screen.findByText(/250,000 minor units \(no currency recorded\)/)).toBeTruthy();
  });
});

/** ORCH-STALE-READY-1: actual page and client-export contract, controlled reads
 * and writer. Prospective source cases only; no native execution claimed. */
describe('ORCH-STALE-READY-1 — current kernel readiness', () => {
  it('skips the stale first row and submits the fresh validated second row', async () => {
    const stale = { id: 'stale-first', name: 'Stale first', status: 'validated', kernel: KERNEL, kernelStale: true };
    const fresh = { id: 'fresh-second', name: 'Fresh second', status: 'validated', kernel: KERNEL, kernelStale: false };
    listBriefs.mockResolvedValue([stale, fresh]);
    await openPage();
    fireEvent.click(await screen.findByRole('button', { name: /finalize a brief/i }));
    const dialog = await screen.findByRole('dialog');
    const staleOption = await within(dialog).findByRole('option', { name: /Stale first/ });
    const freshOption = within(dialog).getByRole('option', { name: /Fresh second/ });
    if (!(staleOption instanceof HTMLOptionElement) || !(freshOption instanceof HTMLOptionElement)) throw new Error('Expected brief options');
    expect(staleOption.disabled).toBe(true);
    expect(staleOption.textContent).toBe(`${stale.name} — ${i18n.t('campaign-orchestration:briefKernelStale')}`);
    expect(freshOption.disabled).toBe(false);
    const submit = within(dialog).getByRole('button', { name: /^Finalize$/ });
    if (!(submit instanceof HTMLButtonElement)) throw new Error('Expected finalize button');
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(finalizeBrief).toHaveBeenCalledTimes(1));
    expect(finalizeBrief).toHaveBeenCalledWith(fresh.id);
    expect(finalizeBrief).not.toHaveBeenCalledWith(stale.id);
  });

  it('keeps stale and kernel-less rows unready and refuses a direct form submit', async () => {
    const stale = { id: 'only-stale', name: 'Only stale', status: 'confirmed', kernel: KERNEL, kernelStale: true };
    const noKernel = { id: 'no-kernel', name: 'No kernel', status: 'validated' };
    listBriefs.mockResolvedValue([stale, noKernel]);
    await openPage();
    fireEvent.click(await screen.findByRole('button', { name: /finalize a brief/i }));
    const dialog = await screen.findByRole('dialog');
    const staleOption = await within(dialog).findByRole('option', { name: /Only stale/ });
    const noKernelOption = within(dialog).getByRole('option', { name: /No kernel/ });
    if (!(staleOption instanceof HTMLOptionElement) || !(noKernelOption instanceof HTMLOptionElement)) throw new Error('Expected unavailable brief options');
    expect(staleOption.disabled).toBe(true);
    expect(noKernelOption.disabled).toBe(true);
    expect(noKernelOption.textContent).toBe(`${noKernel.name} — ${i18n.t('campaign-orchestration:briefNotReady')}`);
    const submit = within(dialog).getByRole('button', { name: /^Finalize$/ });
    if (!(submit instanceof HTMLButtonElement)) throw new Error('Expected finalize button');
    expect(submit.disabled).toBe(true);
    const form = submit.closest('form');
    if (!form) throw new Error('Finalize form missing');
    fireEvent.submit(form); // Bypass the disabled control; state must still refuse.
    await act(async () => {});
    expect(finalizeBrief).not.toHaveBeenCalled();
  });

  it('a programmatically selected disabled stale row cannot finalize; returning to fresh still works', async () => {
    const fresh = { id: 'select-fresh', name: 'Current fresh', status: 'validated', kernel: KERNEL, kernelStale: false };
    const stale = { id: 'select-stale', name: 'Current stale', status: 'confirmed', kernel: KERNEL, kernelStale: true };
    listBriefs.mockResolvedValue([fresh, stale]);
    await openPage();
    fireEvent.click(await screen.findByRole('button', { name: /finalize a brief/i }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('option', { name: /Current fresh/ });
    const select = within(dialog).getByLabelText(/Brief/);
    const submit = within(dialog).getByRole('button', { name: /^Finalize$/ });
    if (!(submit instanceof HTMLButtonElement)) throw new Error('Expected finalize button');
    expect(submit.disabled).toBe(false);
    fireEvent.change(select, { target: { value: stale.id } });
    expect(submit.disabled).toBe(true);
    const form = submit.closest('form');
    if (!form) throw new Error('Finalize form missing');
    fireEvent.submit(form);
    await act(async () => {});
    expect(finalizeBrief).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: fresh.id } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(finalizeBrief).toHaveBeenCalledTimes(1));
    expect(finalizeBrief).toHaveBeenCalledWith(fresh.id);
    expect(finalizeBrief).not.toHaveBeenCalledWith(stale.id);
  });

  it('still submits a validated legacy row whose stale flag is absent', async () => {
    const legacy: BriefRef = { id: 'legacy-validated', name: 'Legacy validated', status: 'validated', kernel: KERNEL };
    listBriefs.mockResolvedValue([legacy]);
    await openPage();
    fireEvent.click(await screen.findByRole('button', { name: /finalize a brief/i }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('option', { name: /Legacy validated/ });
    const submit = within(dialog).getByRole('button', { name: /^Finalize$/ });
    if (!(submit instanceof HTMLButtonElement)) throw new Error('Expected finalize button');
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(finalizeBrief).toHaveBeenCalledTimes(1));
    expect(finalizeBrief).toHaveBeenCalledWith(legacy.id);
  });
});
