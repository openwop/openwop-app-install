/**
 * ADR 0949 P4b — the create form: choosing Optimize creates an Optimize
 * experiment with the safe defaults; each kind's help is tied to its radio
 * (ux-review, DESIGN.md §5.1). ADR 1246 P7: a deep link from a campaign's
 * Measure step (`kind=funnel.step&target=<funnelId>:<stepId>`) prefills the
 * target, and the person still names it and picks variant B.
 *
 * Sabotage (w76 probes): changing any of the Optimize defaults, the org, the surface
 * or the arm split in the create body reds the first case; dropping either radio's
 * `aria-describedby` reds the second.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { t } from 'i18next';
import type * as EC from '../experimentsClient.js';

const access = vi.hoisted(() => ({ useFeatureAccess: vi.fn() }));
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({ useFeatureAccess: access.useFeatureAccess }));

const api = vi.hoisted(() => ({
  listExperiments: vi.fn<typeof EC.listExperiments>(), createExperiment: vi.fn<typeof EC.createExperiment>(),
  // RTE-07 — the list page reads the client's serve-defaults switch.
  getServeDefaults: vi.fn<typeof EC.getServeDefaults>(),
  getSplitWatch: vi.fn<typeof EC.getSplitWatch>(),
}));
vi.mock('../experimentsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...api }));
const cms = vi.hoisted(() => ({
  listOrgs: vi.fn(async () => [{ orgId: 'o1', name: 'Acme' }]),
  listPages: vi.fn(async () => [{ pageId: 'p1', title: 'Landing', slug: 'landing', status: 'published', sections: [], version: 1, updatedAt: '' }]),
  listVersions: vi.fn(async () => [{ versionId: 'v2', version: 2, snapshot: { title: 'Short hero', slug: 's', sections: [] }, publishedAt: '', publishedBy: '' }]),
  // ADR 1290 — the one-change editor reads the live page and saves through the server.
  getPage: vi.fn(async () => ({ pageId: 'p1', title: 'Landing', slug: 'landing', status: 'published', version: 3, updatedAt: '',
    sections: [{ sectionId: 'sec:hero', type: 'hero', data: { heading: 'Old headline', columns: 2, dark: true } }, { sectionId: 'sec:shared', type: 'cta', data: {}, ref: { sharedSectionId: 'sh1' } }] })),
  createOneChangeVersion: vi.fn(async () => ({ versionId: 'v9', version: 3, sectionId: 'sec:hero', fields: ['heading'] })),
}));
vi.mock('../../cms/cmsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...cms }));
const fn = vi.hoisted(() => ({ listFunnels: vi.fn(async (): Promise<unknown[]> => []) }));
vi.mock('../../funnels/funnelsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listFunnels: fn.listFunnels }));

const { ExperimentsPage } = await import('../ExperimentsPage.js');

const CREATED: EC.Experiment = {
  experimentId: 'exp:new', orgId: 'o1', name: 'Hero', hypothesis: '', surface: { kind: 'cms.page', ref: 'p1' },
  arms: [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: 'v2', weight: 50 }],
  mode: 'optimize', status: 'draft', epochs: [], createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
};
const helpOf = (radio: HTMLElement): string | null | undefined => {
  const id = radio.getAttribute('aria-describedby');
  expect(id).toBeTruthy();
  return document.getElementById(id ?? '')?.textContent;
};

beforeEach(() => {
  vi.clearAllMocks();
  access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
  api.listExperiments.mockResolvedValue([]);
  api.getServeDefaults.mockResolvedValue({ on: false });
  api.getSplitWatch.mockResolvedValue({ mode: 'stop' });
  api.createExperiment.mockResolvedValue(CREATED);
  fn.listFunnels.mockResolvedValue([]);
});
afterEach(cleanup);

describe('ADR 0949 P4b — create', () => {
  it('Optimize creates an Optimize experiment with the safe defaults', async () => {
    render(<MemoryRouter><ExperimentsPage /></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText(t('experiments:fieldName')), { target: { value: 'Hero' } });
    fireEvent.click(screen.getByRole('radio', { name: t('experiments:modeOptimize') }));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Landing' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText(t('experiments:fieldPage')), { target: { value: 'p1' } });
    await waitFor(() => expect(screen.getByRole('option', { name: /Short hero/ })).toBeTruthy());
    // The variant label also holds its help line, so this one matches by substring.
    fireEvent.change(screen.getByLabelText(t('experiments:fieldVariantVersion', { letter: 'B' }), { exact: false }), { target: { value: 'v2' } });
    fireEvent.click(screen.getByRole('button', { name: t('experiments:create') }));
    await waitFor(() => expect(api.createExperiment).toHaveBeenCalledWith('o1', {
      name: 'Hero',
      surface: { kind: 'cms.page', ref: 'p1' },
      arms: [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: 'v2', weight: 50 }],
      mode: 'optimize',
      optimize: { rewardMetric: { kind: 'conversion', name: 'conversion' }, floorPct: 5, epochMinutes: 1440 },
    }));
  });

  it('each kind\'s help is tied to its radio', async () => {
    render(<MemoryRouter><ExperimentsPage /></MemoryRouter>);
    const optimize = await screen.findByRole('radio', { name: t('experiments:modeOptimize') });
    expect(helpOf(optimize)).toBe(t('experiments:modeOptimizeHelp'));
    expect(helpOf(screen.getByRole('radio', { name: t('experiments:modeDecide') }))).toBe(t('experiments:modeDecideHelp'));
  });

  it('ADR 1246 P7 — a deep link prefills the funnel step; the person names it and picks variant B', async () => {
    fn.listFunnels.mockResolvedValue([{ funnelId: 'f1', name: 'Spring', steps: [{ stepId: 'land', kind: 'landing', name: 'Hero', pageId: 'p1' }] }]);
    render(<MemoryRouter initialEntries={['/experiments?org=o1&kind=funnel.step&target=f1%3Aland']}><ExperimentsPage /></MemoryRouter>);
    const step = await screen.findByLabelText(t('experiments:fieldStep')) as HTMLSelectElement;
    await waitFor(() => expect(step.value).toBe('f1:land'));
    expect((screen.getByLabelText(t('experiments:fieldKind')) as HTMLSelectElement).value).toBe('funnel.step');
    expect(api.createExperiment).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(t('experiments:fieldName')), { target: { value: 'Second headline' } });
    fireEvent.change(screen.getByLabelText(t('experiments:fieldVariantPage', { letter: 'B' }), { exact: false }), { target: { value: 'p1' } });
    fireEvent.click(screen.getByRole('button', { name: t('experiments:create') }));
    await waitFor(() => expect(api.createExperiment).toHaveBeenCalledWith('o1', expect.objectContaining({ surface: { kind: 'funnel.step', ref: 'f1:land' } })));
  });
});

describe('ADR 1290 (EXP-02) — A/B/n and one-change variants', () => {
  const openPage = async (): Promise<void> => {
    render(<MemoryRouter><ExperimentsPage /></MemoryRouter>);
    fireEvent.change(await screen.findByLabelText(t('experiments:fieldName')), { target: { value: 'Three ways' } });
    await waitFor(() => expect(screen.getByRole('option', { name: 'Landing' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText(t('experiments:fieldPage')), { target: { value: 'p1' } });
    await waitFor(() => expect(screen.getByRole('option', { name: /Short hero/ })).toBeTruthy());
  };

  it('a version made here fills a variant, a second variant is added, and the split stays even', async () => {
    await openPage();
    fireEvent.click(screen.getByRole('button', { name: t('experiments:oneChangeOpen') }));
    const section = await screen.findByLabelText(t('experiments:oneChangeSection'));
    // A shared section is changed where it is shared, so it is not offered.
    expect(screen.queryByRole('option', { name: /cta/ })).toBeNull();
    fireEvent.change(section, { target: { value: 'sec:hero' } });
    const save = screen.getByRole('button', { name: t('experiments:oneChangeCreate') }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); // nothing changed yet
    expect(screen.queryByLabelText('dark')).toBeNull(); // only text and numbers are retyped here
    fireEvent.change(screen.getByLabelText('heading'), { target: { value: 'New headline' } });
    fireEvent.click(save);
    await waitFor(() => expect(cms.createOneChangeVersion).toHaveBeenCalledWith('o1', 'p1', { sectionId: 'sec:hero', fields: { heading: 'New headline' } }));
    const b = screen.getByLabelText(t('experiments:fieldVariantVersion', { letter: 'B' })) as HTMLSelectElement;
    await waitFor(() => expect(b.value).toBe('v9'));
    expect(screen.getByRole('option', { name: t('experiments:oneChangeOption', { n: '3', fields: 'heading' }) })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: t('experiments:addVariant', { letter: 'C' }) }));
    const c = screen.getByLabelText(t('experiments:fieldVariantVersion', { letter: 'C' })) as HTMLSelectElement;
    // B's version is not offered again in C.
    expect([...c.options].map((o) => o.value)).toEqual(['', 'v2']);
    fireEvent.change(c, { target: { value: 'v2' } });
    fireEvent.click(screen.getByRole('button', { name: t('experiments:create') }));
    await waitFor(() => expect(api.createExperiment).toHaveBeenCalledWith('o1', expect.objectContaining({
      arms: [{ key: 'control', ref: null, weight: 34 }, { key: 'b', ref: 'v9', weight: 33 }, { key: 'c', ref: 'v2', weight: 33 }],
    })));
  });

  it('caps a page test at five variants besides A, and a removed variant leaves the split', async () => {
    await openPage();
    // One variant, still empty: nothing to create yet.
    expect((screen.getByRole('button', { name: t('experiments:create') }) as HTMLButtonElement).disabled).toBe(true);
    for (const letter of ['C', 'D', 'E', 'F']) fireEvent.click(screen.getByRole('button', { name: t('experiments:addVariant', { letter }) }));
    expect(screen.queryByRole('button', { name: t('experiments:addVariant', { letter: 'G' }) })).toBeNull();
    expect(screen.getByText(t('experiments:variantCap', { n: '5' }))).toBeTruthy();
    // An empty variant keeps the draft from being created.
    expect((screen.getByRole('button', { name: t('experiments:create') }) as HTMLButtonElement).disabled).toBe(true);
    for (const letter of ['F', 'E', 'D', 'C']) fireEvent.click(screen.getByRole('button', { name: t('experiments:removeVariant', { letter }) }));
    expect(screen.queryByRole('button', { name: t('experiments:removeVariant', { letter: 'B' }) })).toBeNull();
  });

  it('a page that is not live says so instead of offering sections', async () => {
    cms.getPage.mockResolvedValueOnce({ pageId: 'p1', title: 'Landing', slug: 'landing', status: 'draft', version: 1, updatedAt: '', sections: [] } as never);
    await openPage();
    fireEvent.click(screen.getByRole('button', { name: t('experiments:oneChangeOpen') }));
    expect(await screen.findByText(t('experiments:oneChangeNotPublished'))).toBeTruthy();
    expect(screen.queryByLabelText(t('experiments:oneChangeSection'))).toBeNull();
  });
});

