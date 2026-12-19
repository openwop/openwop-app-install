/**
 * ADR 1254 P1 — the "here now" overlay (F6), the version strip and the History
 * drawer's version and in-flight counts (F7), and the line before a journey
 * publish (F8).
 *
 * Sabotage that reds this file: painting every revision instead of the head
 * ("paints the head revision"); entering the mode when nothing intersects
 * ("no intersection"); a poll that survives unmount; a confirm outside journey
 * mode ("journey mode only").
 *
 * unique-kill: frontend/react/src/builder/journey/JourneyVersionStrip.tsx — the here-now overlay painting every revision instead of the head, or a population poll surviving unmount
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook, screen, fireEvent } from '@testing-library/react';
import type { WorkflowPopulation } from '../../../workflows/fleetInsightsClient.js';

type Fleet = typeof import('../../../workflows/fleetInsightsClient.js');
const fleet = vi.hoisted(() => ({ fetchWorkflowPopulation: vi.fn<Fleet['fetchWorkflowPopulation']>() }));
vi.mock('../../../workflows/fleetInsightsClient.js', async (orig) => ({
  ...(await orig<Fleet>()),
  fetchWorkflowPopulation: fleet.fetchWorkflowPopulation,
}));
const ui = vi.hoisted(() => ({ confirm: vi.fn(async () => true), info: vi.fn(), error: vi.fn() }));
vi.mock('../../../ui/confirm.js', async (orig) => ({ ...(await orig<typeof import('../../../ui/confirm.js')>()), confirm: ui.confirm }));
vi.mock('../../../ui/toast.js', async (orig) => {
  const real = await orig<typeof import('../../../ui/toast.js')>();
  return { ...real, toast: { ...real.toast, info: ui.info, error: ui.error } };
});

type Wf = typeof import('../../../workflows/workflowsClient.js');
const wfc = vi.hoisted(() => ({ listWorkflowRevisions: vi.fn<Wf['listWorkflowRevisions']>() }));
vi.mock('../../../workflows/workflowsClient.js', async (orig) => ({ ...(await orig<Wf>()), listWorkflowRevisions: wfc.listWorkflowRevisions }));

const { usePopulationOverlay, POPULATION_POLL_MS } = await import('../../usePopulationOverlay.js');
const { useBuilderStore } = await import('../../store/builderStore.js');
const { default: JourneyVersionStrip } = await import('../JourneyVersionStrip.js');
const { versionCounts, olderVersionTotal, stayOnPublish } = await import('../journeyVersions.js');
const { HistoryDrawer } = await import('../../HistoryDrawer.js');

const WF = 'wf.pop-test';
const pop = (over: Partial<WorkflowPopulation> = {}): WorkflowPopulation => ({
  workflowId: WF, asOf: '2026-12-18T00:00:00Z', truncated: false,
  byRevision: [
    { revision: 'rev-head', version: 4, published: true, total: 1204, byNode: { wait: { waiting: 1180, running: 0 }, send: { waiting: 0, running: 24 } } },
    { revision: 'rev-old', version: 3, published: false, total: 142, byNode: { wait: { waiting: 142, running: 0 }, gone: { waiting: 5, running: 0 } } },
    { revision: null, published: false, total: 2, byNode: { wait: { waiting: 0, running: 2 } } },
  ],
  ...over,
});

beforeEach(() => {
  vi.useRealTimers();
  fleet.fetchWorkflowPopulation.mockReset().mockResolvedValue(pop());
  ui.confirm.mockClear(); ui.info.mockClear(); ui.error.mockClear();
  useBuilderStore.setState({
    workflowId: WF, baseRevision: 'rev-head', failureHeat: null, failureHeatMode: 'failures',
    nodes: ['wait', 'send'].map((id) => ({ id, kind: 'core.flow.noop', name: id, position: { x: 0, y: 0 }, config: {} })),
    edges: [],
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('F6 — the population overlay', () => {
  it('paints the head revision only, and replaces a lit failure view', async () => {
    useBuilderStore.getState().setFailureHeat({ wait: 9 }, 'failures');
    const { result } = renderHook(() => usePopulationOverlay(WF, false));
    await act(async () => { await result.current.onTogglePopulation(); });
    expect(useBuilderStore.getState().failureHeatMode).toBe('population');
    expect(useBuilderStore.getState().failureHeat).toEqual({ wait: 1180, send: 24 });
    // Toggle again: off.
    await act(async () => { await result.current.onTogglePopulation(); });
    expect(useBuilderStore.getState().failureHeat).toBeNull();
  });

  it('no intersection with the canvas: says so and does NOT enter the mode', async () => {
    useBuilderStore.setState({ nodes: [{ id: 'other', kind: 'core.flow.noop', name: 'o', position: { x: 0, y: 0 }, config: {} }] });
    const { result } = renderHook(() => usePopulationOverlay(WF, false));
    await act(async () => { await result.current.onTogglePopulation(); });
    expect(useBuilderStore.getState().failureHeat).toBeNull();
    expect(ui.info).toHaveBeenCalledTimes(1);
  });

  it('a failed read is said, and enters nothing', async () => {
    fleet.fetchWorkflowPopulation.mockRejectedValueOnce(new Error('population_500'));
    const { result } = renderHook(() => usePopulationOverlay(WF, false));
    await act(async () => { await result.current.onTogglePopulation(); });
    expect(ui.error).toHaveBeenCalledTimes(1);
    expect(useBuilderStore.getState().failureHeat).toBeNull();
  });

  it('polls every 30 s while on, and stops on unmount', async () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => usePopulationOverlay(WF, false));
    await act(async () => { await result.current.onTogglePopulation(); });
    expect(fleet.fetchWorkflowPopulation).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(POPULATION_POLL_MS); });
    expect(fleet.fetchWorkflowPopulation).toHaveBeenCalledTimes(2);
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(POPULATION_POLL_MS * 3); });
    expect(fleet.fetchWorkflowPopulation).toHaveBeenCalledTimes(2);
  });

  it('journey mode opens with it on (quietly); outside journey mode it stays off', async () => {
    renderHook(() => usePopulationOverlay(WF, false));
    await act(async () => { await Promise.resolve(); });
    expect(fleet.fetchWorkflowPopulation).not.toHaveBeenCalled();
    renderHook(() => usePopulationOverlay(WF, true));
    await vi.waitFor(() => expect(useBuilderStore.getState().failureHeatMode).toBe('population'));
  });
});

describe('F7 — versions', () => {
  it('counts by version (drafts are not a version), and the older total', () => {
    expect(versionCounts(pop()).map((v) => [v.version, v.total, v.live])).toEqual([[4, 1204, true], [3, 142, false]]);
    expect(olderVersionTotal(pop())).toBe(142);
  });

  it('the strip reads "v4 live · 1,204 | v3 · 142" and its chip opens History', () => {
    const open = vi.fn();
    render(<JourneyVersionStrip population={pop()} onOpenHistory={open} />);
    expect(screen.getByText(/v4 live · 1,204/)).toBeTruthy();
    expect(screen.getByText(/v3 · 142/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '142 contacts on older versions' }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('the History drawer shows the version and the in-flight count per row', async () => {
    wfc.listWorkflowRevisions.mockResolvedValue([
      { revisionHash: 'rev-head', createdAt: '2026-12-18T00:00:00Z', nodeCount: 2, published: true, version: 4, isHead: true },
      { revisionHash: 'rev-old', createdAt: '2026-12-10T00:00:00Z', nodeCount: 2, published: false, version: 3, isHead: false },
    ]);
    render(<HistoryDrawer workflowId={WF} open onClose={() => {}} onRestored={() => {}} inFlight={{ 'rev-head': 1204, 'rev-old': 142 }} />);
    expect(await screen.findByText('v4')).toBeTruthy();
    expect(screen.getByText('v3')).toBeTruthy();
    expect(screen.getByText('1,204 in flight')).toBeTruthy();
    expect(screen.getByText('142 in flight')).toBeTruthy();
  });
});

describe('F8 — the line before a journey publish', () => {
  it('journey mode: names who stays on which version', async () => {
    useBuilderStore.setState({ baseRevision: 'rev-new' });
    fleet.fetchWorkflowPopulation.mockResolvedValue(pop({ byRevision: [pop().byRevision[1]!] }));
    const { result } = renderHook(() => usePopulationOverlay(WF, true));
    let ok = false;
    await act(async () => { ok = await result.current.confirmJourneyPublish(); });
    expect(ok).toBe(true);
    expect(ui.confirm).toHaveBeenCalledTimes(1);
    expect(String((ui.confirm.mock.calls[0] as unknown as [{ body: string }])[0].body))
      .toBe('New contacts will enter this version. 142 contacts stay on v3 until they finish.');
    expect(stayOnPublish(pop(), 'rev-new')).toEqual({ count: 1346 });
  });

  it('outside journey mode: no line, no read', async () => {
    const { result } = renderHook(() => usePopulationOverlay(WF, false));
    let ok = false;
    await act(async () => { ok = await result.current.confirmJourneyPublish(); });
    expect(ok).toBe(true);
    expect(ui.confirm).not.toHaveBeenCalled();
  });

  it('nobody in flight, or an unreadable population: no line, the publish goes on', async () => {
    fleet.fetchWorkflowPopulation.mockResolvedValue(pop({ byRevision: [] }));
    const { result } = renderHook(() => usePopulationOverlay(WF, true));
    await act(async () => { expect(await result.current.confirmJourneyPublish()).toBe(true); });
    fleet.fetchWorkflowPopulation.mockRejectedValue(new Error('population_503'));
    await act(async () => { expect(await result.current.confirmJourneyPublish()).toBe(true); });
    expect(ui.confirm).not.toHaveBeenCalled();
  });
});
