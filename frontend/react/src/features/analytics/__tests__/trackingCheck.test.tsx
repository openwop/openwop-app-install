/**
 * unique-kill: frontend/react/src/features/analytics/TrackingCheck.tsx — a failed tracking read shown as nothing yet, or a signal with no arrival marked as arrived
 *
 * Campaign Studio ANL-06 — the tracking check card.
 *
 * Sabotage (TrackingCheck.tsx), one at a time: showing a failed read as "nothing
 * yet" reds 3; saying "no … has been recorded" when older events were purged reds 2;
 * marking a signal with no arrival as arrived reds 1; not re-reading on "Check
 * again" reds 4; reading on mount reds all four.
 *
 * ADR 1282 (ANL-01) — the event list beside it (EventDefinitions.tsx), cases 5–10: what
 * the list shows and to whom; adding and versioning; a peer's newer version reported,
 * not overwritten; strict mode asked before, and refused for a non-admin; retiring;
 * a failed read with a retry; the history of one event.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type * as Client from '../analyticsClient.js';

const getTrackingCheck = vi.fn<typeof Client.getTrackingCheck>();
const getEventDefinitions = vi.fn<typeof Client.getEventDefinitions>();
const getEventDefinitionVersions = vi.fn<typeof Client.getEventDefinitionVersions>();
const saveEventDefinition = vi.fn<typeof Client.saveEventDefinition>();
const retireEventDefinition = vi.fn<typeof Client.retireEventDefinition>();
const setEventListStrict = vi.fn<typeof Client.setEventListStrict>();
vi.mock('../analyticsClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getTrackingCheck: (...a: Parameters<typeof Client.getTrackingCheck>) => getTrackingCheck(...a),
  getEventDefinitions: (...a: Parameters<typeof Client.getEventDefinitions>) => getEventDefinitions(...a),
  getEventDefinitionVersions: (...a: Parameters<typeof Client.getEventDefinitionVersions>) => getEventDefinitionVersions(...a),
  saveEventDefinition: (...a: Parameters<typeof Client.saveEventDefinition>) => saveEventDefinition(...a),
  retireEventDefinition: (...a: Parameters<typeof Client.retireEventDefinition>) => retireEventDefinition(...a),
  setEventListStrict: (...a: Parameters<typeof Client.setEventListStrict>) => setEventListStrict(...a),
}));
const access = vi.hoisted(() => ({ scopes: ['workspace:read'] as string[] }));
vi.mock('../../../client/useEffectiveAccess.js', () => ({ useOrgEffectiveAccess: () => ({ scopes: access.scopes }) }));
const confirmMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../../ui/confirm.js', () => ({ confirm: confirmMock }));
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), withAction: vi.fn() }));
vi.mock('../../../ui/toast.js', () => ({ toast: toastMock }));
const { TrackingCheck } = await import('../TrackingCheck.js');
const { EventDefinitions } = await import('../EventDefinitions.js');
const { EventDefinitionError } = await import('../analyticsClient.js');

const row = (signal: string): HTMLElement => document.querySelector(`[data-signal="${signal}"]`) as HTMLElement;
const mountAndRun = (): void => {
  render(<TrackingCheck orgId="org:1" />);
  expect(getTrackingCheck).not.toHaveBeenCalled(); // nothing is read until asked
  fireEvent.click(screen.getByRole('button', { name: 'Run the check' }));
};

// Every case sets its own answer. `mockClear`, not `mockReset` in a beforeEach: with
// the latter this file's rejected read surfaced as the test's own error.
afterEach(() => { cleanup(); getTrackingCheck.mockClear(); });

describe('ANL-06 — TrackingCheck', () => {
  it('1. each signal says whether it arrived, and what to do when it has not', async () => {
    getTrackingCheck.mockResolvedValue({
      signals: [
        { signal: 'pageview', lastAt: new Date(Date.now() - 3 * 60_000).toISOString(), count: 1204 },
        { signal: 'form', lastAt: null, count: 0 },
        { signal: 'purchase', lastAt: null, count: 0 },
      ],
      retainedSince: null,
    });
    mountAndRun();
    await waitFor(() => expect(row('pageview')).toBeTruthy());
    expect(getTrackingCheck).toHaveBeenCalledWith('org:1');
    expect(row('pageview').getAttribute('data-arrived')).toBe('yes');
    expect(row('pageview').textContent).toContain('Arrived');
    expect(row('pageview').textContent).toContain('1,204 kept in all.');
    expect(row('form').getAttribute('data-arrived')).toBe('no');
    expect(row('form').textContent).toContain('Nothing yet');
    expect(row('form').textContent).toContain('Submit a published form to test it.');
    expect(row('purchase').textContent).toContain('Complete a test purchase to test it.');
  });

  it('2. when older events were removed, a missing signal is "none since", not "never"', async () => {
    getTrackingCheck.mockResolvedValue({
      signals: [{ signal: 'pageview', lastAt: null, count: 0 }, { signal: 'form', lastAt: null, count: 0 }, { signal: 'purchase', lastAt: null, count: 0 }],
      retainedSince: '2026-06-15T12:00:00.000Z',
    });
    mountAndRun();
    await waitFor(() => expect(row('form')).toBeTruthy());
    for (const s of ['pageview', 'form', 'purchase']) {
      expect(row(s).textContent, s).toMatch(/None since .*2026.*Older events were removed/);
      expect(row(s).textContent, s).not.toContain('has been recorded');
    }
  });

  it('3. a failed read is said, and is never shown as nothing arrived', async () => {
    getTrackingCheck.mockImplementation(async () => { throw new Error('down'); });
    mountAndRun();
    // On screen and in the announcement, so more than one match is expected.
    expect((await screen.findAllByText(/Could not read the tracking check/)).length).toBeGreaterThan(0);
    expect(document.querySelector('[data-signal]')).toBeNull();
    expect(screen.queryByText('Nothing yet')).toBeNull();
  });

  it('4. "Check again" reads it again', async () => {
    getTrackingCheck.mockResolvedValue({ signals: [{ signal: 'pageview', lastAt: null, count: 0 }, { signal: 'form', lastAt: null, count: 0 }, { signal: 'purchase', lastAt: null, count: 0 }], retainedSince: null });
    mountAndRun();
    await waitFor(() => expect(row('form')).toBeTruthy());
    getTrackingCheck.mockResolvedValue({ signals: [{ signal: 'pageview', lastAt: null, count: 0 }, { signal: 'form', lastAt: new Date().toISOString(), count: 1 }, { signal: 'purchase', lastAt: null, count: 0 }], retainedSince: null });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(row('form')?.getAttribute('data-arrived')).toBe('yes'));
    expect(getTrackingCheck).toHaveBeenCalledTimes(2);
    expect(row('form').textContent).toContain('1 kept in all.');
  });
});

// ── ADR 1282 (ANL-01) — the event list ───────────────────────────────────────
const LIMITS = { name: 100, description: 500, props: 20, propName: 64, definitions: 200, versions: 50 };
const signup = { nameKey: 'signup', name: 'Signup', category: 'form' as const, description: 'Account created', props: [{ name: 'plan', type: 'string' as const, required: true }], version: 2, status: 'active' as const, createdAt: '2026-12-01T00:00:00.000Z' };
const VIEW = (over: Partial<Client.EventDefinitionsView> = {}): Client.EventDefinitionsView => ({
  definitions: [signup],
  builtIn: [{ nameKey: 'form.submitted', name: 'form.submitted', category: 'form', description: 'd', props: [], note: 'server' }, { nameKey: 'cta.clicked', name: 'cta.clicked', category: 'page', description: 'd', props: [], note: 'beacon' }],
  customerData: [{ eventType: 'order.shipped', version: 3 }],
  customerDataUnavailable: false,
  strict: false,
  problems: [
    { nameKey: 'mystery', name: 'Mystery', unlisted: 4, retired: 0, mismatch: 0, refused: 0, lastSeen: new Date(Date.now() - 60_000).toISOString() },
    { nameKey: 'signup', name: 'signup', unlisted: 0, retired: 0, mismatch: 2, refused: 1, lastSeen: new Date(Date.now() - 60_000).toISOString(), lastMissing: ['plan'] },
  ],
  limits: LIMITS,
  ...over,
});
const resetEvents = (): void => {
  for (const f of [getEventDefinitions, getEventDefinitionVersions, saveEventDefinition, retireEventDefinition, setEventListStrict]) f.mockReset();
  confirmMock.mockReset(); confirmMock.mockResolvedValue(true);
  for (const f of Object.values(toastMock)) f.mockReset();
};
const openList = (): void => {
  expect(getEventDefinitions).not.toHaveBeenCalled(); // nothing is read until opened
  fireEvent.click(screen.getByRole('button', { name: 'Show the list' }));
};
const definitionRow = (k: string): HTMLElement => document.querySelector(`[data-definition="${k}"]`) as HTMLElement;
const problemRow = (k: string): HTMLElement => document.querySelector(`[data-problem="${k}"]`) as HTMLElement;

describe('ANL-01 — EventDefinitions', () => {
  afterEach(() => { cleanup(); resetEvents(); access.scopes = ['workspace:read']; });

  it('5. a reader sees the list, the problems, the built-ins and the customer-data types, and no edit controls', async () => {
    getEventDefinitions.mockResolvedValue(VIEW());
    render(<EventDefinitions orgId="org:1" />);
    openList();
    await waitFor(() => expect(definitionRow('signup')).toBeTruthy());
    expect(getEventDefinitions).toHaveBeenCalledWith('org:1');
    expect(definitionRow('signup').textContent).toContain('Signup');
    expect(definitionRow('signup').textContent).toContain('v2');
    expect(definitionRow('signup').textContent).toContain('plan: text (required)');
    expect(definitionRow('signup').textContent).toContain('Form');
    expect(problemRow('mystery').textContent).toContain('4 not on the list');
    expect(problemRow('signup').textContent).toContain('2 did not match');
    expect(problemRow('signup').textContent).toContain('Missing: plan');
    expect(problemRow('signup').textContent).toContain('1 refused');
    expect(screen.getByText('Built in (2)')).toBeTruthy();
    expect(screen.getByText('Customer data (1)')).toBeTruthy();
    expect(screen.getByText('order.shipped')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add event' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit Signup' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add to list' })).toBeNull();
    const strict = screen.getByRole('checkbox', { name: 'Refuse events that are not on the list' }) as HTMLInputElement;
    expect(strict.disabled).toBe(true);
    expect(screen.getByText('Only an admin can change this.')).toBeTruthy();
  });

  it('6. an editor adds an event from a problem row, with a property; the save names version 0 and the list re-reads', async () => {
    access.scopes = ['workspace:read', 'workspace:write'];
    getEventDefinitions.mockResolvedValue(VIEW());
    saveEventDefinition.mockResolvedValue({ ...signup, nameKey: 'mystery', name: 'Mystery', category: 'page', version: 1, props: [{ name: 'seats', type: 'number', required: true }] });
    render(<EventDefinitions orgId="org:1" />);
    openList();
    await waitFor(() => expect(problemRow('mystery')).toBeTruthy());
    // An editor edits the list, but strict mode stays an admin's switch.
    expect((screen.getByRole('checkbox', { name: 'Refuse events that are not on the list' }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText('Only an admin can change this.')).toBeTruthy();
    // Only the unlisted name offers "Add to list"; the defined one does not.
    expect(problemRow('signup').querySelector('button')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add to list' }));
    const name = screen.getByRole('textbox', { name: /event name/i }) as HTMLInputElement;
    expect(name.value).toBe('Mystery');
    expect(name.readOnly).toBe(false);
    fireEvent.change(screen.getByRole('combobox', { name: /category/i }), { target: { value: 'page' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add property' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of property 1' }), { target: { value: ' seats ' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Type of property 1' }), { target: { value: 'number' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'required' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Add event' }));
    await waitFor(() => expect(saveEventDefinition).toHaveBeenCalledTimes(1));
    expect(saveEventDefinition).toHaveBeenCalledWith('org:1', { name: 'Mystery', category: 'page', props: [{ name: 'seats', type: 'number', required: true }] }, 0, undefined);
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Mystery saved as v1.'));
    expect(getEventDefinitions).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('textbox', { name: /event name/i })).toBeNull();
  });

  it('7. editing keeps the name and names the version edited; a peer\'s newer version is reported and the list re-read', async () => {
    access.scopes = ['workspace:read', 'workspace:write'];
    getEventDefinitions.mockResolvedValue(VIEW());
    saveEventDefinition.mockRejectedValue(new EventDefinitionError(409, 'changed', 'version_conflict', undefined, 3));
    render(<EventDefinitions orgId="org:1" />);
    openList();
    await waitFor(() => expect(definitionRow('signup')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit Signup' }));
    expect((screen.getByRole('textbox', { name: /event name/i }) as HTMLInputElement).readOnly).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: /description/i }), { target: { value: 'An account was created' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as v3' }));
    await waitFor(() => expect(saveEventDefinition).toHaveBeenCalledTimes(1));
    expect(saveEventDefinition).toHaveBeenCalledWith('org:1', { name: 'Signup', category: 'form', description: 'An account was created', props: [{ name: 'plan', type: 'string', required: true }] }, 2, 'signup');
    await waitFor(() => expect(screen.getByText(/someone saved this event since you opened it/i)).toBeTruthy());
    expect(getEventDefinitions).toHaveBeenCalledTimes(2);
    // The editor stays open with the user's text: nothing is lost on a conflict.
    expect((screen.getByRole('textbox', { name: /description/i }) as HTMLTextAreaElement).value).toBe('An account was created');
  });

  it('8. strict mode: an admin is asked first; declining changes nothing; a refusal for a non-admin is said', async () => {
    access.scopes = ['workspace:read', 'workspace:write', 'host:members:manage'];
    getEventDefinitions.mockResolvedValue(VIEW());
    render(<EventDefinitions orgId="org:1" />);
    openList();
    const strict = await screen.findByRole('checkbox', { name: 'Refuse events that are not on the list' }) as HTMLInputElement;
    expect(strict.disabled).toBe(false);
    confirmMock.mockResolvedValueOnce(false);
    fireEvent.click(strict);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(setEventListStrict).not.toHaveBeenCalled();
    setEventListStrict.mockResolvedValueOnce(true);
    fireEvent.click(strict);
    await waitFor(() => expect(setEventListStrict).toHaveBeenCalledWith('org:1', true));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Events not on the list are now refused.'));
    setEventListStrict.mockRejectedValueOnce(new EventDefinitionError(403, 'no'));
    fireEvent.click(strict);
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Only an admin can change this setting.'));
    expect(confirmMock).toHaveBeenCalledTimes(3);
  });

  it('9. strict mode is off and locked while the list is empty; when on, the page says events are being refused', async () => {
    access.scopes = ['workspace:read', 'workspace:write', 'host:members:manage'];
    getEventDefinitions.mockResolvedValueOnce(VIEW({ definitions: [], problems: [] }));
    render(<EventDefinitions orgId="org:1" />);
    openList();
    const strict = await screen.findByRole('checkbox', { name: 'Refuse events that are not on the list' }) as HTMLInputElement;
    expect(strict.disabled).toBe(true);
    expect(screen.getByText('Add at least one event before turning this on.')).toBeTruthy();
    expect(screen.getByText('No events listed yet.')).toBeTruthy();
    cleanup();
    getEventDefinitions.mockResolvedValueOnce(VIEW({ strict: true }));
    render(<EventDefinitions orgId="org:1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Show the list' }));
    await waitFor(() => expect(screen.getByText(/events not on the list are being refused/i)).toBeTruthy());
  });

  it('10. retire asks and names the version; a failed read offers a retry; the history lists each version', async () => {
    access.scopes = ['workspace:read', 'workspace:write'];
    getEventDefinitions.mockRejectedValueOnce(new Error('down'));
    render(<EventDefinitions orgId="org:1" />);
    openList();
    await waitFor(() => expect(screen.getByText("The event list didn't load.")).toBeTruthy());
    expect(screen.queryByText('No events listed yet.')).toBeNull();
    getEventDefinitions.mockResolvedValue(VIEW());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(definitionRow('signup')).toBeTruthy());

    retireEventDefinition.mockResolvedValue({ ...signup, version: 3, status: 'retired' });
    fireEvent.click(screen.getByRole('button', { name: 'Retire Signup' }));
    await waitFor(() => expect(retireEventDefinition).toHaveBeenCalledWith('org:1', 'signup', 2));
    expect(confirmMock).toHaveBeenCalledTimes(1);

    getEventDefinitionVersions.mockResolvedValue([{ ...signup, version: 2 }, (({ description: _omit, ...rest }) => ({ ...rest, version: 1, props: [] }))(signup)]);
    fireEvent.click(screen.getByRole('button', { name: 'History of Signup' }));
    await waitFor(() => expect(document.querySelector('[data-version="1"]')).toBeTruthy());
    expect(getEventDefinitionVersions).toHaveBeenCalledWith('org:1', 'signup');
    expect(document.querySelector('[data-version="2"]')?.textContent).toContain('plan: text (required)');
    expect(document.querySelector('[data-version="1"]')?.textContent).toContain('No properties');
  });
});
