/**
 * unique-kill: frontend/react/src/features/campaign-orchestration/CampaignPlansSection.tsx — a failed links read on the Plan step drawn as "No plan is linked yet", or "Link a plan" sending another campaign's id
 *
 * The ADR 0570 follow-up (ADR 1246 P3): the campaign's plans on the Plan step.
 *
 *   1. Loading: a busy state, no empty copy, no "Link a plan".
 *   2. A failed links read (or a failed plans section) is a failure with Retry,
 *      never the empty state (ADR 0570 D3).
 *   3. Campaign Studio off says so.
 *   4. No linked plan: the empty state, and "Link a plan".
 *   5. Linked plans are named from the org's plan list, open in the editor, and
 *      Unlink asks first, then clears through the route and re-reads the links.
 *      A failed name read still lists them, unnamed, and says so.
 *   6. The picker does not offer a plan already here, flags one in another campaign
 *      (linking moves it), and links the chosen plan to THIS campaign.
 *   7. A refused link (403) says the plan cannot be changed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CampaignLinks, LinkSection, MarketingCampaign } from '../campaignStudioClient.js';

const h = vi.hoisted(() => ({ linkPlan: vi.fn(), unlinkPlan: vi.fn(), listPlans: vi.fn() }));
vi.mock('../planLinksClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), linkPlan: h.linkPlan, unlinkPlan: h.unlinkPlan, listPlans: h.listPlans }));

import { CampaignPlansSection } from '../CampaignPlansSection.js';
import { PlanLinkError, type PlanRow } from '../planLinksClient.js';

const CAMPAIGN: MarketingCampaign = {
  id: 'cmp_a', tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Spring push', status: 'draft', channels: [], objective: '', personaIds: [], createdBy: 'u1',
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
};
const ok = <T,>(items: T[]): LinkSection<T> => ({ status: 'ok', items });
const linksWith = (plans: CampaignLinks['plans']): CampaignLinks => ({
  products: ok([]), project: ok([]), assets: ok([]), runs: ok([]), emailSends: ok([]), adDispatches: ok([]), opsAssets: ok([]), assetTotal: 0, plans,
});
const PLANS: PlanRow[] = [
  { canvasId: 'canvas-here', name: 'Launch plan', updatedAt: '2026-12-02T00:00:00.000Z', campaignId: 'cmp_a' },
  { canvasId: 'canvas-free', name: 'Fresh plan', updatedAt: '2026-12-02T00:00:00.000Z', campaignId: null },
  { canvasId: 'canvas-other', name: 'Other plan', updatedAt: '2026-12-02T00:00:00.000Z', campaignId: 'cmp_z' },
];

const onChanged = vi.fn();
const onRetry = vi.fn();
const show = (links: CampaignLinks | null, linksFailed = false): void => {
  render(<MemoryRouter><CampaignPlansSection campaign={CAMPAIGN} links={links} linksFailed={linksFailed} onChanged={onChanged} onRetry={onRetry} /></MemoryRouter>);
};
const EMPTY = "No plan is linked yet. Link one of this client's Campaign Studio plans.";

beforeEach(() => {
  onChanged.mockReset(); onRetry.mockReset();
  h.listPlans.mockReset().mockResolvedValue({ plans: PLANS, total: PLANS.length });
  h.linkPlan.mockReset().mockImplementation(async (_o: string, _c: string, id: string) => id);
  h.unlinkPlan.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('the campaign\'s plans on the Plan step', () => {
  it('1. loading shows a busy state, no empty copy and no "Link a plan"', () => {
    show(null);
    expect(screen.getByTestId('campaign-plans').querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.queryByRole('button', { name: /Link a plan/ })).toBeNull();
  });

  it('2. a failed read is a failure with Retry, never the empty state', () => {
    show(linksWith({ status: 'ok', items: [] }));
    expect(screen.getByText(/Linking one does not finish the Plan step/)).toBeTruthy();
    cleanup();
    show(null, true);
    expect(screen.getByText("Couldn't read this campaign's plans.")).toBeTruthy();
    expect(screen.queryByText(EMPTY)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    cleanup();
    show(linksWith({ status: 'failed', error: 'read_failed' }));
    expect(screen.getByText("Couldn't read this campaign's plans.")).toBeTruthy();
    expect(screen.queryByText(EMPTY)).toBeNull();
    expect(screen.queryByRole('button', { name: /Link a plan/ })).toBeNull();
  });

  it('3. Campaign Studio off says so', () => {
    show(linksWith({ status: 'unavailable', reason: 'feature_off' }));
    expect(screen.getByText('Campaign Studio is off, so plans cannot be linked.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Link a plan/ })).toBeNull();
  });

  it('4. no linked plan: the empty state and "Link a plan"', () => {
    show(linksWith(ok([])));
    expect(screen.getByText(EMPTY)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Link a plan/ })).toBeTruthy();
    expect(h.listPlans).not.toHaveBeenCalled();
  });

  it('5. linked plans are named, open in the editor, and Unlink asks first', async () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(true);
    show(linksWith(ok([{ canvasId: 'canvas-here', linkedAt: '2026-12-03T00:00:00.000Z' }])));
    expect(await screen.findByText('Launch plan')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open plan Launch plan' }).getAttribute('href')).toBe('/campaign-studio/plans/canvas-here');
    fireEvent.click(screen.getByRole('button', { name: 'Unlink plan Launch plan' }));
    await waitFor(() => expect(h.unlinkPlan).toHaveBeenCalledWith('org-a', 'canvas-here'));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Unlinked Launch plan.')).toBeTruthy();
  });

  it('5b. a failed name read still lists the plans, unnamed, and says so', async () => {
    h.listPlans.mockRejectedValueOnce(new Error('boom'));
    show(linksWith(ok([{ canvasId: 'canvas-here', linkedAt: '2026-12-03T00:00:00.000Z' }])));
    expect(await screen.findByText("Couldn't read the plans' names.")).toBeTruthy();
    expect(screen.getByText('Untitled plan')).toBeTruthy();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it('6. the picker skips this campaign\'s plans, flags a move, and links to THIS campaign', async () => {
    show(linksWith(ok([])));
    fireEvent.click(screen.getByRole('button', { name: /Link a plan/ }));
    fireEvent.click(await screen.findByRole('combobox', { name: /Plan/ }));
    expect(await screen.findByRole('option', { name: /Fresh plan/ })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /Launch plan/ })).toBeNull();
    fireEvent.mouseDown(screen.getByRole('option', { name: /Other plan/ }));
    expect(await screen.findByText('This plan is in another campaign. Linking it here moves it.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Link plan' }));
    await waitFor(() => expect(h.linkPlan).toHaveBeenCalledWith('org-a', 'canvas-other', 'cmp_a'));
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Linked Other plan.')).toBeTruthy();
  });

  it('7. a refused link says the plan cannot be changed', async () => {
    h.linkPlan.mockRejectedValueOnce(new PlanLinkError('Missing required scope', 403));
    show(linksWith(ok([])));
    fireEvent.click(screen.getByRole('button', { name: /Link a plan/ }));
    fireEvent.click(await screen.findByRole('combobox', { name: /Plan/ }));
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Fresh plan/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Link plan' }));
    expect(await screen.findByText('You can view that plan but not change it.')).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
  });
});
