/** ADR 1235 D2 — the workflows dashboard never leaves older forked runs out of
 * its cost figure silently: when the fleet stats exclude some (their cost
 * included the original run's), the cost tile says how many, and says nothing
 * when none were. Breaks if: the `sub` line is dropped, shown at zero, or the
 * count stops summing across workflows. */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const fleet = vi.fn();
vi.mock('../persistence/backendStore.js', async (orig) => ({
  ...await orig<Record<string, unknown>>(),
  listChainTemplates: vi.fn(async () => []),
  listWorkflows: vi.fn(async () => []), migrateLocalToBackend: vi.fn(async () => {}),
}));
vi.mock('../../platform/useStorageSubject.js', () => ({ useStorageSubject: () => ({ status: 'user', subject: 'unit-test' }) }));
vi.mock('../../workflows/fleetInsightsClient.js', () => ({ fetchFleetStats: () => fleet() }));
vi.mock('../../featureToggles/FeatureAccessContext.js', () => ({ useAllFeatureAccess: () => ({ byId: {} }) }));
vi.mock('../../features/connections/connectionsClient.js', () => ({ listConnections: vi.fn(async () => []), listProviders: vi.fn(async () => []) }));
vi.mock('../../client/accessClient.js', async (orig) => ({ ...await orig<Record<string, unknown>>(), listOrgs: vi.fn(async () => []) }));
import { WorkflowsDashboard } from '../WorkflowsDashboard.js';

afterEach(() => { cleanup(); fleet.mockReset(); });

const row = (workflowId: string, costUsdTotal: number, excludedV1Forks?: number) => ({
  workflowId, runs: 3, nonProductionRuns: 0, completed: 3, failed: 0, cancelled: 0, active: 0, successRate: 1, p50Ms: 100, p95Ms: 200,
  costUsdTotal, costUsdMedian: null, costUsdP95: null, costSamples: 1, costDaily: [], topFailures: [], nodeFailures: [], lastRunAt: null,
  ...(excludedV1Forks !== undefined ? { excludedV1Forks } : {}),
});

it('says how many older forked runs the cost figure leaves out, summed across workflows', async () => {
  fleet.mockResolvedValue({ rowsConsidered: 6, truncated: false, sinceOldest: null, workflows: [row('a', 1.5, 2), row('b', 0.5, 1)] });
  render(<MemoryRouter><WorkflowsDashboard /></MemoryRouter>);
  expect(await screen.findByText("3 older forked runs left out (their cost included the original run's)")).toBeTruthy();
});

it('says nothing when none were left out, or when an older backend sends no count', async () => {
  fleet.mockResolvedValue({ rowsConsidered: 6, truncated: false, sinceOldest: null, workflows: [row('a', 1.5, 0), row('b', 0.5)] });
  render(<MemoryRouter><WorkflowsDashboard /></MemoryRouter>);
  expect(await screen.findByText('Model cost')).toBeTruthy();
  expect(screen.queryByText(/older forked run/)).toBeNull();
});
