/**
 * ADR 0941 P3 — the campaign detail page's new sections.
 *
 *   - a missing campaign says "not found" (the route's uniform 404), not "failed";
 *   - a failed organization-name read is said and retried without reloading the page;
 *   - a late response from the previous route cannot paint the current campaign;
 *   - Products: commerce off says so; a failed links read is a failure, never
 *     "no products"; the picker reads the CAMPAIGN org's catalog, refuses two
 *     primaries before any write, and saves the refs it shows;
 *   - Attention: the flag renders and "Mark as reviewed" clears it (attention: []);
 *   - Linked work ("Everything in this campaign", ADR 1246 D6): a section that failed reads "Couldn't load", a feature that is
 *     off reads "Feature off", neither as "0 linked".
 *
 * Sabotage: mapping a failed links read to empty sections reds "a failed links
 * read…"; reading `listProductsPage` with another org reds the picker case; removing
 * either `primaries > 1` guard (the disabled button, the submit check) reds the
 * picker case; rendering an
 * `unavailable` section as a count reds the linked-work case.
 *
 * w118 (`w118g4-cdp-*`): dropping the per-route `key` reds both late-response cases;
 * reading a "not found" message as `failed` reds the missing case on its copy; the
 * Strategist hand-off asserts the EXACT agent route and draft, so another agent or a
 * dropped brief/org id reds it (a `/^\/\?agent=/` prefix passed any agent).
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
import { act, render, screen, cleanup, fireEvent, within, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import type { CampaignLinks, CommandSnapshot, MarketingCampaign } from '../campaignStudioClient.js';
import type { Product } from '../../commerce/commerceClient.js';

const h = vi.hoisted(() => ({
  getCampaign: vi.fn(),
  getCampaignLinks: vi.fn(),
  updateCampaign: vi.fn(),
  listProductsPage: vi.fn(),
  getProductsByIds: vi.fn(),
  listOrgs: vi.fn(),
  getCommand: vi.fn(),
}));
vi.mock('../campaignStudioClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getCampaignOwner: vi.fn(async () => ({ owner: null, canAssign: false })),
  // ADR 1154 D9 (correction 2026-12-22): the always-guided overview reads the campaign workspace ("Decided so far").
  getCampaignWorkspace: vi.fn(async (id: string) => ({
    // A neutral row: no budget, goal or channels, so nothing here repeats a fact the case asserts.
    campaign: { id, tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Workspace row', status: 'draft', channels: [], personaIds: [], createdBy: 'u1', createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-01T08:00:00.000Z' },
    brief: null, productionPlan: null,
  })),
  getCampaign: h.getCampaign,
  getCampaignLinks: h.getCampaignLinks,
  updateCampaign: h.updateCampaign,
  listOrgs: h.listOrgs,
  listDispatches: vi.fn(async () => []),
  getCommand: h.getCommand,
}));
vi.mock('../../commerce/commerceClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listProductsPage: h.listProductsPage, getProductsByIds: h.getProductsByIds }));

import { CampaignDetailPage } from '../CampaignDetailPage.js';
import { takeStagedComposerDraft } from '../../../chat/composerSeed.js';
import { useLocation } from 'react-router-dom';

const CAMPAIGN: MarketingCampaign = {
  id: 'cmp_a', tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Spring push', status: 'draft',
  channels: [], objective: 'Grow trials', personaIds: [], createdBy: 'u1',
  createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-02T08:00:00.000Z',
};
const OK = { status: 'ok' as const, items: [] };
const LINKS: CampaignLinks = {
  products: OK, project: OK, assets: OK, runs: OK, emailSends: OK, adDispatches: OK, plans: OK, opsAssets: OK, assetTotal: 0,
};

const product = (productId: string, name: string): Product => ({ productId, name, type: 'digital', price: 49.5, currency: 'USD', variants: [], active: true, updatedAt: '2026-10-01T08:00:00.000Z' });
const snapshot = (id: string): CommandSnapshot => ({ campaign: { id, orgId: 'org-a', name: 'Spring push', status: 'draft' }, runs: [], nodes: [], gates: [], runsTruncated: false, nodesTruncated: false, gatesTruncated: false, unavailable: {}, generatedAt: '2026-10-20T00:00:00Z' });

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** ADR 1154 D9 (correction 2026-12-22): the page is always guided, so a section
 *  is on its step: the facts, attention and linked work on the overview, the
 *  products on Plan. `step` opens that step; "Next campaign" opens the same one. */
function open(step?: 'plan'): void {
  const at = (id: string): string => `/campaign-studio/campaigns/${id}${step ? `/${step}` : ''}`;
  render(
    <MemoryRouter initialEntries={[at('cmp_a')]}>
      <Link to={at('cmp_b')}>Next campaign</Link>
      <Routes>
        <Route path="/campaign-studio/campaigns/:campaignId" element={<CampaignDetailPage />} />
        <Route path="/campaign-studio/campaigns/:campaignId/:step" element={<CampaignDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  for (const f of Object.values(h)) f.mockReset();
  h.getCampaign.mockResolvedValue(CAMPAIGN);
  h.getCampaignLinks.mockResolvedValue(LINKS);
  h.updateCampaign.mockImplementation(async (_id: string, patch: Partial<MarketingCampaign>) => ({ ...CAMPAIGN, ...patch, attention: patch.attention ? undefined : CAMPAIGN.attention }));
  h.listProductsPage.mockResolvedValue({ products: [product('p1', 'Course'), product('p2', 'Workbook')] });
  h.getProductsByIds.mockResolvedValue([]);
  h.listOrgs.mockResolvedValue([{ orgId: 'org-a', name: 'Acme' }]);
  // The detail now mounts the real command section. Its own suite exercises
  // run/gate behavior; this page fixture still supplies its actual read boundary.
  h.getCommand.mockImplementation(async (id: string) => snapshot(id));
});
afterEach(cleanup);

describe('ADR 0941 P3 — campaign detail', () => {
  it('an organization-name failure is disclosed and retryable while campaign details remain available', async () => {
    h.listOrgs.mockRejectedValueOnce(new Error('unavailable'));
    open();
    expect(await screen.findByRole('heading', { name: 'Spring push' })).toBeTruthy();
    expect(await screen.findByText("The organization name couldn't be loaded. Campaign details are available.")).toBeTruthy();
    expect(screen.queryByText(/\bOrg Acme\b/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/\bOrg Acme\b/)).toBeTruthy();
    expect(screen.queryByText("The organization name couldn't be loaded. Campaign details are available.")).toBeNull();
    expect(h.getCampaign).toHaveBeenCalledTimes(1);
  });

  it('a late response from the previous route cannot replace the current campaign', async () => {
    const old = deferred<MarketingCampaign>();
    const next = { ...CAMPAIGN, id: 'cmp_b', name: 'Autumn launch', orgId: 'org-b' };
    h.getCampaign.mockImplementation((id: string) => id === 'cmp_a' ? old.promise : Promise.resolve(next));
    open();
    await waitFor(() => expect(h.getCampaign).toHaveBeenCalledWith('cmp_a'));
    fireEvent.click(screen.getByRole('link', { name: 'Next campaign' }));
    expect(await screen.findByRole('heading', { name: 'Autumn launch' })).toBeTruthy();
    await act(async () => { old.resolve(CAMPAIGN); await old.promise; });
    expect(screen.getByRole('heading', { name: 'Autumn launch' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Spring push' })).toBeNull();
  });

  it('navigation clears the previous parent and ignores its late linked-product response', async () => {
    const oldLinks = deferred<CampaignLinks>();
    h.getCampaign.mockImplementation((id: string) => Promise.resolve(id === 'cmp_a'
      ? { ...CAMPAIGN, parentCampaignId: 'parent-a' }
      : id === 'parent-a' ? { ...CAMPAIGN, id, name: 'Previous parent' }
      : { ...CAMPAIGN, id: 'cmp_b', name: 'Autumn launch' }));
    h.getCampaignLinks.mockImplementation((id: string) => id === 'cmp_a' ? oldLinks.promise : Promise.resolve(LINKS));
    // The parent is an overview fact.
    open();
    expect(await screen.findByText(/Previous parent/)).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: 'Next campaign' }));
    expect(await screen.findByRole('heading', { name: 'Autumn launch' })).toBeTruthy();
    expect(screen.queryByText(/Previous parent/)).toBeNull();
    cleanup();
    // The linked products are on Plan: the previous campaign's late response
    // must not paint the next campaign's products.
    // A step page is titled by its step; the breadcrumb link names the campaign.
    open('plan');
    expect(await screen.findByRole('link', { name: 'Spring push' })).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: 'Next campaign' }));
    expect(await screen.findByRole('link', { name: 'Autumn launch' })).toBeTruthy();
    expect(await screen.findByText(/No catalog products are linked yet/)).toBeTruthy();
    await act(async () => { oldLinks.resolve({ ...LINKS, products: { status: 'ok', items: [{ productId: 'old-product', role: 'primary', state: 'linked', name: 'Previous product' }] } }); await oldLinks.promise; });
    expect(screen.queryByText(/Previous parent/)).toBeNull();
    expect(screen.queryByText('Previous product')).toBeNull();
    expect(screen.getByRole('link', { name: 'Autumn launch' })).toBeTruthy();
  });

  it('a missing campaign says not found', async () => {
    h.getCampaign.mockRejectedValue(new Error('Campaign not found.'));
    open();
    // The back button renders on both the missing and the failed card; settle on it,
    // then the copy reds on a value if the error is read as a failure.
    await screen.findByRole('button', { name: 'Campaigns' });
    expect(screen.queryByText('Could not load this')).toBeNull();
    expect(screen.getByText('Campaign not found')).toBeTruthy();
  });

  it('commerce off says so instead of offering a picker', async () => {
    h.getCampaignLinks.mockResolvedValue({ ...LINKS, products: { status: 'unavailable', reason: 'feature_off' } });
    open('plan');
    expect(await screen.findByText(/Commerce is off/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Choose products' })).toBeNull();
  });

  it('a failed links read is a failure, never "no products" or "0 linked"', async () => {
    h.getCampaignLinks.mockRejectedValue(new Error('boom'));
    // Plan holds the products; the overview holds the linked work. Both read the
    // same links call, and both must say it failed.
    open('plan');
    expect(await screen.findByRole('link', { name: 'Spring push' })).toBeTruthy();
    await waitFor(() => expect(h.getCampaignLinks).toHaveBeenCalledTimes(1));
    await act(async () => {}); // the rejected read has been handled
    // Absence first, after the read settled: an empty-sections mapping reds here on a value.
    expect(screen.queryByText(/No catalog products are linked yet/)).toBeNull();
    expect(screen.queryByText(/0 linked/)).toBeNull();
    expect(screen.getByText(/Couldn't load the linked products/)).toBeTruthy();
    cleanup();
    open();
    expect(await screen.findByRole('heading', { name: 'Spring push' })).toBeTruthy();
    await waitFor(() => expect(h.getCampaignLinks).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.queryByText(/0 linked/)).toBeNull();
    expect(screen.getByText(/Couldn't load this campaign's linked work/)).toBeTruthy();
  });

  it('the picker reads the campaign org\'s catalog, refuses two primaries, and saves the refs', async () => {
    open('plan');
    fireEvent.click(await screen.findByRole('button', { name: 'Choose products' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(h.listProductsPage).toHaveBeenCalledWith('org-a', { limit: 20 }));
    fireEvent.change(await within(dialog).findByLabelText('Role for Course'), { target: { value: 'primary' } });
    fireEvent.change(within(dialog).getByLabelText('Role for Workbook'), { target: { value: 'primary' } });
    expect(within(dialog).getByRole('alert').textContent).toMatch(/only one primary/);
    expect((within(dialog).getByRole('button', { name: 'Save products' }) as HTMLButtonElement).disabled).toBe(true);
    // A form submit (Enter) cannot get past the guard either: nothing is written.
    fireEvent.submit(within(dialog).getByRole('button', { name: 'Save products' }).closest('form') as HTMLFormElement);
    expect(h.updateCampaign).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText('Role for Workbook'), { target: { value: 'secondary' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save products' }));
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', {
      productRefs: [{ productId: 'p1', role: 'primary' }, { productId: 'p2', role: 'secondary' }],
    }));
  });

  it('an attention flag renders and "Mark as reviewed" clears it', async () => {
    h.getCampaign.mockResolvedValue({ ...CAMPAIGN, attention: [{ reason: 'product_deleted', productId: 'p9', at: '2026-10-03T08:00:00.000Z' }] });
    open();
    expect(await screen.findByText(/A linked product \(p9\) was deleted/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Mark as reviewed' }));
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { attention: [] }));
    await waitFor(() => expect(screen.queryByText(/A linked product \(p9\) was deleted/)).toBeNull());
  });

  it('linked work: a failed section and a feature that is off are never a count', async () => {
    h.getCampaignLinks.mockResolvedValue({
      ...LINKS,
      emailSends: { status: 'failed', error: 'read_failed' },
      plans: { status: 'unavailable', reason: 'feature_off' },
      funnels: { status: 'ok', items: [{ funnelId: 'f1', state: 'linked', name: 'Lead magnet' }] },
    });
    open();
    const region = await screen.findByRole('region', { name: 'Everything in this campaign' });
    const row = (label: string): HTMLElement => within(region).getByText(label).closest('li') as HTMLElement;
    await waitFor(() => expect(row('Email sends').textContent).toMatch(/Couldn't load/));
    expect(row('Plans').textContent).toMatch(/Feature off/);
    expect(row('Plans').textContent).not.toMatch(/linked/);
    expect(row('Funnels').textContent).toMatch(/1 linked/);
    expect(row('Funnels').textContent).toMatch(/Lead magnet/);
  });

  it('no funnels row until the host sends that section (ADR 0948 owns the edge)', async () => {
    open();
    const region = await screen.findByRole('region', { name: 'Everything in this campaign' });
    await waitFor(() => expect(within(region).getByText('Plans')).toBeTruthy());
    expect(within(region).queryByText('Funnels')).toBeNull();
  });
});

/**
 * CC-HUB-2 — "Run with the Strategist" on a campaign opened the chat on an empty
 * composer, so the person had to tell the agent which campaign they meant
 * (casavoga-f8 R-009). It now stages a one-shot draft naming the campaign, its
 * brief and its organization, worded to check readiness first, then deep-links
 * the Strategist. Red before the fix: nothing was staged.
 */
describe('CC-HUB-2 — Run with the Strategist names the campaign', () => {
  function ChatProbe(): JSX.Element {
    const loc = useLocation();
    return <p data-testid="chat-probe">{loc.pathname + loc.search}</p>;
  }

  it('stages a draft naming the campaign, brief and org, and opens the Strategist', async () => {
    takeStagedComposerDraft(); // nothing left over from another case
    render(
      <MemoryRouter initialEntries={['/campaign-studio/campaigns/cmp_a']}>
        <Routes>
          <Route path="/campaign-studio/campaigns/:campaignId" element={<CampaignDetailPage />} />
          <Route path="/" element={<ChatProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'Spring push' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Run with the Strategist/ })[0]!);
    expect((await screen.findByTestId('chat-probe')).textContent).toBe('/?agent=vendor.openwop-app.campaign-orchestration.agents.campaign-strategist');
    const draft = takeStagedComposerDraft();
    expect(draft).toBe('Check whether campaign “Spring push” (cmp_a, brief b1, organization org-a) is ready with campaign-orchestration.status, and tell me what will run before you start anything.');
    expect(takeStagedComposerDraft()).toBeNull(); // one-shot: taken once
  });
});

describe('a paused campaign and its ads (ADR 0952 D1)', () => {
  const at = '2026-12-15T10:00:00.000Z';
  const unconfirmed = [{ platform: 'meta', platformCampaignId: '1202', adAccountId: 'act_1', name: 'Spring ad', reason: 'timed_out' as const }];

  it('names the ads that may still be running, and Retry sets the same status again', async () => {
    h.getCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'paused', adPause: { at, unconfirmed } });
    h.updateCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'paused', adPause: { at, unconfirmed: [] } });
    open();
    expect(await screen.findByText('1 ad campaign may still be running and spending.')).toBeTruthy();
    expect(screen.getByText('Meta: Spring ad (1202). The platform did not answer in time.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pause its ads now' }));
    await waitFor(() => expect(screen.queryByText(/may still be running/)).toBeNull());
    expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { status: 'paused' });
    expect(screen.getByText(/Resuming does not turn its ads back on/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pause its ads now' })).toBeNull();
  });

  it('a campaign paused before its ads were paused with it says they may still be running', async () => {
    h.getCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'paused' });
    open();
    expect(await screen.findByText(/stopped before its ads were paused with it/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pause its ads now' })).toBeTruthy();
  });

  it('a paused campaign marked complete still lists them, and Retry keeps the status', async () => {
    h.getCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'completed', stoppedFrom: 'paused', adPause: { at, unconfirmed } });
    h.updateCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'completed', stoppedFrom: 'paused', adPause: { at, unconfirmed: [] } });
    open();
    expect(await screen.findByText('1 ad campaign may still be running and spending.')).toBeTruthy();
    expect(screen.getByText(/it is still stopped/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pause its ads now' }));
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { status: 'completed' }));
  });

  it('a running campaign shows neither', async () => {
    h.getCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'active' });
    open();
    expect(await screen.findByRole('heading', { name: 'Spring push' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pause its ads now' })).toBeNull();
    expect(screen.queryByText(/Resuming does not turn/)).toBeNull();
  });
});
