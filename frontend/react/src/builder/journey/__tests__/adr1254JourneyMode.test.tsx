/**
 * ADR 1254 P0 — journey mode's gate and its two lazy surfaces.
 *
 * F3: the mode is on only for a journey (an enroll node) with the
 * `campaign-journeys` feature resolved ON. Toggle off, or still loading: the
 * slots render nothing AND never import the lazy modules (the module factories
 * below count imports), so no journey chunk loads and nothing fetches.
 * F4: the Entry panel lists THIS workflow's bindings, pauses and resumes through
 * the bindings client, and says a failed read (never "no triggers").
 * F5: the footer reads the longest path's wait.
 *
 * Sabotage that reds this file: dropping the `useJourneyMode()` check from a
 * slot (the import counter moves with the toggle off); treating `loading` as on;
 * rendering the empty line on a failed read; listing another workflow's binding.
 *
 * unique-kill: frontend/react/src/builder/journey/JourneySlots.tsx — a journey slot rendering or lazily importing its surface without the useJourneyMode check, or with loading read as on
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
const access = vi.hoisted(() => ({ value: { enabled: true, loading: false } as { enabled: boolean; loading: boolean } }));
const imports = vi.hoisted(() => ({ entry: 0, footer: 0 }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => {
  const { makeFeatureAccess } = await import('../../../featureToggles/__testing__/makeFeatureAccess.js');
  return {
    ...(await orig<typeof import('../../../featureToggles/FeatureAccessContext.js')>()),
    useFeatureAccess: () => makeFeatureAccess(access.value),
  };
});
vi.mock('../JourneyEntryPanel.js', async (orig) => { imports.entry += 1; return orig(); });
vi.mock('../JourneyDurationFooter.js', async (orig) => { imports.footer += 1; return orig(); });

type HostClient = typeof import('../../../client/hostEventBindingsClient.js');
const host = vi.hoisted(() => ({
  listHostEventBindings: vi.fn<HostClient['listHostEventBindings']>(),
  setHostEventBindingEnabled: vi.fn<HostClient['setHostEventBindingEnabled']>(),
}));
vi.mock('../../../client/hostEventBindingsClient.js', async (orig) => ({
  ...(await orig<HostClient>()),
  listHostEventBindings: host.listHostEventBindings,
  setHostEventBindingEnabled: host.setHostEventBindingEnabled,
}));

const { JourneyEntrySlot, JourneyDurationSlot } = await import('../JourneySlots.js');
const { useBuilderStore } = await import('../../store/builderStore.js');

const WF = 'wf.journey-test';
const binding = (id: string, workflowId: string, enabled = true) => ({
  bindingId: id, tenantId: 't', eventType: 'host.crm.contact.created', workflowId, enabled,
  createdBy: 'u', createdAt: '2026-12-18T00:00:00Z', updatedAt: '2026-12-18T00:00:00Z',
});
function setCanvas(journey: boolean): void {
  useBuilderStore.setState({
    workflowId: WF,
    nodes: [
      ...(journey ? [{ id: 'enroll', kind: 'feature.campaign-journeys.nodes.enroll', name: 'Enroll', position: { x: 0, y: 0 }, config: {}, inputs: { journeyId: 'j' } }] : []),
      { id: 'cap', kind: 'feature.campaign-journeys.nodes.frequency-gate', name: 'Cap', position: { x: 0, y: 0 }, config: {}, inputs: { maxSends: 2, windowDays: 7 } },
      { id: 'wait', kind: 'feature.campaign-journeys.nodes.wait', name: 'Wait', position: { x: 0, y: 0 }, config: { mode: 'duration', seconds: 259_200 } },
    ],
    edges: [{ id: 'e1', source: 'cap', sourcePort: 'out', target: 'wait', targetPort: 'in' }],
  });
}
const view = (): ReturnType<typeof render> => render(<MemoryRouter><JourneyEntrySlot /><JourneyDurationSlot /></MemoryRouter>);

beforeEach(() => {
  imports.entry = 0; imports.footer = 0;
  access.value = { enabled: true, loading: false };
  host.listHostEventBindings.mockReset().mockResolvedValue([binding('b1', WF), binding('b-other', 'wf.other')]);
  host.setHostEventBindingEnabled.mockReset().mockImplementation(async (id, enabled) => ({ ...binding(id, WF), enabled }));
});
afterEach(cleanup);

describe('F3 — the gate: nothing loads outside journey mode', () => {
  it('toggle OFF: renders nothing, imports nothing, fetches nothing', async () => {
    access.value = { enabled: false, loading: false };
    setCanvas(true);
    const { container } = view();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(container.textContent).toBe('');
    expect(imports).toEqual({ entry: 0, footer: 0 });
    expect(host.listHostEventBindings).not.toHaveBeenCalled();
  });

  it('toggle still LOADING: off', async () => {
    access.value = { enabled: true, loading: true };
    setCanvas(true);
    view();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(imports).toEqual({ entry: 0, footer: 0 });
  });

  it('toggle ON but not a journey (no enroll node): off', async () => {
    setCanvas(false);
    view();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(imports).toEqual({ entry: 0, footer: 0 });
  });

  it('toggle ON and a journey: both modules load', async () => {
    setCanvas(true);
    view();
    expect(await screen.findByText('Entry')).toBeTruthy();
    expect(imports.entry).toBe(1);
    expect(imports.footer).toBe(1);
  });
});

describe('F4 — the Entry panel', () => {
  it('lists only this workflow\'s bindings, and the caps read-only', async () => {
    setCanvas(true);
    view();
    expect(await screen.findByRole('button', { name: 'Pause entry' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /entry$/ })).toHaveLength(1); // b-other is not listed
    expect(screen.getByText('At most 2 sends in 7 days per contact.')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Event bindings page/ }).getAttribute('href')).toBe('/event-bindings');
  });

  it('pause and resume call the client', async () => {
    setCanvas(true);
    view();
    const pause = await screen.findByRole('button', { name: 'Pause entry' });
    // The server answers the post-toggle re-read with the paused binding.
    host.listHostEventBindings.mockResolvedValue([binding('b1', WF, false)]);
    fireEvent.click(pause);
    await waitFor(() => expect(host.setHostEventBindingEnabled).toHaveBeenCalledWith('b1', false));
    host.setHostEventBindingEnabled.mockClear();
    fireEvent.click(await screen.findByRole('button', { name: 'Resume entry' }));
    await act(async () => { await Promise.resolve(); });
    expect(host.setHostEventBindingEnabled).toHaveBeenCalledWith('b1', true);
  });

  it('a failed read says so, with a retry — never "no event starts this journey"', async () => {
    host.listHostEventBindings.mockRejectedValueOnce(new Error('bindings_500')).mockResolvedValue([]);
    setCanvas(true);
    view();
    expect(await screen.findByText(/bindings_500/)).toBeTruthy();
    expect(screen.queryByText('No event starts this journey yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No event starts this journey yet.')).toBeTruthy();
  });
});

describe('F5 — the duration footer', () => {
  it('reads the longest path\'s wait', async () => {
    setCanvas(true);
    view();
    expect(await screen.findByText('Longest path waits 3 days')).toBeTruthy();
  });
});
