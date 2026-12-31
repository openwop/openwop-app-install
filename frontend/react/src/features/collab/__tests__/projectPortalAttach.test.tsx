/**
 * ADR 1197 P4 — attaching files on the portal chat.
 *   - the attach control shows only when the server says files can be sent
 *     (`chatFiles`), titled with the limits;
 *   - a file of the wrong type, over the size or past the per-message count is
 *     refused in the composer, before anything is uploaded;
 *   - a send stores each file, then sends the turn naming them;
 *   - a file the server refuses shows its typed reason, and no turn is sent.
 *
 * Sabotage-witnessed (2026-12-02, one at a time, each red on its own test only):
 * dropping `fileLane.refuse` in ChatInput.addFiles reds "refused
 * before upload"; passing `attachmentIds` nowhere reds "names them"; mapping every
 * refusal to the generic sentence reds "typed reason".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type * as C from '../collabClient.js';

const h = vi.hoisted(() => ({
  getGrant: vi.fn<typeof C.getGrant>(),
  listPortalTurns: vi.fn<typeof C.listPortalTurns>(),
  sendPortalTurn: vi.fn<typeof C.sendPortalTurn>(),
  clearPortalTurns: vi.fn<typeof C.clearPortalTurns>(),
  listPortalSections: vi.fn<typeof C.listPortalSections>(),
  readPortalSection: vi.fn<typeof C.readPortalSection>(),
  uploadPortalAttachment: vi.fn<typeof C.uploadPortalAttachment>(),
}));
vi.mock('../collabClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...h }));
vi.mock('../../featureExtensions.js', () => ({ featurePortalSections: () => [], featureRunResultActions: () => [] }));

import { CollabGrantPage } from '../CollabPages.js';
import { CollabError } from '../collabClient.js';

const grant = (chatFiles: boolean): Awaited<ReturnType<typeof C.getGrant>> => ({
  grant: { grantId: 'cgr_p', resourceKind: 'project', actions: ['view'], expiresAt: '2026-12-19T12:00:00Z' },
  title: 'Kitchen and bath', resource: { kind: 'project' }, chat: true, chatFiles,
});
function at(): void {
  render(<MemoryRouter initialEntries={['/collab/cgr_p']}><Routes><Route path="/collab/:grantId" element={<CollabGrantPage />} /></Routes></MemoryRouter>);
}
const file = (name: string, type: string, size = 10): File => new File([new Uint8Array(size)], name, { type });
function pick(chat: HTMLElement, ...files: File[]): void {
  const input = chat.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files } });
}

beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  for (const f of Object.values(h)) f.mockReset();
  h.listPortalTurns.mockResolvedValue([]);
  h.listPortalSections.mockResolvedValue([]);
});
afterEach(cleanup);

describe('attaching files on the portal chat (ADR 1197 P4)', () => {
  it('shows the attach control only when the server allows files, titled with the limits', async () => {
    h.getGrant.mockResolvedValue(grant(true));
    at();
    const chat = await screen.findByRole('region', { name: 'Ask about your project' });
    const attach = await within(chat).findByRole('button', { name: 'Attach a file' });
    expect(attach.getAttribute('title')).toMatch(/Up to 3 files per message, 10 MB each/);
    cleanup();
    h.getGrant.mockResolvedValue(grant(false));
    at();
    const plain = await screen.findByRole('region', { name: 'Ask about your project' });
    expect(within(plain).queryByRole('button', { name: 'Attach a file' })).toBeNull();
  });

  it('refuses the wrong type, an oversized file and a fourth file before anything is uploaded', async () => {
    h.getGrant.mockResolvedValue(grant(true));
    at();
    const chat = await screen.findByRole('region', { name: 'Ask about your project' });
    await within(chat).findByRole('button', { name: 'Attach a file' }); // the input renders once the grant has loaded
    pick(chat, file('setup.exe', 'application/x-msdownload'));
    expect(await within(chat).findByText(/“setup.exe” can’t be sent here/)).toBeTruthy();
    pick(chat, file('huge.pdf', 'application/pdf', 10 * 1024 * 1024 + 1));
    expect(await within(chat).findByText('“huge.pdf” is larger than 10 MB.')).toBeTruthy();
    pick(chat, file('a.pdf', 'application/pdf'), file('b.csv', ''), file('c.png', 'image/png'), file('d.pdf', 'application/pdf'));
    expect(await within(chat).findByText('You can send up to 3 files with one message.')).toBeTruthy();
    expect(within(chat).getByText('b.csv')).toBeTruthy(); // a CSV with no browser type is known by its extension
    expect(within(chat).queryByText('d.pdf')).toBeNull();
    expect(h.uploadPortalAttachment).not.toHaveBeenCalled();
  });

  it('stores each file, then sends the turn naming them', async () => {
    h.getGrant.mockResolvedValue(grant(true));
    h.uploadPortalAttachment.mockImplementation(async (_g, f) => ({ attachmentId: `catt_${f.name}`, name: f.name, mime: f.type, bytes: f.size }));
    h.sendPortalTurn.mockResolvedValue({ reply: 'Thanks, I have the schedule.' });
    at();
    const chat = await screen.findByRole('region', { name: 'Ask about your project' });
    await within(chat).findByRole('button', { name: 'Attach a file' }); // the input renders once the grant has loaded
    pick(chat, file('schedule.pdf', 'application/pdf'));
    fireEvent.change(within(chat).getByRole('combobox'), { target: { value: 'Here it is' } });
    fireEvent.keyDown(within(chat).getByRole('combobox'), { key: 'Enter' });
    expect(await within(chat).findByText('Thanks, I have the schedule.')).toBeTruthy();
    expect(h.uploadPortalAttachment).toHaveBeenCalledTimes(1);
    expect(h.sendPortalTurn).toHaveBeenCalledWith('cgr_p', 'Here it is', { attachmentIds: ['catt_schedule.pdf'] });
  });

  it('a file the server refuses shows its reason, and no turn is sent', async () => {
    h.getGrant.mockResolvedValue(grant(true));
    h.uploadPortalAttachment.mockRejectedValue(new CollabError('', 429, 'attachments_per_grant_day'));
    at();
    const chat = await screen.findByRole('region', { name: 'Ask about your project' });
    await within(chat).findByRole('button', { name: 'Attach a file' }); // the input renders once the grant has loaded
    pick(chat, file('schedule.pdf', 'application/pdf'));
    fireEvent.keyDown(within(chat).getByRole('combobox'), { key: 'Enter' });
    expect(await within(chat).findByText('You’ve sent as many files as you can today. Try again tomorrow.')).toBeTruthy();
    await waitFor(() => expect(h.sendPortalTurn).not.toHaveBeenCalled());
  });
});
