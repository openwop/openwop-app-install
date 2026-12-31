/**
 * ADR 1099 P4 — the client portal page.
 *   - D9: a grant with `chat` renders the SHARED ConversationView in outsider mode
 *     (no `/` or `@` pickers, no attachments), loads the host-kept history, sends a
 *     turn and shows the reply; a turn refused for the day says so and the
 *     unanswered line goes; a grant without `chat` has no chat.
 *   - D10: only sections the server lists AND a feature registered are mounted, in
 *     the server's order; a least view is rendered by the host without mounting the
 *     component; one failing section does not hide the others; an answered turn
 *     re-reads the sections.
 *
 * The live-fetch guard (ADR 0661) is part of the witness: in outsider mode the
 * composer must not fetch the viewer's own workflow list (it did, until P4 gated
 * `refreshWorkflowMentionCache` on `plainText`).
 *
 * Sabotage-witnessed (2026-11-26, one at a time, each red): `outsider={false}` on
 * PortalChat (3 red: the live fetch and the sigils); mounting the component on
 * `available:false` ("least view"); rendering every registered section without
 * the server list ("only listed"); dropping `onAnswered()` ("re-reads").
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type * as C from '../collabClient.js';
import type { FeaturePortalSection, PortalSectionProps } from '../../registry.js';

const h = vi.hoisted(() => ({
  getGrant: vi.fn<typeof C.getGrant>(),
  listPortalTurns: vi.fn<typeof C.listPortalTurns>(),
  sendPortalTurn: vi.fn<typeof C.sendPortalTurn>(),
  clearPortalTurns: vi.fn<typeof C.clearPortalTurns>(),
  listPortalSections: vi.fn<typeof C.listPortalSections>(),
  readPortalSection: vi.fn<typeof C.readPortalSection>(),
  sendPortalAction: vi.fn<typeof C.sendPortalAction>(),
}));
vi.mock('../collabClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...h }));

function Due({ data, actions, onAction, assetUrl, ask }: PortalSectionProps): JSX.Element {
  const rows = Array.isArray(data.due) ? (data.due as Array<{ decision: string }>) : [];
  return (
    <>
      <ul>{rows.map((r) => <li key={r.decision}>{r.decision}</li>)}</ul>
      {data.photo === true ? <img alt="Tile sample" src={assetUrl?.('as/1')} /> : null}
      {actions?.includes('approve') ? <button type="button" onClick={() => { void onAction?.('approve', { option: 'a' }); }}>Approve option A</button> : null}
      {ask ? <button type="button" onClick={() => ask('About the shower tile: ')}>Ask about this</button> : null}
      {ask ? <button type="button" onClick={() => ask('Is this right?', { about: { kind: 'acme.invoice', id: 'inv-1', label: 'Invoice 1' } })}>Ask about invoice 1</button> : null}
    </>
  );
}
function Dates(): JSX.Element { return <p>Rough-in: Dec 4</p>; }
const SECTIONS: FeaturePortalSection[] = [
  { kind: 'project', id: 'acme.due', titleKey: 'homeTitle', i18nNamespace: 'collab', component: Due },
  { kind: 'project', id: 'acme.dates', titleKey: 'intakeHistory', i18nNamespace: 'collab', component: Dates },
  { kind: 'project', id: 'acme.unlisted', titleKey: 'retry', i18nNamespace: 'collab', component: () => <p>MUST NOT MOUNT</p> },
];
vi.mock('../../featureExtensions.js', () => ({ featurePortalSections: () => SECTIONS, featureRunResultActions: () => [] }));

import { CollabGrantPage } from '../CollabPages.js';
import { CollabError } from '../collabClient.js';

const grant = (chat: boolean): Awaited<ReturnType<typeof C.getGrant>> => ({
  grant: { grantId: 'cgr_p', resourceKind: 'project', actions: ['view', 'comment'], expiresAt: '2026-12-19T12:00:00Z' },
  title: 'Kitchen and bath', resource: { kind: 'project', status: 'active' }, chat,
});

function at(): void {
  render(<MemoryRouter initialEntries={['/collab/cgr_p']}><Routes><Route path="/collab/:grantId" element={<CollabGrantPage />} /></Routes></MemoryRouter>);
}

beforeEach(() => {
  // jsdom has no scrollIntoView; the feed's stick-to-bottom effect calls it.
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  for (const f of Object.values(h)) f.mockReset();
  h.listPortalTurns.mockResolvedValue([]);
  h.listPortalSections.mockResolvedValue([{ id: 'acme.dates', order: 10 }, { id: 'acme.due', order: 20 }, { id: 'other.no-component', order: 30 }]);
  h.readPortalSection.mockImplementation(async (_g, id) => (id === 'acme.due' ? { available: true, due: [{ decision: 'Shower tile' }] } : { available: true }));
});
afterEach(cleanup);

describe('the portal chat (D9)', () => {
  it('renders the shared conversation in outsider mode, with the host-kept history', async () => {
    h.getGrant.mockResolvedValue(grant(true));
    h.listPortalTurns.mockResolvedValue([{ role: 'collaborator', text: 'What is due?', at: '1' }, { role: 'agent', text: 'The shower tile.', at: '2' }]);
    at();
    const chat = await screen.findByRole('region', { name: 'Ask about your project' });
    expect(await within(chat).findByText('The shower tile.')).toBeTruthy();
    expect(within(chat).getByRole('combobox')).toBeTruthy();
    // Outsider mode: nothing that reaches the viewer's own workspace.
    expect(within(chat).queryByRole('button', { name: /agent/i })).toBeNull();
    expect(within(chat).queryByRole('button', { name: /attach/i })).toBeNull();
    expect(screen.getByRole('link', { name: 'Skip to the conversation' }).getAttribute('href')).toBe('#portal-chat');
  });

  it('sends a turn, shows the reply, and re-reads the sections', async () => {
    h.getGrant.mockResolvedValue(grant(true));
    h.sendPortalTurn.mockResolvedValue({ reply: 'Pick the tile by Friday.' });
    at();
    const chat = await screen.findByRole('region', { name: 'Ask about your project' });
    await waitFor(() => expect(h.readPortalSection).toHaveBeenCalledTimes(2));
    fireEvent.change(within(chat).getByRole('combobox'), { target: { value: 'What next?' } });
    fireEvent.keyDown(within(chat).getByRole('combobox'), { key: 'Enter' });
    expect(await within(chat).findByText('Pick the tile by Friday.')).toBeTruthy();
    expect(h.sendPortalTurn).toHaveBeenCalledWith('cgr_p', 'What next?', {});
    await waitFor(() => expect(h.readPortalSection).toHaveBeenCalledTimes(4));
  });

  it('a turn refused for the day says so, and the unanswered line goes', async () => {
    h.getGrant.mockResolvedValue(grant(true));
    h.sendPortalTurn.mockRejectedValue(new CollabError('limit', 429));
    at();
    const chat = await screen.findByRole('region', { name: 'Ask about your project' });
    fireEvent.change(within(chat).getByRole('combobox'), { target: { value: 'Hello?' } });
    fireEvent.keyDown(within(chat).getByRole('combobox'), { key: 'Enter' });
    expect(await within(chat).findByText('The assistant has reached its limit for today. Try again tomorrow.')).toBeTruthy();
    expect(within(chat).queryByText('Hello?')).toBeNull();
  });

  it('a section puts its question under the typed text, and sends nothing', async () => {
    h.getGrant.mockResolvedValue(grant(true));
    at();
    const box = within(await screen.findByRole('region', { name: 'Ask about your project' }));
    const input = await box.findByRole<HTMLTextAreaElement>('combobox');
    fireEvent.change(input, { target: { value: 'Hello' } });
    const button = await screen.findByRole('button', { name: 'Ask about this' });
    fireEvent.click(button);
    await waitFor(() => expect(input.value).toBe('Hello\n\nAbout the shower tile:'));
    expect(document.activeElement).toBe(input);
    fireEvent.click(button);
    await waitFor(() => expect(input.value).toBe('Hello\n\nAbout the shower tile:\n\nAbout the shower tile:'));
    expect(h.sendPortalTurn).not.toHaveBeenCalled();
  });

  it('a linked question carries its item, in sight, until a message went with it', async () => {
    h.getGrant.mockResolvedValue(grant(true));
    at();
    const box = within(await screen.findByRole('region', { name: 'Ask about your project' }));
    const input = await box.findByRole<HTMLTextAreaElement>('combobox');
    const link = { about: { kind: 'acme.invoice', id: 'inv-1', label: 'Invoice 1' } };
    const say = async (text: string): Promise<void> => {
      const n = h.sendPortalTurn.mock.calls.length;
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(h.sendPortalTurn).toHaveBeenCalledTimes(n + 1));
    };
    const askInvoice = await screen.findByRole('button', { name: 'Ask about invoice 1' });
    // On a phone the chat is below the sections, so the page goes to it.
    const scrolled = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = scrolled;
    fireEvent.click(askInvoice);
    expect(await box.findByText('About: Invoice 1')).toBeTruthy();
    expect(scrolled).toHaveBeenCalledWith({ block: 'center' });

    // The agent only answered: nothing went to the firm, so the link stays.
    h.sendPortalTurn.mockResolvedValueOnce({ reply: 'Shall I pass that on?' });
    await say('Is this right?');
    expect(h.sendPortalTurn).toHaveBeenLastCalledWith('cgr_p', 'Is this right?', link);
    await box.findByText('Shall I pass that on?');
    expect(box.getByText('About: Invoice 1')).toBeTruthy();
    // Now a message went with it, and the next one is about nothing.
    h.sendPortalTurn.mockResolvedValueOnce({ reply: 'Sent to the firm.', aboutSent: true });
    await say('Yes');
    expect(h.sendPortalTurn).toHaveBeenLastCalledWith('cgr_p', 'Yes', link);
    await waitFor(() => expect(box.queryByText('About: Invoice 1')).toBeNull());

    // The person can remove it, and a later question without an item drops it.
    fireEvent.click(askInvoice);
    fireEvent.click(await box.findByRole('button', { name: 'Don’t link this message to Invoice 1' }));
    expect(box.queryByText('About: Invoice 1')).toBeNull();
    fireEvent.click(askInvoice);
    await box.findByText('About: Invoice 1');
    fireEvent.click(screen.getByRole('button', { name: 'Ask about this' }));
    await waitFor(() => expect(box.queryByText('About: Invoice 1')).toBeNull());
    h.sendPortalTurn.mockResolvedValueOnce({ reply: 'Fine.' });
    await say('Unlinked');
    expect(h.sendPortalTurn).toHaveBeenLastCalledWith('cgr_p', 'Unlinked', {});
  });

  it('the request names the item by kind and id only: the label stays on the page', async () => {
    const real = await vi.importActual<typeof C>('../collabClient.js');
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ reply: 'Sent.' })));
    const about = { kind: 'acme.invoice', id: 'inv-1', label: 'Invoice 1' };
    await real.sendPortalTurn('cgr_p', 'Is this right?', { about });
    expect(JSON.parse(String(fetched.mock.calls[0]![1]!.body))).toEqual({ message: 'Is this right?', about: { kind: 'acme.invoice', id: 'inv-1' } });
    fetched.mockRestore();
  });

  it('no question can be asked where the chat is missing or did not load', async () => {
    h.getGrant.mockResolvedValue(grant(false));
    at();
    expect(await screen.findByText('Shower tile')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ask about this' })).toBeNull();
    cleanup();
    h.getGrant.mockResolvedValue(grant(true));
    h.listPortalTurns.mockRejectedValue(new CollabError('down', 500));
    at();
    expect(await screen.findByText('Shower tile')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ask about this' })).toBeNull();
  });

  it('a grant without chat has no chat and no skip link', async () => {
    h.getGrant.mockResolvedValue(grant(false));
    at();
    expect(await screen.findByText('Kitchen and bath')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Ask about your project' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Skip to the conversation' })).toBeNull();
    expect(h.listPortalTurns).not.toHaveBeenCalled();
  });
});

describe('portal sections (D10)', () => {
  it('only listed sections with a registered component, in the server\'s order', async () => {
    h.getGrant.mockResolvedValue(grant(false));
    at();
    expect(await screen.findByText('Shower tile')).toBeTruthy();
    expect(screen.getByText('Rough-in: Dec 4')).toBeTruthy();
    expect(screen.queryByText('MUST NOT MOUNT')).toBeNull();
    const order = [...document.querySelectorAll('[data-portal-section]')].map((e) => e.getAttribute('data-portal-section'));
    expect(order).toEqual(['acme.dates', 'acme.due']);
    expect(h.readPortalSection.mock.calls.map((c) => c[1]).sort()).toEqual(['acme.dates', 'acme.due']);
  });

  it('a section gets only the buttons the server lists, sends through its own, and is read again', async () => {
    h.getGrant.mockResolvedValue(grant(false));
    h.readPortalSection.mockResolvedValue({ available: true, photo: true });
    h.sendPortalAction.mockResolvedValue({ held: 1, alreadySent: 0 });
    at();
    // A file's address goes through the grant, never the media door.
    expect((await screen.findByAltText('Tile sample')).getAttribute('src')).toMatch(/\/collab\/grants\/cgr_p\/sections\/acme\.due\/assets\/as%2F1$/);
    expect(screen.queryByRole('button', { name: 'Approve option A' })).toBeNull();
    cleanup();
    h.listPortalSections.mockResolvedValue([{ id: 'acme.due', order: 20, actions: ['approve'] }]);
    at();
    const button = await screen.findByRole('button', { name: 'Approve option A' });
    const reads = h.readPortalSection.mock.calls.length;
    fireEvent.click(button);
    await waitFor(() => expect(h.readPortalSection.mock.calls.length).toBe(reads + 1));
    expect(h.sendPortalAction.mock.calls).toEqual([['cgr_p', 'acme.due', 'approve', { option: 'a' }]]);
  });

  it('a least view is rendered by the host, without mounting the component', async () => {
    h.getGrant.mockResolvedValue(grant(false));
    h.readPortalSection.mockImplementation(async (_g, id) => (id === 'acme.due' ? { available: false, message: 'Nothing is due from you.' } : { available: true }));
    at();
    expect(await screen.findByText('Nothing is due from you.')).toBeTruthy();
    expect(screen.queryByRole('listitem')).toBeNull();
  });

  it('one failing section does not hide the others; its own refusal sentence is shown', async () => {
    h.getGrant.mockResolvedValue(grant(false));
    h.readPortalSection.mockImplementation(async (_g, id) => {
      if (id === 'acme.due') throw new CollabError('This project is archived.', 409);
      return { available: true };
    });
    at();
    expect(await screen.findByText('This project is archived.')).toBeTruthy();
    expect(screen.getByText('Rough-in: Dec 4')).toBeTruthy();
  });
});
