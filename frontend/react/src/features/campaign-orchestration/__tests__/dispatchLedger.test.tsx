/**
 * UX_UPGRADE-campaign-orchestration — ORCH-G1 / ORCH-G2.
 *
 *  - ORCH-G1: the delete confirm carefully named the HARMLESS consequence ("the
 *    brief it came from is untouched") while omitting the consequential one.
 *    The delete pauses the ads first (ADR 0952 D1) but removes nothing on the
 *    platform. So real, paused Meta/Google campaigns survive it, now unreachable
 *    from this app. An ad that could not be confirmed paused refuses the delete.
 *  - ORCH-G2: the dispatch ledger row carries the platform-side name, the DAILY
 *    BUDGET, the ad account and the dispatch time. All four were dropped,
 *    leaving an opaque platform id as the only fact about a live ad object.
 *
 * ADR 0941 D5 moved the campaign detail onto its own route, so the cases mount
 * the list and the detail as the app routes them and open the detail from a row.
 *
 * Sabotage-probed at 3bcc187f9 (/grade-tests w106, `w106g3-d*`): rendering the
 * budget as `/100` reds the DAILY BUDGET case; dropping the campaignName, the
 * account, the dispatch time or the platform id reds the platform-side-name
 * case; rendering the budget or account line unconditionally reds the
 * missing-optional-fields case; dropping or editing the deleteBody disclosure
 * reds the ORCH-G1 case.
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
import { render, screen, cleanup, fireEvent, act, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type * as C from '../campaignStudioClient.js';
import type { AdDispatch, MarketingCampaign } from '../campaignStudioClient.js';

const listCampaigns = vi.fn<typeof C.listCampaigns>();
const listDispatches = vi.fn<typeof C.listDispatches>();
const deleteCampaign = vi.fn<typeof C.deleteCampaign>();
const listAdChanges = vi.fn<typeof C.listAdChanges>();

vi.mock('../campaignStudioClient.js', async (orig) => {
  const actual = await orig<typeof import('../campaignStudioClient.js')>();
  return {
    ...actual,
    getCampaignOwner: vi.fn(async () => ({ owner: null, canAssign: false })),
    // ADR 1154 D9 (correction 2026-12-22): the always-guided overview reads the campaign workspace ("Decided so far").
    getCampaignWorkspace: vi.fn(async (id: string) => ({
      // A neutral row: no budget, goal or channels, so nothing here repeats a fact the case asserts.
      campaign: { id, tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Workspace row', status: 'draft', channels: [], personaIds: [], createdBy: 'u1', createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-01T08:00:00.000Z' },
      brief: null, productionPlan: null,
    })),
    listCampaigns: (orgId?: string) => listCampaigns(orgId),
    listDispatches: (campaignId: string) => listDispatches(campaignId),
    listAdChanges: (campaignId: string) => listAdChanges(campaignId),
    listOrgs: vi.fn<typeof actual.listOrgs>(async () => [{ orgId: 'org-1', name: 'Acme' }]),
    listBriefs: vi.fn<typeof actual.listBriefs>(async () => []),
    deleteCampaign: (id: string, keep?: readonly C.UnconfirmedAd[]) => deleteCampaign(id, keep),
    // ADR 0941 D5 — the detail is its own route; it reads the campaign by id,
    // and a missing one is the route's 404 ("not found"), as in production.
    getCampaign: async (id: string): Promise<MarketingCampaign> => {
      const found = (await listCampaigns()).find((c) => c.id === id);
      if (!found) throw new Error(`campaign ${id} not found`);
      return found;
    },
    getCampaignLinks: vi.fn<typeof actual.getCampaignLinks>(async () => ({
      products: { status: 'ok', items: [] }, project: { status: 'ok', items: [] },
      assets: { status: 'ok', items: [] }, runs: { status: 'ok', items: [] }, emailSends: { status: 'ok', items: [] },
      adDispatches: { status: 'ok', items: [] }, plans: { status: 'ok', items: [] }, opsAssets: { status: 'ok', items: [] }, assetTotal: 0,
    })),
    updateCampaign: vi.fn<typeof actual.updateCampaign>(async (id) => {
      const found = (await listCampaigns()).find((c) => c.id === id);
      if (!found) throw new Error(`campaign ${id} not found`);
      return found;
    }),
  };
});
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// ADR 0571 — the ledger's delivery read; its own tests: dispatchDelivery.test.tsx.
vi.mock('../resultsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getCampaignResults: vi.fn(async () => ({ campaignId: 'x', sections: {} })) }));

import { CampaignStudioPage } from '../CampaignStudioPage.js';
import { CampaignAdsRunningError } from '../campaignStudioClient.js';
import { CampaignDetailPage } from '../CampaignDetailPage.js';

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
  id: 'camp-1', tenantId: 't1', orgId: 'org-1', briefId: 'brief-1', name: 'Spring push', status: 'active',
  channels: ['ad_variants'], objective: 'Grow trials', personaIds: [], createdBy: 'u1',
  createdAt: '2026-07-01T08:00:00.000Z', updatedAt: '2026-07-02T08:00:00.000Z',
};

const DISPATCH: AdDispatch = {
  platform: 'meta', platformCampaignId: 'mc-999', platformAdSetId: 'as-1', platformAdId: 'ad-1',
  campaignName: 'Spring push — Meta', dailyBudgetMinor: 250000, adAccountId: 'act_123456',
  createdAt: '2026-07-02T09:30:00.000Z',
};

/** ADR 1154 D9 (correction 2026-12-22): the campaign page is always guided, so
 *  the dispatch ledger and the ad change history are on the Launch step. A row
 *  opens the campaign's overview; the rail opens Launch from there. */
async function toLaunchStep(): Promise<void> {
  const rail = await screen.findByRole('navigation', { name: 'Campaign steps' });
  fireEvent.click(within(rail).getByRole('link', { name: /Launch/ }));
}

async function openDetail(): Promise<void> {
  renderCampaigns();
  await act(async () => {});
  fireEvent.click(await screen.findByRole('button', { name: /spring push/i }));
  await toLaunchStep();
  await screen.findByText(/Launch state/i);
}

beforeEach(() => {
  listCampaigns.mockReset(); listDispatches.mockReset(); deleteCampaign.mockReset();
  listAdChanges.mockReset().mockResolvedValue({ changes: [], truncated: false, campaignsNotRead: 0 });
  listCampaigns.mockResolvedValue([CAMPAIGN]);
  listDispatches.mockResolvedValue([DISPATCH]);
});
afterEach(cleanup);

describe('ORCH-G2: the dispatch ledger shows the facts it already has', () => {
  it('shows the DAILY BUDGET of the live ad campaign, as labeled minor units', async () => {
    await openDetail();
    // R2 review fold-in: the ledger carries no currency, so the amount renders
    // as RAW minor units and says so — the old `/100` assumed 2-decimal
    // currencies and showed a JPY-class budget 100× low.
    expect(await screen.findByText(/Daily budget 250,000 minor units/)).toBeTruthy();
    expect(screen.queryByText(/Daily budget 2,500\b/)).toBeNull();
  });

  it('shows the platform-side name, the ad account and when it was dispatched', async () => {
    await openDetail();
    expect(await screen.findByText('Spring push — Meta')).toBeTruthy();
    expect(screen.getByText('Account act_123456')).toBeTruthy();
    // WHEN, not just the word: the dispatch time is formatted into the line.
    expect(screen.getByText(/^Dispatched .*2026/)).toBeTruthy();
    // The platform id is still there — it just isn't the ONLY thing there.
    expect(screen.getByText('mc-999')).toBeTruthy();
  });

  it('a row missing the optional fields still renders, without blanks', async () => {
    listDispatches.mockResolvedValue([{
      platform: 'google', platformCampaignId: 'gc-1', platformAdSetId: 'gs-1', platformAdId: 'ga-1',
      createdAt: '2026-07-02T09:30:00.000Z',
    } satisfies AdDispatch]);
    await openDetail();
    expect(await screen.findByText('gc-1')).toBeTruthy();
    // No budget was recorded, so none is claimed — and no account line renders
    // with an empty value ("without blanks").
    expect(screen.queryByText(/Daily budget/)).toBeNull();
    expect(screen.queryByText(/^Account\b/)).toBeNull();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });
});

describe('ORCH-G1: deleting discloses what survives on the ad platform', () => {
  it('the confirm says the dispatched platform campaigns stay put', async () => {
    renderCampaigns();
    await act(async () => {});
    fireEvent.click(await screen.findByRole('button', { name: /delete/i }));
    const dialog = await screen.findByRole('dialog');
    const text = dialog.textContent ?? '';
    // The consequential fact, not just the reassuring one.
    expect(text).toMatch(/stay on the platform/i);
    expect(text).toMatch(/removed there/i);
    // The reassurance about the brief is still there — this adds, not replaces.
    expect(text).toMatch(/brief it came from is untouched/i);
    // …and it still states irreversibility (folded in from a separate case that
    // opened the same dialog to read the same string).
    expect(within(dialog).getByText(/cannot be undone/i)).toBeTruthy();
  });
});

describe('deleting a campaign whose ads could not be confirmed paused (ADR 0952 D1)', () => {
  it('names the ads and deletes only once the person accepts those ads keep running', async () => {
    const ads = [{ platform: 'meta', platformCampaignId: '1202', name: 'Spring ad', reason: 'not_supported' as const }];
    deleteCampaign.mockRejectedValueOnce(new CampaignAdsRunningError('not deleted', ads)).mockResolvedValueOnce(undefined);
    renderCampaigns();
    fireEvent.click(await screen.findByRole('button', { name: /delete/i }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    const confirm = await screen.findByRole('button', { name: 'Delete, leave these ads running' });
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toMatch(/Not deleted: 1 ad campaign may still be running/);
    expect(dialog.textContent).toMatch(/Meta: Spring ad \(1202\)\. This workspace can't pause ads on this platform yet/);
    expect(dialog.textContent).toMatch(/may keep running and spending/);
    expect(deleteCampaign).toHaveBeenLastCalledWith('camp-1', []);
    fireEvent.click(confirm);
    await act(async () => {});
    expect(deleteCampaign).toHaveBeenLastCalledWith('camp-1', ads);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

// Campaign Studio ADS-08 (part) — who changed this campaign's ads, from what to what.
// Red when: the before or after value is dropped or swapped; a missing earlier value
// is shown as a value instead of "Not recorded"; an automatic change names a person
// or a person's change says "Automatic"; a failed read looks like "no changes"; the
// truncated or not-read warnings are dropped or always shown; the panel reads when no
// ad was dispatched; the scope note is missing; another campaign's history is asked for.
describe('ADS-08 — the change history of a campaign’s ads', () => {
  const change = (over: Partial<C.AdChange>): C.AdChange => ({ at: '2026-07-03T10:00:00.000Z', actor: 'user:ana', kind: 'budget', platform: 'meta', platformCampaignId: 'mc-1', ...over });
  const cells = (): string[][] => screen.getAllByTestId('ad-change-row').map((r) => within(r).getAllByRole('cell').map((c) => c.textContent ?? ''));
  async function open(): Promise<HTMLElement> {
    renderCampaigns();
    await act(async () => {});
    fireEvent.click(await screen.findByRole('button', { name: /spring push/i }));
    await toLaunchStep();
    return screen.findByTestId('ad-changes');
  }

  // ADR 0952 D10 — a change logged as intended with no result is never shown as done.
  it('a change with no recorded result says it is not confirmed', async () => {
    listAdChanges.mockResolvedValue({ truncated: false, campaignsNotRead: 0, changes: [change({ budget: { from: 400, to: 2000 }, fromRecorded: true, unconfirmed: true })] });
    const panel = await open();
    expect(within(panel).getByTestId('ad-change-unconfirmed').textContent).toBe('Not confirmed');
    expect(cells()[0]!.slice(3)).toEqual(['Daily budget changed Not confirmed', '400 a day (minor units)', '2,000 a day (minor units)']);
  });

  it('each row says who, what, the value before and the value after', async () => {
    listAdChanges.mockResolvedValue({ truncated: false, campaignsNotRead: 0, changes: [
      change({ at: '2026-07-05T10:00:00.000Z', actor: 'system', kind: 'paused', delivery: { from: 'active', to: 'paused' }, reason: 'cap' }),
      change({ at: '2026-07-04T10:00:00.000Z', kind: 'activated', delivery: { from: 'paused', to: 'active' }, reason: 'operator' }),
      change({ at: '2026-07-03T10:00:00.000Z', kind: 'budget', campaignName: 'Spring prospecting', budget: { from: 5000, to: 7500 } }),
      change({ at: '2026-07-02T10:00:00.000Z', kind: 'budget', budget: { to: 5000 } }),
      change({ at: '2026-07-01T10:00:00.000Z', kind: 'published', budget: { to: 4000 }, delivery: { to: 'paused' } }),
      change({ at: '2026-06-30T10:00:00.000Z', kind: 'approval-requested', reason: 'ads.publish' }),
    ] });
    const panel = await open();
    expect(listAdChanges).toHaveBeenCalledWith('camp-1');
    expect(within(panel).getByText('Changes made from this app. A change made on the ad platform itself is not recorded here.')).toBeTruthy();
    const rows = cells().map((r) => r.slice(1)); // the first cell is the locale-formatted time
    expect(rows).toEqual([
      ['Automatic', 'Meta mc-1', 'Paused · spending cap reached', 'Running', 'Paused'],
      ['user:ana', 'Meta mc-1', 'Started · by a person', 'Paused', 'Running'],
      ['user:ana', 'Meta Spring prospecting', 'Daily budget changed', '5,000 a day (minor units)', '7,500 a day (minor units)'],
      ['user:ana', 'Meta mc-1', 'Daily budget changed', 'Not recorded', '5,000 a day (minor units)'],
      ['user:ana', 'Meta mc-1', 'Published', '—', '4,000 a day (minor units) · Paused'],
      ['user:ana', 'Meta mc-1', 'Approval requested · to publish', '—', '—'],
    ]);
    expect(within(panel).queryByTestId('ad-change-unconfirmed'), 'a confirmed change carries no warning').toBeNull();
    expect(within(panel).queryByRole('alert')).toBeNull();
    expect(within(panel).queryByText(/most recent changes/)).toBeNull();
    expect(within(panel).queryByText(/not read/)).toBeNull();
  });

  it('a failed read is a failure, an empty one says so, and the cut-off warnings show only when true', async () => {
    listAdChanges.mockRejectedValue(new Error('boom'));
    let panel = await open();
    expect(await within(panel).findByText('Couldn’t load the change history. Changes may have been made that are not shown here.')).toBeTruthy();
    expect(within(panel).queryByTestId('ad-changes-empty')).toBeNull();
    cleanup();

    listAdChanges.mockResolvedValue({ changes: [], truncated: true, campaignsNotRead: 2 });
    panel = await open();
    expect((await within(panel).findByTestId('ad-changes-empty')).textContent).toBe('No changes recorded for these ads yet.');
    cleanup();

    listAdChanges.mockResolvedValue({ changes: [change({ budget: { to: 1 } })], truncated: true, campaignsNotRead: 2 });
    panel = await open();
    expect(await within(panel).findByText('Only the most recent changes are shown; older ones are in the workspace audit log.')).toBeTruthy();
    expect(within(panel).getByText('2 platform campaigns were not read.')).toBeTruthy();
    cleanup();

    listAdChanges.mockResolvedValue({ changes: [change({ budget: { to: 1 } })], truncated: false, campaignsNotRead: 1 });
    panel = await open();
    expect(await within(panel).findByText('1 platform campaign was not read.')).toBeTruthy();
    expect(within(panel).queryByText(/most recent changes/)).toBeNull();
  });

  it('with no ad dispatched there is no history panel and nothing is read', async () => {
    listDispatches.mockResolvedValue([]);
    renderCampaigns();
    await act(async () => {});
    fireEvent.click(await screen.findByRole('button', { name: /spring push/i }));
    await toLaunchStep();
    await screen.findByText(/No live ad dispatches yet/);
    expect(screen.queryByTestId('ad-changes')).toBeNull();
    expect(listAdChanges).not.toHaveBeenCalled();
  });
});

