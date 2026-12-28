/**
 * Campaign Studio CMP-01 (part) — the campaign dates panel on the Plan step.
 *
 *   1. Setting both dates sends them on the campaign PATCH; the panel then shows the
 *      saved range and how many days it is, and Save is disabled until a date changes.
 *   2. One date alone is sent alone, and the summary says the other is not set.
 *   3. An end before the start sends nothing and says why.
 *   4. Clear sends `null`; emptying both fields and saving also sends `null`.
 *   5. A refused save shows the server's reason and keeps what was typed.
 *   6. The panel says the dates do not start or stop anything.
 *
 * Sabotage: sending `{}` for clear reds 4; dropping the end-before-start check reds
 * 3; counting days without the last day reds 1.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { JSX } from 'react';
import { useState } from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { CampaignSchedule, MarketingCampaign } from '../campaignStudioClient.js';

const h = vi.hoisted(() => ({ updateCampaign: vi.fn() }));
vi.mock('../campaignStudioClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), updateCampaign: h.updateCampaign }));

import { CampaignScheduleSection, scheduleDays } from '../CampaignScheduleSection.js';
import { CampaignAdTargetSection } from '../CampaignAdTargetSection.js';

const BASE: MarketingCampaign = {
  id: 'cmp_a', tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Spring push', status: 'draft',
  channels: [], objective: 'Grow trials', personaIds: [], createdBy: 'u1',
  createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-02T08:00:00.000Z',
};

function Harness({ initial }: { initial: MarketingCampaign }): JSX.Element {
  const [campaign, setCampaign] = useState(initial);
  return <CampaignScheduleSection campaign={campaign} onSaved={setCampaign} />;
}
const show = (c: MarketingCampaign): void => { render(<Harness initial={c} />); };
const startField = (): HTMLInputElement => screen.getByLabelText('Start date (optional)') as HTMLInputElement;
const endField = (): HTMLInputElement => screen.getByLabelText('End date (optional)') as HTMLInputElement;
const saveButton = (): HTMLButtonElement => screen.getByRole('button', { name: 'Save dates' }) as HTMLButtonElement;

beforeEach(() => {
  h.updateCampaign.mockReset().mockImplementation(async (_id: string, patch: { schedule: CampaignSchedule | null }) => (
    patch.schedule ? { ...BASE, schedule: patch.schedule } : { ...BASE }
  ));
});
afterEach(cleanup);

describe('CMP-01 — campaign dates', () => {
  it('sets both dates, shows the range and its length, and disables Save until a date changes', async () => {
    show(BASE);
    expect(screen.getByText('No dates yet.')).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
    fireEvent.change(startField(), { target: { value: '2027-03-01' } });
    fireEvent.change(endField(), { target: { value: '2027-03-31' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { schedule: { startDate: '2027-03-01', endDate: '2027-03-31' } }));
    expect((await screen.findByTestId('campaign-schedule-current')).textContent).toBe('Runs Mar 1, 2027 to Mar 31, 2027. (31 days)');
    expect(saveButton().disabled).toBe(true);
    fireEvent.change(endField(), { target: { value: '2027-04-02' } });
    expect(saveButton().disabled).toBe(false);
  });

  it('one date alone is sent alone and the summary says the other is not set', async () => {
    show(BASE);
    fireEvent.change(startField(), { target: { value: '2027-03-01' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { schedule: { startDate: '2027-03-01' } }));
    expect((await screen.findByTestId('campaign-schedule-current')).textContent).toBe('Starts Mar 1, 2027. No end date.');
    cleanup();
    show({ ...BASE, schedule: { endDate: '2027-03-31' } });
    expect(screen.getByTestId('campaign-schedule-current').textContent).toBe('Ends Mar 31, 2027. No start date.');
  });

  it('an end before the start sends nothing and says why', () => {
    show(BASE);
    fireEvent.change(startField(), { target: { value: '2027-03-10' } });
    fireEvent.change(endField(), { target: { value: '2027-03-09' } });
    fireEvent.click(saveButton());
    expect(h.updateCampaign).not.toHaveBeenCalled();
    expect(screen.getByText('The end date is before the start date.')).toBeTruthy();
  });

  it('Clear sends null; emptying both fields and saving also sends null', async () => {
    show({ ...BASE, schedule: { startDate: '2027-03-01', endDate: '2027-03-01' } });
    expect(screen.getByTestId('campaign-schedule-current').textContent).toBe('Runs Mar 1, 2027 to Mar 1, 2027. (1 day)');
    fireEvent.click(screen.getByRole('button', { name: 'Clear dates' }));
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { schedule: null }));
    expect(await screen.findByText('No dates yet.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Clear dates' })).toBeNull();
    expect([startField().value, endField().value]).toEqual(['', '']);

    cleanup();
    h.updateCampaign.mockClear();
    show({ ...BASE, schedule: { startDate: '2027-03-01' } });
    fireEvent.change(startField(), { target: { value: '' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { schedule: null }));
  });

  it('a refused save shows the reason and keeps what was typed', async () => {
    h.updateCampaign.mockRejectedValueOnce(new Error('schedule.endDate must be on or after schedule.startDate.'));
    show(BASE);
    fireEvent.change(endField(), { target: { value: '2027-03-31' } });
    fireEvent.click(saveButton());
    expect(await screen.findByText('schedule.endDate must be on or after schedule.startDate.')).toBeTruthy();
    expect(endField().value).toBe('2027-03-31');
    expect(screen.getByText('No dates yet.')).toBeTruthy();
  });

  it('says the dates do not start or stop anything; day counts are whole and inclusive', () => {
    show(BASE);
    expect(screen.getByText(/nothing starts or stops on them/i)).toBeTruthy();
    expect(scheduleDays({ startDate: '2027-03-01', endDate: '2027-03-01' })).toBe(1);
    expect(scheduleDays({ startDate: '2027-03-27', endDate: '2027-03-29' })).toBe(3); // across a clock change
    expect(scheduleDays({ startDate: '2027-12-31', endDate: '2028-01-01' })).toBe(2);
    expect(scheduleDays({ startDate: '2027-03-01' })).toBeNull();
    expect(scheduleDays({ startDate: '2027-03-02', endDate: '2027-03-01' })).toBeNull();
    expect(scheduleDays(undefined)).toBeNull();
  });
});

describe('ADR 0167 (addition 2026-12-26) — where approved ads go, on the same Plan step', () => {
  const type = (label: RegExp, value: string): void => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
  const save = (): HTMLButtonElement => screen.getByRole('button', { name: 'Save ad account' }) as HTMLButtonElement;

  it('says approved ads become a document until an account is chosen; never answers Google\'s declaration', async () => {
    const onSaved = vi.fn();
    h.updateCampaign.mockImplementation(async (_id: string, patch: Partial<MarketingCampaign>) => ({ ...BASE, ...patch }));
    render(<CampaignAdTargetSection campaign={BASE} onSaved={onSaved} />);
    expect(screen.getByText('No ad account chosen. Approved ads become a draft document.')).toBeTruthy();
    type(/^Ad platform/, 'google');
    type(/^Ad account ID/, '123-456-7890');
    type(/^Landing page/, 'https://acme.test/x');
    type(/^Starting daily budget/, '25.50');
    type(/^Currency/, 'usd');
    expect(save().disabled).toBe(true); // the declaration is still unanswered
    type(/^EU political advertising/, 'does_not_contain');
    fireEvent.click(save());
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { adTarget: { platform: 'google', adAccountId: '123-456-7890', landingUrl: 'https://acme.test/x', dailyBudgetMinor: 2550, currency: 'USD', euPoliticalAdvertising: 'does_not_contain' } }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('shows the saved account and Clear sends null', async () => {
    render(<CampaignAdTargetSection campaign={{ ...BASE, adTarget: { platform: 'meta', adAccountId: 'act_1', landingUrl: 'https://acme.test/', dailyBudgetMinor: 2500, currency: 'USD', pageId: '9' } }} onSaved={vi.fn()} />);
    expect(screen.getByTestId('campaign-ad-target-current').textContent).toBe('Meta account act_1, $25.00 a day, created paused.');
    h.updateCampaign.mockResolvedValueOnce(BASE);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { adTarget: null }));
  });
});
