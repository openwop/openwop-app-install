/**
 * Core-shrink Wave 2 (ADR 1241) — the agent workspace's OVERVIEW tab renders the
 * panels features contribute through the registry's `agentOverviewPanels` slot (the
 * assistant's recurring tasks + health are the first), and only while the owning
 * feature is visible AND not plan-locked. The panel is a stub so this pins the HOST's
 * contract, not the assistant's panels (which have their own coverage). Mirrors the
 * Instructions-tab slot test.
 *
 * Why the lock half: the assistant left core for the sellable `agents` bundle, so a
 * tenant whose plan lacks it is refused by its routes; panels shown to that tenant would
 * only render errors.
 *
 * Red when: the slot render is dropped (case 1), the visibility filter is dropped
 * (case 2), or the `!featureLocked(...)` half is dropped (case 3); the page imports a
 * feature's overview panel itself (case 4).
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { makeFeatureAccess } from '../../featureToggles/__testing__/makeFeatureAccess.js';
import type { AgentView } from '../agentViewModel.js';
import type { Profile } from '../../features/profiles/profilesClient.js';

type ProfilesClient = typeof import('../../features/profiles/profilesClient.js');
type ViewModel = typeof import('../agentViewModel.js');
type DeploymentsClient = typeof import('../../client/agentDeploymentsClient.js');
const { getMyProfile, loadAgentView, listDeployments, access, renderedWith } = vi.hoisted(() => ({
  getMyProfile: vi.fn<ProfilesClient['getMyProfile']>(),
  listDeployments: vi.fn<DeploymentsClient['listDeployments']>(),
  loadAgentView: vi.fn<ViewModel['loadAgentView']>(),
  access: { visible: true, locked: false },
  renderedWith: [] as string[],
}));
vi.mock('../../features/profiles/profilesClient.js', async (orig) => ({
  ...(await orig<typeof import('../../features/profiles/profilesClient.js')>()),
  getMyProfile, setAgentPinned: vi.fn(), setChatAgentPinned: vi.fn(),
}));
vi.mock('../agentViewModel.js', async (orig) => ({
  ...(await orig<typeof import('../agentViewModel.js')>()),
  loadAgentView,
}));
// The page probes whether this host serves agent deployments; answer "not served".
// Re-armed in beforeEach, like the other client mocks.
vi.mock('../../client/agentDeploymentsClient.js', async (orig) => ({
  ...(await orig<typeof import('../../client/agentDeploymentsClient.js')>()),
  listDeployments,
}));
vi.mock('../AgentInstructionsPanel.js', () => ({ AgentInstructionsPanel: () => null }));
// The Overview tab reads the agent's profile (the host's own panels); answer "none".
vi.mock('../rosterClient.js', async (orig) => ({
  ...(await orig<typeof import('../rosterClient.js')>()),
  getAgentProfile: vi.fn(async () => null),
}));
vi.mock('../AgentVoicePanel.js', () => ({ AgentVoicePanel: () => null }));
vi.mock('../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<typeof import('../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureAccess: () => makeFeatureAccess({ enabled: false }),
  useFeatureVisible: () => (id?: string) => (id === 'stub-feature' ? access.visible : true),
  useFeatureLocked: () => (id?: string) => id === 'stub-feature' && access.locked,
}));
vi.mock('../../features/featureExtensions.js', async (orig) => ({
  ...(await orig<typeof import('../../features/featureExtensions.js')>()),
  featureAgentOverviewPanels: () => [{
    featureId: 'stub-feature', key: 'stub',
    render: (p: { rosterId: string; roleKey: string | undefined; persona: string }) => { renderedWith.push(`${p.rosterId}:${p.roleKey}:${p.persona}`); return <p>stub overview panel</p>; },
  }],
}));

import { AgentWorkspacePage } from '../AgentWorkspacePage.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// The page reaches the deployments client through a dynamic import. Load the mocked
// module here, before any test mounts: a dynamic import that lands while the async
// mock factory above is still evaluating can resolve the REAL module (measured:
// a live GET /agents/a1/deployments in 4 of 5 isolated runs without this line).
import '../../client/agentDeploymentsClient.js';

const VIEW: AgentView = {
  entry: {
    rosterId: 'r1', persona: 'Ada', label: 'Engineer', roleKey: 'engineer',
    autonomyLevel: 'review', agentRef: { agentId: 'a1' },
    workflows: [], tenantId: 't1', enabled: true,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  },
  board: null, cards: [], laneCounts: { todo: 0, working: 0, waiting: 0, done: 0 },
  status: 'active', jobs: [], nextSchedule: null, failureCheckUnavailable: false,
};
const PROFILE: Profile = {
  userId: 'u1', tenantId: 't1', skills: [], equipment: [], interests: [], workflows: [],
  portfolioAssetTokens: [], pinnedAgentIds: [], pinnedChatAgentIds: [], completeness: 0,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};

const mount = async (): Promise<void> => {
  render(
    <MemoryRouter initialEntries={['/agents/r1?tab=overview']}>
      <Routes><Route path="/agents/:agentId" element={<AgentWorkspacePage />} /></Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
};

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  access.visible = true;
  access.locked = false;
  renderedWith.length = 0;
  loadAgentView.mockResolvedValue(VIEW);
  getMyProfile.mockResolvedValue(PROFILE);
  listDeployments.mockResolvedValue(null);
});

describe('agent workspace — feature-contributed Overview panels (core-shrink Wave 2)', () => {
  it('renders a contributed panel on the Overview tab, with the entry\'s roster id, role key and persona', async () => {
    await mount();
    expect(await screen.findByText('stub overview panel')).toBeTruthy();
    expect(renderedWith).toContain('r1:engineer:Ada');
  });

  it('renders nothing while the owning feature is off', async () => {
    access.visible = false;
    await mount();
    await screen.findByRole('tabpanel');
    expect(screen.queryByText('stub overview panel')).toBeNull();
    expect(renderedWith).toEqual([]);
  });

  it('renders nothing while the feature is on but the plan does not entitle it', async () => {
    access.locked = true;
    await mount();
    await screen.findByRole('tabpanel');
    expect(screen.queryByText('stub overview panel')).toBeNull();
    expect(renderedWith).toEqual([]);
  });

  it('the page never imports a feature\'s overview panel (the assistant leaves the build with its feature)', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'AgentWorkspacePage.tsx'), 'utf8');
    expect(src).not.toMatch(/from '\.\.\/features\/assistant\//);
    expect(src).not.toMatch(/RecurringTasksPanel|AgentHealthPanel/);
  });
});
