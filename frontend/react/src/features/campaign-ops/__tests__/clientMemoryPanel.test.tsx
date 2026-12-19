/**
 * ADR 0944 P4 — the Client memory panel.
 *
 *   - notes, suggestions waiting for review (marked unverified) and the agents'
 *     summaries are listed; "Ask the team" opens the chat bound to this client;
 *   - approving a suggestion calls the decide route for THIS client;
 *   - a failed read is said, with a retry, never shown as an empty memory;
 *   - only an agency admin is offered the erase, which needs the client's name.
 *
 * Break it by rendering the failed state as the empty lists (the failed-read
 * case), or by showing the erase button without `agencyAdmin` (the admin case).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { t } from 'i18next';

const h = vi.hoisted(() => ({
  listClientNotes: vi.fn(), listClientNoteProposals: vi.fn(), listClientRecall: vi.fn(), getClientMemorySources: vi.fn(),
  addClientNote: vi.fn(), removeClientNote: vi.fn(), updateClientNote: vi.fn(), decideClientNoteProposal: vi.fn(), setClientMemorySources: vi.fn(), purgeClientMemory: vi.fn(),
}));
vi.mock('../campaignOpsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...h }));

import { ClientMemoryPanel } from '../ClientMemoryPanel.js';
import type { ClientMemorySources, ClientNote, ClientNoteProposal, ClientRecallEntry } from '../campaignOpsClient.js';

const NOTE: ClientNote = { id: 'n1', content: 'Never mention Rival', contentTrust: 'trusted', createdAt: '' };
const PROPOSAL: ClientNoteProposal = { proposalId: 'p1', content: 'Launches on Tuesdays', rationale: 'Seen in three briefs', status: 'pending', createdAt: '' };
const RECALL: ClientRecallEntry = { id: 'm1', content: 'Drafted the hero line', contentTrust: 'untrusted', createdAt: '', expiresAt: '2027-04-18T00:00:00.000Z' };
const SOURCES: ClientMemorySources = { collectionIds: [], available: [{ collectionId: 'k1', name: 'Brand book' }] };

const renderPanel = (agencyAdmin = false) => render(
  <MemoryRouter><ClientMemoryPanel orgId="o1" clientName="Acme" agencyAdmin={agencyAdmin} onStatus={() => {}} /></MemoryRouter>,
);

beforeEach(() => {
  for (const f of Object.values(h)) f.mockReset();
  h.listClientNotes.mockResolvedValue([NOTE]);
  h.listClientNoteProposals.mockResolvedValue([PROPOSAL]);
  h.listClientRecall.mockResolvedValue([RECALL]);
  h.getClientMemorySources.mockResolvedValue(SOURCES);
  h.decideClientNoteProposal.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('ClientMemoryPanel', () => {
  it('switching clients clears the draft and ignores the previous client’s late success', async () => {
    let finish!: () => void;
    const status = vi.fn();
    h.addClientNote.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    h.listClientNotes.mockImplementation(async (orgId: string) => [{ id: orgId, content: orgId === 'o1' ? 'Client A private note' : 'Client B note', contentTrust: 'trusted', createdAt: '' }]);
    const page = render(<MemoryRouter><ClientMemoryPanel orgId="o1" clientName="Acme" agencyAdmin={false} onStatus={status} /></MemoryRouter>);
    const draft = await screen.findByLabelText(t('campaign-ops:memoryAddLabel'));
    fireEvent.change(draft, { target: { value: 'Private draft for A' } });
    fireEvent.click(screen.getByRole('button', { name: t('campaign-ops:memoryAdd') }));
    page.rerender(<MemoryRouter><ClientMemoryPanel orgId="o2" clientName="Beta" agencyAdmin={false} onStatus={status} /></MemoryRouter>);
    expect(await screen.findByText('Client B note')).toBeTruthy();
    expect((screen.getByLabelText(t('campaign-ops:memoryAddLabel')) as HTMLTextAreaElement).value).toBe('');
    await act(async () => { finish(); });
    expect(status).not.toHaveBeenCalled();
    expect(screen.queryByText('Client A private note')).toBeNull();
    expect(h.addClientNote).toHaveBeenCalledWith('o1', 'Private draft for A');
  });

  it('a partial purge refreshes the confirmed rows while keeping its failure visible', async () => {
    h.listClientNotes.mockResolvedValueOnce([{ id: 'n1', content: 'Purged note', contentTrust: 'trusted', createdAt: '' }]).mockResolvedValue([]);
    h.purgeClientMemory.mockResolvedValue({ complete: false });
    const status = vi.fn();
    render(<MemoryRouter><ClientMemoryPanel orgId="o1" clientName="Acme" agencyAdmin onStatus={status} /></MemoryRouter>);
    await screen.findByText('Purged note');
    fireEvent.click(screen.getByRole('button', { name: t('campaign-ops:memoryErase') }));
    const dialog = screen.getByRole('dialog');
    // The erase needs the client's exact name.
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Acm' } });
    expect((within(dialog).getByRole('button', { name: t('campaign-ops:memoryErase') }) as HTMLButtonElement).disabled).toBe(true);
    expect(h.purgeClientMemory).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Acme' } });
    fireEvent.click(within(dialog).getByRole('button', { name: t('campaign-ops:memoryErase') }));
    await screen.findAllByText(t('campaign-ops:memoryErasePartial'));
    await waitFor(() => expect(screen.queryByText('Purged note')).toBeNull());
    expect(status).not.toHaveBeenCalled();
    expect(h.purgeClientMemory).toHaveBeenCalledWith('o1');
  });
  it('lists notes, suggestions and summaries, and links to the chat for this client', async () => {
    renderPanel();
    expect(await screen.findByText('Never mention Rival')).toBeTruthy();
    expect(screen.getByText('Launches on Tuesdays')).toBeTruthy();
    expect(screen.getByText('Drafted the hero line')).toBeTruthy();
    expect(screen.getAllByText('Unverified').length).toBe(2);
    expect(screen.getByRole('link', { name: 'Ask the team' }).getAttribute('href')).toBe('/chat?client=o1');
    expect(screen.getByLabelText('Brand book')).toBeTruthy();
  });

  // Campaign Studio AGT-15 — a note is edited in place. Sabotages (each run, each
  // red): the old text not sent as `expectedContent` reds 1; an agent-inferred note
  // offered the edit reds 3; a recall lag reported as plain success reds 2; Save
  // enabled on unchanged text reds 1.
  it('AGT-15 1. editing a note saves the new text against the text that was shown', async () => {
    h.updateClientNote.mockResolvedValue({ recallUpdated: true });
    const onStatus = vi.fn();
    render(<MemoryRouter><ClientMemoryPanel orgId="o1" clientName="Acme" agencyAdmin={false} onStatus={onStatus} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit note: Never mention Rival' }));
    const box = screen.getByRole('textbox', { name: 'Edit note' }) as HTMLTextAreaElement;
    expect(box.value).toBe('Never mention Rival');
    const save = screen.getByRole('button', { name: 'Save note' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); // nothing changed yet
    fireEvent.change(box, { target: { value: '  Never mention Rival or Other  ' } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(h.updateClientNote).toHaveBeenCalledWith('o1', 'n1', 'Never mention Rival or Other', 'Never mention Rival'));
    await waitFor(() => expect(onStatus).toHaveBeenCalledWith('Note updated.'));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit note' })).toBeNull());
    expect(h.listClientNotes).toHaveBeenCalledTimes(2); // re-read after the edit
    expect(h.removeClientNote).not.toHaveBeenCalled();
  });

  it('AGT-15 2. a save whose old wording may still be recalled says so, and a refused save keeps the editor open', async () => {
    h.updateClientNote.mockResolvedValueOnce({ recallUpdated: false });
    const onStatus = vi.fn();
    render(<MemoryRouter><ClientMemoryPanel orgId="o1" clientName="Acme" agencyAdmin={false} onStatus={onStatus} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit note: Never mention Rival' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit note' }), { target: { value: 'New wording' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
    expect((await screen.findAllByText('The note was saved, but the agents may still recall the old wording for a short while.')).length).toBeGreaterThan(0);
    expect(onStatus).not.toHaveBeenCalledWith('Note updated.');
    cleanup();
    h.updateClientNote.mockImplementation(async () => { throw new Error('This note was changed by someone else. Reload and try again.'); });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit note: Never mention Rival' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit note' }), { target: { value: 'Mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
    expect((await screen.findAllByText('This note was changed by someone else. Reload and try again.')).length).toBeGreaterThan(0);
    expect((screen.getByRole('textbox', { name: 'Edit note' }) as HTMLTextAreaElement).value).toBe('Mine'); // the work is not lost
  });

  it('AGT-15 3. a note the agents inferred is not offered the edit, and Cancel changes nothing', async () => {
    h.listClientNotes.mockResolvedValue([NOTE, { id: 'n2', content: 'Client dislikes blue', contentTrust: 'untrusted', source: 'auto-extract', createdAt: '' }]);
    renderPanel();
    await screen.findByText('Client dislikes blue');
    expect(screen.queryByRole('button', { name: 'Edit note: Client dislikes blue' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove note: Client dislikes blue' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Edit note: Never mention Rival' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit note' }), { target: { value: 'Changed my mind' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Never mention Rival')).toBeTruthy();
    expect(h.updateClientNote).not.toHaveBeenCalled();
  });

  it('approving a suggestion decides it for this client', async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve suggestion: Launches on Tuesdays' }));
    await waitFor(() => expect(h.decideClientNoteProposal).toHaveBeenCalledWith('o1', 'p1', 'approve'));
  });

  it('a failed read is a failure with a retry, not an empty memory', async () => {
    h.listClientNotes.mockRejectedValue(new Error('boom'));
    renderPanel();
    expect(await screen.findByText('Couldn’t load the client memory')).toBeTruthy();
    expect(screen.queryByText(/No notes yet/)).toBeNull();
    h.listClientNotes.mockResolvedValue([NOTE]);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Never mention Rival')).toBeTruthy();
  });

  it('only an agency admin is offered the erase', async () => {
    renderPanel(false);
    await screen.findByText('Never mention Rival');
    expect(screen.queryByRole('button', { name: 'Erase client memory' })).toBeNull();
    cleanup();
    renderPanel(true);
    expect(await screen.findByRole('button', { name: 'Erase client memory' })).toBeTruthy();
  });
});
