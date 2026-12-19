/**
 * unique-kill: frontend/react/src/features/creative-briefs/BriefSharePanel.tsx — a brief share link minted with no expiry by default, on an unapproved brief, or a failed mint shown as made
 *
 * Campaign Studio CRV-04 — share a brief from the brief, expiring by default.
 *
 * Sabotages (each run, each red): the default changed to "never" reds 1; the expiry
 * not sent reds 1; "never" sending a number reds 2; a share button on an unapproved
 * brief reds 3; a failed mint shown as made reds 4; the wrong resource type reds 1.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const { createLink, copyToClipboard } = vi.hoisted(() => ({ createLink: vi.fn(), copyToClipboard: vi.fn() }));
vi.mock('../../sharing/sharingClient.js', async (orig) => ({
  ...(await orig<typeof import('../../sharing/sharingClient.js')>()),
  createLink,
}));
vi.mock('../../../ui/copyToClipboard.js', () => ({ copyToClipboard }));

import { BriefSharePanel, DEFAULT_SHARE_EXPIRY_DAYS, SHARE_EXPIRY_DAYS } from '../BriefSharePanel.js';
import { formatDate } from '../../../i18n/format.js';

const show = (over: Partial<{ approved: boolean; dirty: boolean }> = {}) => render(
  <MemoryRouter><BriefSharePanel orgId="org:1" briefId="b1" title="Spring launch" approved={over.approved ?? true} dirty={over.dirty ?? false} /></MemoryRouter>,
);

beforeEach(() => { createLink.mockReset(); copyToClipboard.mockReset(); });
afterEach(cleanup);

describe('CRV-04 — BriefSharePanel', () => {
  it('1. a link expires in 30 days unless the person chooses otherwise, and its address is shown once', async () => {
    createLink.mockResolvedValue({ token: 'tok-1', expiresAt: '2027-01-17T00:00:00.000Z' });
    show();
    expect(DEFAULT_SHARE_EXPIRY_DAYS).toBe(30);
    expect(SHARE_EXPIRY_DAYS[SHARE_EXPIRY_DAYS.length - 1]).toBe(0); // "never" is last, never first
    expect((screen.getByRole('combobox', { name: 'Link expires' }) as HTMLSelectElement).value).toBe('30');
    expect(createLink).not.toHaveBeenCalled(); // nothing is made, or read, until asked
    fireEvent.click(screen.getByRole('button', { name: 'Create share link' }));
    await waitFor(() => expect(createLink).toHaveBeenCalledTimes(1));
    expect(createLink).toHaveBeenCalledWith('org:1', { resourceType: 'creative_brief', resourceId: 'b1', label: 'Spring launch', expiresInDays: 30 });
    const made = await screen.findByTestId('brief-share-made');
    expect(within(made).getByText(`${window.location.origin}/shared/tok-1`)).toBeTruthy();
    expect(within(made).getByText(`Link created. It stops working on ${formatDate('2027-01-17T00:00:00.000Z')}.`)).toBeTruthy();
    fireEvent.click(within(made).getByRole('button', { name: 'Copy link' }));
    expect(copyToClipboard).toHaveBeenCalledWith(`${window.location.origin}/shared/tok-1`, 'Link copied.');
  });

  it('2. "Never" has to be picked, is warned about, and sends no expiry', async () => {
    createLink.mockResolvedValue({ token: 'tok-2' });
    show();
    expect(screen.queryByText(/never expires stays open/)).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Link expires' }), { target: { value: '0' } });
    expect(screen.getByText(/never expires stays open/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create share link' }));
    await waitFor(() => expect(createLink).toHaveBeenCalledTimes(1));
    expect(createLink.mock.calls[0]![1]).toEqual({ resourceType: 'creative_brief', resourceId: 'b1', label: 'Spring launch' });
    expect(await screen.findByText('Link created. It has no expiry date.')).toBeTruthy();
  });

  it('3. a brief that is not approved gets the reason and no button; unsaved edits are warned about', () => {
    show({ approved: false });
    expect(screen.getByText(/Approve the brief to share it/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create share link' })).toBeNull();
    cleanup();
    show({ dirty: true });
    expect(screen.getByText(/You have unsaved changes/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create share link' })).toBeTruthy();
  });

  it('4. a refused mint says so and shows no address', async () => {
    createLink.mockImplementation(async () => { throw new Error('403'); });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Create share link' }));
    expect(await screen.findByTestId('brief-share-failed')).toBeTruthy();
    expect(screen.queryByTestId('brief-share-made')).toBeNull();
    expect((screen.getByRole('button', { name: 'Create share link' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
