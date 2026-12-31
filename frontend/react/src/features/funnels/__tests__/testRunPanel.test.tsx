/**
 * Campaign Studio FUN-12 — the Test run panel on the funnel page:
 *  1. it offers an outcome choice only for steps that have an outcome rule;
 *  2. Run sends the visitor described (tags, chosen outcomes) and shows the path the
 *     server returned, each stop with how the visitor got there, and the ending;
 *  3. a loop is named at the step where it closes;
 *  4. a failed run says so and shows no stale path; a saved change clears the path;
 *  5. the client sends bare tag names as `utm_*` and outcomes as two id lists.
 *
 * Sabotage-witnessed: offering an outcome for every step reds 1; dropping the
 * `updatedAt` reset reds 4.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import type * as FC from '../funnelsClient.js';
import type { Funnel, TestRunResult } from '../funnelsClient.js';

const api = vi.hoisted(() => ({ testRunFunnel: vi.fn<typeof FC.testRunFunnel>() }));
vi.mock('../funnelsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});
const { FunnelTestRunPanel } = await import('../FunnelTestRunPanel.js');
const { FunnelsError } = await import('../funnelsClient.js');

const FUNNEL: Funnel = {
  funnelId: 'f1', orgId: 'o1', name: 'Summer launch', slug: 'summer-launch', status: 'draft',
  steps: [
    { stepId: 's1', kind: 'landing', pageId: 'p1', name: 'Welcome', routing: [{ when: { utm: { key: 'source', value: 'partner' } }, goto: 's3' }] },
    { stepId: 's2', kind: 'sales', pageId: 'p1', routing: [{ when: { outcome: 'declined' }, goto: 's1' }] },
    { stepId: 's3', kind: 'thankyou', pageId: 'p1' },
  ],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const DONE: TestRunResult = {
  end: 'complete',
  path: [
    { stepId: 's1', position: 1, kind: 'landing', name: 'Welcome', pageId: 'p1', arrivedBy: 'start' },
    { stepId: 's3', position: 3, kind: 'thankyou', pageId: 'p1', arrivedBy: 'rule', rule: 1 },
  ],
};
const LOOP: TestRunResult = {
  end: 'loop', loopStepId: 's1',
  path: [
    { stepId: 's1', position: 1, kind: 'landing', name: 'Welcome', pageId: 'p1', arrivedBy: 'start' },
    { stepId: 's2', position: 2, kind: 'sales', pageId: 'p1', arrivedBy: 'order', outcome: 'declined' },
  ],
};

beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

describe('FUN-12 — the Test run panel', () => {
  it('offers an outcome only for a step that has an outcome rule', () => {
    render(<FunnelTestRunPanel orgId="o1" funnel={FUNNEL} />);
    expect(screen.getByLabelText('Outcome of “Sales”')).toBeTruthy();
    expect(screen.queryByLabelText('Outcome of “Welcome”')).toBeNull();
    expect(screen.queryByLabelText('Outcome of “Thank you”')).toBeNull();
  });

  it('sends the visitor described and shows the path with how each stop was reached', async () => {
    api.testRunFunnel.mockResolvedValue(DONE);
    render(<FunnelTestRunPanel orgId="o1" funnel={FUNNEL} />);
    fireEvent.change(screen.getByLabelText('Link tag: source'), { target: { value: 'partner' } });
    fireEvent.change(screen.getByLabelText('Outcome of “Sales”'), { target: { value: 'accepted' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run test' }));
    await waitFor(() => expect(api.testRunFunnel).toHaveBeenCalledWith('o1', 'f1', { utm: { source: 'partner' }, outcomes: { s2: 'accepted' } }));
    const stops = (await screen.findByRole('list', { name: 'Path for this visitor' })).querySelectorAll('li');
    expect([...stops].map((li) => li.textContent)).toEqual([
      'Step 1 · Welcome — the first step',
      'Step 3 · Thank you — sent here by rule 1 of the step before',
    ]);
    expect(screen.getByText('The visitor finishes the funnel.')).toBeTruthy();
  });

  it('names the step where a loop closes, and what the visitor said on the way', async () => {
    api.testRunFunnel.mockResolvedValue(LOOP);
    render(<FunnelTestRunPanel orgId="o1" funnel={FUNNEL} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run test' }));
    expect(await screen.findByText('The visitor comes back to step 1 (Welcome) and would never finish.')).toBeTruthy();
    expect(screen.getByText('Step 2 · Sales — next step in order; this visitor declined')).toBeTruthy();
  });

  it('marks a stop whose rules by answer or device the test does not cover', async () => {
    api.testRunFunnel.mockResolvedValue({ ...DONE, path: DONE.path.map((p, i) => (i === 0 ? { ...p, untestedRules: true } : p)) });
    render(<FunnelTestRunPanel orgId="o1" funnel={FUNNEL} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run test' }));
    expect(await screen.findAllByText(/The test does not cover them/)).toHaveLength(1);
  });

  it('a failed run says so with no path; a saved change clears a shown path', async () => {
    api.testRunFunnel.mockResolvedValueOnce(DONE);
    const { rerender } = render(<FunnelTestRunPanel orgId="o1" funnel={FUNNEL} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run test' }));
    await screen.findByText('The visitor finishes the funnel.');
    rerender(<FunnelTestRunPanel orgId="o1" funnel={{ ...FUNNEL, updatedAt: '2026-01-02T00:00:00.000Z' }} />);
    await waitFor(() => expect(screen.queryByText('The visitor finishes the funnel.')).toBeNull());

    api.testRunFunnel.mockRejectedValueOnce(new FunnelsError('boom', 500));
    fireEvent.click(screen.getByRole('button', { name: 'Run test' }));
    expect(await screen.findByText('The test run could not be done. Try again.')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Path for this visitor' })).toBeNull();
  });

  it('the client sends bare tags as utm_* and outcomes as two lists of step ids', async () => {
    const orig = await vi.importActual<typeof FC>('../funnelsClient.js');
    const transport = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify(DONE), { status: 200 }));
    vi.stubGlobal('fetch', transport);
    try {
      expect(await orig.testRunFunnel('o 1', 'f/1', { utm: { source: ' partner ', medium: '' }, outcomes: { a: 'accepted', b: 'declined', c: 'accepted' } })).toEqual(DONE);
      const url = new URL(String(transport.mock.calls[0]?.[0]), 'https://host.example');
      expect(url.pathname.endsWith('/funnels/orgs/o%201/funnels/f%2F1/test-run')).toBe(true);
      expect(Object.fromEntries(url.searchParams)).toEqual({ utm_source: 'partner', accepted: 'a,c', declined: 'b' });
      await orig.testRunFunnel('o1', 'f1', {});
      expect(String(transport.mock.calls[1]?.[0]).endsWith('/funnels/f1/test-run')).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });
});
