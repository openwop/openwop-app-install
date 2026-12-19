/**
 * ADR 1154 D8 — the Go live section on the campaign's Launch step.
 *
 *   - a ready plan says what launch will do per channel and enables the button;
 *   - a blocked plan names each blocker and keeps the button disabled;
 *   - a viewer sees the plan, with the button disabled and the reason said;
 *   - launching says it started (or that a launch continues) and tells the page;
 *   - a refusal says why (edit access, no longer ready); a failed read is said,
 *     never drawn as a ready plan.
 *
 * Sabotage: enabling the button regardless of `ready` reds "a blocked plan…";
 * ignoring `canLaunch` reds "a viewer…"; mapping a failed read to an empty plan
 * reds "a failed read…".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

type Client = typeof import('../autopilotClient.js');
const h = vi.hoisted(() => ({ getLaunchPlan: vi.fn<Client['getLaunchPlan']>(), goLive: vi.fn<Client['goLive']>() }));
vi.mock('../autopilotClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getLaunchPlan: h.getLaunchPlan, goLive: h.goLive }));

import { GoLiveSection } from '../GoLiveSection.js';
import { AutopilotError, type LaunchPlan } from '../autopilotClient.js';

const READY: LaunchPlan = {
  ready: true, blockers: [],
  ads: [{ platform: 'meta', adAccountId: 'act_1', platformCampaignId: 'pc-1' }, { platform: 'google', adAccountId: 'c-2', platformCampaignId: 'pc-2' }],
  adsWithoutAccount: 0,
  handoffs: [{ channel: 'landing_page', state: 'approved' }, { channel: 'email_sequence', state: 'approved' }, { channel: 'social_posts', state: 'unknown' }],
};
const BLOCKED: LaunchPlan = {
  ready: false,
  blockers: [
    { reason: 'channel-not-approved', channel: 'email_sequence', state: 'awaiting-review' }, { reason: 'campaign-closed', status: 'archived' },
    // ADR 1154 D2 — the brief items block a launch too (local walk, 2026-12-05).
    { reason: 'preflight', item: 'brief-complete', missing: ['channels'] },
  ],
  ads: [], adsWithoutAccount: 1, handoffs: [],
};

beforeEach(() => { h.getLaunchPlan.mockReset(); h.goLive.mockReset(); });
afterEach(cleanup);

const view = (onStarted?: () => void) => render(<MemoryRouter><GoLiveSection campaignId="c1" {...(onStarted ? { onStarted } : {})} /></MemoryRouter>);
const button = (): HTMLButtonElement => screen.getByRole('button', { name: 'Launch campaign' }) as HTMLButtonElement;

describe('GoLiveSection', () => {
  it('a ready plan says what launch will do per channel and enables the button', async () => {
    h.getLaunchPlan.mockResolvedValue({ plan: READY, canLaunch: true, scheduled: null });
    view();
    const plan = await screen.findByRole('list', { name: 'What launch will do' });
    expect(plan.textContent).toContain('Turns on 2 paused ad campaigns after spend approval.');
    expect(plan.textContent).toContain('Approving it publishes the page.');
    expect(plan.textContent).toContain('Approving it sends the email.');
    expect(plan.textContent).toContain('Stays a document for you to post.');
    expect(plan.textContent).toContain('no recorded review for this channel');
    expect(button().disabled).toBe(false);
  });

  it('a blocked plan names each blocker and keeps the button disabled', async () => {
    h.getLaunchPlan.mockResolvedValue({ plan: BLOCKED, canLaunch: true, scheduled: null });
    view();
    const list = await screen.findByRole('list', { name: 'Not ready to launch' });
    expect(list.textContent).toContain('Emails: waiting for review.');
    expect(list.textContent).toContain('The campaign is archived.');
    // The preflight item's own label, the one the Autopilot checklist shows.
    expect(list.textContent).toContain('Still needed: Brief is complete.');
    expect(screen.getByText(/1 older ad campaign has no ad account/)).toBeTruthy();
    expect(button().disabled).toBe(true);
    // ADR 1246 D5 — a closed campaign cannot be scheduled, so "Launch later" is not drawn.
    expect(screen.queryByTestId('schedule-launch')).toBeNull();
  });

  it('a ready plan offers "Launch later", and shows a launch already set', async () => {
    h.getLaunchPlan.mockResolvedValue({ plan: READY, canLaunch: true, scheduled: { launchAt: '2030-03-04T15:30:00.000Z', scheduledBy: 'u1', state: 'pending' } });
    view();
    await screen.findByTestId('schedule-launch');
    expect(screen.getByTestId('schedule-launch-pending').textContent).toMatch(/Scheduled to launch on/);
  });

  it('a viewer sees the plan, with the button disabled and the reason said', async () => {
    h.getLaunchPlan.mockResolvedValue({ plan: READY, canLaunch: false, scheduled: null });
    view();
    await screen.findByText('You can see the plan; launching needs edit access to this client.');
    expect(button().disabled).toBe(true);
  });

  it('launching says it started and tells the page; a second launch says it continues', async () => {
    h.getLaunchPlan.mockResolvedValue({ plan: READY, canLaunch: true, scheduled: null });
    h.goLive.mockResolvedValueOnce({ runId: 'r1', campaignId: 'c1', reused: false }).mockResolvedValueOnce({ runId: 'r1', campaignId: 'c1', reused: true });
    const onStarted = vi.fn();
    view(onStarted);
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    await screen.findByText(/Launch has started/);
    expect(h.goLive).toHaveBeenCalledWith('c1');
    expect(onStarted).toHaveBeenCalledTimes(1);
    fireEvent.click(button());
    await screen.findByText('A launch is already running for this campaign, so it continues.');
  });

  it('a refusal says why', async () => {
    h.getLaunchPlan.mockResolvedValue({ plan: READY, canLaunch: true, scheduled: null });
    h.goLive.mockRejectedValueOnce(new AutopilotError(403, 'no')).mockRejectedValueOnce(new AutopilotError(422, 'not ready', 'launch_not_ready'));
    view();
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    await screen.findByText('You need edit access to this client to launch its campaign.');
    fireEvent.click(button());
    await screen.findByText(/no longer ready to launch/);
    // A not-ready refusal re-reads the plan.
    await waitFor(() => expect(h.getLaunchPlan).toHaveBeenCalledTimes(2));
  });

  it('a failed read is said, never drawn as a ready plan', async () => {
    h.getLaunchPlan.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ plan: READY, canLaunch: true, scheduled: null });
    view();
    await screen.findByText('The launch plan could not be loaded.');
    expect(screen.queryByRole('list', { name: 'What launch will do' })).toBeNull();
    expect(button().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('list', { name: 'What launch will do' });
  });
});
