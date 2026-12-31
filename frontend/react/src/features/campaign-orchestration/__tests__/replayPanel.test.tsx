/**
 * ADR 0960 D4 — "Replay this run" in the campaign cockpit.
 *
 *   - replay calls the existing :fork in REPLAY mode (never branch), once per
 *     click, then says whether the replay matched (only `run.started` differs);
 *   - a divergence names the step;
 *   - an unfinished run cannot be replayed yet;
 *   - AGT-04: a branch fork is offered now that ADR 0942 D10.4 makes it
 *     attended. A failed run resumes from the failed step (`resumePointOf` cuts
 *     before the step's FIRST attempt); any run links
 *     to its run page to fork from another step.
 *
 * Sabotage (run 2026-10-20): `mode: 'replay'` → `'branch'` reds "replay calls…";
 * `replayMatched` returning true unconditionally reds "a divergence names the
 * step". The second click is blocked twice (the button disables while running,
 * and an in-flight ref); removing the ref alone stays green — measured, so the
 * ref is the second guard, not the witnessed one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { RunEventDoc } from '@openwop/openwop';

const h = vi.hoisted(() => ({ fork: vi.fn(), getRun: vi.fn(), diff: vi.fn(), withheld: false, poll: vi.fn(), confirm: vi.fn() }));
vi.mock('../../../ui/confirm.js', () => ({ confirm: (...a: unknown[]) => h.confirm(...a) }));
vi.mock('../../../client/runsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), forkRun: h.fork, getRun: h.getRun, pollEvents: (...a: unknown[]) => h.poll(...a), bound: async (id: string) => id }));

import { ReplayPanel, replayMatched, resumePointOf } from '../ReplayPanel.js';

const event = (type: string, runId: string, sequence = 0): RunEventDoc => ({ eventId: `${runId}-${sequence}`, runId, type, payload: {}, timestamp: '2026-10-20T10:00:00.000Z', sequence, schemaVersion: 1 });
const START = { aEvent: event('run.started', 'r1'), bEvent: event('run.started', 'f1') };

/** Answers `:diff` as the host does: the body from `h.diff`, and the header when the results are withheld. */
async function hostFetch(input: RequestInfo | URL): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  const m = /\/runs\/([^/:?]+):diff\?against=([^&]+)$/.exec(url);
  if (!m) throw new Error(`unexpected request: ${url}`);
  return new Response(JSON.stringify(await h.diff(m[1], m[2])), { headers: { 'content-type': 'application/json', ...(h.withheld ? { 'X-Run-Results-Withheld': 'true' } : {}) } });
}

beforeEach(() => {
  h.withheld = false;
  vi.stubGlobal('fetch', vi.fn(hostFetch));
  for (const f of [h.fork, h.getRun, h.diff, h.poll, h.confirm]) f.mockReset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  h.fork.mockResolvedValue({ runId: 'f1', sourceRunId: 'r1' });
  h.getRun.mockResolvedValue({ status: 'completed' });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const mount = (status = 'completed') => render(<MemoryRouter><ReplayPanel runId="r1" runStatus={status} /></MemoryRouter>);

describe('ReplayPanel', () => {
  it('replay calls the existing :fork in replay mode, once per click, and says it matched', async () => {
    h.diff.mockResolvedValue({ a: 'r1', b: 'f1', divergedAtSeq: 0, eventDiffs: [{ seq: 0, op: 'changed', ...START }], stateDiff: {} });
    mount();
    const btn = screen.getByRole('button', { name: 'Replay this run' });
    fireEvent.click(btn);
    fireEvent.click(btn);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(await screen.findByText(/The replay matched/)).toBeTruthy();
    expect(h.fork).toHaveBeenCalledTimes(1);
    expect(h.fork).toHaveBeenCalledWith('r1', { fromSeq: 0, mode: 'replay' });
    expect(h.diff).toHaveBeenCalledWith('r1', 'f1');
    expect(screen.getByRole('link', { name: 'Open the replay' }).getAttribute('href')).toBe('/runs/f1');
  });

  it('withheld results: the steps match, and the panel never says the results do', async () => {
    h.withheld = true;
    h.diff.mockResolvedValue({ a: 'r1', b: 'f1', divergedAtSeq: null, eventDiffs: [], stateDiff: {} });
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Replay this run' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    const said = await screen.findByText(/The steps match\. Their results aren't visible to you\./);
    expect([...(said.closest('.alert')?.classList ?? [])], 'an info notice, not a green match').toContain('info');
    expect(screen.queryByText(/The replay matched/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Open the replay' }).getAttribute('href')).toBe('/runs/f1');
  });

  it('switching runs while a fork is being created stops the obsolete poll', async () => {
    let finish!: (value: { runId: string }) => void;
    h.fork.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const { rerender } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Replay this run' }));
    rerender(<MemoryRouter><ReplayPanel runId="r2" runStatus="completed" /></MemoryRouter>);
    await act(async () => { finish({ runId: 'old-fork' }); await vi.advanceTimersByTimeAsync(1_500); });
    expect(h.getRun).not.toHaveBeenCalled();
    expect(h.diff).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Open the replay' })).toBeNull();
  });

  it('a divergence names the step', async () => {
    h.diff.mockResolvedValue({ a: 'r1', b: 'f1', divergedAtSeq: 4, eventDiffs: [{ seq: 0, op: 'changed', ...START }, { seq: 4, op: 'changed', aEvent: event('node.completed', 'r1', 4), bEvent: event('node.completed', 'f1', 4) }], stateDiff: {} });
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Replay this run' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(await screen.findByText(/differs from the original from step 4/)).toBeTruthy();
  });

  it('an unfinished run cannot be replayed yet; forking from a step opens the run page', () => {
    mount('waiting-approval');
    expect((screen.getByRole('button', { name: 'Replay this run' }) as HTMLButtonElement).disabled).toBe(true);
    const branch = screen.getByRole('link', { name: 'Fork from a step' });
    expect(branch.getAttribute('href')).toBe('/runs/r1');
    expect(document.getElementById(branch.getAttribute('aria-describedby') ?? '')?.textContent).toMatch(/asks for approval again/);
    expect(screen.queryByRole('button', { name: 'Resume from the failed step' }), 'only a failed run resumes').toBeNull();
    cleanup();
    mount('completed');
    expect(screen.queryByRole('button', { name: 'Resume from the failed step' }), 'a completed run has nothing to resume').toBeNull();
  });

  // AGT-04 — the resume point.
  const ev = (type: string, sequence: number, nodeId?: string) => ({ type, sequence, ...(nodeId ? { nodeId } : {}) });
  it('resumePointOf cuts before the failed step and keeps the finished ones', () => {
    expect(resumePointOf([ev('run.started', 0), ev('node.started', 1, 'brief'), ev('node.completed', 2, 'brief'), ev('node.started', 3, 'draft'), ev('node.failed', 4, 'draft'), ev('run.failed', 5)]))
      .toEqual({ fromSeq: 3, nodeId: 'draft' });
    // Out of order input is read in sequence order.
    expect(resumePointOf([ev('node.failed', 4, 'draft'), ev('node.started', 3, 'draft'), ev('node.completed', 2, 'brief'), ev('node.started', 1, 'brief')]))
      .toEqual({ fromSeq: 3, nodeId: 'draft' });
    // Nothing failed: no resume point.
    expect(resumePointOf([ev('node.started', 1, 'a'), ev('node.completed', 2, 'a')])).toBeNull();
  });

  it("resumePointOf cuts before a retried step's FIRST attempt, so the fork does not restore it as failed", () => {
    expect(resumePointOf([ev('node.started', 1, 'a'), ev('node.completed', 2, 'a'), ev('node.started', 3, 'b'), ev('node.failed', 4, 'b'), ev('node.started', 5, 'b'), ev('node.failed', 6, 'b')]))
      .toEqual({ fromSeq: 3, nodeId: 'b' });
    // A reinvoke after a suspension continues the open attempt; it is not a new one.
    expect(resumePointOf([ev('node.started', 1, 'gate'), ev('node.suspended', 2, 'gate'), ev('node.started', 3, 'gate'), ev('node.failed', 4, 'gate')]))
      .toEqual({ fromSeq: 1, nodeId: 'gate' });
  });

  it('resumePointOf: of two failed steps the earlier cut wins; a step that succeeded earlier (a loop) has no safe cut', () => {
    expect(resumePointOf([ev('node.started', 1, 'x'), ev('node.started', 2, 'y'), ev('node.failed', 3, 'y'), ev('node.failed', 4, 'x')]))
      .toEqual({ fromSeq: 1, nodeId: 'x' });
    expect(resumePointOf([ev('node.started', 1, 'loop'), ev('node.completed', 2, 'loop'), ev('node.started', 3, 'loop'), ev('node.failed', 4, 'loop')])).toBeNull();
    // A failure the log never saw start: no point to cut before.
    expect(resumePointOf([ev('node.started', 1, 'a'), ev('node.completed', 2, 'a'), ev('node.failed', 3, 'b')])).toBeNull();
  });

  it('a failed run resumes as a branch fork from the failed step, after a confirm that says approvals ask again', async () => {
    h.poll.mockImplementation(async (_runId: string, after: number) => after < 0
      ? { events: [ev('run.started', 0), ev('node.started', 1, 'brief'), ev('node.completed', 2, 'brief')], lastSequence: 5 }
      : { events: after < 5 ? [ev('node.started', 3, 'draft'), ev('node.failed', 4, 'draft'), ev('run.failed', 5)] : [], lastSequence: 5 });
    h.confirm.mockResolvedValue(true);
    h.fork.mockResolvedValue({ runId: 'b1', sourceRunId: 'r1' });
    mount('failed');
    const btn = screen.getByRole('button', { name: 'Resume from the failed step' });
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(await screen.findByText(/Resumed as a new run from step “draft”/)).toBeTruthy();
    expect(h.poll.mock.calls.map((c) => c[1]), 'reads the whole log, page by page, from the start').toEqual([-1, 2]);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(String((h.confirm.mock.calls[0]![0] as { body: string }).body)).toMatch(/“draft”.*asks for approval again/);
    expect(h.fork).toHaveBeenCalledTimes(1);
    expect(h.fork).toHaveBeenCalledWith('r1', { fromSeq: 3, mode: 'branch' });
    expect(screen.getByRole('link', { name: 'Open the new run' }).getAttribute('href')).toBe('/runs/b1?from=r1');
  });

  it('a declined confirm forks nothing; a run with no resume point says so; a refused fork shows why', async () => {
    h.poll.mockResolvedValue({ events: [], lastSequence: -1 });
    h.poll.mockResolvedValueOnce({ events: [ev('node.started', 1, 'a'), ev('node.failed', 2, 'a')], lastSequence: 2 });
    h.confirm.mockResolvedValue(false);
    mount('failed');
    fireEvent.click(screen.getByRole('button', { name: 'Resume from the failed step' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(h.fork).not.toHaveBeenCalled();
    expect(screen.queryByText(/Resumed as a new run/)).toBeNull();

    h.poll.mockResolvedValueOnce({ events: [ev('node.started', 1, 'a'), ev('node.completed', 2, 'a')], lastSequence: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Resume from the failed step' }));
    expect(await screen.findByText(/has no step it can resume from/)).toBeTruthy();
    expect(h.confirm).toHaveBeenCalledTimes(1);

    h.poll.mockResolvedValueOnce({ events: [ev('node.started', 1, 'a'), ev('node.failed', 2, 'a')], lastSequence: 2 });
    h.confirm.mockResolvedValue(true);
    h.fork.mockRejectedValue(new Error('You need permission to start runs.'));
    fireEvent.click(screen.getByRole('button', { name: 'Resume from the failed step' }));
    expect(await screen.findByText(/could not be resumed: You need permission to start runs\./)).toBeTruthy();
  });

  it('replayMatched: only run.started may differ, and the end states must agree', () => {
    expect(replayMatched({ a: 'a', b: 'b', divergedAtSeq: 0, eventDiffs: [{ seq: 0, op: 'changed', ...START }], stateDiff: {} })).toBe(true);
    expect(replayMatched({ a: 'a', b: 'b', divergedAtSeq: 0, eventDiffs: [{ seq: 0, op: 'changed', ...START }], stateDiff: { status: 'x' } })).toBe(false);
  });
});
