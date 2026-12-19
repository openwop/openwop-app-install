/**
 * unique-kill: frontend/react/src/features/campaign-orchestration/LaunchEstimatePanel.tsx — an unknown cost floor shown as zero dollars, or a failed estimate read rendered as no channels
 *
 * Campaign Studio CMP-08 — the launch estimate panel.
 *
 * Sabotages (each run, each red): an unknown floor shown as $0 reds 2; an unknown
 * total summed from the known rows reds 2; a failed read rendered as "no channels"
 * reds 3; the floor shown without "at least" reds 1.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { LaunchEstimatePanel } from '../LaunchEstimatePanel.js';
import type { CampaignProgress } from '../progressClient.js';

type Estimate = NonNullable<CampaignProgress['detail']['estimate']>;
const progress = (estimate?: Estimate): CampaignProgress => ({ detail: { ...(estimate ? { estimate } : {}) } } as unknown as CampaignProgress);
const tokensPerStep = { input: 1000, output: 1000 };
afterEach(cleanup);

describe('CMP-08 — LaunchEstimatePanel', () => {
  it('1. each channel says what it creates, its AI steps and its floor; the total is "at least", with the assumption', () => {
    render(<LaunchEstimatePanel progress={progress({ status: 'ok', value: { channels: [{ channel: 'landing_page', aiSteps: 1, floorUsd: 0.02 }, { channel: 'ad_variants', aiSteps: 2, floorUsd: 0.04 }], floorUsd: 0.06, model: 'model-x', tokensPerStep } })} />);
    expect(screen.getByTestId('estimate-row-landing_page').textContent).toContain('A draft page. Nothing is published.');
    expect(screen.getByTestId('estimate-cost-landing_page').textContent).toBe('1 AI step · from $0.0200');
    expect(screen.getByTestId('estimate-cost-ad_variants').textContent).toBe('2 AI steps · from $0.0400');
    expect(screen.getByTestId('estimate-total').textContent).toMatch(/^AI cost: at least \$0\.0600 /);
    expect(screen.getByText(/1,000 input and 1,000 output tokens per AI step at model-x rates/)).toBeTruthy();
  });

  it('2. unknown is never $0: an unknown channel reads unknown, and the total is unknown too', () => {
    render(<LaunchEstimatePanel progress={progress({ status: 'ok', value: { channels: [{ channel: 'landing_page', aiSteps: 1, floorUsd: 0.02 }, { channel: 'social_posts', aiSteps: null, floorUsd: null }], floorUsd: null, model: 'model-x', tokensPerStep } })} />);
    expect(screen.getByTestId('estimate-cost-social_posts').textContent).toBe('AI steps unknown · cost unknown');
    const total = screen.getByTestId('estimate-total').textContent ?? '';
    expect(total).toMatch(/^AI cost: unknown/);
    expect(total).not.toContain('$');
  });

  it('3. a failed read is said; a campaign with no channels says that; an older server shows nothing', () => {
    const { unmount } = render(<LaunchEstimatePanel progress={progress({ status: 'unknown' })} />);
    expect(screen.getAllByText(/Could not read the estimate/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/no channels yet/)).toBeNull();
    unmount();
    const second = render(<LaunchEstimatePanel progress={progress({ status: 'ok', value: { channels: [], floorUsd: 0, model: null, tokensPerStep } })} />);
    expect(screen.getByText('This campaign has no channels yet.')).toBeTruthy();
    second.unmount();
    render(<LaunchEstimatePanel progress={progress()} />);
    expect(screen.queryByTestId('launch-estimate')).toBeNull();
  });

  it('4. with no priced model the panel says a cost cannot be estimated', () => {
    render(<LaunchEstimatePanel progress={progress({ status: 'ok', value: { channels: [{ channel: 'landing_page', aiSteps: 1, floorUsd: null }], floorUsd: null, model: null, tokensPerStep } })} />);
    expect(screen.getByText(/No priced model is set up on this server/)).toBeTruthy();
    expect(screen.getByTestId('estimate-cost-landing_page').textContent).toBe('1 AI step · cost unknown');
  });
});
