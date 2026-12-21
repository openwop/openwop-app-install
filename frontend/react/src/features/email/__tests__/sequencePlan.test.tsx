/**
 * unique-kill: frontend/react/src/features/email/SequencePlan.tsx — a drafted delay worded as a schedule, or the subject in use offered as an alternative
 *
 * Campaign Studio LIF-14 — the plan a drafted sequence left on a campaign row.
 *
 *   1. a campaign with no plan shows nothing;
 *   2. the place and the planned timing read correctly for the first email, a later
 *      one, a same-day one, and one whose draft gave no timing;
 *   3. the note says nothing is scheduled;
 *   4. the drafted subject lines other than the one in use are offered; the one in
 *      use is not, whatever its case;
 *   5. Use this subject saves the template with its version and reloads;
 *   6. a version conflict and any other failure each show their own message;
 *   7. a campaign that is not a draft lists the lines with no button;
 *   8. with no template read, no line is offered;
 *   9. the email page shows the plan on the campaign's row, with that row's template.
 *
 * Sabotage (SequencePlan.tsx), one at a time: `position - 1` → `position` reds 2; the
 * zero-delay branches dropped reds 2; the in-use filter removed reds 4; the version
 * left out of the save reds 5; no reload reds 5; no conflict branch reds 6; the button
 * shown outside draft reds 7; lines offered with no template reds 8.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type * as EC from '../emailClient.js';
import type * as UC from '../unconfirmedClient.js';
import type { Campaign, CampaignSequenceStep, EmailSettings, EmailTemplate, ProviderStatus } from '../emailClient.js';

const AT = '2026-12-18T00:00:00.000Z';
const updateTemplate = vi.fn<typeof EC.updateTemplate>();
const listCampaigns = vi.fn<typeof EC.listCampaigns>();
const listTemplates = vi.fn<typeof EC.listTemplates>();

import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../emailClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSendingHealth: async (): Promise<EC.SendingHealth> => ({ state: null, window: { sent: 0, hardBounces: 0, complaints: 0 }, thresholds: { minSends: 500, complaintRate: 0.001, hardBounceRate: 0.02 }, canResume: false }),
  listCampaigns: (...a: Parameters<typeof EC.listCampaigns>) => listCampaigns(...a),
  listTemplates: (...a: Parameters<typeof EC.listTemplates>) => listTemplates(...a),
  updateTemplate: (...a: Parameters<typeof EC.updateTemplate>) => updateTemplate(...a),
  listSends: async () => [],
  listSegments: async () => [],
  listTopics: async () => ({ topics: [], max: 20 }),
  getEmailSettings: async (): Promise<EmailSettings> => ({ senderAddress: 'news@acme.test', configured: true }),
  getProviderStatus: async (): Promise<ProviderStatus> => ({ providers: [], defaultProvider: null, senderAddress: 'news@acme.test' }),
  listOrgs: async (): Promise<EC.Org[]> => [{ orgId: 'org:1', name: 'Acme' }],
}));
// ADR 1266 P4 — the Not confirmed panel's three calls.
const listUnconfirmed = vi.fn<typeof UC.listUnconfirmed>();
const sendUnconfirmedAgain = vi.fn<typeof UC.sendUnconfirmedAgain>();
const dropUnconfirmed = vi.fn<typeof UC.dropUnconfirmed>();
vi.mock('../unconfirmedClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listUnconfirmed: (...a: Parameters<typeof UC.listUnconfirmed>) => listUnconfirmed(...a),
  sendUnconfirmedAgain: (...a: Parameters<typeof UC.sendUnconfirmedAgain>) => sendUnconfirmedAgain(...a),
  dropUnconfirmed: (...a: Parameters<typeof UC.dropUnconfirmed>) => dropUnconfirmed(...a),
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => makeFeatureAccess({ enabled: true, loading: false }),
}));

const { SequencePlan } = await import('../SequencePlan.js');
const { UnconfirmedPeople } = await import('../UnconfirmedPeople.js');
const { UnconfirmedError } = await import('../unconfirmedClient.js');
const { EmailPage } = await import('../EmailPage.js');
const { TemplateVersionConflictError } = await import('../emailClient.js');

const tpl = (over: Partial<EmailTemplate> = {}): EmailTemplate => ({ templateId: 'tpl1', orgId: 'org:1', name: 'Drip · Email 1', subject: 'Welcome', body: 'b', version: 4, createdAt: AT, updatedAt: AT, ...over });
const campaign = (sequence: CampaignSequenceStep | undefined, over: Partial<Campaign> = {}): Campaign => ({
  campaignId: 'c1', orgId: 'org:1', templateId: 'tpl1', audience: { stage: 'lead' }, status: 'draft', createdAt: AT, updatedAt: AT, ...(sequence ? { sequence } : {}), ...over,
});
const onChanged = vi.fn();
const mount = (c: Campaign, template: EmailTemplate | undefined = tpl()): void => { render(<SequencePlan orgId="org:1" campaign={c} template={template} onChanged={onChanged} />); };
const plan = (): HTMLElement => screen.getByTestId('sequence-plan-c1');
const LINES = ['Welcome', 'Hi there', 'Glad you came'];

beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

describe('LIF-14 — the drafted plan on a campaign row', () => {
  it('1. a campaign with no plan shows nothing', () => {
    mount(campaign(undefined));
    expect(screen.queryByTestId('sequence-plan-c1')).toBeNull();
  });

  it.each<[CampaignSequenceStep, string]>([
    [{ position: 1, of: 3, delayDays: 0 }, 'Email 1 of 3 Planned to go out when the sequence starts.'],
    [{ position: 1, of: 3, delayDays: 1 }, 'Email 1 of 3 Planned for 1 day after the sequence starts.'],
    [{ position: 1, of: 3, delayDays: 2 }, 'Email 1 of 3 Planned for 2 days after the sequence starts.'],
    [{ position: 2, of: 3, delayDays: 3 }, 'Email 2 of 3 Planned for 3 days after email 1.'],
    [{ position: 3, of: 3, delayDays: 1 }, 'Email 3 of 3 Planned for 1 day after email 2.'],
    [{ position: 3, of: 3, delayDays: 0 }, 'Email 3 of 3 Planned for the same day as email 2.'],
    [{ position: 2, of: 2 }, 'Email 2 of 2 The draft gave no timing for this email.'],
  ])('2. %j reads "%s"', (step, line) => {
    mount(campaign(step));
    expect(plan().firstElementChild?.textContent).toBe(line);
  });

  it('3. the note says nothing is scheduled; preview text and call to action are shown when drafted', () => {
    mount(campaign({ position: 1, of: 2, delayDays: 0, previewText: 'A quick hello', ctaText: 'Learn more' }));
    expect(within(plan()).getByText('This is the plan from the draft. Nothing is scheduled: each email is sent when someone sends it.')).toBeTruthy();
    expect(within(plan()).getByText('Preview text drafted: A quick hello')).toBeTruthy();
    expect(within(plan()).getByText('Call to action drafted: Learn more')).toBeTruthy();
    cleanup();
    mount(campaign({ position: 1, of: 2 }));
    expect(within(plan()).queryByText(/Preview text drafted/)).toBeNull();
    expect(within(plan()).queryByText(/Call to action drafted/)).toBeNull();
    expect(within(plan()).queryByRole('group')).toBeNull();
  });

  it('4. the lines other than the subject in use are offered, in the draft’s order', () => {
    mount(campaign({ position: 1, of: 1, subjectLines: LINES }), tpl({ subject: '  WELCOME ' }));
    const group = within(plan()).getByRole('group', { name: 'Other subject lines drafted' });
    expect(within(group).getAllByRole('listitem').map((li) => li.firstElementChild?.textContent)).toEqual(['Hi there', 'Glad you came']);
    cleanup();
    // After a change of subject the first line is offered again, and the new one is not.
    mount(campaign({ position: 1, of: 1, subjectLines: LINES }), tpl({ subject: 'Hi there' }));
    expect(within(plan()).getAllByRole('listitem').map((li) => li.firstElementChild?.textContent)).toEqual(['Welcome', 'Glad you came']);
    cleanup();
    // Only the line in use: nothing to choose.
    mount(campaign({ position: 1, of: 1, subjectLines: ['Welcome'] }));
    expect(within(plan()).queryByRole('group')).toBeNull();
  });

  it('5. Use this subject saves the template with its version, then reloads', async () => {
    updateTemplate.mockResolvedValue(tpl({ subject: 'Hi there', version: 5 }));
    mount(campaign({ position: 1, of: 1, subjectLines: LINES }));
    fireEvent.click(screen.getByRole('button', { name: 'Use “Hi there” as the subject' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(updateTemplate.mock.calls).toEqual([['org:1', 'tpl1', { subject: 'Hi there', expectedVersion: 4 }]]);
    cleanup();
    // A template from before versioning has none to send.
    updateTemplate.mockClear();
    const { version: _v, ...unversioned } = tpl();
    mount(campaign({ position: 1, of: 1, subjectLines: LINES }), unversioned);
    fireEvent.click(screen.getByRole('button', { name: 'Use “Glad you came” as the subject' }));
    await waitFor(() => expect(updateTemplate.mock.calls).toEqual([['org:1', 'tpl1', { subject: 'Glad you came' }]]));
  });

  it('6. a version conflict, and any other failure, each show their own message; nothing reloads', async () => {
    updateTemplate.mockRejectedValueOnce(new TemplateVersionConflictError(9));
    mount(campaign({ position: 1, of: 1, subjectLines: LINES }));
    const button = screen.getByRole('button', { name: 'Use “Hi there” as the subject' });
    fireEvent.click(button);
    expect((await screen.findByRole('alert')).textContent).toBe('This template changed since the page loaded. Reload and try again.');
    updateTemplate.mockRejectedValueOnce(new Error('This template is in a send.'));
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This template is in a send.'));
    expect(onChanged).not.toHaveBeenCalled();
    expect(button).toHaveProperty('disabled', false);
  });

  it.each<Campaign['status']>(['in_review', 'approved', 'sending', 'sent'])('7. a %s campaign lists the lines with no button', (status) => {
    mount(campaign({ position: 1, of: 1, subjectLines: LINES }, { status }));
    expect(within(plan()).getAllByRole('listitem')).toHaveLength(2);
    expect(within(plan()).queryByRole('button')).toBeNull();
    expect(within(plan()).getByText('The subject can be changed while the campaign is a draft.')).toBeTruthy();
  });

  it('8. with no template read, no line is offered', () => {
    render(<SequencePlan orgId="org:1" campaign={campaign({ position: 2, of: 3, delayDays: 3, subjectLines: LINES })} template={undefined} onChanged={onChanged} />);
    expect(plan().firstElementChild?.textContent).toBe('Email 2 of 3 Planned for 3 days after email 1.');
    expect(within(plan()).queryByRole('group')).toBeNull();
    expect(within(plan()).queryByRole('button')).toBeNull();
  });

  it('9. the email page shows the plan on the campaign’s own row, and a change of subject reloads the page’s lists', async () => {
    listTemplates.mockResolvedValue([tpl(), tpl({ templateId: 'tpl2', name: 'Drip · Email 2', subject: 'Following up' })]);
    listCampaigns.mockResolvedValue([
      campaign({ position: 1, of: 2, delayDays: 0, subjectLines: LINES }),
      campaign({ position: 2, of: 2, delayDays: 3, subjectLines: ['Following up', 'One more thing'] }, { campaignId: 'c2', templateId: 'tpl2' }),
      campaign(undefined, { campaignId: 'c3' }),
    ]);
    updateTemplate.mockResolvedValue(tpl({ templateId: 'tpl2', subject: 'One more thing', version: 5 }));
    render(<MemoryRouter><EmailPage /></MemoryRouter>);
    const second = await screen.findByTestId('sequence-plan-c2');
    expect(second.firstElementChild?.textContent).toBe('Email 2 of 2 Planned for 3 days after email 1.');
    expect(within(second).getAllByRole('listitem').map((li) => li.firstElementChild?.textContent)).toEqual(['One more thing']);
    expect(within(screen.getByTestId('sequence-plan-c1')).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByTestId('sequence-plan-c3')).toBeNull();
    const loads = listCampaigns.mock.calls.length;
    fireEvent.click(within(second).getByRole('button', { name: 'Use “One more thing” as the subject' }));
    await waitFor(() => expect(updateTemplate).toHaveBeenCalledWith('org:1', 'tpl2', { subject: 'One more thing', expectedVersion: 4 }));
    await waitFor(() => expect(listCampaigns.mock.calls.length).toBeGreaterThan(loads));
  });
});

describe('ADR 1266 P4 — Not confirmed on a campaign row', () => {
  beforeEach(() => { listUnconfirmed.mockReset(); sendUnconfirmedAgain.mockReset(); dropUnconfirmed.mockReset(); onChanged.mockReset(); });
  afterEach(cleanup);
  const withStats = (unconfirmed: number) => campaign(undefined, { status: 'sent', stats: { sent: 3, failed: 0, skipped: 0, unconfirmed } });
  const people: UC.UnconfirmedPerson[] = [
    { contactId: 'p1', state: 'held', since: AT, name: 'Ana', email: 'ana@x.test' },
    { contactId: 'p2', state: 'waiting', since: AT, email: 'bo@x.test' },
    { contactId: 'p3', state: 'ready_to_retry', since: AT, name: 'Cy' },
  ];

  it('shows nothing when everyone is confirmed, and reads the list only when opened', async () => {
    render(<UnconfirmedPeople orgId="org:1" campaign={withStats(0)} onChanged={onChanged} />);
    expect(screen.queryByRole('button', { name: /not confirmed/i })).toBeNull();
    cleanup();
    listUnconfirmed.mockResolvedValue(people);
    render(<UnconfirmedPeople orgId="org:1" campaign={withStats(2)} onChanged={onChanged} />);
    expect(listUnconfirmed, 'no request per row until opened').not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Review not confirmed' }));
    await screen.findByText('Ana');
    expect(listUnconfirmed).toHaveBeenCalledWith('org:1', 'c1');
    expect(screen.getByText('Held')).toBeTruthy();
    expect(screen.getByText('Checking with the provider')).toBeTruthy();
    expect(screen.getByText('Ready to send again')).toBeTruthy();
    // Only the held person has the two buttons.
    expect(screen.getAllByRole('button', { name: /^Send the email to/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Send the email to Ana again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Drop the email to Ana' })).toBeTruthy();
    expect(screen.getByText(/People ready to send again are sent on the next/)).toBeTruthy();
  });

  it('Send again and Drop call the server, say what happened, and reload', async () => {
    listUnconfirmed.mockResolvedValueOnce(people).mockResolvedValue(people.filter((p) => p.contactId !== 'p1'));
    sendUnconfirmedAgain.mockResolvedValue(null);
    render(<UnconfirmedPeople orgId="org:1" campaign={withStats(2)} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review not confirmed' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send the email to Ana again' }));
    await screen.findByText('Ana will be sent the email on the next “Continue sending”.');
    expect(sendUnconfirmedAgain).toHaveBeenCalledWith('org:1', 'c1', 'p1');
    expect(onChanged).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Drop the email to Ana' })).toBeNull());

    cleanup();
    listUnconfirmed.mockReset(); listUnconfirmed.mockResolvedValue(people);
    dropUnconfirmed.mockResolvedValue(null);
    render(<UnconfirmedPeople orgId="org:1" campaign={withStats(2)} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review not confirmed' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Drop the email to Ana' }));
    await screen.findByText('The email to Ana is recorded as not sent.');
    expect(dropUnconfirmed).toHaveBeenCalledWith('org:1', 'c1', 'p1');
  });

  it('a refusal is worded by its reason', async () => {
    listUnconfirmed.mockResolvedValue(people);
    sendUnconfirmedAgain.mockRejectedValueOnce(new UnconfirmedError('unconfirmed_not_held', 409));
    dropUnconfirmed.mockRejectedValueOnce(new UnconfirmedError('forbidden', 403));
    render(<UnconfirmedPeople orgId="org:1" campaign={withStats(2)} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review not confirmed' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send the email to Ana again' }));
    await screen.findByText('That did not work: it is no longer held. The list has been refreshed.');
    expect(listUnconfirmed, 'the list really was refreshed').toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Drop the email to Ana' }));
    await screen.findByText("That did not work: you need permission to edit this client's email.");
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('a failed read offers to try again', async () => {
    listUnconfirmed.mockRejectedValueOnce(new Error('down')).mockResolvedValue([]);
    render(<UnconfirmedPeople orgId="org:1" campaign={withStats(1)} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review not confirmed' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await screen.findByText('Everyone in this send is now confirmed or decided.');
  });
});
