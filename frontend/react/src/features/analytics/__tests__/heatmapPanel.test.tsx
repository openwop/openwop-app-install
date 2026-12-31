/**
 * ADR 0951 P1 — the heat-map view.
 *  - empty, failed and loaded states are all named (never a blank card);
 *  - clicks render as a labelled figure AND tables (named elements, top areas);
 *  - scroll reach and attention render as tables;
 *  - a suppressed experiment arm is disclosed;
 *  - the bot count is stated.
 *  - BEH-18: a page under the minimum page views shows how many it has and how many
 *    a map needs, in every tab, and draws nothing; a view from an older host (no
 *    `sufficient` field) is drawn as before
 *    (sabotage: dropping the `sufficient === false` branch reds the too-few case).
 *
 * Sabotage (each reds the named case): show a failed page list or a failed heat-map
 * read as empty; drop the 2% scaling, the `s:` strip or the bot count; compute a share
 * against the wrong total; invert the scroll value; scale the attention time; disclose
 * nothing, or disclose any arm; show zeros instead of the empty state; let attention-only
 * data fall into it.
 *
 * ADR 0951 P5: the scroll and attention drawings, the export and the link have their own
 * describe at the end, with what reds each.
 */
import { describe, it, expect, vi, afterEach, beforeAll, beforeEach } from 'vitest';
import { render as rtlRender, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { ReactElement } from 'react';
import type * as Client from '../analyticsClient.js';
import type { HeatmapView } from '../analyticsClient.js';
import { attentionCompare, compareChoices, compareSelection, namedCompare, scrollCompare } from '../HeatCompare.js';
import i18n from '../../../i18n/index.js';
import { HEAT_PAGE, HEAT_SECTION_IDS, HEAT_VIEW } from '../../site/__tests__/heatFixture.js';

const tx = (k: string, o?: Record<string, string | number>): string => i18n.t(`analytics:${k}`, o ?? {});
const getHeatPages = vi.fn<typeof Client.getHeatPages>();
const getHeatmap = vi.fn<typeof Client.getHeatmap>();
vi.mock('../analyticsClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getHeatPages: (...a: Parameters<typeof Client.getHeatPages>) => getHeatPages(...a),
  getHeatmap: (...a: Parameters<typeof Client.getHeatmap>) => getHeatmap(...a),
}));
// ADR 1279 — the layout view reads a stored page version through the CMS client.
const getVersion = vi.fn();
vi.mock('../../cms/cmsClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getVersion: (...a: unknown[]) => getVersion(...a),
}));
// ADR 0951 P5 — jsdom can neither draw an image nor save a file.
const downloadBlob = vi.fn();
const svgStringToPngBlob = vi.fn();
vi.mock('../../../canvas/exportUtils.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  downloadBlob: (...a: unknown[]) => downloadBlob(...a),
  svgStringToPngBlob: (...a: unknown[]) => svgStringToPngBlob(...a),
}));
const { HeatmapPanel } = await import('../HeatmapPanel.js');

/** The panel keeps its filters in the address, so it is drawn at one. */
let address = '';
function Address(): null { address = useLocation().search; return null; }
const render = (ui: ReactElement, search = ''): ReturnType<typeof rtlRender> =>
  rtlRender(<MemoryRouter initialEntries={[`/analytics${search}`]}>{ui}<Address /></MemoryRouter>);

const view = (over: Partial<HeatmapView> = {}): HeatmapView => ({
  pageKey: 'pricing', device: 'all', days: 30, views: 40, bots: 3, totalClicks: 12,
  clicks: [{ cell: 'g25.5', count: 11 }, { cell: 'other', count: 1 }, { cell: 's:cta-buy', count: 7 }],
  scrollReach: Array.from({ length: 21 }, (_, i) => 1 - i * 0.04),
  attention: [{ section: 'hero', avgMs: 4200, views: 40 }],
  arms: [], ...over,
});

beforeEach(() => { for (const m of [getHeatPages, getHeatmap, getVersion, downloadBlob, svgStringToPngBlob]) m.mockReset(); });
afterEach(() => cleanup());

describe('ADR 0951 P1 — HeatmapPanel', () => {
  it('no measured pages says so', async () => {
    getHeatPages.mockResolvedValue([]);
    render(<HeatmapPanel orgId="org:1" />);
    expect(await screen.findByText(tx('heatNoPages'))).toBeTruthy();
    expect(getHeatmap).not.toHaveBeenCalled();
  });

  it('a failed page list says so', async () => {
    getHeatPages.mockRejectedValue(new Error('x'));
    render(<HeatmapPanel orgId="org:1" />);
    expect(await screen.findByText(tx('heatPagesFailed'))).toBeTruthy();
    expect(screen.queryByText(tx('heatNoPages'))).toBeNull();
  });

  it('a failed heat-map read says so, and is not the empty state', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }]);
    getHeatmap.mockRejectedValue(new Error('x'));
    render(<HeatmapPanel orgId="org:1" />);
    expect(await screen.findByText(tx('heatFailed'))).toBeTruthy();
    expect(screen.queryByText(tx('heatEmpty'))).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('clicks: a labelled figure plus the named-element and area tables, and the bot count', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }]);
    getHeatmap.mockResolvedValue(view());
    render(<HeatmapPanel orgId="org:1" />);
    expect(await screen.findByRole('img', { name: /12 clicks/ })).toBeTruthy();
    expect(screen.getByText('cta-buy')).toBeTruthy();
    const named = within(screen.getByRole('row', { name: /cta-buy/ }));
    expect(named.getByText('7')).toBeTruthy();
    expect(named.getByText('58%')).toBeTruthy();
    expect(screen.getByText('50% across, 10% down')).toBeTruthy();
    expect(screen.getByText(tx('heatUnplaced', { n: 1 }))).toBeTruthy(); // the one in `other`
    expect(screen.getByText(/3 bot visits left out/)).toBeTruthy();
    expect(getHeatmap).toHaveBeenCalledWith('org:1', { page: 'pricing', device: 'all', days: 30 });
  });

  it('scroll and attention render as tables', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }]);
    getHeatmap.mockResolvedValue(view());
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    fireEvent.click(screen.getByRole('tab', { name: tx('heatModeScroll') }));
    expect(screen.getByRole('table', { name: tx('heatScrollCaption') })).toBeTruthy();
    expect(screen.getByText('76%')).toBeTruthy(); // reach at depth 30%: 1 − 6 × 0.04
    fireEvent.click(screen.getByRole('tab', { name: tx('heatModeAttention') }));
    expect(screen.getByText('hero')).toBeTruthy();
    const section = within(screen.getByRole('row', { name: /hero/ }));
    expect(section.getByText('4.2')).toBeTruthy();
    expect(section.getByText('40')).toBeTruthy();
  });

  // BEH-02 — the first screen. Sabotage (each reds a case here): print the share that
  // went past as the depth; drop the marker row or put it under the wrong row; draw the
  // line at the wrong height; list devices when there is one; say nothing when it is
  // not measured.
  it('BEH-02 — scroll: says where the first screen ends, how many went further, per device, and marks the row', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }]);
    getHeatmap.mockResolvedValue(view({
      fold: { avg: 0.34, views: 38, past: 0.61 },
      foldByDevice: [{ device: 'mobile', avg: 0.22, views: 30, past: 0.7 }, { device: 'desktop', avg: 0.45, views: 31, past: 0.52 }],
    }));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    fireEvent.click(screen.getByRole('tab', { name: tx('heatModeScroll') }));
    const fold = within(screen.getByTestId('heat-fold'));
    expect(fold.getByText(tx('heatFold', { depth: '34%', past: '61%' }))).toBeTruthy();
    expect(fold.getByText(tx('heatFoldFrom', { count: 38, views: '38' }))).toBeTruthy();
    const devices = within(fold.getByRole('list', { name: tx('heatFoldDevices') })).getAllByRole('listitem').map((li) => li.textContent);
    expect(devices).toEqual([
      tx('heatFoldDevice', { device: tx('heatDeviceMobile'), depth: '22%', past: '70%' }),
      tx('heatFoldDevice', { device: tx('heatDeviceDesktop'), depth: '45%', past: '52%' }),
    ]);
    expect(screen.queryByTestId('heat-fold-none')).toBeNull();
    // The marker sits under the 30% row: the last row at or above 34%.
    const rows = within(screen.getByRole('table', { name: tx('heatScrollCaption') })).getAllByRole('row');
    const marker = rows.findIndex((r) => r.getAttribute('data-testid') === 'heat-fold-row');
    expect(rows[marker]!.textContent).toBe(tx('heatFoldRow', { depth: '34%' }));
    expect(within(rows[marker - 1]!).getByText('30%')).toBeTruthy();
    expect(screen.getAllByTestId('heat-fold-row')).toHaveLength(1);
  });

  it('BEH-02 — clicks: the first screen is a line across the map at its height, and the caption says so', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }]);
    getHeatmap.mockResolvedValue(view({ fold: { avg: 0.34, views: 38, past: 0.61 }, foldByDevice: [{ device: 'desktop', avg: 0.34, views: 38, past: 0.61 }] }));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    const line = screen.getByTestId('heat-fold-line');
    expect([line.getAttribute('x1'), line.getAttribute('x2'), line.getAttribute('y1'), line.getAttribute('y2')]).toEqual(['0', '50', '17', '17']);
    expect(screen.getByText(tx('heatFoldLine', { depth: '34%' }), { exact: false })).toBeTruthy();
    // One device reported: a list of one would only repeat the line above.
    fireEvent.click(screen.getByRole('tab', { name: tx('heatModeScroll') }));
    expect(screen.queryByRole('list', { name: tx('heatFoldDevices') })).toBeNull();
  });

  it('BEH-02 — not measured: scroll says so, and nothing is drawn or marked', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }]);
    getHeatmap.mockResolvedValue(view());
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    expect(screen.queryByTestId('heat-fold-line')).toBeNull();
    expect(screen.queryByText(/dashed line/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: tx('heatModeScroll') }));
    expect(screen.getByTestId('heat-fold-none').textContent).toBe(tx('heatFoldNone'));
    expect(screen.queryByTestId('heat-fold')).toBeNull();
    expect(screen.queryByTestId('heat-fold-row')).toBeNull();
  });

  it.each([[0, 0], [0.09, 0], [0.1, 2], [0.34, 6], [0.999, 18], [1, 20]])('BEH-02 — a first screen ending at %s is marked under table row %s', async (avg, row) => {
    const { foldRowAfter } = await import('../HeatmapPanel.js');
    expect(foldRowAfter(avg)).toBe(row);
  });

  // BEH-03 — sabotage: printing seconds for an unmeasured section, or dropping the
  // level chip, reds this.
  it('attention shows a level per section, and a section with no time recorded', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: HEAT_PAGE, firstSeen: '2026-12-15', lastSeen: '2026-12-15' }]);
    getHeatmap.mockResolvedValue(HEAT_VIEW);
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    fireEvent.click(screen.getByRole('tab', { name: tx('heatModeAttention') }));
    const rows = within(screen.getByRole('table', { name: tx('heatAttentionCaption') })).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.getAttribute('data-attention'))).toEqual(['hot', 'hot', 'none']); // 6 s, 4 s (two thirds), hero
    expect(within(rows[0]!).getByText(tx('heatAttention_hot'))).toBeTruthy();
    const hero = within(rows[2]!);
    expect(hero.getByText('Ship the release')).toBeTruthy();
    expect(hero.getByText(tx('heatAttention_none'))).toBeTruthy();
    expect(hero.getByText(tx('heatAttentionNoTime'))).toBeTruthy();
    expect(hero.getByText('0')).toBeTruthy(); // page views
  });

  // The visit captured from both renderers and read back from the server (heatFixture.ts).
  it('a captured visit: one square per click, and sections by name', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: HEAT_PAGE, firstSeen: '2026-12-15', lastSeen: '2026-12-15' }]);
    getHeatmap.mockResolvedValue(HEAT_VIEW);
    const { container } = render(<HeatmapPanel orgId="org:1" />);
    const map = await screen.findByRole('img', { name: /4 clicks/ });
    expect(map.querySelectorAll('rect')).toHaveLength(4);
    expect(container.textContent).not.toContain('Clicks not drawn on the map');
    expect(screen.getByText('common-questions')).toBeTruthy();
    expect(screen.getByText(tx('heatInSection', { section: 'Ship the release' }))).toBeTruthy();
    const intro = tx('heatSectionAt', { type: String(i18n.t('cms:sectionType_richText')), n: 2 });
    expect(screen.getByText(tx('heatInSection', { section: intro }))).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: tx('heatModeAttention') }));
    expect(within(screen.getByRole('row', { name: /Common questions/ })).getByText('6')).toBeTruthy();
    expect(screen.getByText(intro)).toBeTruthy();
    expect(container.textContent).not.toContain('sec:');
  });

  it('a heading loses its emphasis marks, and a section no longer known says so', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: HEAT_PAGE, firstSeen: '2026-12-15', lastSeen: '2026-12-15' }]);
    getHeatmap.mockResolvedValue({ ...HEAT_VIEW, sections: [{ id: HEAT_SECTION_IDS.faq, type: 'faq', heading: 'Common *questions*' }] });
    render(<HeatmapPanel orgId="org:1" />);
    fireEvent.click(await screen.findByRole('tab', { name: tx('heatModeAttention') }));
    expect(screen.getByText('Common questions')).toBeTruthy();
    expect(screen.getByText(tx('heatSectionUnknown', { id: 'proto.intro_1' }))).toBeTruthy();
  });

  it('discloses a suppressed experiment arm', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }]);
    getHeatmap.mockResolvedValue(view({ arms: [{ arm: 'exp/b', views: 12, suppressed: true }] }));
    render(<HeatmapPanel orgId="org:1" />);
    expect(await screen.findByText(tx('heatArmsSuppressed', { n: 30 }))).toBeTruthy();

    cleanup();
    getHeatmap.mockResolvedValue(view({ arms: [{ arm: 'exp/a', views: 40, suppressed: false }] }));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    expect(screen.queryByText(tx('heatArmsSuppressed', { n: 30 }))).toBeNull();
  });

  it('no data for the selection is an empty state, not zeros', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }]);
    getHeatmap.mockResolvedValue(view({ views: 0, totalClicks: 0, clicks: [], attention: [] }));
    render(<HeatmapPanel orgId="org:1" />);
    expect(await screen.findByText(tx('heatEmpty'))).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('attention-only data remains visible when no click or scroll batch arrived', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }]);
    getHeatmap.mockResolvedValue(view({ views: 0, totalClicks: 0, clicks: [] }));
    render(<HeatmapPanel orgId="org:1" />);
    fireEvent.click(await screen.findByRole('tab', { name: tx('heatModeAttention') }));
    expect(await screen.findByText('hero')).toBeTruthy();
    expect(screen.queryByText(tx('heatEmpty'))).toBeNull();
  });

  it('BEH-18 — too few page views: says how many there are and how many it takes, in every tab, and draws nothing', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }]);
    getHeatmap.mockResolvedValue(view({ views: 12, totalClicks: 9, clicks: [], scrollReach: [], attention: [], sufficient: false, minViews: 30 }));
    render(<HeatmapPanel orgId="org:1" />);
    expect(await screen.findByText('12 page views so far. A map needs at least 30.')).toBeTruthy();
    expect(screen.getByText(tx('heatTooFewHelp'))).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByText(tx('heatEmpty'))).toBeNull();
    for (const tab of [tx('heatModeScroll'), tx('heatModeAttention')]) {
      fireEvent.click(screen.getByRole('tab', { name: tab }));
      expect(screen.getByTestId('heat-too-few')).toBeTruthy();
      expect(screen.queryByRole('table')).toBeNull();
    }
  });

  it('BEH-18 — one page view reads in the singular; a view with no `sufficient` field is drawn as before', async () => {
    getHeatPages.mockResolvedValue([{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }]);
    getHeatmap.mockResolvedValue(view({ views: 1, totalClicks: 1, clicks: [], scrollReach: [], attention: [], sufficient: false, minViews: 30 }));
    render(<HeatmapPanel orgId="org:1" />);
    expect(await screen.findByText('1 page view so far. A map needs at least 30.')).toBeTruthy();
    cleanup();
    getHeatmap.mockResolvedValue(view({ views: 3 })); // an older host: no floor, no field
    render(<HeatmapPanel orgId="org:1" />);
    expect(await screen.findByRole('img', { name: /12 clicks/ })).toBeTruthy();
    expect(screen.queryByTestId('heat-too-few')).toBeNull();
  });
});

// Campaign Studio BEH-08 (part) — two maps side by side, with the sample size on each.
// Red when: a choice equal to the selection is offered or accepted; more than one
// thing differs between the sides; a suppressed version is offered; the second read
// asks for the wrong page, device, period or version; a share is taken against the
// other side's clicks; the scroll gap is reversed or misrounded; a thin or failed side
// is drawn or compared; the sample table is dropped; a new page keeps the old version
// or comparison.
describe('BEH-08 — heat maps side by side', () => {
  const PAGES = [{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }, { pageKey: 'home', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }];
  const ARMS = [{ arm: 'exp1/a', views: 60, suppressed: false }, { arm: 'exp1/b', views: 55, suppressed: false }, { arm: 'exp1/c', views: 4, suppressed: true }];
  const MOBILE = view({
    device: 'mobile', views: 20, totalClicks: 4, arms: ARMS,
    clicks: [{ cell: 'g10.40', count: 4 }, { cell: 's:cta-buy', count: 1 }, { cell: 's:nav-menu', count: 3 }],
    scrollReach: Array.from({ length: 21 }, (_, i) => Math.max(0, 1 - i * 0.05)),
    attention: [{ section: 'hero', avgMs: 2000, views: 20 }, { section: 'faq', avgMs: 9000, views: 6 }],
  });
  const rows = (table: HTMLElement): string[][] => within(table).getAllByRole('row').slice(1).map((r) => [...r.querySelectorAll('th,td')].map((c) => c.textContent ?? ''));
  const pick = (label: string, value: string): void => { fireEvent.change(screen.getByRole('combobox', { name: tx(label) }), { target: { value } }); };

  it('offers one difference at a time, and never the selection itself or a hidden version', () => {
    expect(compareChoices({ device: 'all', days: 30 }, ['exp1/a', 'exp1/b'])).toEqual(['device:desktop', 'device:tablet', 'device:mobile', 'days:7', 'days:90', 'arm:exp1/a', 'arm:exp1/b']);
    expect(compareChoices({ device: 'mobile', days: 7, arm: 'exp1/a' }, ['exp1/a', 'exp1/b'])).toEqual(['device:all', 'device:desktop', 'device:tablet', 'days:30', 'days:90', 'arm:exp1/b']);
    const sel = { device: 'mobile', days: 7, arm: 'exp1/a' } as const;
    expect(compareSelection(sel, 'device:desktop')).toEqual({ device: 'desktop', days: 7, arm: 'exp1/a' });
    expect(compareSelection(sel, 'days:90')).toEqual({ device: 'mobile', days: 90, arm: 'exp1/a' });
    expect(compareSelection(sel, 'arm:exp1/b')).toEqual({ device: 'mobile', days: 7, arm: 'exp1/b' });
    for (const bad of ['device:mobile', 'days:7', 'arm:exp1/a', 'device:watch', 'days:14', 'arm:', 'source:google', '']) expect(compareSelection(sel, bad)).toBeNull();
  });

  it('compares shares against each side\'s own clicks, scroll in points, and attention per section', () => {
    const a = view();
    expect(namedCompare(a, MOBILE)).toEqual([
      { id: 'nav-menu', a: { count: 0, share: 0 }, b: { count: 3, share: 0.75 } },
      { id: 'cta-buy', a: { count: 7, share: 7 / 12 }, b: { count: 1, share: 0.25 } },
    ]);
    expect(namedCompare(view({ totalClicks: 0, clicks: [] }), view({ totalClicks: 0, clicks: [] }))).toEqual([]);
    // A side with no clicks at all has a share of zero, not a division by zero.
    expect(namedCompare(view({ totalClicks: 0, clicks: [{ cell: 's:cta-buy', count: 0 }] }), MOBILE)[1]).toEqual({ id: 'cta-buy', a: { count: 0, share: 0 }, b: { count: 1, share: 0.25 } });
    const sc = scrollCompare(a, MOBILE);
    expect(sc).toHaveLength(11);
    // 50% down: 1 − 10×0.04 = 0.60 against 1 − 10×0.05 = 0.50.
    expect(sc[5]).toEqual({ depth: 0.5, a: 1 - 10 * 0.04, b: 0.5, points: -10 });
    expect([sc[0]!.points, sc[10]!.points]).toEqual([0, -20]);
    expect(scrollCompare(MOBILE, a)[5]!.points).toBe(10);
    expect(attentionCompare(a, MOBILE)).toEqual([{ section: 'hero', a: 4200, b: 2000 }, { section: 'faq', a: null, b: 9000 }]);
  });

  it('shows both sides with their sample sizes, in every tab, and asks for exactly the other selection', async () => {
    getHeatPages.mockResolvedValue(PAGES);
    getHeatmap.mockImplementation(async (_org, q) => (q.device === 'mobile' ? MOBILE : view({ arms: ARMS })));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img', { name: /12 clicks/ });
    // The hidden version is not offered, in either control.
    expect(within(screen.getByRole('combobox', { name: tx('heatVersionLabel') })).getAllByRole('option').map((o) => o.textContent)).toEqual(['All versions', 'Version exp1/a', 'Version exp1/b']);
    expect(within(screen.getByRole('combobox', { name: tx('heatCompareLabel') })).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'No comparison', 'Compare with: Desktop', 'Compare with: Tablet', 'Compare with: Mobile', 'Compare with: Last 7 days', 'Compare with: Last 90 days', 'Compare with: Version exp1/a', 'Compare with: Version exp1/b',
    ]);
    pick('heatCompareLabel', 'device:mobile');
    const sample = await screen.findByTestId('heat-compare-sample');
    expect(getHeatmap.mock.calls.at(-1)).toEqual(['org:1', { page: 'pricing', device: 'mobile', days: 30 }]);
    expect(rows(sample)).toEqual([['All devices, Last 30 days, All versions', '40', '12'], ['Mobile, Last 30 days, All versions', '20', '4']]);
    expect(screen.getAllByRole('img').map((i) => i.getAttribute('aria-label'))).toEqual([
      'Click map for All devices, Last 30 days, All versions: 12 clicks, darker squares had more.',
      'Click map for Mobile, Last 30 days, All versions: 4 clicks, darker squares had more.',
    ]);
    expect(rows(screen.getByRole('table', { name: tx('heatCompareNamedCaption') }))).toEqual([['nav-menu', '0% (0)', '75% (3)'], ['cta-buy', '58% (7)', '25% (1)']]);
    fireEvent.click(screen.getByRole('tab', { name: tx('heatModeScroll') }));
    const scroll = rows(screen.getByRole('table', { name: tx('heatScrollCaption') }));
    expect([scroll[0], scroll[1], scroll[5], scroll[10]]).toEqual([['0%', '100%', '100%', 'none'], ['10%', '92%', '90%', '2 points fewer'], ['50%', '60%', '50%', '10 points fewer'], ['100%', '20%', '0%', '20 points fewer']]);
    fireEvent.click(screen.getByRole('tab', { name: tx('heatModeAttention') }));
    expect(rows(screen.getByRole('table', { name: tx('heatCompareAttentionCaption') }))).toEqual([['hero', '4.2', '2'], ['faq', 'none', '9']]);
    // Back to one map.
    pick('heatCompareLabel', '');
    expect(screen.queryByTestId('heat-compare')).toBeNull();
    expect(screen.getByRole('table', { name: tx('heatAttentionCaption') })).toBeTruthy();
  });

  it('a version is read on its own, compared with another, and dropped with the comparison on a new page', async () => {
    getHeatPages.mockResolvedValue(PAGES);
    getHeatmap.mockImplementation(async (_org, q) => view({ arms: q.page === 'pricing' ? ARMS : [], views: q.arm === 'exp1/b' ? 55 : 60 }));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img', { name: /12 clicks/ });
    pick('heatVersionLabel', 'exp1/a');
    await vi.waitFor(() => expect(getHeatmap.mock.calls.at(-1)).toEqual(['org:1', { page: 'pricing', device: 'all', days: 30, arm: 'exp1/a' }]));
    await screen.findByRole('img', { name: /12 clicks/ });
    // The selected version is no longer a thing to compare with; the other one is.
    const offered = (): string[] => within(screen.getByRole('combobox', { name: tx('heatCompareLabel') })).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    expect(offered().filter((v) => v.startsWith('arm:'))).toEqual(['arm:exp1/b']);
    pick('heatCompareLabel', 'arm:exp1/b');
    expect(rows(await screen.findByTestId('heat-compare-sample'))).toEqual([['All devices, Last 30 days, Version exp1/a', '60', '12'], ['All devices, Last 30 days, Version exp1/b', '55', '12']]);
    expect(getHeatmap.mock.calls.at(-1)).toEqual(['org:1', { page: 'pricing', device: 'all', days: 30, arm: 'exp1/b' }]);
    // Moving the selection onto the compared version ends the comparison instead of comparing it with itself.
    pick('heatVersionLabel', 'exp1/b');
    await vi.waitFor(() => expect(screen.queryByTestId('heat-compare')).toBeNull());
    pick('heatCompareLabel', 'days:7');
    await screen.findByTestId('heat-compare-sample');
    // Another page: all versions again, no comparison, and no version asked for.
    pick('heatPageLabel', 'home');
    await vi.waitFor(() => expect(getHeatmap.mock.calls.at(-1)).toEqual(['org:1', { page: 'home', device: 'all', days: 30 }]));
    await screen.findByRole('img', { name: /12 clicks/ });
    expect(screen.queryByTestId('heat-compare')).toBeNull();
    expect(screen.queryByRole('combobox', { name: tx('heatVersionLabel') })).toBeNull();
    expect((screen.getByRole('combobox', { name: tx('heatCompareLabel') }) as HTMLSelectElement).value).toBe('');
  });

  it('a compared version that is no longer shown on its own ends the comparison', async () => {
    getHeatPages.mockResolvedValue(PAGES);
    // On mobile, version b falls under the floor and is hidden.
    getHeatmap.mockImplementation(async (_org, q) => view({ arms: q.device === 'mobile' ? [ARMS[0]!, { arm: 'exp1/b', views: 5, suppressed: true }] : ARMS }));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img', { name: /12 clicks/ });
    pick('heatCompareLabel', 'arm:exp1/b');
    await screen.findByTestId('heat-compare-sample');
    const before = getHeatmap.mock.calls.length;
    pick('heatDeviceLabel', 'mobile');
    await vi.waitFor(() => expect(getHeatmap.mock.calls.length).toBeGreaterThan(before));
    await screen.findByRole('img', { name: /12 clicks/ });
    expect(screen.queryByTestId('heat-compare')).toBeNull();
    // The hidden version was never asked for on mobile.
    expect(getHeatmap.mock.calls.slice(before).some(([, q]) => q.device === 'mobile' && q.arm === 'exp1/b')).toBe(false);
    expect((screen.getByRole('combobox', { name: tx('heatCompareLabel') }) as HTMLSelectElement).value).toBe('');
  });

  it('a thin, empty or failed other side is named with its count and never drawn or compared', async () => {
    getHeatPages.mockResolvedValue(PAGES);
    let other: 'thin' | 'empty' | 'fail' = 'thin';
    getHeatmap.mockImplementation(async (_org, q) => {
      if (q.device === 'all') return view();
      if (other === 'fail') throw new Error('x');
      return other === 'thin'
        ? view({ device: 'mobile', views: 7, totalClicks: 2, clicks: [], scrollReach: [], attention: [], sufficient: false, minViews: 30 })
        : view({ device: 'tablet', views: 0, totalClicks: 0, clicks: [], attention: [] });
    });
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img', { name: /12 clicks/ });
    pick('heatCompareLabel', 'device:mobile');
    expect((await screen.findByTestId('heat-compare-thin')).textContent).toBe('“Mobile, Last 30 days, All versions” has 7 page views. A map needs at least 30, so it is not drawn or compared.');
    expect(rows(screen.getByTestId('heat-compare-sample'))[1]).toEqual(['Mobile, Last 30 days, All versions', '7', '2']);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByRole('table', { name: tx('heatCompareNamedCaption') })).toBeNull();
    other = 'empty';
    pick('heatCompareLabel', 'device:tablet');
    await vi.waitFor(() => expect(screen.getByTestId('heat-compare-thin').textContent).toBe('“Tablet, Last 30 days, All versions” has no heat data, so there is nothing to compare.'));
    expect(screen.queryByRole('img')).toBeNull();
    other = 'fail';
    pick('heatCompareLabel', 'device:desktop');
    expect(await screen.findByText('The map for “Desktop, Last 30 days, All versions” could not be loaded, so there is nothing to compare.')).toBeTruthy();
    expect(screen.queryByTestId('heat-compare-sample')).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });
});


// Campaign Studio BEH-01 (ADR 1288) — the map by where visits came from.
// Red when: the source filter is not offered for a measured source, is offered for a
// suppressed one, is not sent with the read, or is dropped by the comparison; the
// comparison does not offer a source, or labels the sides without it; a suppressed
// source is not disclosed.
describe('BEH-01 — heat maps by source', () => {
  const PAGES = [{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }];
  const SOURCES = [{ source: 'search' as const, views: 50, suppressed: false }, { source: 'email' as const, views: 40, suppressed: false }, { source: 'ai' as const, views: 3, suppressed: true }];
  const pick = (label: string, value: string): void => { fireEvent.change(screen.getByRole('combobox', { name: tx(label) }), { target: { value } }); };
  const rows = (table: HTMLElement): string[][] => within(table).getAllByRole('row').slice(1).map((r) => [...r.querySelectorAll('th,td')].map((c) => c.textContent ?? ''));

  it('offers each measured source, reads one, and discloses the suppressed ones', async () => {
    getHeatPages.mockResolvedValue(PAGES);
    getHeatmap.mockImplementation(async (_org, q) => view({ sources: SOURCES, views: q.source === 'email' ? 40 : 93 }));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img', { name: /12 clicks/ });
    const options = within(screen.getByRole('combobox', { name: tx('heatSourceLabel') })).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    expect(options).toEqual(['', 'search', 'email']);
    expect(screen.getByText(tx('heatSourcesSuppressed', { n: 30 }))).toBeTruthy();
    pick('heatSourceLabel', 'email');
    await vi.waitFor(() => expect(getHeatmap.mock.calls.at(-1)).toEqual(['org:1', { page: 'pricing', device: 'all', days: 30, source: 'email' }]));
  });

  it('compares one source with another, both sides named by source', async () => {
    expect(compareChoices({ device: 'all', days: 30, source: 'email' }, [], ['search', 'email'])).toEqual(['device:desktop', 'device:tablet', 'device:mobile', 'days:7', 'days:90', 'source:search']);
    expect(compareSelection({ device: 'all', days: 30 }, 'source:search')).toEqual({ device: 'all', days: 30, source: 'search' });
    getHeatPages.mockResolvedValue(PAGES);
    getHeatmap.mockImplementation(async (_org, q) => view({ sources: SOURCES, views: q.source === 'search' ? 50 : 93 }));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img', { name: /12 clicks/ });
    pick('heatCompareLabel', 'source:search');
    expect(rows(await screen.findByTestId('heat-compare-sample'))).toEqual([
      ['All devices, Last 30 days, All versions, Every source', '93', '12'],
      ['All devices, Last 30 days, All versions, Search engines', '50', '12'],
    ]);
    expect(getHeatmap.mock.calls.at(-1)).toEqual(['org:1', { page: 'pricing', device: 'all', days: 30, source: 'search' }]);
  });

  it('a view from an older host (no sources) offers no source filter', async () => {
    getHeatPages.mockResolvedValue(PAGES);
    getHeatmap.mockResolvedValue(view());
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img', { name: /12 clicks/ });
    expect(screen.queryByRole('combobox', { name: tx('heatSourceLabel') })).toBeNull();
  });
});

// ADR 1279 (BEH-09) — the map tied to the page layout (version) visitors saw.
describe('ADR 1279 — the page layout visitors saw', () => {
  const PAGES = [{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }, { pageKey: 'home', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }];
  const LAYOUTS = [
    { version: 9, views: 40, versionId: 'pver:9', publishedAt: '2026-12-18T10:00:00.000Z' },
    { version: 8, views: 35, versionId: 'pver:8' }, // a test variant's: never live on its own
    { version: 3, views: 31 }, // no longer kept
  ];
  const pick = (label: string, value: string): void => { fireEvent.change(screen.getByRole('combobox', { name: tx(label) }), { target: { value } }); };
  const options = (label: string): string[] => within(screen.getByRole('combobox', { name: tx(label) })).getAllByRole('option').map((o) => o.textContent ?? '');
  // HeatLayout is React.lazy (HeatmapPanel.tsx). Load its module once here, so the
  // first lazy render resolves from the module cache instead of racing a cold
  // transform against findByTestId's 1 s default under a loaded gate.
  beforeAll(async () => { await import('../HeatLayout.js'); }, 30_000);
  const SNAPSHOT = { versionId: 'pver:9', version: 9, publishedAt: '', publishedBy: '', snapshot: { title: 'Pricing', slug: 'pricing', sections: [{ sectionId: 'sec:h', type: 'richText', data: { heading: 'Old pricing headline', text: 'Body' } }] } };

  it('lists the layouts by name, reads one on its own, and draws its map over that layout', async () => {
    getHeatPages.mockResolvedValue(PAGES);
    getHeatmap.mockImplementation(async (_o, q) => view({ versions: LAYOUTS, cmsPageId: 'page-1', ...(q.version !== undefined ? { version: q.version, views: 40 } : {}) }));
    getVersion.mockResolvedValue(SNAPSHOT);
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img', { name: /12 clicks/ });
    expect(screen.queryByTestId('heat-layout')).toBeNull(); // all layouts: the plain grid
    const names = options('heatLayoutLabel');
    expect(names[0]).toBe(tx('heatLayoutAll'));
    expect(names[1]).toMatch(/^Layout 9, live /);
    expect(names.slice(2)).toEqual([tx('heatLayoutTestOption', { n: '8' }), tx('heatLayoutGoneOption', { n: '3' })]);
    pick('heatLayoutLabel', '9');
    await vi.waitFor(() => expect(getHeatmap.mock.calls.at(-1)).toEqual(['org:1', { page: 'pricing', device: 'all', days: 30, version: 9 }]));
    const drawn = await screen.findByTestId('heat-layout');
    expect(getVersion).toHaveBeenCalledWith('org:1', 'page-1', 'pver:9');
    // That version's own sections, as a picture under the click grid.
    expect(within(drawn).getByText('Old pricing headline')).toBeTruthy();
    const pageEl = drawn.querySelector('.heatmap-layout-page')!;
    expect(pageEl.getAttribute('aria-hidden')).toBe('true');
    expect(pageEl.hasAttribute('inert')).toBe(true);
    expect(pageEl.getAttribute('data-width')).toBe('1280');
    expect(within(drawn).getByRole('img', { name: /12 clicks/ })).toBeTruthy();
    // The picker keeps every layout while one is chosen.
    expect(options('heatLayoutLabel')).toHaveLength(4);
    // Mobile draws the layout at a phone's width.
    pick('heatDeviceLabel', 'mobile');
    await vi.waitFor(() => expect(getHeatmap.mock.calls.at(-1)).toEqual(['org:1', { page: 'pricing', device: 'mobile', days: 30, version: 9 }]));
    await vi.waitFor(() => expect(screen.getByTestId('heat-layout').querySelector('.heatmap-layout-page')!.getAttribute('data-width')).toBe('390'));
  });

  it('a layout no longer kept, or one that cannot be read, is the plain grid with a note', async () => {
    getHeatPages.mockResolvedValue(PAGES);
    getHeatmap.mockImplementation(async (_o, q) => view({ versions: LAYOUTS, cmsPageId: 'page-1', ...(q.version !== undefined ? { version: q.version } : {}) }));
    getVersion.mockRejectedValue(new Error('gone'));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img', { name: /12 clicks/ });
    pick('heatLayoutLabel', '3');
    expect(await screen.findByTestId('heat-layout-gone')).toBeTruthy();
    expect(getVersion).not.toHaveBeenCalled();
    expect(screen.getByRole('img', { name: /12 clicks/ })).toBeTruthy();
    pick('heatLayoutLabel', '8');
    expect(await screen.findByTestId('heat-layout-failed')).toBeTruthy();
    expect(screen.getByText(tx('heatLayoutUnreadable'))).toBeTruthy();
    expect(screen.getByRole('img', { name: /12 clicks/ })).toBeTruthy();
  });

  it('a comparison keeps the chosen layout on both sides; a new page starts from all layouts', async () => {
    getHeatPages.mockResolvedValue(PAGES);
    getHeatmap.mockImplementation(async (_o, q) => view({ versions: q.page === 'pricing' ? LAYOUTS : [], cmsPageId: 'page-1' }));
    getVersion.mockResolvedValue(SNAPSHOT);
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img', { name: /12 clicks/ });
    pick('heatLayoutLabel', '9');
    await screen.findByTestId('heat-layout');
    pick('heatCompareLabel', 'days:7');
    await screen.findByTestId('heat-compare-sample');
    expect(getHeatmap.mock.calls.at(-1)).toEqual(['org:1', { page: 'pricing', device: 'all', days: 7, version: 9 }]);
    pick('heatPageLabel', 'home');
    await vi.waitFor(() => expect(getHeatmap.mock.calls.at(-1)).toEqual(['org:1', { page: 'home', device: 'all', days: 30 }]));
    await screen.findByRole('img', { name: /12 clicks/ });
    expect(screen.queryByRole('combobox', { name: tx('heatLayoutLabel') })).toBeNull();
  });
});

// ADR 0951 P5 (BEH-02, BEH-14, BEH-17). Red when: a band disagrees with the table or sits at
// the wrong depth; a tint is at the wrong place, or drawn for a section not on the page; a
// withheld map can be exported (button, CSV or picture); a file does not say its page,
// sample or date; a formula cell is not quoted as text; a failed picture is silent; a
// filter does not reach the address or is not read from it; another client's filters are
// used; a link to an unmeasured page is silent.
describe('ADR 0951 P5 — drawn on the page, exported and linked', () => {
  const PAGES = [{ pageKey: 'pricing', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }, { pageKey: 'home', firstSeen: '2026-10-01', lastSeen: '2026-10-20' }];
  const pick = (label: string, value: string): void => { fireEvent.change(screen.getByRole('combobox', { name: tx(label) }), { target: { value } }); };
  const tab = (label: string): void => { fireEvent.click(screen.getByRole('tab', { name: tx(label) })); };
  const button = (label: string): HTMLElement | null => screen.queryByRole('button', { name: tx(label) });
  const LAYOUTS = [{ version: 9, views: 40, versionId: 'pver:9', publishedAt: '2026-12-18T10:00:00.000Z' }];
  const META = [['Page', 'pricing'], ['Page views', '40']] as const;
  const INK = { paper: 'canvas', ink: 'canvastext', mark: 'highlight' };
  beforeAll(async () => { await import('../HeatLayout.js'); }, 30_000);
  beforeEach(() => { getHeatPages.mockResolvedValue(PAGES); });

  it('scroll: a band per 5% of the page, each the share the table prints at that depth, with the first screen marked', async () => {
    getHeatmap.mockResolvedValue(view({ fold: { avg: 0.34, views: 38, past: 0.61 } }));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    tab('heatModeScroll');
    const map = screen.getByRole('img', { name: tx('heatScrollAlt') });
    const bands = [...map.querySelectorAll('rect')];
    expect(bands).toHaveLength(20);
    bands.forEach((b, i) => {
      expect(Number(b.getAttribute('y'))).toBeCloseTo(i * 2.5);
      expect(Number(b.getAttribute('height'))).toBe(2.5);
    });
    const printed = [...screen.getByRole('table', { name: tx('heatScrollCaption') }).querySelectorAll('meter')].map((m) => Number(m.getAttribute('value')));
    expect(bands.filter((_, i) => i % 2 === 0).map((b) => Number(b.getAttribute('data-reach')))).toEqual(printed.slice(0, 10));
    const shade = bands.map((b) => Number(b.getAttribute('fill-opacity')));
    expect(shade.every((o, i) => i === 0 || o < shade[i - 1]!)).toBe(true); // fewer views further down: lighter
    expect(within(map).getByTestId('heat-fold-line').getAttribute('y1')).toBe('17');
  });

  it('attention: a tint where each section landed on the chosen layout, and none for one not on it or not measured', async () => {
    getHeatmap.mockImplementation(async (_o, q) => view({
      versions: LAYOUTS, cmsPageId: 'page-1', ...(q.version !== undefined ? { version: q.version } : {}),
      attention: [{ section: 'sec:h', avgMs: 4000, views: 40 }, { section: 'sec:gone', avgMs: 900, views: 40 }],
    }));
    getVersion.mockResolvedValue({ versionId: 'pver:9', version: 9, publishedAt: '', publishedBy: '', snapshot: { title: 'Pricing', slug: 'pricing', sections: [{ sectionId: 'sec:h', type: 'richText', data: { heading: 'Old headline', text: 'Body' } }, { sectionId: 'sec:new', type: 'richText', data: { heading: 'Not measured', text: 'Body' } }] } });
    const rect = (top: number, height: number): DOMRect => ({ top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) });
    const measured = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('heatmap-layout-page')) return rect(100, 1000);
      const id = this.getAttribute('data-owx-section');
      return id === 'sec:h' ? rect(300, 300) : id === 'sec:new' ? rect(700, 100) : rect(0, 0);
    });
    try {
      render(<HeatmapPanel orgId="org:1" />);
      await screen.findByRole('img');
      tab('heatModeAttention');
      expect(screen.getByTestId('heat-attention-pick')).toBeTruthy(); // all layouts: nothing to draw on yet
      pick('heatLayoutLabel', '9');
      const drawn = await screen.findByTestId('heat-layout');
      expect(screen.queryByTestId('heat-attention-pick')).toBeNull();
      const tints = [...within(drawn).getByRole('img', { name: tx('heatAttentionAlt', { n: '1' }) }).querySelectorAll('rect')];
      expect(tints.map((r) => ['data-section', 'data-attention', 'y', 'height'].map((a) => r.getAttribute(a)))).toEqual([['sec:h', 'hot', '10', '15']]);
      expect(within(drawn).getByText(tx('heatLayoutAttentionCaption', { width: 1280 }))).toBeTruthy();
      expect(screen.getByRole('table', { name: tx('heatAttentionCaption') })).toBeTruthy();
    } finally { measured.mockRestore(); }
  });

  it('attention: names the reading pattern, or what it takes to have one', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const sections = ids.map((id, i) => ({ id, type: 'hero', heading: id.toUpperCase(), position: i + 1 }));
    getHeatmap.mockImplementation(async (_o, q) => view({ sections, views: q.device === 'mobile' ? 99 : 100, attention: [{ section: 'a', avgMs: 9000, views: 50 }, { section: 'd', avgMs: 1000, views: 50 }] }));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    tab('heatModeAttention');
    expect(screen.getByTestId('heat-pattern').textContent).toBe(tx('heatPattern_top_heavy'));
    pick('heatDeviceLabel', 'mobile');
    expect((await screen.findByTestId('heat-pattern-none')).textContent).toBe(tx('heatPatternNotEnough', { views: '100', sections: '5' }));
    cleanup();
    // Two layouts may order the sections differently: no pattern until one is chosen.
    getHeatmap.mockImplementation(async (_o, q) => view({ sections, views: 100, versions: [...LAYOUTS, { version: 8, views: 35 }], ...(q.version !== undefined ? { version: q.version } : {}), attention: [{ section: 'a', avgMs: 9000, views: 50 }] }));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    tab('heatModeAttention');
    expect(screen.getByTestId('heat-pattern-pick')).toBeTruthy();
    expect(screen.queryByTestId('heat-pattern')).toBeNull();
    pick('heatLayoutLabel', '8');
    expect((await screen.findByTestId('heat-pattern')).textContent).toBe(tx('heatPattern_top_heavy'));
  });

  it('a withheld map cannot be exported: no button in any tab, and no file from the builders', async () => {
    // Shapes left in on purpose: the refusal must not depend on the server having removed them.
    const withheld = view({ views: 12, sufficient: false, minViews: 30 });
    getHeatmap.mockResolvedValue(withheld);
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByTestId('heat-too-few');
    const { heatCsv, heatPicture } = await import('../heatExport.js');
    for (const [label, mode] of [['heatModeClicks', 'clicks'], ['heatModeScroll', 'scroll'], ['heatModeAttention', 'attention']] as const) {
      tab(label);
      expect(button('heatExportCsv')).toBeNull();
      expect(button('heatExportPng')).toBeNull();
      expect(button('heatLinkCopy')).toBeTruthy();
      expect(heatCsv(withheld, mode, META, (id) => id)).toBeNull();
      expect(heatPicture(withheld, mode, META, (id) => id, INK)).toBeNull();
      // The same view with enough page views does export, so the refusal is the reason.
      expect(heatCsv(view(), mode, META, (id) => id)).not.toBeNull();
      expect(heatPicture(view(), mode, META, (id) => id, INK)).not.toBeNull();
    }
  });

  it('a comparison is not exported as if it were one map', async () => {
    getHeatmap.mockResolvedValue(view());
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    expect(button('heatExportCsv')).toBeTruthy();
    pick('heatCompareLabel', 'days:7');
    await screen.findByTestId('heat-compare-sample');
    expect(button('heatExportCsv')).toBeNull();
  });

  it('the CSV says what it was drawn from, holds the table, and keeps a formula as text', async () => {
    getHeatmap.mockResolvedValue(view({ fold: { avg: 0.34, views: 38, past: 0.61 }, clicks: [{ cell: 'g25.5', count: 11 }, { cell: 's:=HYPERLINK("x")', count: 7 }] }));
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    fireEvent.click(button('heatExportCsv')!);
    const saved = async (n: number): Promise<{ lines: string[]; name: string }> => {
      const [blob, name] = downloadBlob.mock.calls[n] as [Blob, string];
      const text = await new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.readAsText(blob); });
      return { lines: text.replace(/^\ufeff/, '').split('\r\n'), name };
    };
    const clicks = await saved(0);
    expect(clicks.name).toMatch(/^heatmap-clicks-pricing-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(clicks.lines.slice(0, 7)).toEqual([
      '"Page","pricing"', '"Page layout","All layouts"', '"Experiment version","All versions"', '"Device","All devices"',
      '"Reporting period","Last 30 days"', '"Where visitors came from","Every source"', '"Page views","40"',
    ]);
    expect(clicks.lines[7]).toMatch(/^"Exported on",".+"$/);
    expect(clicks.lines).toContain(`"'=HYPERLINK(""x"")","7","58%"`);
    expect(clicks.lines).toContain('"50% across, 10% down","11","92%"');
    expect(clicks.lines).toContain('"Not drawn on the map","1","8%"'); // 12 clicks, 11 with a place
    tab('heatModeScroll');
    fireEvent.click(button('heatExportCsv')!);
    const scroll = await saved(1);
    expect(scroll.lines).toContain('"First screen ends at (average)","34%"');
    expect(scroll.lines).toContain('"30%","76%"');
    const { csvCell } = await import('../heatExport.js');
    expect(['+1', '-1', '@x', ' =1', '\t=1', 'a=1'].map(csvCell)).toEqual([`"'+1"`, `"'-1"`, `"'@x"`, `"' =1"`, `"'\t=1"`, '"a=1"']);
  });

  it('the picture carries the same facts and figures, with page text made safe', async () => {
    const { heatPicture } = await import('../heatExport.js');
    const parse = (svg: string): Document => new DOMParser().parseFromString(svg, 'image/svg+xml');
    const meta = [['Page', '<b>&"\u0001'], ['Page views', '40']] as const;
    const scroll = parse(heatPicture(view({ fold: { avg: 0.34, views: 38, past: 0.61 } }), 'scroll', meta, (id) => id, INK)!.svg);
    expect(scroll.querySelector('parsererror')).toBeNull();
    const words = [...scroll.querySelectorAll('text')].map((x) => x.textContent);
    expect(words[0]).toBe('Page: <b>&" '); // the control character is a space: the file stays readable
    expect(words).toContain('Page views: 40');
    expect(words).toContain(tx('heatReachedAria', { depth: '30%', share: '76%' }));
    expect(scroll.querySelectorAll('rect[fill="highlight"]')).toHaveLength(20);
    expect(scroll.querySelectorAll('line')).toHaveLength(1);
    const attention = parse(heatPicture(view(), 'attention', meta, () => 'Hero section', INK)!.svg);
    expect([...attention.querySelectorAll('text')].map((x) => x.textContent)).toContain('Hero section');
  });

  it('a picture is saved, and one the browser cannot make says so', async () => {
    getHeatmap.mockResolvedValue(view());
    render(<HeatmapPanel orgId="org:1" />);
    await screen.findByRole('img');
    svgStringToPngBlob.mockResolvedValueOnce(new Blob(['x'], { type: 'image/png' })).mockResolvedValueOnce(null);
    fireEvent.click(button('heatExportPng')!);
    await vi.waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(downloadBlob.mock.calls[0]![1]).toMatch(/^heatmap-clicks-pricing-.*\.png$/);
    expect(screen.queryByText(tx('heatExportPngFailed'))).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: tx('heatExportPng') }));
    expect(await screen.findByText(tx('heatExportPngFailed'))).toBeTruthy();
    expect(downloadBlob).toHaveBeenCalledTimes(1);
  });

  it('filters go in the address, and a copied link holds them', async () => {
    getHeatmap.mockResolvedValue(view());
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      render(<HeatmapPanel orgId="org:1" />, '?keep=1');
      await screen.findByRole('img');
      expect(address).toBe('?keep=1'); // looking changes nothing
      pick('heatDeviceLabel', 'mobile');
      tab('heatModeScroll');
      expect(Object.fromEntries(new URLSearchParams(address))).toEqual({ keep: '1', org: 'org:1', heatPage: 'pricing', heatDevice: 'mobile', heatView: 'scroll' });
      fireEvent.click(button('heatLinkCopy')!);
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      expect(new URL(writeText.mock.calls[0]![0]).search).toBe(address);
    } finally { Reflect.deleteProperty(navigator, 'clipboard'); }
  });

  it('a link opens the same view; an unknown value in it is dropped', async () => {
    getHeatmap.mockResolvedValue(view());
    render(<HeatmapPanel orgId="org:1" />, '?org=org:1&heatPage=home&heatDevice=tablet&heatDays=7&heatView=scroll&heatSource=email&heatVersion=exp1/a&heatLayout=4');
    expect(await screen.findByRole('table', { name: tx('heatScrollCaption') })).toBeTruthy();
    expect(getHeatmap.mock.calls).toEqual([['org:1', { page: 'home', device: 'tablet', days: 7, arm: 'exp1/a', source: 'email', version: 4 }]]);
    cleanup();
    getHeatmap.mockClear();
    render(<HeatmapPanel orgId="org:1" />, '?org=org:1&heatPage=home&heatDevice=watch&heatDays=14&heatView=x&heatSource=google&heatLayout=-1');
    await screen.findByRole('img');
    expect(getHeatmap.mock.calls).toEqual([['org:1', { page: 'home', device: 'all', days: 30 }]]);
  });

  it('filters made for another client are ignored and removed; a page not measured here says so and brings no version', async () => {
    getHeatmap.mockResolvedValue(view());
    render(<HeatmapPanel orgId="org:1" />, '?org=org:2&heatPage=home&heatDevice=mobile&heatVersion=exp1/a');
    await screen.findByRole('img');
    expect(getHeatmap.mock.calls).toEqual([['org:1', { page: 'pricing', device: 'all', days: 30 }]]);
    expect(address).toBe('');
    cleanup();
    getHeatmap.mockClear();
    render(<HeatmapPanel orgId="org:1" />, '?org=org:1&heatPage=removed&heatVersion=exp1/a&heatLayout=4');
    await screen.findByRole('img');
    expect(getHeatmap.mock.calls).toEqual([['org:1', { page: 'pricing', device: 'all', days: 30 }]]);
    fireEvent.click(screen.getByRole('button', { name: String(i18n.t('common:deepLinkMissingClear')) }));
    expect(address).toBe('');
    expect(screen.queryByRole('button', { name: String(i18n.t('common:deepLinkMissingClear')) })).toBeNull();
  });

  // Sabotage (heatLink.ts): dropping the client check from `readHeatFilters` reds this. The
  // address is cleaned right after, so only the reads show whose filters were used.
  it('switching client never reads the new one with the filters of the last', async () => {
    getHeatmap.mockResolvedValue(view());
    const at = (orgId: string): ReactElement => <MemoryRouter initialEntries={['/analytics?org=org:1&heatPage=home&heatDevice=mobile&heatVersion=exp1/a']}><HeatmapPanel orgId={orgId} /></MemoryRouter>;
    const { rerender } = rtlRender(at('org:1'));
    await screen.findByRole('img');
    expect(getHeatmap).toHaveBeenLastCalledWith('org:1', { page: 'home', device: 'mobile', days: 30, arm: 'exp1/a' });
    getHeatmap.mockClear();
    rerender(at('org:2'));
    await screen.findByRole('img');
    expect(getHeatmap).toHaveBeenCalled();
    for (const call of getHeatmap.mock.calls) expect(call).toEqual(['org:2', { page: 'pricing', device: 'all', days: 30 }]);
  });
});
