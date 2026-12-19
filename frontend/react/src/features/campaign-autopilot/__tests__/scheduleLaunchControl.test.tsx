/**
 * ADR 1246 D5 — "Launch later" under Go Live.
 *
 *   - with nothing set, a time can be picked and saved as an ISO instant, and the
 *     section tells the page to re-read;
 *   - a pending launch says when, and can be moved or cancelled;
 *   - a launch that came due and did not start says why (not ready, access lost);
 *   - a refusal says why (a past time, no edit access, live already);
 *   - a viewer sees the state but no picker.
 *
 * Sabotage: dropping the `skipped` branch reds "a launch that did not start…";
 * rendering the picker regardless of `canLaunch` reds "a viewer…".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';

type Client = typeof import('../autopilotClient.js');
const h = vi.hoisted(() => ({ scheduleLaunch: vi.fn<Client['scheduleLaunch']>(), cancelScheduledLaunch: vi.fn<Client['cancelScheduledLaunch']>() }));
vi.mock('../autopilotClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), scheduleLaunch: h.scheduleLaunch, cancelScheduledLaunch: h.cancelScheduledLaunch }));

import { ScheduleLaunchControl } from '../ScheduleLaunchControl.js';
import { AutopilotError, type ScheduledLaunch } from '../autopilotClient.js';

const AT = '2030-03-04T15:30:00.000Z';
beforeEach(() => { h.scheduleLaunch.mockReset(); h.cancelScheduledLaunch.mockReset(); });
afterEach(cleanup);

const view = (scheduled: ScheduledLaunch | null, canLaunch = true, onChanged = vi.fn()) => {
  render(<ScheduleLaunchControl campaignId="c1" scheduled={scheduled} canLaunch={canLaunch} onChanged={onChanged} />);
  return onChanged;
};
const picker = (): HTMLInputElement => screen.getByLabelText('Launch at') as HTMLInputElement;

describe('ScheduleLaunchControl', () => {
  it('with nothing set, a picked time is saved as an ISO instant and the page re-reads', async () => {
    h.scheduleLaunch.mockResolvedValue({ launchAt: AT, scheduledBy: 'u1', state: 'pending' });
    const onChanged = view(null);
    const save = screen.getByRole('button', { name: 'Schedule launch' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(picker(), { target: { value: '2030-03-04T10:30' } });
    fireEvent.click(save);
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(h.scheduleLaunch).toHaveBeenCalledWith('c1', new Date('2030-03-04T10:30').toISOString());
  });

  it('a pending launch says when, and can be moved or cancelled', async () => {
    h.cancelScheduledLaunch.mockResolvedValue(true);
    const onChanged = view({ launchAt: AT, scheduledBy: 'u1', state: 'pending' });
    expect(screen.getByTestId('schedule-launch-pending').textContent).toMatch(/^Scheduled to launch on .*2030/);
    expect(picker().value).not.toBe('');
    expect(screen.getByRole('button', { name: 'Change time' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel scheduled launch' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(h.cancelScheduledLaunch).toHaveBeenCalledWith('c1');
  });

  it('a launch that did not start says why', () => {
    view({ launchAt: AT, scheduledBy: 'u1', state: 'skipped', skipReason: 'launch-not-ready' });
    expect(screen.getByText(/did not start: the campaign was not ready/)).toBeTruthy();
    cleanup();
    view({ launchAt: AT, scheduledBy: 'u1', state: 'skipped', skipReason: 'client-access-lost' });
    expect(screen.getByText(/did not start: the person who scheduled it can no longer edit this client/)).toBeTruthy();
    cleanup();
    view({ launchAt: AT, scheduledBy: 'u1', state: 'started', runId: 'r1' });
    expect(screen.getByText(/has started/)).toBeTruthy();
  });

  it('a refusal says why', async () => {
    h.scheduleLaunch
      .mockRejectedValueOnce(new AutopilotError(400, 'past', 'launch_at_past'))
      .mockRejectedValueOnce(new AutopilotError(403, 'no'))
      .mockRejectedValueOnce(new AutopilotError(409, 'live', 'campaign_live'));
    view(null);
    fireEvent.change(picker(), { target: { value: '2030-03-04T10:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Schedule launch' }));
    await screen.findByText('Pick a time at least a minute from now.');
    fireEvent.change(picker(), { target: { value: '2030-03-04T10:31' } });
    fireEvent.click(screen.getByRole('button', { name: 'Schedule launch' }));
    await screen.findByText('You need edit access to this client to schedule its launch.');
    fireEvent.change(picker(), { target: { value: '2030-03-04T10:32' } });
    fireEvent.click(screen.getByRole('button', { name: 'Schedule launch' }));
    await screen.findByText('This campaign is live already.');
  });

  it('a viewer sees the state but no picker', () => {
    view({ launchAt: AT, scheduledBy: 'u1', state: 'pending' }, false);
    expect(screen.getByTestId('schedule-launch-pending')).toBeTruthy();
    expect(screen.queryByLabelText('Launch at')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel scheduled launch' })).toBeNull();
  });
});
