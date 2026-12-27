/**
 * ADR 1023 — what the funnel editor tells the person in front of it:
 *  1. A Viewer (no `workspace:write`) is told the page is read-only and is NOT
 *     offered Delete or a live Save (each could only end in a 403); an editor is.
 *  2. A save refused because someone saved first (409 `funnel_changed`, D8) shows
 *     the localized sentence, not the server's English, and reloads the funnel so
 *     the person sees the newer version.
 *  3. Completions no tracked visitor viewed (`unattributed`, D5) are reported as
 *     their own count beside the table, never folded into a rate.
 *
 * Sabotage-witnessed: dropping `!orgAccess.canWrite` from `locked` (1), dropping
 * the `isStaleEdit` reload (2), and removing the unattributed note (3) each turn
 * their case red. ADR 1322 D3: dropping the not-measured note reds its case 1.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type * as FC from '../funnelsClient.js';
import type { Funnel, FunnelStats } from '../funnelsClient.js';
import type * as CC from '../../cms/cmsClient.js';
import type { Page } from '../../cms/cmsClient.js';

const access = vi.hoisted(() => ({ useFeatureAccess: vi.fn() }));
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({ useFeatureAccess: access.useFeatureAccess }));

const who = vi.hoisted(() => ({ scopes: ['workspace:read', 'workspace:write'] as string[] }));
vi.mock('../../../client/accessClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, getEffectiveAccess: vi.fn(async () => ({ roles: ['member'], scopes: who.scopes, basis: 'member' as const })) };
});

const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('../../../ui/toast.js', () => ({ toast: toasts }));

const EMPTY_STATS: FunnelStats = { funnelId: 'f1', steps: [], days: [], eventWindow: 30, rebuiltAt: null };
const api = vi.hoisted(() => ({
  listOrgs: vi.fn<typeof FC.listOrgs>(),
  getFunnel: vi.fn<typeof FC.getFunnel>(),
  getFunnelStats: vi.fn<typeof FC.getFunnelStats>(),
  getFunnelSplitStats: vi.fn<typeof FC.getFunnelSplitStats>(),
  deleteFunnel: vi.fn<typeof FC.deleteFunnel>(),
  updateFunnel: vi.fn<typeof FC.updateFunnel>(),
  listFunnels: vi.fn<typeof FC.listFunnels>(),
}));
vi.mock('../funnelsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});
const cms = vi.hoisted(() => ({ listPages: vi.fn<typeof CC.listPages>() }));
vi.mock('../../cms/cmsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...cms };
});
vi.mock('../../custom-domains/domainsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, listDomains: vi.fn(async () => []) };
});

vi.mock('../FunnelArchitectPanel.js', () => ({ FunnelArchitectPocket: () => <div data-testid="architect-pocket" /> }));

const { FunnelDetailPage } = await import('../FunnelDetailPage.js');
const { FunnelsError } = await import('../funnelsClient.js');
const { FunnelsPage } = await import('../FunnelsPage.js');

const FUNNEL: Funnel = {
  funnelId: 'f1', orgId: 'o1', name: 'Summer launch', slug: 'summer-launch', status: 'draft',
  steps: [{ stepId: 's1', kind: 'landing', pageId: 'p1', name: 'Welcome' }],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const LANDING: Page = { pageId: 'p1', title: 'Landing', slug: 'landing', status: 'published', sections: [], version: 1, updatedAt: '2026-01-01T00:00:00.000Z' };

const view = (tab?: 'results'): void => {
  render(
    <MemoryRouter initialEntries={[tab ? `/funnels/f1?tab=${tab}` : '/funnels/f1']}>
      <Routes><Route path="/funnels/:funnelId" element={<FunnelDetailPage />} /></Routes>
    </MemoryRouter>,
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  who.scopes = ['workspace:read', 'workspace:write'];
  access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
  api.listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Acme' }]);
  api.getFunnel.mockResolvedValue(FUNNEL);
  api.getFunnelStats.mockResolvedValue(EMPTY_STATS);
  api.updateFunnel.mockResolvedValue(FUNNEL);
  cms.listPages.mockResolvedValue([LANDING]);
  api.listFunnels.mockResolvedValue([FUNNEL]);
});
afterEach(cleanup);

describe('ADR 1023 — the funnel editor', () => {
  it('a Viewer is told the page is read-only and gets no Delete and no live Save', async () => {
    who.scopes = ['workspace:read'];
    view();
    expect(await screen.findByText(/funnels are read-only for you/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^delete$/i })).toBeNull();
    expect((screen.getByRole('button', { name: /save steps/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('an editor gets Delete and a live Save, and no read-only notice (positive control)', async () => {
    view();
    expect(await screen.findByRole('button', { name: /^delete$/i })).toBeTruthy();
    await waitFor(() => expect((screen.getByRole('button', { name: /save steps/i }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText(/funnels are read-only for you/i)).toBeNull();
  });

  it('opens on Flow; the Results tab holds the numbers, and the tab lives in the address', async () => {
    view();
    expect(await screen.findByRole('heading', { name: 'Steps' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Analytics' })).toBeNull();
    const results = screen.getByRole('tab', { name: 'Results' });
    expect(screen.getByRole('tab', { name: 'Flow' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(results);
    expect(await screen.findByRole('heading', { name: 'Analytics' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Steps' })).toBeNull();
    expect(results.getAttribute('aria-selected')).toBe('true');
  });

  it('a save that lost to a newer one says so in words and reloads the newer version', async () => {
    api.updateFunnel.mockRejectedValueOnce(new FunnelsError('This funnel was changed somewhere else after you opened it.', 409, 'funnel_changed'));
    view();
    const save = await screen.findByRole('button', { name: /save steps/i });
    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
    const readsBefore = api.getFunnel.mock.calls.length;
    fireEvent.click(save);
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    expect(String(toasts.error.mock.calls[0]![0])).toMatch(/someone saved this funnel after you opened it/i);
    await waitFor(() => expect(api.getFunnel.mock.calls.length).toBeGreaterThan(readsBefore));
  });

  it('reports unattributed completions as their own count, outside the rates', async () => {
    api.getFunnelStats.mockResolvedValue({
      ...EMPTY_STATS,
      steps: [{ stepId: 's1', kind: 'landing', name: 'Welcome', views: 4, completions: 1, unattributed: 3, revenue: 0, orders: 0, conversion: 0.25 }],
    });
    view('results');
    expect(await screen.findByText(/3 completions had no tracked view/i)).toBeTruthy();
  });

  it('names the biggest loss: the step change that loses the most people, with its share', async () => {
    const row = (stepId: string, name: string, views: number) => ({ stepId, kind: 'landing', name, views, completions: 0, revenue: 0, orders: 0, conversion: null });
    api.getFunnelStats.mockResolvedValue({
      ...EMPTY_STATS,
      steps: [row('s1', 'Landing', 300), row('s2', 'Question', 140), row('s3', 'Quote', 110), row('s4', 'Thanks', 25)],
    });
    view('results');
    const card = await screen.findByRole('region', { name: 'Biggest loss' });
    // 300 → 140 loses 160 people (53%); 110 → 25 is a bigger share (77%) but fewer people.
    expect(card.textContent).toContain('160 people leave between Landing and Question (53%).');
  });

  it('one unattributed completion reads in the singular (grade-ux FN72UX-12)', async () => {
    api.getFunnelStats.mockResolvedValue({
      ...EMPTY_STATS,
      steps: [{ stepId: 's1', kind: 'landing', name: 'Welcome', views: 4, completions: 1, unattributed: 1, revenue: 0, orders: 0, conversion: 0.25 }],
    });
    view('results');
    expect(await screen.findByText(/^1 completion had no tracked view/i)).toBeTruthy();
  });

  // grade-ux FN72UX-13 — a REFUSED read is answered with a way out, never a Retry
  // that can only be refused again. Sabotage-witnessed: always rendering Retry
  // turns this red.
  it('a refused read offers the way back, not a Retry', async () => {
    api.getFunnel.mockRejectedValue(new FunnelsError('Missing required scope: workspace:read', 403));
    view();
    expect(await screen.findByText(/you don.t have access to funnels in this workspace/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });
});

// grade-ux FN72UX-4/-11 — the LIST page: a Viewer gets no add, no lifecycle
// actions and no Funnel Architect (whose every suggestion is a draft write).
// Sabotage-witnessed: dropping `orgAccess.canWrite` from the actions column, or
// from the Architect pocket's condition, turns the first case red.
describe('ADR 1023 — the funnels list', () => {
  const list = (): void => {
    render(<MemoryRouter initialEntries={['/funnels']}><Routes><Route path="/funnels" element={<FunnelsPage />} /></Routes></MemoryRouter>);
  };
  it('a Viewer sees the funnels but no Publish/Archive, a disabled Add, and the read-only notice', async () => {
    who.scopes = ['workspace:read'];
    list();
    expect(await screen.findByRole('link', { name: 'Summer launch' })).toBeTruthy();
    expect(await screen.findByText(/funnels are read-only for you/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^publish$/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^archive$/i })).toBeNull();
    // The add control is the header's New funnel (the create card opens from it).
    expect((screen.getByRole('button', { name: 'New funnel' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('architect-pocket')).toBeNull();
  });
  it('an editor gets Publish and Archive (positive control)', async () => {
    list();
    expect(await screen.findByRole('button', { name: /^publish$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^archive$/i })).toBeTruthy();
    expect(screen.getByTestId('architect-pocket')).toBeTruthy();
  });

  // Campaign Studio FUN-07 — sabotage, each reds the first case: not passing the
  // period to the read; showing the note for all time; making `loadStats` depend on
  // the period (the page's load effect then re-reads the funnel too).
  it('FUN-07: choosing a period reads the stats for it and says what it counts', async () => {
    api.getFunnelStats.mockImplementation(async (_o, _f, days) => ({ ...EMPTY_STATS, ...(days ? { period: { days, since: '2026-12-12' } } : { period: { days: null, since: null } }) }));
    view('results');
    const picker = await screen.findByLabelText('Period');
    await waitFor(() => expect(api.getFunnelStats).toHaveBeenLastCalledWith('o1', 'f1'));
    expect(screen.queryByTestId('stats-period-note')).toBeNull();
    fireEvent.change(picker, { target: { value: '7' } });
    await waitFor(() => expect(api.getFunnelStats).toHaveBeenLastCalledWith('o1', 'f1', 7));
    expect(api.getFunnel).toHaveBeenCalledTimes(1); // the period re-reads the stats, never the funnel
    const note = await screen.findByTestId('stats-period-note');
    expect(note.textContent).toMatch(/^Since .*2026.*: visitors who first reached each step in this period/);
    expect(note.textContent).toContain('12'); // the 12th, whatever the reader's time zone
    fireEvent.change(picker, { target: { value: '' } });
    await waitFor(() => expect(api.getFunnelStats).toHaveBeenLastCalledWith('o1', 'f1'));
    await waitFor(() => expect(screen.queryByTestId('stats-period-note')).toBeNull());
  });

  it('FUN-07: the picker offers all time and the three periods', async () => {
    view('results');
    const picker = await screen.findByLabelText('Period') as HTMLSelectElement;
    expect([...picker.options].map((o) => o.textContent)).toEqual(['All time', 'Last 7 days', 'Last 30 days', 'Last 90 days']);
    expect(picker.value).toBe('');
  });
});

// Campaign Studio ANL-04 — the typical time to complete a step. Sabotages (each run,
// each red): "too few" drawn as the shortest range reds 2; an older backend's
// missing field drawn as a range reds 3; the range label dropped reds 1.
describe('ANL-04 — typical time per step', () => {
  const row = (typicalTime?: NonNullable<FunnelStats['steps'][number]['typicalTime']>): FunnelStats => ({
    ...EMPTY_STATS,
    steps: [{ stepId: 's1', kind: 'landing', name: 'Welcome', views: 9, completions: 6, revenue: 0, orders: 0, conversion: 0.667, ...(typicalTime ? { typicalTime } : {}) }],
  });
  const timeCell = async (): Promise<string> => {
    const head = await screen.findByRole('columnheader', { name: /typical time/i });
    const index = Array.from(head.parentElement!.children).indexOf(head);
    const cell = screen.getByText('Welcome', { selector: 'td, td *' }).closest('tr')!.children[index]!;
    return cell.textContent ?? '';
  };

  it('1. shows the range the median falls in, with how many completions it rests on', async () => {
    api.getFunnelStats.mockResolvedValue(row({ timed: 6, bucket: 2, fromSeconds: 30, toSeconds: 60 }));
    view('results');
    expect(await timeCell()).toBe('30–60 s');
    expect(screen.getByTitle('Based on 6 completions')).toBeTruthy();
  });

  it('2. under the minimum sample it says so, never a time', async () => {
    api.getFunnelStats.mockResolvedValue(row({ timed: 3, bucket: null, fromSeconds: null, toSeconds: null }));
    view('results');
    expect(await timeCell()).toBe('Too few to tell');
  });

  it('3. not measured (an older backend, or nothing timed) is a dash, never a range', async () => {
    api.getFunnelStats.mockResolvedValue(row());
    view('results');
    expect(await timeCell()).toBe('—');
    cleanup();
    api.getFunnelStats.mockResolvedValue(row({ timed: 0, bucket: null, fromSeconds: null, toSeconds: null }));
    view('results');
    expect(await timeCell()).toBe('—');
  });
});


describe('ADR 1322 D3 — steps split by device or source', () => {
  const withStep: FunnelStats = { ...EMPTY_STATS, steps: [{ stepId: 's1', kind: 'landing', name: 'Welcome', views: 9, completions: 6, revenue: 0, orders: 0, conversion: 0.667 }] };
  it('1. reads nothing until a split is chosen, then the chosen word and period; says what is not measured and that money is not split', async () => {
    api.getFunnelStats.mockResolvedValue(withStep);
    api.getFunnelSplitStats.mockResolvedValue({ funnelId: 'f1', steps: [{ stepId: 's1', kind: 'landing', name: 'Welcome', views: 4, completions: 1, conversion: 0.25 }], split: { by: 'device', value: 'mobile', notMeasuredViews: 3 }, eventWindow: 30, rebuiltAt: null });
    view('results');
    const pick = await screen.findByRole('combobox', { name: 'Split by' });
    expect(api.getFunnelSplitStats).not.toHaveBeenCalled();
    fireEvent.change(pick, { target: { value: 'device:mobile' } });
    expect(await screen.findByRole('heading', { name: 'Phone only' })).toBeTruthy();
    expect(api.getFunnelSplitStats).toHaveBeenCalledWith('o1', 'f1', { by: 'device', value: 'mobile' }, undefined);
    expect(screen.getByText('25%')).toBeTruthy();
    expect(screen.getByTestId('split-not-measured').textContent).toMatch(/^3 views are in no split/);
    expect(screen.getByText(/Orders, revenue and timing are not split/)).toBeTruthy();
    // Back to everyone: the split table goes away.
    fireEvent.change(pick, { target: { value: '' } });
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Phone only' })).toBeNull());
  });

  it('2. a failed split read says so and offers Retry; it never shows the all-visitor numbers as the split', async () => {
    api.getFunnelStats.mockResolvedValue(withStep);
    api.getFunnelSplitStats.mockRejectedValueOnce(new Error('boom'));
    view('results');
    fireEvent.change(await screen.findByRole('combobox', { name: 'Split by' }), { target: { value: 'source:paid' } });
    expect(await screen.findByText('The split could not be loaded.')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Paid ads only' })).toBeNull();
  });
});

/**
 * ADR 0559 (A1) — the per-funnel resume-link opt-in in the editor. Red when: the box
 * starts ticked on a funnel that never opted in; ticking it does not save
 * `resumeLinks: true` (with the loaded `updatedAt`); unticking does not save `false`;
 * a Viewer can change it.
 */
describe('ADR 0559 — the resume-link opt-in', () => {
  const box = async (): Promise<HTMLInputElement> => (await screen.findByTestId('funnel-resume-links-toggle')) as HTMLInputElement;

  it('is off by default, and ticking it saves the flag', async () => {
    view();
    const toggle = await box();
    expect(toggle.checked).toBe(false);
    await waitFor(() => expect(toggle.disabled).toBe(false));
    api.getFunnel.mockResolvedValue({ ...FUNNEL, resumeLinks: true });
    fireEvent.click(toggle);
    await waitFor(() => expect(api.updateFunnel).toHaveBeenCalledWith('o1', 'f1', { resumeLinks: true, expectedUpdatedAt: FUNNEL.updatedAt }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith('Resume links turned on.'));
    await waitFor(() => expect((screen.getByTestId('funnel-resume-links-toggle') as HTMLInputElement).checked).toBe(true));
  });

  it('unticking an opted-in funnel saves `false`', async () => {
    api.getFunnel.mockResolvedValue({ ...FUNNEL, resumeLinks: true });
    view();
    const toggle = await box();
    await waitFor(() => expect(toggle.checked).toBe(true));
    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(api.updateFunnel).toHaveBeenCalledWith('o1', 'f1', { resumeLinks: false, expectedUpdatedAt: FUNNEL.updatedAt }));
  });

  it('a Viewer cannot change it', async () => {
    who.scopes = ['workspace:read'];
    view();
    expect(await screen.findByText(/funnels are read-only for you/i)).toBeTruthy();
    expect((await box()).disabled).toBe(true);
  });
});
