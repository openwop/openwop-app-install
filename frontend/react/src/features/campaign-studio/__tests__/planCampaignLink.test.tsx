/**
 * unique-kill: frontend/react/src/features/campaign-studio/PlanCampaignLink.tsx — a failed read of the plan's campaign drawn as "Not in a campaign", or a reader offered Link / Change / Unlink
 *
 * The ADR 0570 follow-up (ADR 1246 P3): "Part of campaign X" in the plan editor.
 *
 *   1. While the link is read it says so, and offers nothing.
 *   2. A failed read is a failure with Retry, never "Not in a campaign" (ADR 0570 D3);
 *      Retry reads again.
 *   3. A plan in no campaign says so; a writer links it through the picker, which
 *      sends the plan's org, the plan and the chosen campaign, then shows it.
 *   4. A linked plan names its campaign and links to it; Unlink asks first and
 *      clears it through the route.
 *   5. A reader sees the campaign but no Link / Change / Unlink.
 *   6. A refused link (403) says the plan cannot be changed, not "failed".
 *   7. With the campaigns feature off the slot is empty.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CampaignRef } from '../planLinkClient.js';

const h = vi.hoisted(() => ({
  getPlanCampaign: vi.fn(), linkPlan: vi.fn(), unlinkPlan: vi.fn(),
  getCampaign: vi.fn(), listCampaigns: vi.fn(), visible: true,
}));
vi.mock('../planLinkClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getPlanCampaign: h.getPlanCampaign, linkPlan: h.linkPlan, unlinkPlan: h.unlinkPlan, getCampaignRef: h.getCampaign, listOrgCampaigns: h.listCampaigns,
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), useFeatureVisible: () => (id?: string) => id !== 'campaign-orchestration' || h.visible }));

import { PlanCampaignLink } from '../PlanCampaignLink.js';
import { PlanLinkError } from '../planLinkClient.js';

const campaign = (id: string, name: string): CampaignRef => ({ id, name, status: 'draft' });
const CAMPAIGNS = [campaign('cmp_a', 'Spring push'), campaign('cmp_b', 'Summer sale')];

const show = (writeAccess = true): void => {
  render(<MemoryRouter><PlanCampaignLink orgId="org-a" canvasId="canvas-1" docName="Plan" dirty={false} writeAccess={writeAccess} /></MemoryRouter>);
};

let stored: string | null;
beforeEach(() => {
  stored = null;
  h.visible = true;
  h.getPlanCampaign.mockReset().mockImplementation(async () => stored);
  h.linkPlan.mockReset().mockImplementation(async (_o: string, _c: string, id: string) => { stored = id; return id; });
  h.unlinkPlan.mockReset().mockImplementation(async () => { stored = null; });
  h.getCampaign.mockReset().mockImplementation(async (id: string) => CAMPAIGNS.find((c) => c.id === id));
  h.listCampaigns.mockReset().mockResolvedValue(CAMPAIGNS);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('the plan editor\'s campaign link', () => {
  it('1. says it is checking while the link is read, and offers nothing yet', async () => {
    h.getPlanCampaign.mockImplementation(() => new Promise(() => {}));
    show();
    expect(screen.getByText('Checking its campaign…')).toBeTruthy();
    expect(screen.queryByText('Not in a campaign')).toBeNull();
    expect(screen.queryByRole('button', { name: /Link to a campaign/ })).toBeNull();
  });

  it('2. a failed read is a failure with Retry, never "Not in a campaign"', async () => {
    h.getPlanCampaign.mockRejectedValueOnce(new Error('boom'));
    show();
    expect(await screen.findByText("Couldn't read this plan's campaign")).toBeTruthy();
    expect(screen.queryByText('Not in a campaign')).toBeNull();
    expect(screen.queryByRole('button', { name: /Link to a campaign/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Not in a campaign')).toBeTruthy();
    expect(h.getPlanCampaign).toHaveBeenCalledTimes(2);
  });

  it('3. a writer links a plan that is in no campaign, through the picker', async () => {
    show();
    expect(await screen.findByText('Not in a campaign')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Link to a campaign/ }));
    const input = await screen.findByRole('combobox', { name: /Campaign/ });
    fireEvent.click(input);
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Summer sale/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Link plan' }));
    await waitFor(() => expect(h.linkPlan).toHaveBeenCalledWith('org-a', 'canvas-1', 'cmp_b'));
    const chip = await screen.findByRole('link', { name: /Part of Summer sale/ });
    expect(chip.getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_b');
    expect(screen.getByText('Linked to Summer sale.')).toBeTruthy();
  });

  it('4. a linked plan names its campaign; Unlink asks first, then clears it', async () => {
    stored = 'cmp_a';
    const ask = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    show();
    expect(await screen.findByRole('link', { name: /Part of Spring push/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(h.unlinkPlan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
    await waitFor(() => expect(h.unlinkPlan).toHaveBeenCalledWith('org-a', 'canvas-1'));
    expect(await screen.findByText('Not in a campaign')).toBeTruthy();
  });

  it('5. a reader sees the campaign but no Link, Change or Unlink', async () => {
    stored = 'cmp_a';
    show(false);
    expect(await screen.findByRole('link', { name: /Part of Spring push/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Change' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Unlink' })).toBeNull();
    cleanup();
    stored = null;
    show(false);
    expect(await screen.findByText('Not in a campaign')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Link to a campaign/ })).toBeNull();
  });

  it('6. a refused link says the plan cannot be changed', async () => {
    h.linkPlan.mockRejectedValueOnce(new PlanLinkError('Missing required scope', 403));
    show();
    fireEvent.click(await screen.findByRole('button', { name: /Link to a campaign/ }));
    fireEvent.click(await screen.findByRole('combobox', { name: /Campaign/ }));
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Spring push/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Link plan' }));
    expect(await screen.findByText('You can view this plan but not change it.')).toBeTruthy();
  });

  it('7. with the campaigns feature off the slot is empty', () => {
    h.visible = false;
    show();
    expect(screen.queryByTestId('plan-campaign-link')).toBeNull();
    expect(h.getPlanCampaign).not.toHaveBeenCalled();
  });
});
