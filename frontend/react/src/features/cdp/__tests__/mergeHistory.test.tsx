/**
 * R3 — the merge-history audit section (the R2 "deferred SAFELY" read half) over
 * the ADR 0264 merge-event record.
 * Pins: rows render pair/filled/absorbed/status; a FAILED read says failed
 * (never the empty state) and its retry re-reads; a clean zero is the designed
 * empty state.
 *
 * Sabotage-witnessed (/grade-tests w38): the filled / absorbed counts, the
 * unmerged chip, the pair cell, a failed read rendered as empty, the empty-state
 * title, and a retry that never clears the error each turn a case red.
 *
 * Also hosts the Destination Sync admin cases (ADR 0266 follow-up, 2026-12-19). That
 * page is a CDP-group surface with no test file of its own, and the test-file cap is
 * full, so its cases live here: the fixed kinds list keeps unlisted kinds visible, run
 * history says "not recorded" (never an empty table), a failed read is not an empty
 * list, a viewer gets no write controls, the PATCH carries only what the route accepts,
 * and the dry-run previews the saved mapping.
 *
 * ADR 1268 (2026-12-20) cases, same reason: with the `destination-sync.run-records`
 * sub-toggle on, run history reads the runs route (a failed read is not "no runs", an
 * empty read is the designed empty state, a row shows status, counts, the run link and
 * the cursor), and a write-scoped caller can pause a sync after a confirm (the PATCH is
 * `{ enabled: false }` and nothing else); with it off, or for a viewer, there is no pause
 * control and the "not recorded" state stays.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import type { MergeEventRow, listMergeEvents as ListMergeEvents } from '../../../client/cdpClient.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
import type { DestinationSync, SyncRun } from '../../destination-sync/destinationSyncClient.js';
import { MemoryRouter } from 'react-router-dom';

const listMergeEvents = vi.fn<typeof ListMergeEvents>();
vi.mock('../../../client/cdpClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  verifyAuditChain: vi.fn(async () => ({ intact: true, checked: 0 })),
  listGovernanceDecisions: vi.fn(async () => ({ decisions: [], exhaustive: true })),
  listEventSchemas: vi.fn(async () => []),
  listCollectedEvents: vi.fn(async () => []),
  listMergeEvents: (limit?: number) => listMergeEvents(limit),
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  // ADR 1268 — the run-records sub-toggle is its own switch; every other feature reads enabled.
  useFeatureAccess: (id: string) => (id === 'destination-sync.run-records' && !runRecordsOn ? makeFeatureAccess({ enabled: false, status: 'off' }) : makeFeatureAccess()),
}));
let runRecordsOn = false;
vi.mock('../../../chat/runDetailAccess.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useCanOpenRunDetail: () => true,
}));
const confirmMock = vi.fn(async () => true);
vi.mock('../../../ui/confirm.js', () => ({ confirm: () => confirmMock() }));

const dsList = vi.fn<() => Promise<DestinationSync[]>>();
const dsUpdate = vi.fn<(id: string, patch: unknown) => Promise<DestinationSync>>();
const dsDelete = vi.fn<(id: string) => Promise<void>>();
const dsDryRun = vi.fn<(id: string, sample: Record<string, unknown>) => Promise<Record<string, unknown>>>();
const dsRuns = vi.fn<(id: string) => Promise<SyncRun[]>>();
vi.mock('../../destination-sync/destinationSyncClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listDestinationSyncs: () => dsList(),
  updateDestinationSync: (id: string, patch: unknown) => dsUpdate(id, patch),
  deleteDestinationSync: (id: string) => dsDelete(id),
  dryRunDestinationSync: (id: string, sample: Record<string, unknown>) => dsDryRun(id, sample),
  listSyncRuns: (id: string) => dsRuns(id),
}));
let canWrite = true;
vi.mock('../../../lib/writeAccess.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useScopeWriteAccess: () => canWrite,
}));

import { CdpConsolePage } from '../CdpConsolePage.js';
import { DestinationSyncPage } from '../../destination-sync/DestinationSyncPage.js';

const openCompliance = async (): Promise<void> => {
  render(<CdpConsolePage />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: /compliance/i }));
  await act(async () => {});
};

afterEach(() => { cleanup(); vi.clearAllMocks(); canWrite = true; runRecordsOn = false; confirmMock.mockImplementation(async () => true); });

describe('merge-history audit section', () => {
  it('renders the pair, filled/absorbed counts, and the unmerged trail state', async () => {
    const rows: MergeEventRow[] = [
      { mergeEventId: 'm1', survivorId: 'ct-a', sourceId: 'ct-b', filledFields: { phone: '+1' }, absorbedIdentifiers: [{ type: 'email', value: 'b@x.test' }], actor: 'user:me', mergedAt: '2026-08-14T00:00:00Z' },
      { mergeEventId: 'm2', survivorId: 'ct-c', sourceId: 'ct-d', filledFields: {}, absorbedIdentifiers: [], actor: 'user:me', mergedAt: '2026-08-13T00:00:00Z', unmergedAt: '2026-08-14T01:00:00Z' },
    ];
    listMergeEvents.mockResolvedValue(rows);
    await openCompliance();
    expect(await screen.findByText('ct-b')).toBeTruthy();
    expect(screen.getByText('ct-a')).toBeTruthy(); // both sides of the pair
    expect(screen.getByText('1 field(s)')).toBeTruthy();
    expect(screen.getByText('1 identifier(s)')).toBeTruthy();
    // The unmerged row STAYS listed with its trail state (not deleted).
    expect(screen.getByText('unmerged')).toBeTruthy();
    expect(screen.getByText('merged')).toBeTruthy();
  });

  it('a FAILED read says failed-not-empty, with retry', async () => {
    listMergeEvents.mockRejectedValue(new Error('boom'));
    await openCompliance();
    expect(await screen.findByText(/merge history could not be loaded/i)).toBeTruthy();
    expect(screen.queryByText(/No merges recorded/i)).toBeNull();
    // …with retry: the retry re-reads and a clean answer replaces the error.
    listMergeEvents.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText(/No merges recorded/i)).toBeTruthy();
    expect(screen.queryByText(/could not be loaded/i)).toBeNull();
    expect(listMergeEvents).toHaveBeenCalledTimes(2);
  });

  it('a clean zero is the designed empty state (paired polarity)', async () => {
    listMergeEvents.mockResolvedValue([]);
    await openCompliance();
    expect(await screen.findByText(/No merges recorded/i)).toBeTruthy();
    expect(screen.queryByText(/could not be loaded/i)).toBeNull();
  });
});

const dsync = (over: Partial<DestinationSync> = {}): DestinationSync => ({
  syncId: 'dsync:1', name: 'Newsletter list', destinationKind: 'esp', sourceObject: 'contact',
  fieldMap: [{ from: 'email', to: 'Email' }], syncMode: 'cdc', cursorField: 'updatedAt', cursor: '2026-12-01T00:00:00Z',
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z', ...over,
});

/** A sync the watermark has never advanced: no `cursor` key at all. */
const noCursor = (s: DestinationSync): DestinationSync => { const copy = { ...s }; delete copy.cursor; return copy; };

const openSync = async (name: string): Promise<void> => {
  render(<DestinationSyncPage />);
  fireEvent.click(await screen.findByRole('button', { name }));
};

describe('Destination Sync admin (ADR 0266 follow-up)', () => {
  it('names the fixed kinds as a fixed list, keeps an unlisted kind visible, and says run history is not recorded', async () => {
    dsList.mockResolvedValue([dsync(), noCursor(dsync({ syncId: 'dsync:2', name: 'Legacy feed', destinationKind: 'sftp-drop' }))]);
    await openSync('Legacy feed');
    expect(screen.getByText(/fixed list of the kinds this page knows how to name/i)).toBeTruthy();
    // The unlisted kind shows raw, with its chip, in the table and the detail; never hidden.
    expect(screen.getAllByText('sftp-drop').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('Unlisted kind').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/Not set yet\. The first run sends every record/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Run history is not recorded yet')).toBeTruthy();
    // No runs table: the only tables are the syncs list and the field map.
    expect(screen.queryByRole('table', { name: /run/i })).toBeNull();
  });

  it('shows the watermark of a sync that has one', async () => {
    dsList.mockResolvedValue([dsync()]);
    await openSync('Newsletter list');
    expect(screen.getAllByText('2026-12-01T00:00:00Z').length).toBeGreaterThanOrEqual(2); // table + watermark card
  });

  it('a FAILED read says failed, not empty, and retry re-reads', async () => {
    dsList.mockRejectedValueOnce(new Error('boom'));
    render(<DestinationSyncPage />);
    expect(await screen.findByText("Couldn't load your destination syncs")).toBeTruthy();
    expect(screen.queryByText('No destination syncs yet')).toBeNull();
    dsList.mockResolvedValueOnce([]);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText('No destination syncs yet')).toBeTruthy();
    expect(dsList).toHaveBeenCalledTimes(2);
  });

  it('a viewer without workspace:write sees the sync but no edit or delete control', async () => {
    canWrite = false;
    dsList.mockResolvedValue([dsync()]);
    await openSync('Newsletter list');
    expect(screen.getByText(/needs write access to the workspace/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^edit$/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^delete$/i })).toBeNull();
  });

  it('saves only the fields PATCH accepts, and blocks a duplicate destination field before the round trip', async () => {
    dsList.mockResolvedValue([dsync()]);
    dsUpdate.mockImplementation(async (_id, patch) => dsync(patch as Partial<DestinationSync>));
    await openSync('Newsletter list');
    fireEvent.click(screen.getByRole('button', { name: /^edit$/i }));
    fireEvent.click(screen.getByRole('button', { name: /add mapping/i }));
    fireEvent.change(screen.getByLabelText('Source field 2'), { target: { value: 'firstName' } });
    fireEvent.change(screen.getByLabelText('Destination field 2'), { target: { value: 'Email' } });
    expect(screen.getByText(/Two mappings write the same destination field/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /^save$/i }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Destination field 2'), { target: { value: 'FirstName' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await act(async () => {});
    expect(dsUpdate).toHaveBeenCalledWith('dsync:1', {
      name: 'Newsletter list', syncMode: 'cdc', cursorField: 'updatedAt',
      fieldMap: [{ from: 'email', to: 'Email' }, { from: 'firstName', to: 'FirstName' }],
    });
  });

  it('the dry-run previews the saved mapping for a sample and refuses a non-object sample locally', async () => {
    dsList.mockResolvedValue([dsync()]);
    dsDryRun.mockResolvedValue({ Email: 'ada@acme.test' });
    await openSync('Newsletter list');
    const sample = screen.getByLabelText('Sample record (JSON)');
    fireEvent.change(sample, { target: { value: '[1]' } });
    fireEvent.click(screen.getByRole('button', { name: /^preview$/i }));
    expect(screen.getByText(/must be one JSON object/)).toBeTruthy();
    expect(dsDryRun).not.toHaveBeenCalled();
    fireEvent.change(sample, { target: { value: '{"email":"ada@acme.test","phone":"1"}' } });
    fireEvent.click(screen.getByRole('button', { name: /^preview$/i }));
    expect(await screen.findByText(/"Email": "ada@acme.test"/)).toBeTruthy();
    expect(dsDryRun).toHaveBeenCalledWith('dsync:1', { email: 'ada@acme.test', phone: '1' });
  });
});

describe('Destination Sync run history and pause (ADR 1268)', () => {
  const openSyncRouted = async (name: string): Promise<void> => {
    render(<MemoryRouter><DestinationSyncPage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name }));
  };
  const run = (over: Partial<SyncRun> = {}): SyncRun => ({
    runRecordId: 'r1', syncId: 'dsync:1', source: 'warehouse-load', status: 'requires_approval',
    startedAt: '2026-12-19T10:00:00Z', finishedAt: '2026-12-19T10:00:01Z', workflowRunId: 'run-abc', approvalId: 'appr-1', ...over,
  });

  it('with the sub-toggle off there is no pause control and run history says not recorded', async () => {
    dsList.mockResolvedValue([dsync({ enabled: false })]);
    await openSync('Newsletter list');
    expect(screen.queryByRole('button', { name: /pause sync|resume sync/i })).toBeNull();
    // A stored `false` is not honoured while the sub-toggle is off, so nothing reads "paused".
    expect(screen.queryByText('Paused')).toBeNull();
    expect(screen.getByText('Run history is not recorded yet')).toBeTruthy();
    expect(dsRuns).not.toHaveBeenCalled();
  });

  it('reads the runs route: a row shows its status, counts, the workflow run link, the approvals link and the cursor', async () => {
    runRecordsOn = true;
    dsList.mockResolvedValue([dsync()]);
    dsRuns.mockResolvedValue([
      { runRecordId: 'r2', syncId: 'dsync:1', source: 'advance', status: 'advanced', startedAt: '2026-12-19T11:00:00Z', cursor: '2026-12-19T09:00:00Z' },
      run({ counts: { prepared: 2, loaded: 1, failed: 1 }, errorCode: 'provider_error' }),
    ]);
    await openSyncRouted('Newsletter list');
    const table = await screen.findByRole('table', { name: 'Recent runs of Newsletter list' });
    expect(dsRuns).toHaveBeenCalledWith('dsync:1');
    expect(table.textContent).toContain('Waiting for approval');
    expect(table.textContent).toContain('Watermark advanced');
    expect(table.textContent).toContain('2 prepared · 1 loaded · 1 failed');
    expect(table.textContent).toContain('provider_error');
    expect(table.textContent).toContain('2026-12-19T09:00:00Z');
    expect(screen.getByRole('link', { name: 'Open the workflow run' }).getAttribute('href')).toBe('/runs/run-abc');
    expect(screen.getByRole('link', { name: 'Open approvals' }).getAttribute('href')).toBe('/inbox');
    expect(screen.queryByText('Run history is not recorded yet')).toBeNull();
  });

  it('a FAILED runs read says failed, not empty, and retry re-reads; an empty read is the designed empty state', async () => {
    runRecordsOn = true;
    dsList.mockResolvedValue([dsync()]);
    dsRuns.mockRejectedValueOnce(new Error('boom'));
    await openSyncRouted('Newsletter list');
    expect(await screen.findByText("Couldn't load the run history")).toBeTruthy();
    expect(screen.queryByText('No runs recorded yet')).toBeNull();
    dsRuns.mockResolvedValueOnce([]);
    const retries = screen.getAllByRole('button', { name: /retry/i });
    fireEvent.click(retries[retries.length - 1]!);
    expect(await screen.findByText('No runs recorded yet')).toBeTruthy();
    expect(screen.queryByRole('table', { name: /recent runs/i })).toBeNull();
    expect(dsRuns).toHaveBeenCalledTimes(2);
  });

  it('pauses after a confirm with a PATCH of only `enabled: false`, then offers resume', async () => {
    runRecordsOn = true;
    dsList.mockResolvedValue([dsync()]);
    dsRuns.mockResolvedValue([]);
    dsUpdate.mockImplementation(async (_id, patch) => dsync(patch as Partial<DestinationSync>));
    await openSyncRouted('Newsletter list');
    confirmMock.mockImplementationOnce(async () => false);
    fireEvent.click(screen.getByRole('button', { name: /pause sync/i }));
    await act(async () => {});
    expect(dsUpdate).not.toHaveBeenCalled(); // declined: nothing sent
    fireEvent.click(screen.getByRole('button', { name: /pause sync/i }));
    await act(async () => {});
    expect(dsUpdate).toHaveBeenCalledWith('dsync:1', { enabled: false });
    expect(await screen.findByRole('button', { name: /resume sync/i })).toBeTruthy();
    expect(screen.getByText(/This sync is paused/)).toBeTruthy();
    expect(screen.getAllByText('Paused').length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole('button', { name: /resume sync/i }));
    await act(async () => {});
    expect(dsUpdate).toHaveBeenLastCalledWith('dsync:1', { enabled: true });
    expect(confirmMock).toHaveBeenCalledTimes(2); // resume does not ask
  });

  it('a viewer sees the paused state but no pause or resume control', async () => {
    runRecordsOn = true;
    canWrite = false;
    dsList.mockResolvedValue([dsync({ enabled: false })]);
    dsRuns.mockResolvedValue([]);
    await openSyncRouted('Newsletter list');
    expect(screen.getByText(/This sync is paused/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /pause sync|resume sync/i })).toBeNull();
  });
});
