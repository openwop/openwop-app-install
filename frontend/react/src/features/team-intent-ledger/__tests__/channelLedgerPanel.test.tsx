/**
 * ADR 0852 D5 — a channel's bound project, in the UI: ChannelLedgerPanel (members
 * pane). A bound channel shows the project's ledger summary and a link to its Ledger
 * tab; unbound or a project the caller cannot read (summary omitted) ⇒ nothing; a
 * failed read is said. Moved from `chat/conversations/__tests__/channelProjectBinding.test.tsx`
 * with the panel (core-shrink W2c); the channel-manage half stays there.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ChannelDetail, ChannelDescriptor } from '../../../client/channelsClient.js';
import type { LedgerSummary } from '../teamLedgerClient.js';

const h = vi.hoisted(() => ({
  getChannel: vi.fn<(channelId: string) => Promise<ChannelDetail>>(),
  getLedgerSummaries: vi.fn<(projectIds: readonly string[]) => Promise<LedgerSummary[]>>(),
}));
vi.mock('../../../client/channelsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getChannel: h.getChannel }));
vi.mock('../teamLedgerClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getLedgerSummaries: h.getLedgerSummaries }));

import { ChannelLedgerPanel } from '../ChannelLedgerPanel.js';

const detail = (over: Partial<ChannelDescriptor> = {}): ChannelDetail => ({ conversationId: 'ch1', channel: { name: 'launch', visibility: 'public', ...over }, roster: [], viewerIsOwner: true });

/** Settle the panel's load: await the client promise the effect started, then let
 *  React commit — "renders nothing" is only asserted AFTER this (never while loading). */
async function settled(p: Promise<unknown> | undefined): Promise<void> {
  await act(async () => { await p?.catch(() => undefined); });
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}

beforeEach(() => {
  for (const f of [h.getChannel, h.getLedgerSummaries]) f.mockClear();
});
afterEach(cleanup);

describe('ChannelLedgerPanel', () => {
  it("a bound channel shows the project's ledger summary and links to its Ledger tab", async () => {
    h.getChannel.mockResolvedValue(detail({ boundProjectId: 'p1' }));
    h.getLedgerSummaries.mockResolvedValue([{ projectId: 'p1', name: 'Launch', hasLedger: true, version: 4, goal: 'Ship it', openQuestions: ['Date?'], openQuestionCount: 1, pending: 2 }]);
    render(<MemoryRouter><ChannelLedgerPanel channelId="ch1" /></MemoryRouter>);
    expect(await screen.findByText('Project: Launch')).toBeTruthy();
    expect(screen.getByText(/Version 4/)).toBeTruthy();
    expect(screen.getByText(/2 changes waiting/)).toBeTruthy();
    expect(screen.getByText('Date?')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the ledger' }).getAttribute('href')).toBe('/projects/p1?tab=ledger');
  });

  it('unbound or an unreadable project ⇒ nothing', async () => {
    h.getChannel.mockResolvedValue(detail());
    const a = render(<MemoryRouter><ChannelLedgerPanel channelId="ch1" /></MemoryRouter>);
    await settled(h.getChannel.mock.results[0]?.value);
    expect(a.container.textContent).toBe('');
    expect(h.getLedgerSummaries).not.toHaveBeenCalled();
    cleanup();
    h.getChannel.mockResolvedValue(detail({ boundProjectId: 'p2' }));
    h.getLedgerSummaries.mockResolvedValue([]); // the route omits what the caller cannot read
    const b = render(<MemoryRouter><ChannelLedgerPanel channelId="ch1" /></MemoryRouter>);
    await waitFor(() => expect(h.getLedgerSummaries).toHaveBeenCalledWith(['p2']));
    await settled(h.getLedgerSummaries.mock.results[0]?.value);
    expect(b.container.textContent).toBe('');
  });

  it('a failed read is said', async () => {
    h.getChannel.mockRejectedValue(new Error('503'));
    render(<MemoryRouter><ChannelLedgerPanel channelId="ch1" /></MemoryRouter>);
    expect(await screen.findByText('The team ledger could not be loaded.')).toBeTruthy();
  });
});
