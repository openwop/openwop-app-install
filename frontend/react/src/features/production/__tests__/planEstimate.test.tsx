/**
 * unique-kill: frontend/react/src/features/production/PlanEstimate.tsx — a missing cost total shown as a money range, or an absent confidence rating drawn as zero percent
 *
 * Campaign Studio PRO-04 (part) — the plan view shows the whole estimate, and a
 * missing cost forces low confidence.
 *
 * Sabotages (each run, each red): the model's rating used as the level when an
 * item has no cost reds 2 and the rule case; a missing total not lowering reds 3;
 * milestones hidden reds 1; an absent rating shown as 0% reds 4; a zero total
 * shown as a money range reds 3.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, screen, waitFor, within } from '@testing-library/react';
import i18n from '../../../i18n/index.js';
import { PlanEstimate, planConfidence } from '../PlanEstimate.js';
import type { CampaignBrief } from '../../campaign-brief/campaignBriefClient.js';
import type { ProductionPlan, ProductionRecommendation } from '../productionClient.js';

const briefs = vi.hoisted(() => ({ listBriefs: vi.fn<(orgId?: string) => Promise<CampaignBrief[]>>() }));
vi.mock('../../campaign-brief/campaignBriefClient.js', () => ({ listBriefs: briefs.listBriefs }));
import { PlanScope, campaignBudgetOf, planDay, scopeWarnings } from '../PlanScope.js';

const rec = (min: number, max: number): ProductionRecommendation => ({
  assetType: 'Video', assetDescription: '', executionRoute: 'internal' as ProductionRecommendation['executionRoute'], rationale: '',
  budget: { min, max, currency: 'USD' }, timelineEstimate: '',
});
const plan = (over: Partial<ProductionPlan> = {}): ProductionPlan => ({
  planId: 'p1', orgId: 'o1', strategySummary: 'S', recommendations: [rec(1000, 2000), rec(500, 800)],
  totalBudget: { min: 1500, max: 2800, currency: 'USD' },
  timeline: { estimatedDeliveryDate: '2027-02-01', milestones: [{ date: '2027-01-10', deliverable: 'Script' }, { date: '2027-01-24', deliverable: 'First cut' }] },
  capabilityAssessment: { strengths: ['video editing'], gaps: [], overallRecommendation: 'Keep editing in house.', confidence: 0.82 },
  status: 'draft' as ProductionPlan['status'], generatedAt: '', updatedAt: '', ...over,
} as ProductionPlan);

afterEach(cleanup);

describe('PRO-04 — plan estimate', () => {
  it('1. a complete plan shows total, delivery, milestones, basis and the stated confidence', () => {
    render(<PlanEstimate plan={plan()} />);
    expect(screen.getByTestId('plan-total').textContent).toBe('$1,500.00–$2,800.00, an estimate');
    expect(screen.getByTestId('plan-delivery').textContent).toBe('2027-02-01');
    const items = within(screen.getByTestId('plan-milestones')).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['2027-01-10 · Script', '2027-01-24 · First cut']);
    expect(screen.getByTestId('plan-confidence').textContent).toBe('High The plan rates itself at 82%.');
    expect(screen.getByTestId('plan-basis').textContent).toContain('They are estimates, not quotes.');
    expect(screen.getByTestId('plan-basis').textContent).toContain('Counted as strengths: video editing.');
    expect(screen.getByTestId('plan-basis').textContent).toContain('Keep editing in house.');
    expect(screen.queryByText(/Confidence is low/)).toBeNull();
  });

  it('2. an item with no cost forces low confidence, says why, and keeps the plan\'s own figure in view', () => {
    render(<PlanEstimate plan={plan({ recommendations: [rec(1000, 2000), rec(0, 0)] })} />);
    expect(screen.getByTestId('plan-confidence').textContent).toBe('Low The plan rates itself at 82%.');
    expect(screen.getByText('Confidence is low because 1 item has no cost. The total leaves it out.')).toBeTruthy();
  });

  it('3. a plan with no usable total is low confidence and shows no money range', () => {
    render(<PlanEstimate plan={plan({ totalBudget: { min: 0, max: 0, currency: 'USD' } })} />);
    expect(screen.getByTestId('plan-total').textContent).toBe('No total was given.');
    expect(screen.getByTestId('plan-confidence').textContent).toContain('Low');
    expect(screen.getByText('Confidence is low because the plan has no total cost.')).toBeTruthy();
  });

  it('4. a sparse plan says what is missing and never invents a rating', () => {
    const sparse = plan({ timeline: { milestones: [] }, capabilityAssessment: { strengths: [], gaps: [], overallRecommendation: '', confidence: Number.NaN } });
    render(<PlanEstimate plan={sparse} />);
    expect(screen.getByTestId('plan-delivery').textContent).toBe('No delivery date was given.');
    expect(screen.getByText('This plan has no milestones.')).toBeTruthy();
    expect(screen.getByTestId('plan-confidence').textContent).toBe('Low The plan gives no rating of its own.');
  });

  it('the rule: the level is the plan\'s own only when every cost is present', () => {
    expect(planConfidence(plan())).toMatchObject({ level: 'high', loweredBy: null, uncosted: 0, hasTotal: true });
    expect(planConfidence(plan({ capabilityAssessment: { strengths: [], gaps: [], overallRecommendation: '', confidence: 0.5 } })).level).toBe('medium');
    expect(planConfidence(plan({ capabilityAssessment: { strengths: [], gaps: [], overallRecommendation: '', confidence: 0.2 } })).level).toBe('low');
    expect(planConfidence(plan({ recommendations: [rec(0, 0), rec(0, 0)] }))).toMatchObject({ level: 'low', loweredBy: 'uncosted', uncosted: 2 });
    // A rating outside 0..1 is not a rating.
    expect(planConfidence(plan({ capabilityAssessment: { strengths: [], gaps: [], overallRecommendation: '', confidence: 82 } }))).toMatchObject({ stated: null, level: 'low', loweredBy: 'not_stated' });
  });
});

// ── Campaign Studio PRO-06 — where a plan asks for more than it has (PlanScope.tsx) ──
// Red when: an in-house item with missing skills, items that exceed the plan's own
// total, a milestone after the delivery date, a delivery date that has passed or a
// plan above the campaign budget shows no warning; a warning fires across
// currencies, on a date written in words, on a finished plan, or on an outside
// route; a brief budget in a currency with no minor unit is divided by 100; a
// failed budget read passes as "nothing to warn about".
const TODAY = '2026-12-19';
const scopeRec = (over: Partial<ProductionRecommendation> = {}): ProductionRecommendation => ({
  assetType: 'Launch video', assetDescription: '', executionRoute: 'internal', rationale: '', budget: { min: 1000, max: 2000, currency: 'USD' }, timelineEstimate: '', ...over,
});
const gaps = (...g: string[]): NonNullable<ProductionRecommendation['internalMatch']> => ({ suggestedMembers: [], matchingSkills: [], gaps: g });
const scopePlan = (over: Partial<ProductionPlan> = {}): ProductionPlan => ({
  planId: 'pl1', orgId: 'o1', strategySummary: '', recommendations: [scopeRec()], totalBudget: { min: 1000, max: 2000, currency: 'USD' },
  timeline: { milestones: [] }, capabilityAssessment: { strengths: [], gaps: [], overallRecommendation: '', confidence: 0.8 },
  status: 'draft', generatedAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...over,
});
const warn = (p: ProductionPlan, campaignBudget?: { total: number; currency: string } | null) => scopeWarnings(p, { today: TODAY, ...(campaignBudget !== undefined ? { campaignBudget } : {}) });

describe('PRO-06 — planDay', () => {
  it.each<[string | undefined, string | null]>([
    ['2026-12-31', '2026-12-31'], ['2026-12-31T10:00:00Z', '2026-12-31'], [' 2026-12-31 ', '2026-12-31'],
    ['2026-02-30', null], ['2026-13-01', null], ['week 3', null], ['12/31/2026', null], ['2026-12-31 or so', null], ['', null], [undefined, null],
  ])('%s → %s', (raw, expected) => { expect(planDay(raw)).toBe(expected); });
});

describe('PRO-06 — campaignBudgetOf', () => {
  it('turns minor units into major units by the currency\'s own minor unit', () => {
    expect(campaignBudgetOf({ totalMinor: 250_000, currency: 'usd' })).toEqual({ total: 2500, currency: 'USD' });
    expect(campaignBudgetOf({ totalMinor: 250_000, currency: 'JPY' })).toEqual({ total: 250_000, currency: 'JPY' });
    expect(campaignBudgetOf({ totalMinor: 2500, currency: 'KWD' })).toEqual({ total: 2.5, currency: 'KWD' });
  });
  it.each([
    ['no budget', undefined], ['no total', { currency: 'USD' }], ['no currency', { totalMinor: 100 }],
    ['a zero total', { totalMinor: 0, currency: 'USD' }], ['a currency that is not one', { totalMinor: 100, currency: 'dollars' }],
  ])('%s is no budget to compare with', (_n, b) => { expect(campaignBudgetOf(b)).toBeNull(); });
});

describe('PRO-06 — scopeWarnings', () => {
  it('a plan that fits has no warning', () => {
    expect(warn(scopePlan({ timeline: { estimatedDeliveryDate: '2027-01-31', milestones: [{ date: '2027-01-31', deliverable: 'Final cut' }] } }), { total: 1000, currency: 'USD' })).toEqual([]);
  });

  it('skills: in-house or mixed work with skills the team lacks, never outside work, never a blank', () => {
    expect(warn(scopePlan({ recommendations: [scopeRec({ internalMatch: gaps('Motion graphics', ' ', 'Colour grading') })] }))).toEqual([{ code: 'skills_missing', asset: 'Launch video', skills: ['Motion graphics', 'Colour grading'] }]);
    expect(warn(scopePlan({ recommendations: [scopeRec({ executionRoute: 'hybrid', internalMatch: gaps('Editing') })] }))).toEqual([{ code: 'skills_missing', asset: 'Launch video', skills: ['Editing'] }]);
    expect(warn(scopePlan({ recommendations: [scopeRec({ executionRoute: 'agency', internalMatch: gaps('Editing') }), scopeRec({ executionRoute: 'contractor', internalMatch: gaps('Editing') })] }))).toEqual([]);
    expect(warn(scopePlan({ recommendations: [scopeRec({ internalMatch: gaps('  ') }), scopeRec()] }))).toEqual([]);
  });

  it('budget: the items\' lowest costs against the plan\'s highest total, in one currency only', () => {
    const two = [scopeRec({ budget: { min: 1200, max: 1500, currency: 'USD' } }), scopeRec({ assetType: 'Ad set', budget: { min: 900, max: 1000, currency: 'usd' } })];
    expect(warn(scopePlan({ recommendations: two, totalBudget: { min: 1500, max: 2000, currency: 'USD' } }))).toEqual([{ code: 'items_exceed_total', itemsMin: 2100, totalMax: 2000, currency: 'USD' }]);
    // Exactly the total is not over it.
    expect(warn(scopePlan({ recommendations: two, totalBudget: { min: 1500, max: 2100, currency: 'USD' } }))).toEqual([]);
    // Another currency on an item, or no usable total: no sum is claimed.
    expect(warn(scopePlan({ recommendations: [two[0]!, scopeRec({ budget: { min: 900, max: 1000, currency: 'EUR' } })], totalBudget: { min: 1500, max: 2000, currency: 'USD' } }))).toEqual([]);
    expect(warn(scopePlan({ recommendations: two, totalBudget: { min: 0, max: 0, currency: 'USD' } }))).toEqual([]);
    // An item with no cost is left out of the sum, not counted as zero-cost proof.
    expect(warn(scopePlan({ recommendations: [...two, scopeRec({ budget: { min: 0, max: 0, currency: 'USD' } })], totalBudget: { min: 1500, max: 2000, currency: 'USD' } }))).toHaveLength(1);
  });

  it('budget: the plan\'s lowest estimate against the campaign\'s whole budget', () => {
    const p = scopePlan({ totalBudget: { min: 3000, max: 5000, currency: 'USD' }, recommendations: [scopeRec({ budget: { min: 3000, max: 5000, currency: 'USD' } })] });
    expect(warn(p, { total: 2500, currency: 'USD' })).toEqual([{ code: 'over_campaign_budget', planMin: 3000, campaign: 2500, currency: 'USD' }]);
    expect(warn(p, { total: 3000, currency: 'USD' })).toEqual([]);
    expect(warn(p, { total: 2500, currency: 'EUR' })).toEqual([]);
    expect(warn(p, null)).toEqual([]);
    expect(warn(p)).toEqual([]);
  });

  it('time: a milestone after the delivery date, and a delivery date that has passed', () => {
    const timeline = { estimatedDeliveryDate: '2027-01-15', milestones: [{ date: '2027-01-10', deliverable: 'Rough cut' }, { date: '2027-01-15', deliverable: 'Final cut' }, { date: '2027-01-20T09:00:00Z', deliverable: 'Subtitles' }, { date: 'week 6', deliverable: 'Review' }] };
    expect(warn(scopePlan({ timeline }))).toEqual([{ code: 'milestone_after_delivery', deliverable: 'Subtitles', date: '2027-01-20', delivery: '2027-01-15' }]);
    expect(warn(scopePlan({ timeline: { estimatedDeliveryDate: '2026-12-18', milestones: [] } }))).toEqual([{ code: 'delivery_passed', delivery: '2026-12-18' }]);
    // Today is not past; a finished plan is not late; a date in words is not compared.
    expect(warn(scopePlan({ timeline: { estimatedDeliveryDate: TODAY, milestones: [] } }))).toEqual([]);
    expect(warn(scopePlan({ status: 'completed', timeline: { estimatedDeliveryDate: '2026-12-18', milestones: [] } }))).toEqual([]);
    expect(warn(scopePlan({ timeline: { estimatedDeliveryDate: 'end of January', milestones: [{ date: '2027-03-01', deliverable: 'Late' }] } }))).toEqual([]);
    for (const status of ['approved', 'in_production'] as const) expect(warn(scopePlan({ status, timeline: { estimatedDeliveryDate: '2026-12-18', milestones: [] } }))).toHaveLength(1);
  });
});

describe('PRO-06 — the plan dialog section', () => {
  const brief = (budget: CampaignBrief['budget']): CampaignBrief => ({
    id: 'b1', tenantId: 't', orgId: 'o1', name: 'Launch', objective: '', personaIds: [], productName: '', productDescription: '', industryVertical: '',
    channels: [], messaging: { primaryValueProp: '', toneOverride: '', proofPoints: [], ctaStrategy: '' }, ...(budget ? { budget } : {}), status: 'draft', kernelStale: false, createdBy: 'u', createdAt: '', updatedAt: '',
  });
  beforeEach(async () => {
    await i18n.loadNamespaces('production');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

  it('shows each warning in words, with money formatted', async () => {
    briefs.listBriefs.mockResolvedValue([brief({ totalMinor: 250_000, currency: 'USD' })]);
    render(<PlanScope orgId="o1" plan={scopePlan({
      briefId: 'b1', totalBudget: { min: 3000, max: 3500, currency: 'USD' },
      recommendations: [scopeRec({ budget: { min: 2500, max: 3000, currency: 'USD' }, internalMatch: gaps('Motion graphics') }), scopeRec({ assetType: 'Ad set', executionRoute: 'agency', budget: { min: 1500, max: 2000, currency: 'USD' } })],
      timeline: { estimatedDeliveryDate: '2026-12-18', milestones: [{ date: '2026-12-20', deliverable: 'Final cut' }] },
    })} />);
    await screen.findByText('The plan’s lowest estimate, $3,000.00, is more than the campaign’s whole budget of $2,500.00.');
    expect(briefs.listBriefs).toHaveBeenCalledWith('o1');
    expect(screen.getByText('Launch video is planned in-house, but the plan lists skills the team lacks for it: Motion graphics.')).toBeTruthy();
    expect(screen.getByText('The items add up to at least $4,000.00, which is more than the plan’s total of $3,500.00.')).toBeTruthy();
    expect(screen.getByText('“Final cut” is due 2026-12-20, after the plan’s delivery date of 2026-12-18.')).toBeTruthy();
    expect(screen.getByText('The delivery date, 2026-12-18, has passed.')).toBeTruthy();
    expect(screen.queryByTestId('plan-scope-unread')).toBeNull();
  });

  it('a plan that fits shows nothing, and a plan with no brief asks for no budget', async () => {
    render(<PlanScope orgId="o1" plan={scopePlan()} />);
    await waitFor(() => expect(screen.queryByTestId('plan-scope')).toBeNull());
    expect(briefs.listBriefs).not.toHaveBeenCalled();
    cleanup();
    briefs.listBriefs.mockResolvedValue([brief({ totalMinor: 900_000, currency: 'USD' }), { ...brief({ totalMinor: 1, currency: 'USD' }), id: 'other' }]);
    render(<PlanScope orgId="o1" plan={scopePlan({ briefId: 'b1' })} />);
    await waitFor(() => expect(briefs.listBriefs).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('plan-scope')).toBeNull();
  });

  it('a budget that could not be read is said, beside the warnings that could be made', async () => {
    briefs.listBriefs.mockRejectedValue(new Error('500'));
    render(<PlanScope orgId="o1" plan={scopePlan({ briefId: 'b1', recommendations: [scopeRec({ internalMatch: gaps('Editing') })] })} />);
    expect((await screen.findByTestId('plan-scope-unread')).textContent).toBe('The campaign’s budget could not be read, so this plan was not compared with it.');
    expect(screen.getByText(/skills the team lacks for it: Editing\./)).toBeTruthy();
    cleanup();
    render(<PlanScope orgId="o1" plan={scopePlan({ briefId: 'b1' })} />);
    expect(await screen.findByTestId('plan-scope-unread')).toBeTruthy();
  });

  it('a brief that is gone, or plans no total, is no budget to compare with and no failure', async () => {
    briefs.listBriefs.mockResolvedValue([brief(undefined)]);
    render(<PlanScope orgId="o1" plan={scopePlan({ briefId: 'b1', totalBudget: { min: 9_000_000, max: 9_500_000, currency: 'USD' }, recommendations: [] })} />);
    await waitFor(() => expect(briefs.listBriefs).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('plan-scope')).toBeNull();
  });
});
