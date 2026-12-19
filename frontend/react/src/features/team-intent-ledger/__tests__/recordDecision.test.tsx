/**
 * ADR 0853 D2 — "Record as decision" from a message, through the chat's seam
 * (`chat/decisions/useRecordDecision`, core-shrink W2c) with the ledger's own
 * declared recorder (`extensions.tsx`), so this pins the wiring end to end.
 *   - offered only when the ledger is visible (its toggle on) and the
 *     conversation's project (a project chat's owner, or a channel's bound
 *     project) has a ledger; a failed lookup offers nothing;
 *   - the dialog is prefilled from the message (title from its first line) and
 *     sends nothing until Record; the link back names the conversation and message;
 *   - the ledger OWNER gets "Accept it now" (on by default); anyone else's record
 *     carries no `accept`; a failed record is said.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { ChannelDetail } from '../../../client/channelsClient.js';
import type { TeamLedger, RecordDecisionInput } from '../teamLedgerClient.js';

const h = vi.hoisted(() => ({
  me: 'u-owner',
  getChannel: vi.fn<(channelId: string) => Promise<ChannelDetail>>(),
  getTeamLedger: vi.fn<(projectId: string) => Promise<{ ledger: TeamLedger | null; state: null }>>(),
  recordDecision: vi.fn<(projectId: string, input: RecordDecisionInput) => Promise<{ documentId: string; accepted: boolean }>>(),
}));
vi.mock('../../../client/channelsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getChannel: h.getChannel }));
vi.mock('../teamLedgerClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getTeamLedger: h.getTeamLedger, recordDecision: h.recordDecision }));
vi.mock('../../../auth/backendSession.js', () => ({ useBackendSession: () => ({ user: { userId: h.me } }) }));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const access = vi.hoisted(() => ({ ledgerOn: true }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useFeatureVisible: () => (id?: string) => !id || (id === 'team-intent-ledger' && access.ledgerOn),
  useFeatureLocked: () => () => false,
}));

import { titleFrom } from '../recordDecision.js';
import { extensions } from '../extensions.js';
import { useRecordDecision, type OwnedDecisionRecorder } from '../../../chat/decisions/useRecordDecision.js';
import type { ChatMessage } from '../../../chat/types.js';

const MSG: ChatMessage = { id: 'm1', role: 'user', content: 'Ship EU first\nLegal is ready there, US waits a quarter.', createdAt: '2026-10-07T00:00:00.000Z' };
const LEDGER: TeamLedger = { ledgerId: 'l1', ownerSubject: 'u-owner', version: 2, updatedAt: '2026-10-01T00:00:00.000Z' };

/** Settle the hook's project/ledger lookup (await the client promise the effect
 *  started, then let React commit) before asserting the action is ABSENT. */
async function settled(p: Promise<unknown> | undefined): Promise<void> {
  await act(async () => { await p?.catch(() => undefined); });
  await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
}

const RECORDERS: OwnedDecisionRecorder[] = (extensions.chatDecisionRecorders ?? []).map((r) => ({ ...r, featureId: 'team-intent-ledger' }));

function Harness(props: { sessionId: string; projectIdHint: string | null; isChannel: boolean }): JSX.Element {
  const { onRecord, dialog } = useRecordDecision(props, RECORDERS);
  return <>{onRecord ? <button type="button" onClick={() => onRecord(MSG)}>open</button> : <span>no-action</span>}{dialog}</>;
}

beforeEach(() => {
  h.me = 'u-owner';
  access.ledgerOn = true;
  for (const f of [h.getChannel, h.getTeamLedger, h.recordDecision]) f.mockReset();
  h.getTeamLedger.mockResolvedValue({ ledger: LEDGER, state: null });
  h.recordDecision.mockResolvedValue({ documentId: 'd1', accepted: true });
});
afterEach(cleanup);

describe('Record as decision', () => {
  it('titleFrom takes the first non-empty line, bounded', () => {
    expect(titleFrom('\n  Ship EU first \nmore')).toBe('Ship EU first');
    expect(titleFrom('x'.repeat(100))).toBe(`${'x'.repeat(79)}…`);
    expect(titleFrom('x'.repeat(80))).toBe('x'.repeat(80)); // at the bound: untouched
  });

  it("the owner records from a project chat: prefilled, accepted, linked back", async () => {
    render(<Harness sessionId="s1" projectIdHint="p1" isChannel={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'open' }));
    expect((await screen.findByLabelText('Decision (short title)') as HTMLInputElement).value).toBe('Ship EU first'); // the dialog is lazy
    expect((screen.getByLabelText('Accept it into the ledger now') as HTMLInputElement).checked).toBe(true);
    expect(h.recordDecision).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Record' }));
    await waitFor(() => expect(h.recordDecision).toHaveBeenCalledTimes(1));
    expect(h.recordDecision).toHaveBeenCalledWith('p1', expect.objectContaining({
      title: 'Ship EU first', accept: true,
      source: { kind: 'message', ref: 'm1', link: '/chat?conversation=s1' },
    }));
  });

  it("a non-owner in a bound channel records a proposal (no accept)", async () => {
    h.me = 'u-mate';
    h.getChannel.mockResolvedValue({ conversationId: 'ch1', channel: { name: 'launch', visibility: 'public', boundProjectId: 'p7' } });
    render(<Harness sessionId="ch1" projectIdHint={null} isChannel />);
    fireEvent.click(await screen.findByRole('button', { name: 'open' }));
    const record = await screen.findByRole('button', { name: 'Record' }); // the dialog is lazy
    expect(screen.queryByLabelText('Accept it into the ledger now')).toBeNull();
    fireEvent.click(record);
    await waitFor(() => expect(h.recordDecision).toHaveBeenCalled());
    const [projectId, input] = h.recordDecision.mock.calls[0]!;
    expect(projectId).toBe('p7');
    expect(input).not.toHaveProperty('accept');
  });

  it('not offered: no project or no ledger', async () => {
    h.getChannel.mockResolvedValue({ conversationId: 'ch1', channel: { name: 'launch', visibility: 'public' } });
    render(<Harness sessionId="ch1" projectIdHint={null} isChannel />);
    await waitFor(() => expect(h.getChannel).toHaveBeenCalled()); // the recorder loads first
    await settled(h.getChannel.mock.results[0]?.value);
    expect(h.getTeamLedger).not.toHaveBeenCalled(); // no project ⇒ no ledger lookup
    expect(screen.getByText('no-action')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'open' })).toBeNull();
    cleanup();
    h.getTeamLedger.mockResolvedValue({ ledger: null, state: null });
    render(<Harness sessionId="s1" projectIdHint="p1" isChannel={false} />);
    await waitFor(() => expect(h.getTeamLedger).toHaveBeenCalled());
    await settled(h.getTeamLedger.mock.results[0]?.value);
    expect(screen.getByText('no-action')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'open' })).toBeNull();
  });

  it('a failed record is said and the dialog stays open', async () => {
    h.recordDecision.mockRejectedValue(new Error('403'));
    render(<Harness sessionId="s1" projectIdHint="p1" isChannel={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'open' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Record' }));
    expect((await screen.findAllByText(/could not be recorded/)).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Record' })).toBeTruthy();
  });

  it('not offered while the ledger is off (core-shrink W2c): no lookup either', async () => {
    access.ledgerOn = false;
    render(<Harness sessionId="s1" projectIdHint="p1" isChannel={false} />);
    await settled(undefined);
    expect(h.getTeamLedger).not.toHaveBeenCalled();
    expect(screen.getByText('no-action')).toBeTruthy();
  });
});
