/**
 * unique-kill: frontend/react/src/features/production/PlanMatches.tsx — an in-house route that names nobody shown with no warning, or a matched vendor left off the plan dialog
 *
 * Campaign Studio PRO-03 — who and which vendors a production plan matched.
 *
 *   1. `routeConcerns`: in-house with no named person, outside with no vendor, and
 *      hybrid with either side missing; a blank name does not count as a person;
 *   2. the people, their roles and reasons, the matching skills, what is missing and
 *      the vendors with their type and reason are shown;
 *   3. a backed route with no other detail shows the people and no warning;
 *   4. each concern has its own warning; the source note appears only with names;
 *   5. the plan dialog on the real page shows each asset's own matches, read through
 *      the real client over HTTP.
 *
 * Sabotage (PlanMatches.tsx), one at a time: blank names counted reds 1; hybrid
 * treated as in-house only reds 1; the vendor list dropped reds 2 and 5; the reason
 * dropped reds 2; a warning for a backed route reds 3; the two warnings swapped reds 4.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../../i18n/index.js';
import { config } from '../../../client/config.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
import type { ExecutionRoute, ProductionPlan, ProductionRecommendation } from '../productionClient.js';

const { useFeatureAccess } = vi.hoisted(() => ({
  useFeatureAccess: vi.fn<typeof import('../../../featureToggles/FeatureAccessContext.js')['useFeatureAccess']>(),
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (original) => ({
  ...(await original<typeof import('../../../featureToggles/FeatureAccessContext.js')>()), useFeatureAccess,
}));
import { ProductionPage } from '../ProductionPage.js';
import { PlanMatches, routeConcerns } from '../PlanMatches.js';

const PERSON = { name: 'Dana Ortiz', role: 'Designer', fitReason: 'Has made every landing page this year' };
const VENDOR = { vendorId: 'vnd:1', name: 'Northlight Films', type: 'agency' as const, matchReason: 'Shot the last two launch videos' };
const rec = (executionRoute: ExecutionRoute, over: Partial<ProductionRecommendation> = {}): ProductionRecommendation => ({
  assetType: 'Launch video', assetDescription: '', executionRoute, rationale: 'Because', budget: { min: 100, max: 200, currency: 'USD' }, timelineEstimate: 'Week 2', ...over,
});
const people = (...rows: Array<typeof PERSON>): NonNullable<ProductionRecommendation['internalMatch']> => ({ suggestedMembers: rows, matchingSkills: [], gaps: [] });
const IN_HOUSE = 'This plan routes work in-house but names no one on the team for it. Check who would do it before approving.';
const OUTSIDE = 'This plan routes work outside but matched no vendor on file. It needs a vendor you have not added yet.';
const SOURCE = 'Names and reasons come from the plan. A vendor is always one from your directory; a person’s name is not checked against your team.';

beforeEach(async () => { await i18n.loadNamespaces('production'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('PRO-03 — routeConcerns', () => {
  it.each<[string, ProductionRecommendation, string[]]>([
    ['in-house with a person', rec('internal', { internalMatch: people(PERSON) }), []],
    ['in-house with nobody', rec('internal'), ['in_house_no_person']],
    ['in-house with an empty list', rec('internal', { internalMatch: people() }), ['in_house_no_person']],
    ['in-house whose only person has a blank name', rec('internal', { internalMatch: people({ ...PERSON, name: '   ' }) }), ['in_house_no_person']],
    ['in-house with a vendor and nobody', rec('internal', { matchingVendors: [VENDOR] }), ['in_house_no_person']],
    ['agency with a vendor', rec('agency', { matchingVendors: [VENDOR] }), []],
    ['agency with no vendor', rec('agency', { internalMatch: people(PERSON) }), ['outside_no_vendor']],
    ['contractor with an empty vendor list', rec('contractor', { matchingVendors: [] }), ['outside_no_vendor']],
    ['hybrid with both', rec('hybrid', { internalMatch: people(PERSON), matchingVendors: [VENDOR] }), []],
    ['hybrid with a person only', rec('hybrid', { internalMatch: people(PERSON) }), ['outside_no_vendor']],
    ['hybrid with a vendor only', rec('hybrid', { matchingVendors: [VENDOR] }), ['in_house_no_person']],
    ['hybrid with neither', rec('hybrid'), ['in_house_no_person', 'outside_no_vendor']],
  ])('1. %s', (_label, r, want) => {
    expect(routeConcerns(r)).toEqual(want);
  });
});

describe('PRO-03 — the matches under a recommendation', () => {
  it('2. shows people with role and reason, matching skills, what is missing, and vendors with type and reason', () => {
    render(<PlanMatches rec={rec('hybrid', {
      internalMatch: { suggestedMembers: [PERSON, { name: 'Sam Lee', role: '', fitReason: '' }, { name: ' ', role: 'Ghost', fitReason: 'none' }], matchingSkills: ['Figma', ' ', 'Copywriting'], gaps: ['Motion graphics'] },
      matchingVendors: [VENDOR, { vendorId: 'vnd:2', name: 'Pat Reyes', type: 'contractor', matchReason: '' }],
    })} />);
    expect(within(screen.getByTestId('plan-match-people')).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Dana Ortiz (Designer): Has made every landing page this year',
      'Sam Lee',
    ]);
    expect(screen.getByTestId('plan-match-skills').textContent).toBe('Skills that match: Figma, Copywriting');
    expect(screen.getByTestId('plan-match-missing').textContent).toBe('Missing for this asset: Motion graphics');
    expect(within(screen.getByTestId('plan-match-vendors')).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Northlight Films (Agency): Shot the last two launch videos',
      'Pat Reyes (Contractor)',
    ]);
    expect(screen.queryByText(IN_HOUSE)).toBeNull();
    expect(screen.queryByText(OUTSIDE)).toBeNull();
    expect(screen.getByText(SOURCE)).toBeTruthy();
  });

  it('3. a backed route with no other detail shows the people, no other section and no warning', () => {
    const { container } = render(<PlanMatches rec={rec('internal', { internalMatch: people(PERSON) })} />);
    expect(within(container).getByTestId('plan-match-people')).toBeTruthy();
    expect(within(container).queryByTestId('plan-match-vendors')).toBeNull();
    expect(within(container).queryByTestId('plan-match-skills')).toBeNull();
    expect(within(container).queryByTestId('plan-match-missing')).toBeNull();
    expect(within(container).queryByText(IN_HOUSE)).toBeNull();
    expect(within(container).queryByText(OUTSIDE)).toBeNull();
  });

  it('4. each concern has its own warning; the source note needs a name to be about', () => {
    render(<PlanMatches rec={rec('internal')} />);
    expect(screen.getByText(IN_HOUSE)).toBeTruthy();
    expect(screen.queryByText(OUTSIDE)).toBeNull();
    expect(screen.queryByText(SOURCE)).toBeNull();
    cleanup();
    render(<PlanMatches rec={rec('agency')} />);
    expect(screen.getByText(OUTSIDE)).toBeTruthy();
    expect(screen.queryByText(IN_HOUSE)).toBeNull();
    cleanup();
    render(<PlanMatches rec={rec('hybrid')} />);
    expect(screen.getByText(IN_HOUSE)).toBeTruthy();
    expect(screen.getByText(OUTSIDE)).toBeTruthy();
  });
});

describe('PRO-03 — the plan dialog on the page, over the real client', () => {
  const root = new URL(`${config.baseUrl}/host/openwop-app`, 'https://app.test').pathname;
  const plan: ProductionPlan = {
    planId: 'pln:matches', orgId: 'org-m', strategySummary: 'Two assets',
    recommendations: [
      rec('agency', { assetType: 'Launch video', matchingVendors: [VENDOR] }),
      rec('internal', { assetType: 'Landing page' }),
    ],
    totalBudget: { min: 200, max: 400, currency: 'USD' }, timeline: { milestones: [] },
    capabilityAssessment: { strengths: [], gaps: [], overallRecommendation: '', confidence: 0.5 },
    status: 'draft', generatedAt: '2026-12-18T00:00:00Z', updatedAt: '2026-12-18T00:00:00Z',
  };
  const response = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

  it('5. each asset shows its own matches: the vendor under the video, the warning under the page', async () => {
    const unexpected: string[] = [];
    useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, status: 'on', isBeta: false, variant: null }));
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : String(input), 'https://app.test').pathname;
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (method === 'GET' && path === `${root}/orgs`) return response({ orgs: [{ orgId: 'org-m', name: 'Owned organization' }] });
      if (method === 'GET' && path === `${root}/production/orgs/org-m/plans`) return response({ plans: [plan] });
      unexpected.push(`${method} ${path}`); throw new Error(`Unexpected HTTP ${method} ${path}`);
    }));
    render(<MemoryRouter initialEntries={['/production?tab=plans&plan=pln%3Amatches']}><ProductionPage /></MemoryRouter>);
    const dialog = await screen.findByRole('dialog', { name: i18n.t('production:planDetailTitle') });
    const cards = within(dialog).getAllByTestId('plan-matches');
    expect(cards).toHaveLength(2);
    const card = (asset: string): HTMLElement => {
      const el = within(dialog).getByText(asset).closest<HTMLElement>('.surface-card');
      if (!el) throw new Error(`no card for ${asset}`);
      return el;
    };
    expect(within(card('Launch video')).getByTestId('plan-match-vendors').textContent).toBe('Northlight Films (Agency): Shot the last two launch videos');
    expect(within(card('Launch video')).queryByText(IN_HOUSE)).toBeNull();
    expect(within(card('Launch video')).queryByText(OUTSIDE)).toBeNull();
    expect(within(card('Landing page')).getByText(IN_HOUSE)).toBeTruthy();
    expect(within(card('Landing page')).queryByTestId('plan-match-vendors')).toBeNull();
    expect(unexpected).toEqual([]);
  });

  // PRO-06 — the dialog compares the plan with the brief it was made from, read
  // through the real brief client. Sabotage (run, red): the dialog not rendering PlanScope.
  it('6. a plan that costs more than its campaign budget says so in the dialog', async () => {
    useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, status: 'on', isBeta: false, variant: null }));
    const asked: string[] = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'https://app.test');
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (method === 'GET' && url.pathname === `${root}/orgs`) return response({ orgs: [{ orgId: 'org-m', name: 'Owned organization' }] });
      if (method === 'GET' && url.pathname === `${root}/production/orgs/org-m/plans`) return response({ plans: [{ ...plan, briefId: 'brf:1' }] });
      if (method === 'GET' && url.pathname.endsWith('/briefs')) { asked.push(url.search); return response({ briefs: [{ id: 'brf:1', budget: { totalMinor: 15_000, currency: 'USD' } }] }); }
      throw new Error(`Unexpected HTTP ${method} ${url.pathname}`);
    }));
    render(<MemoryRouter initialEntries={['/production?tab=plans&plan=pln%3Amatches']}><ProductionPage /></MemoryRouter>);
    const dialog = await screen.findByRole('dialog', { name: i18n.t('production:planDetailTitle') });
    expect(await within(dialog).findByText('The plan’s lowest estimate, $200.00, is more than the campaign’s whole budget of $150.00.')).toBeTruthy();
    expect(asked).toEqual(['?orgId=org-m']);
  });
});
