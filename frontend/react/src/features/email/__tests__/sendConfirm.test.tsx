/**
 * UX_UPGRADE-email EM-G1 — confirming a campaign send.
 *
 * Only a RE-send asked for confirmation. The first send — the one that actually
 * mails real people, and cannot be recalled — went straight through on a single
 * click. This pins the gate, and pins that the dialog carries information
 * (what is going to whom) rather than being pure friction.
 *
 * Sabotage-witnessed (/grade-tests wave 9, `w9g4-sc-*`): sending on a declined
 * confirm, a body that drops the template/audience, the resend flag forced false,
 * re-asking a `sending` campaign, and skipping `sendCampaign` each turn their case red.
 * Every read the page makes is mocked (incl. `getProviderStatus`), so this file no
 * longer needs a `test-live-fetch-allowlist.txt` line.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type * as EC from '../emailClient.js';
import type { Campaign, EmailSettings, ProviderStatus } from '../emailClient.js';

const listCampaigns = vi.fn<typeof EC.listCampaigns>();
const listTemplates = vi.fn<typeof EC.listTemplates>();
const sendCampaign = vi.fn<typeof EC.sendCampaign>();
const confirmFn = vi.fn();

import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../emailClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // ADR 0955 D7 — the page's sending-health card (a healthy sender).
  getSendingHealth: async () => ({ state: null, window: { sent: 0, hardBounces: 0, complaints: 0 }, thresholds: { minSends: 500, complaintRate: 0.001, hardBounceRate: 0.02 }, canResume: false }),
  listCampaigns: (...a: Parameters<typeof EC.listCampaigns>) => listCampaigns(...a),
  listTemplates: (...a: Parameters<typeof EC.listTemplates>) => listTemplates(...a),
  sendCampaign: (...a: Parameters<typeof EC.sendCampaign>) => sendCampaign(...a),
  listSends: async () => [],
  listSegments: async () => [],
  // ADR 1256 P4 — the confirm reads the campaign's audience; a failed read keeps the countless copy.
  getCampaignAudience: async () => { throw new Error('not in this test'); },
  listTopics: async () => ({ topics: [], max: 20 }),
  getEmailSettings: async (): Promise<EmailSettings> => ({ senderAddress: 'news@acme.test', configured: true }),
  getProviderStatus: async (): Promise<ProviderStatus> => ({ providers: [], defaultProvider: null, senderAddress: 'news@acme.test' }),
  listOrgs: async () => [{ orgId: 'org:1', name: 'Acme' }],
}));
// ADR 1257 (LIF-02) — the schedule routes; the real ScheduleError is kept.
const sched = {
  getScheduleReadiness: vi.fn(), scheduleCampaign: vi.fn(), cancelSchedule: vi.fn(), stopSchedule: vi.fn(), resumeSchedule: vi.fn(),
};
vi.mock('../scheduleClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getScheduleReadiness: (...a: unknown[]) => sched.getScheduleReadiness(...a),
  scheduleCampaign: (...a: unknown[]) => sched.scheduleCampaign(...a),
  cancelSchedule: (...a: unknown[]) => sched.cancelSchedule(...a),
  stopSchedule: (...a: unknown[]) => sched.stopSchedule(...a),
  resumeSchedule: (...a: unknown[]) => sched.resumeSchedule(...a),
}));
vi.mock('../../../ui/confirm.js', () => ({ confirm: (...a: unknown[]) => confirmFn(...a) }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => makeFeatureAccess({ enabled: true, loading: false }),
}));

const { EmailPage } = await import('../EmailPage.js');
const { ScheduleError } = await import('../scheduleClient.js');

const campaign = (status: Campaign['status']): Campaign => ({
  campaignId: 'c1', orgId: 'org:1', templateId: 'tpl1',
  audience: { stage: 'lead' }, status, createdAt: '', updatedAt: '',
});

// The page reads the URL (org deep-link), so it needs a router.
const renderPage = () => render(<MemoryRouter><EmailPage /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  listTemplates.mockResolvedValue([{ templateId: 'tpl1', orgId: 'org:1', name: 'Welcome', subject: 's', body: 'b', createdAt: '', updatedAt: '' }]);
  sendCampaign.mockResolvedValue({ ...campaign('sent'), stats: { sent: 3, failed: 0, skipped: 0 } });
});
afterEach(cleanup);

const clickSend = async () => {
  // R2 EM-SP-11 — the accessible name now EQUALS the visible verb (WCAG 2.5.3);
  // the old 'Send campaign' aria-label diverged from the visible 'Send'.
  const btn = await screen.findByRole('button', { name: /^send$|^re-send$|^continue sending$/i });
  fireEvent.click(btn);
};

describe('email — the first send is gated too (EM-G1)', () => {
  it('ASKS before a first send, and does not send when declined', async () => {
    listCampaigns.mockResolvedValue([campaign('draft')]);
    confirmFn.mockResolvedValue(false);
    renderPage();
    await clickSend();

    await waitFor(() => expect(confirmFn).toHaveBeenCalled());
    // The gate held: nothing was mailed.
    expect(sendCampaign).not.toHaveBeenCalled();
  });

  it('names WHAT is going to WHOM, so the dialog is information not friction', async () => {
    listCampaigns.mockResolvedValue([campaign('draft')]);
    confirmFn.mockResolvedValue(false);
    renderPage();
    await clickSend();

    await waitFor(() => expect(confirmFn).toHaveBeenCalled());
    const arg = confirmFn.mock.calls[0]![0] as { title: string; body: string };
    expect(arg.body).toContain('Welcome');            // the template
    expect(arg.body).toMatch(/lead/i);                // the audience
    expect(arg.body).toMatch(/can’t be recalled/i);   // why it matters
  });

  it('proceeds when confirmed', async () => {
    listCampaigns.mockResolvedValue([campaign('draft')]);
    confirmFn.mockResolvedValue(true);
    renderPage();
    await clickSend();
    await waitFor(() => expect(sendCampaign).toHaveBeenCalledWith('org:1', 'c1', false));
  });
});

describe('email — resend keeps its stronger warning (EM-G1)', () => {
  it('still asks, with the re-send wording and the resend flag', async () => {
    listCampaigns.mockResolvedValue([campaign('sent')]);
    confirmFn.mockResolvedValue(true);
    renderPage();
    const btn = await screen.findByRole('button', { name: /^re-send$/i });
    fireEvent.click(btn);

    await waitFor(() => expect(confirmFn).toHaveBeenCalled());
    // EM-UX-21 — the TITLE (the dialog's accessible name) is a short question;
    // the "already sent" consequence moved to the body.
    const arg = confirmFn.mock.calls[0]![0] as { title: string; body: string };
    expect(arg.title).toMatch(/re-send this campaign\?/i);
    expect(arg.body).toMatch(/already sent/i);
    await waitFor(() => expect(sendCampaign).toHaveBeenCalledWith('org:1', 'c1', true));
  });
});

describe('email — resuming an in-flight send is not re-asked (EM-G1)', () => {
  it('continues a partially-sent campaign without a second dialog', async () => {
    // The send was already authorized; asking again would train people to click
    // past the dialog that matters.
    listCampaigns.mockResolvedValue([campaign('sending')]);
    renderPage();
    const btn = await screen.findByRole('button', { name: /send campaign|continue/i });
    fireEvent.click(btn);

    await waitFor(() => expect(sendCampaign).toHaveBeenCalled());
    expect(confirmFn).not.toHaveBeenCalled();
  });
});

describe('email — people the provider timed out on (ADR 1266)', () => {
  it('the campaign row says how many are not confirmed, and says nothing when there are none', async () => {
    listCampaigns.mockResolvedValue([
      { ...campaign('sent'), stats: { sent: 5, failed: 0, skipped: 1, unconfirmed: 2 } },
      { ...campaign('sent'), campaignId: 'c2', stats: { sent: 3, failed: 0, skipped: 0 } },
    ]);
    renderPage();
    expect(await screen.findByText('2 not confirmed')).toBeTruthy();
    expect(screen.getAllByText(/^\d+ not confirmed$/), 'one count, on the row that has some').toHaveLength(1);
    // ADR 1266 P4 — the review button is on that row only.
    expect(screen.getAllByRole('button', { name: 'Review not confirmed' })).toHaveLength(1);
  });
});

describe('email — scheduled sends on the campaign row (ADR 1257, LIF-02)', () => {
  const ready = { toggle: true, approved: true, testSend: true, sender: true, postalAddress: true };
  const row = (extra: Partial<Campaign>): Campaign => ({ ...campaign('approved'), ...extra });

  it('a scheduled campaign shows when, cannot be sent by hand, and Cancel cancels it', async () => {
    listCampaigns.mockResolvedValue([row({ schedule: { state: 'scheduled', at: '2027-01-05T14:00:00.000Z', scheduledAt: '' } })]);
    sched.cancelSchedule.mockResolvedValue({ state: 'cancelled', at: '', scheduledAt: '' });
    renderPage();
    expect(await screen.findByText(/^Scheduled for /)).toBeTruthy();
    expect((screen.getByRole('button', { name: /^send$/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /stop the rest/i })).toBeNull();
    const loads = listCampaigns.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Cancel schedule' }));
    await waitFor(() => expect(sched.cancelSchedule).toHaveBeenCalledWith('org:1', 'c1'));
    await waitFor(() => expect(listCampaigns.mock.calls.length).toBeGreaterThan(loads));
  });

  it('while sending, it offers Stop the rest, not Cancel', async () => {
    listCampaigns.mockResolvedValue([row({ status: 'sending', schedule: { state: 'sending', at: '2027-01-05T14:00:00.000Z', scheduledAt: '', startedAt: '2027-01-05T14:00:30.000Z' } })]);
    sched.stopSchedule.mockResolvedValue({ state: 'held', at: '', scheduledAt: '' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Stop the rest' }));
    await waitFor(() => expect(sched.stopSchedule).toHaveBeenCalledWith('org:1', 'c1'));
    expect(screen.queryByRole('button', { name: 'Cancel schedule' })).toBeNull();
  });

  it('a stopped send says why; after its first batch it can be resumed but not cancelled', async () => {
    listCampaigns.mockResolvedValue([row({ status: 'sending', schedule: { state: 'held', at: '', scheduledAt: '', startedAt: '2027-01-05T14:00:30.000Z', heldReason: 'provider_failure' } })]);
    sched.resumeSchedule.mockResolvedValue({ state: 'sending', at: '', scheduledAt: '' });
    renderPage();
    expect(await screen.findByText('Stopped: the email provider failed to send')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel schedule' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(sched.resumeSchedule).toHaveBeenCalledWith('org:1', 'c1'));
  });

  it('a cancelled schedule says why, and the campaign can be scheduled again', async () => {
    listCampaigns.mockResolvedValue([row({ canSchedule: true, schedule: { state: 'cancelled', at: '', scheduledAt: '', heldReason: 'campaign_changed' } })]);
    renderPage();
    expect(await screen.findByText('Schedule cancelled: the campaign changed after approval')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Schedule…' })).toBeTruthy();
  });

  it('only an approved campaign with scheduling on offers Schedule…, and opening it reads nothing else', async () => {
    listCampaigns.mockResolvedValue([row({})]);
    renderPage();
    await screen.findByRole('button', { name: /^send$/i });
    expect(screen.queryByRole('button', { name: 'Schedule…' })).toBeNull();
    expect(screen.queryByTestId(`campaign-schedule-${row({}).campaignId}`), 'no empty schedule area either').toBeNull();
    expect(sched.getScheduleReadiness).not.toHaveBeenCalled();
  });

  it('lists what is missing instead of offering a time', async () => {
    listCampaigns.mockResolvedValue([row({ canSchedule: true })]);
    sched.getScheduleReadiness.mockResolvedValue({ schedule: null, readiness: { ...ready, testSend: false, postalAddress: false } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule…' }));
    expect(await screen.findByText('You must send yourself a test of this version first.')).toBeTruthy();
    expect(screen.getByText('The workspace needs a postal address for the email footer.')).toBeTruthy();
    expect(screen.queryByText('This client needs a sending address.')).toBeNull();
    expect(screen.queryByLabelText(/send at/i)).toBeNull();
  });

  it('schedules the chosen local time as UTC, and words a refusal', async () => {
    listCampaigns.mockResolvedValue([row({ canSchedule: true })]);
    sched.getScheduleReadiness.mockResolvedValue({ schedule: null, readiness: ready });
    sched.scheduleCampaign.mockRejectedValueOnce(new ScheduleError('schedule_too_soon', 400));
    sched.scheduleCampaign.mockResolvedValueOnce({ state: 'scheduled', at: '', scheduledAt: '' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule…' }));
    const input = await screen.findByLabelText(/send at/i);
    // The field refuses a past time, so a near date here breaks this test once that day has come.
    fireEvent.change(input, { target: { value: '2099-01-05T09:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Schedule' }));
    expect(await screen.findByText('That did not work: the time must be at least 10 minutes from now')).toBeTruthy();
    expect(sched.scheduleCampaign).toHaveBeenCalledWith('org:1', 'c1', new Date('2099-01-05T09:30').toISOString());
    fireEvent.click(screen.getByRole('button', { name: 'Schedule' }));
    await waitFor(() => expect(sched.scheduleCampaign).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByLabelText(/send at/i)).toBeNull());
  });

  it('ADR 1257 P2 — schedules a local time for each recipient, and says which zone covers the unknowns', async () => {
    listCampaigns.mockResolvedValue([row({ canSchedule: true })]);
    sched.getScheduleReadiness.mockResolvedValue({ schedule: null, readiness: ready, clientZone: 'Asia/Kolkata' });
    sched.scheduleCampaign.mockRejectedValueOnce(new ScheduleError('timezone_unknown', 409));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule…' }));
    fireEvent.change(await screen.findByLabelText('When it arrives'), { target: { value: 'recipient-local' } });
    expect(screen.queryByLabelText(/send at/i)).toBeNull();
    expect(screen.getByText(/get it at this time in Asia\/Kolkata/)).toBeTruthy();
    const save = screen.getByRole('button', { name: 'Schedule' }) as HTMLButtonElement;
    expect(save.disabled, 'a date and a time are both needed').toBe(true);
    fireEvent.change(screen.getByLabelText(/^Date/), { target: { value: '2099-01-05' } });
    fireEvent.change(screen.getByLabelText(/^Time/), { target: { value: '09:00' } });
    fireEvent.click(save);
    await waitFor(() => expect(sched.scheduleCampaign).toHaveBeenCalledWith('org:1', 'c1', { kind: 'recipient-local', localDate: '2099-01-05', localTime: '09:00' }));
    expect(await screen.findByText(/That did not work: no recipient’s time zone is known/)).toBeTruthy();
  });

  it('ADR 1257 P2 — a recipient-local schedule names its local time and the fallback zone', async () => {
    listCampaigns.mockResolvedValue([row({ schedule: { state: 'scheduled', kind: 'recipient-local', localDate: '2027-01-05', localTime: '09:00', clientZone: 'Asia/Kolkata', at: '2027-01-05T00:00:00.000Z', scheduledAt: '' } })]);
    renderPage();
    expect(await screen.findByText(/^Scheduled for 09:00 on 2027-01-05 in each recipient’s time zone/)).toBeTruthy();
    expect(screen.getByText(/get it at this time in Asia\/Kolkata/)).toBeTruthy();
  });
});
