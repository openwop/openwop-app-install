/**
 * unique-kill: frontend/react/src/features/campaign-orchestration/CampaignOwnerSection.tsx — a failed owner read shown as "No owner yet", or a reader offered the owner picker
 *
 * Campaign Studio CMP-01 (part) — the campaign owner panel on the Plan step.
 *
 *   1. With no owner it says so; an editor picks a member and saves, which sends the
 *      user id on the campaign PATCH; the panel then shows the owner by name and Save
 *      is disabled until the choice changes.
 *   2. "No owner" sends `null`.
 *   3. A reader sees the owner by name, no picker and no Save, and a line saying who
 *      can change it.
 *   4. An owner who has left the client is shown as such, stays selected, and is not
 *      cleared by opening the panel.
 *   5. A failed load is a failure with a retry, never "No owner yet".
 *   6. A refused save shows the server's reason and keeps the choice.
 *   7. The panel says the owner is a label that grants nothing.
 *
 * Sabotage (each run, each red): sending '' for no owner (2); showing the picker
 * to a reader (3); a failed load rendered as the empty state (5); the departed
 * owner dropped from the choices (4); sending the display name (1).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { JSX } from 'react';
import { useState } from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { CampaignOwnerInfo, MarketingCampaign } from '../campaignStudioClient.js';

const h = vi.hoisted(() => ({ updateCampaign: vi.fn(), getCampaignOwner: vi.fn() }));
vi.mock('../campaignStudioClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), updateCampaign: h.updateCampaign, getCampaignOwner: h.getCampaignOwner }));

import { CampaignOwnerSection } from '../CampaignOwnerSection.js';

const BASE: MarketingCampaign = {
  id: 'cmp_a', tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Spring push', status: 'draft',
  channels: [], objective: 'Grow trials', personaIds: [], createdBy: 'u1',
  createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-02T08:00:00.000Z',
};
const MEMBERS = [{ userId: 'u1', displayName: 'Ada Admin' }, { userId: 'u2', displayName: 'Edith Editor' }];
const info = (ownerId: string | undefined, canAssign = true): CampaignOwnerInfo => {
  const m = MEMBERS.find((x) => x.userId === ownerId);
  return {
    owner: ownerId ? { userId: ownerId, displayName: m?.displayName ?? '', member: m !== undefined } : null,
    canAssign,
    ...(canAssign ? { options: MEMBERS } : {}),
  };
};

function Harness({ initial }: { initial: MarketingCampaign }): JSX.Element {
  const [campaign, setCampaign] = useState(initial);
  return <CampaignOwnerSection campaign={campaign} onSaved={setCampaign} />;
}
const show = (c: MarketingCampaign = BASE): void => { render(<Harness initial={c} />); };
const picker = (): HTMLSelectElement => screen.getByLabelText('Owner') as HTMLSelectElement;
const saveButton = (): HTMLButtonElement => screen.getByRole('button', { name: 'Save owner' }) as HTMLButtonElement;

let stored: string | undefined;
beforeEach(() => {
  stored = undefined;
  h.getCampaignOwner.mockReset().mockImplementation(async () => info(stored));
  h.updateCampaign.mockReset().mockImplementation(async (_id: string, patch: { ownerUserId: string | null }) => {
    stored = patch.ownerUserId ?? undefined;
    return stored ? { ...BASE, ownerUserId: stored } : { ...BASE };
  });
});
afterEach(() => { cleanup(); });

describe('the campaign owner panel', () => {
  it('1. an editor picks a member, the user id is sent, and the owner is then shown by name', async () => {
    show();
    expect(await screen.findByText('No owner yet.')).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
    fireEvent.change(picker(), { target: { value: 'u2' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledTimes(1));
    expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { ownerUserId: 'u2' });
    expect((await screen.findByTestId('campaign-owner-current')).textContent).toBe('Owner: Edith Editor.');
    expect(picker().value).toBe('u2');
    expect(saveButton().disabled).toBe(true);
  });

  it('2. choosing "No owner" sends null', async () => {
    stored = 'u2';
    show({ ...BASE, ownerUserId: 'u2' });
    await screen.findByTestId('campaign-owner-current');
    fireEvent.change(picker(), { target: { value: '' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { ownerUserId: null }));
    expect(await screen.findByText('No owner yet.')).toBeTruthy();
  });

  it('3. a reader sees the owner by name and no way to change it', async () => {
    h.getCampaignOwner.mockImplementation(async () => info('u2', false));
    show({ ...BASE, ownerUserId: 'u2' });
    expect((await screen.findByTestId('campaign-owner-current')).textContent).toBe('Owner: Edith Editor.');
    expect(screen.queryByLabelText('Owner')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save owner' })).toBeNull();
    expect(screen.getByText('Someone who can edit this campaign can change its owner.')).toBeTruthy();
    expect(screen.queryByText('Ada Admin')).toBeNull();
  });

  it('4. an owner who has left the client is said to have left and stays the selected choice', async () => {
    stored = 'u-gone';
    show({ ...BASE, ownerUserId: 'u-gone' });
    expect((await screen.findByTestId('campaign-owner-current')).textContent).toBe('The owner on record is no longer a member of this client.');
    expect(picker().value).toBe('u-gone');
    expect(screen.getByRole('option', { name: 'Former member (current owner)' })).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
    expect(h.updateCampaign).not.toHaveBeenCalled();
  });

  it('5. a failed load is a failure with a retry, never "No owner yet"', async () => {
    h.getCampaignOwner.mockImplementationOnce(async () => { throw new Error('boom'); });
    show();
    expect(await screen.findByText('The owner could not be loaded.')).toBeTruthy();
    expect(screen.queryByText('No owner yet.')).toBeNull();
    expect(screen.queryByLabelText('Owner')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No owner yet.')).toBeTruthy();
  });

  it('6. a refused save shows the reason and keeps the choice', async () => {
    h.updateCampaign.mockImplementationOnce(async () => { throw new Error("The owner must be a member of this campaign's client."); });
    show();
    await screen.findByText('No owner yet.');
    fireEvent.change(picker(), { target: { value: 'u2' } });
    fireEvent.click(saveButton());
    expect(await screen.findByText("The owner must be a member of this campaign's client.")).toBeTruthy();
    expect(picker().value).toBe('u2');
    expect(screen.getByText('No owner yet.')).toBeTruthy();
  });

  it('7. says the owner is a label that grants nothing', async () => {
    show();
    await screen.findByText('No owner yet.');
    expect(screen.getByText(/It is a label only: it gives them no extra access and sends them nothing\./)).toBeTruthy();
  });
});
