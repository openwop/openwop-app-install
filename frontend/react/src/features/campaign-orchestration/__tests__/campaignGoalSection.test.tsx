/**
 * ADR 1154 bug 6 — the campaign goal panel on the Plan step.
 *
 *   - Setting a goal sends the closed goal shape on the campaign PATCH, and the
 *     panel then shows the saved goal.
 *   - Editing keeps a media budget and guardrails the goal already carries.
 *   - Clear sends `null`; a target that is not above zero sends nothing.
 *   - The metric list mirrors the backend's GOAL_METRICS exactly.
 *
 * Sabotage: dropping `by` from the outcome, or not sending mediaBudget back,
 * reds the first two cases; sending `{}` for clear reds the third; adding or
 * removing a metric on either side reds the parity case.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useState } from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { MarketingCampaign } from '../campaignStudioClient.js';

const h = vi.hoisted(() => ({ updateCampaign: vi.fn() }));
vi.mock('../campaignStudioClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), updateCampaign: h.updateCampaign }));

import { CAMPAIGN_GOAL_METRICS } from '../campaignStudioClient.js';
import { CampaignGoalSection } from '../CampaignGoalSection.js';

const BASE: MarketingCampaign = {
  id: 'cmp_a', tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Spring push', status: 'draft',
  channels: [], objective: 'Grow trials', personaIds: [], createdBy: 'u1',
  createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-02T08:00:00.000Z',
};

function Harness({ initial }: { initial: MarketingCampaign }): JSX.Element {
  const [campaign, setCampaign] = useState(initial);
  return <CampaignGoalSection campaign={campaign} onSaved={setCampaign} />;
}
const show = (c: MarketingCampaign): void => { render(<MemoryRouter><Harness initial={c} /></MemoryRouter>); };

beforeEach(() => {
  h.updateCampaign.mockReset().mockImplementation(async (_id: string, patch: { goal: MarketingCampaign['goal'] | null }) => (
    patch.goal ? { ...BASE, goal: { ...patch.goal, version: 1 } } : { ...BASE }
  ));
});
afterEach(cleanup);

describe('ADR 1154 bug 6 — campaign goal', () => {
  it('sets a goal on the campaign PATCH and shows the saved goal', async () => {
    show(BASE);
    expect(screen.getByText('No goal yet.')).toBeTruthy();
    // `planStep` (progress.ts) needs both; the text once said a goal was enough.
    expect(screen.getByText(/finishes once the campaign has a goal and a production plan/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Metric'), { target: { value: 'revenue' } });
    fireEvent.change(screen.getByLabelText(/^Target/), { target: { value: '5000' } });
    fireEvent.change(screen.getByLabelText('By (optional)'), { target: { value: '2027-01-31' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set goal' }));
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { goal: { outcome: { metric: 'revenue', target: 5000, by: '2027-01-31' } } }));
    expect((await screen.findByTestId('campaign-goal-current')).textContent).toMatch(/5,000 revenue/);
    expect(screen.getByRole('button', { name: 'Update goal' })).toBeTruthy();
  });

  it('an edit keeps the media budget and guardrails the goal already has', async () => {
    const goal = { outcome: { metric: 'leads' as const, target: 100 }, mediaBudget: { totalMinor: 50000, currency: 'USD' }, guardrails: [{ metric: 'cpl', op: '<=' as const, value: 20 }], version: 3 };
    show({ ...BASE, goal });
    fireEvent.change(screen.getByLabelText(/^Target/), { target: { value: '150' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update goal' }));
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', {
      goal: { outcome: { metric: 'leads', target: 150 }, mediaBudget: { totalMinor: 50000, currency: 'USD' }, guardrails: [{ metric: 'cpl', op: '<=', value: 20 }] },
    }));
  });

  it('Clear sends null; a target that is not above zero sends nothing', async () => {
    show({ ...BASE, goal: { outcome: { metric: 'conversions', target: 10 }, version: 1 } });
    fireEvent.change(screen.getByLabelText(/^Target/), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update goal' }));
    expect(await screen.findByText('Enter a target above zero.')).toBeTruthy();
    expect(h.updateCampaign).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear goal' }));
    await waitFor(() => expect(h.updateCampaign).toHaveBeenCalledWith('cmp_a', { goal: null }));
    expect(await screen.findByText('No goal yet.')).toBeTruthy();
  });

  it('the metric list mirrors the backend GOAL_METRICS', () => {
    const routes = readFileSync(join(process.cwd(), '..', '..', 'backend', 'typescript', 'src', 'features', 'campaign-orchestration', 'routes.ts'), 'utf8');
    const m = /const GOAL_METRICS[^=]*=\s*\[([^\]]*)\]/.exec(routes);
    expect(m).not.toBeNull();
    const backend = [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]);
    expect([...CAMPAIGN_GOAL_METRICS]).toEqual(backend);
  });
});
