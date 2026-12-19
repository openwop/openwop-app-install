/** ADR 0172 / 1629 — actual page + productionClient over real Response objects.
 * A recorded zero is neither proof of missing costs nor permission to block an
 * approved zero. No client, formatter, plan-detail or persistence owner is mocked.
 * The feature-access gate is held on; only its permission fixture and HTTP are fake.
 * These source-authored controls are unrun under the local runtime guard.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../../i18n/index.js';
import { formatCurrency } from '../../../i18n/format.js';
import { config } from '../../../client/config.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
import type { ProductionPlan } from '../productionClient.js';

const { useFeatureAccess } = vi.hoisted(() => ({
  useFeatureAccess: vi.fn<typeof import('../../../featureToggles/FeatureAccessContext.js')['useFeatureAccess']>(),
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (original) => ({
  ...(await original<typeof import('../../../featureToggles/FeatureAccessContext.js')>()), useFeatureAccess,
}));
import { ProductionPage } from '../ProductionPage.js';

const root = new URL(`${config.baseUrl}/host/openwop-app`, 'https://app.test').pathname;
const copy = (key: string): string => i18n.t(`production:${key}`);
const unexpected: string[] = [];
const writes: { path: string; body: unknown }[] = [];
let stored: ProductionPlan;
const plan = (min: number, max: number): ProductionPlan => ({
  planId: 'pln:zero-cue', orgId: 'org-cue', strategySummary: 'Existing production estimate',
  recommendations: [{ assetType: 'Landing page', assetDescription: 'An owned draft', executionRoute: 'internal',
    rationale: 'Use the existing owned content', budget: { min, max, currency: 'USD' }, timelineEstimate: 'Week 1' }],
  totalBudget: { min, max, currency: 'USD' }, timeline: { milestones: [] },
  capabilityAssessment: { strengths: [], gaps: [], overallRecommendation: '', confidence: 0.5 },
  status: 'draft', generatedAt: '2026-11-10T00:00:00Z', updatedAt: '2026-11-10T00:00:00Z',
});
const response = (body: unknown): Response => new Response(JSON.stringify(body), {
  status: 200, headers: { 'content-type': 'application/json' },
});
function mount(): void {
  render(<MemoryRouter initialEntries={['/production?tab=plans&plan=pln%3Azero-cue']}><ProductionPage /></MemoryRouter>);
}
async function detail(): Promise<HTMLElement> {
  return screen.findByRole('dialog', { name: copy('planDetailTitle') });
}

beforeEach(async () => {
  await i18n.loadNamespaces('production');
  useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, status: 'on', isBeta: false, variant: null }));
  unexpected.length = 0; writes.length = 0; stored = plan(0, 0);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input), 'https://app.test').pathname;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (method === 'GET' && path === `${root}/orgs`) return response({ orgs: [{ orgId: 'org-cue', name: 'Owned organization' }] });
    if (method === 'GET' && path === `${root}/production/orgs/org-cue/plans`) return response({ plans: [stored] });
    if (method === 'POST' && path === `${root}/production/orgs/org-cue/plans/pln%3Azero-cue/status`) {
      if (typeof init?.body !== 'string') throw new Error('Expected actual serialized status body');
      const body: unknown = JSON.parse(init.body); writes.push({ path, body });
      if (JSON.stringify(body) !== JSON.stringify({ status: 'approved' })) throw new Error('Unexpected production transition');
      stored = { ...stored, status: 'approved' }; return response(stored);
    }
    unexpected.push(`${method} ${path}`); throw new Error(`Unexpected HTTP ${method} ${path}`);
  }));
});
afterEach(() => {
  cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks();
  expect(unexpected).toEqual([]);
});

describe('recorded zero production estimate confirmation over actual HTTP client', () => {
  it('keeps the zero amount and explicit approval available, then retains the cue and approved actions after the actual status response', async () => {
    const original = structuredClone(stored);
    mount(); const modal = await detail();
    expect(within(modal).getByText(copy('budgetZeroCheck'))).toBeTruthy();
    expect(modal.textContent).toContain(`${formatCurrency(0, 'USD')}–${formatCurrency(0, 'USD')}`);
    expect(modal.textContent).toContain('Week 1');
    const approve = within(modal).getByRole('button', { name: copy('approve') });
    expect(approve).toHaveProperty('disabled', false); expect(writes).toEqual([]);
    fireEvent.click(approve);
    await waitFor(() => expect(writes).toEqual([{ path: `${root}/production/orgs/org-cue/plans/pln%3Azero-cue/status`, body: { status: 'approved' } }]));
    expect(await screen.findByRole('button', { name: copy('markInProduction') })).toHaveProperty('disabled', false);
    const updated = await detail();
    expect(within(updated).getByText(copy('budgetZeroCheck'))).toBeTruthy();
    expect(stored).toEqual({ ...original, status: 'approved' });
    expect(updated.textContent).toContain(`${formatCurrency(0, 'USD')}–${formatCurrency(0, 'USD')}`);
  });

  it.each([{ min: 0, max: 100 }, { min: 100, max: 200 }])('keeps $min–$max ranges without the zero-only cue or automatic writes', async ({ min, max }) => {
    stored = plan(min, max); const original = structuredClone(stored);
    mount(); const modal = await detail();
    expect(within(modal).queryByText(copy('budgetZeroCheck'))).toBeNull();
    expect(modal.textContent).toContain(`${formatCurrency(min, 'USD')}–${formatCurrency(max, 'USD')}`);
    expect(within(modal).getByText(copy('budgetEstimated'))).toBeTruthy();
    expect(stored).toEqual(original); expect(writes).toEqual([]);
  });

  it('keeps a sparse canonical empty-recommendation plan without inventing a free per-item estimate or cue', async () => {
    stored = { ...plan(0, 0), recommendations: [] }; const original = structuredClone(stored);
    mount(); const modal = await detail();
    expect(within(modal).queryByText(copy('budgetZeroCheck'))).toBeNull();
    expect(within(modal).queryByText(copy('budgetEstimated'))).toBeNull();
    expect(modal.textContent).not.toContain(formatCurrency(0, 'USD'));
    expect(within(modal).getByRole('button', { name: copy('approve') })).toHaveProperty('disabled', false);
    expect(stored).toEqual(original); expect(writes).toEqual([]);
  });
});
