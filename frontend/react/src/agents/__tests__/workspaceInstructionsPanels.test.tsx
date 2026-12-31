/**
 * Core-shrink Wave 1 (ADR 1241) — the agent workspace's Instructions tab renders the
 * panels features contribute through the registry's `agentInstructionsPanels` slot
 * (tool-output compaction's per-agent opt-in is the first), and only while the owning
 * feature is visible AND not plan-locked. The panel is a stub so this pins the HOST's
 * contract, not the compaction panel (which has its own coverage).
 *
 * Why the lock half: the feature left core for the sellable `governance` bundle, so a
 * tenant whose plan lacks it now resolves it OFF at run start (`resolveOne`). A control
 * shown to that tenant would save a setting that does nothing.
 *
 * Sabotage-witnessed: render every slot panel without the visibility filter → case 2
 * red; drop the `!featureLocked(...)` half → case 3 red; drop the slot render → case 1 red;
 * drop the page's `key` → the agent-switch case red.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { makeFeatureAccess } from '../../featureToggles/__testing__/makeFeatureAccess.js';
import type { AgentView } from '../agentViewModel.js';
import type { Profile } from '../../features/profiles/profilesClient.js';

type ProfilesClient = typeof import('../../features/profiles/profilesClient.js');
type ViewModel = typeof import('../agentViewModel.js');
type DeploymentsClient = typeof import('../../client/agentDeploymentsClient.js');
type RosterClient = typeof import('../rosterClient.js');
const { getMyProfile, loadAgentView, listDeployments, updateRosterEntry, access, renderedWith } = vi.hoisted(() => ({
  getMyProfile: vi.fn<ProfilesClient['getMyProfile']>(),
  listDeployments: vi.fn<DeploymentsClient['listDeployments']>(),
  loadAgentView: vi.fn<ViewModel['loadAgentView']>(),
  updateRosterEntry: vi.fn<RosterClient['updateRosterEntry']>(),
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
vi.mock('../rosterClient.js', async (orig) => ({
  ...(await orig<typeof import('../rosterClient.js')>()),
  updateRosterEntry,
}));
// The real Instructions panel, without the guardrails it embeds (they read a profile).
vi.mock('../AgentGuardrailsPanel.js', () => ({ AgentGuardrailsPanel: () => null }));
vi.mock('../AgentVoicePanel.js', () => ({ AgentVoicePanel: () => null }));
vi.mock('../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<typeof import('../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureAccess: () => makeFeatureAccess({ enabled: false }),
  useFeatureVisible: () => (id?: string) => (id === 'stub-feature' ? access.visible : true),
  useFeatureLocked: () => (id?: string) => id === 'stub-feature' && access.locked,
}));
vi.mock('../../features/featureExtensions.js', async (orig) => ({
  ...(await orig<typeof import('../../features/featureExtensions.js')>()),
  featureAgentInstructionsPanels: () => [{
    featureId: 'stub-feature', key: 'stub',
    render: (p: { rosterId: string }) => { renderedWith.push(p.rosterId); return <p>stub instructions panel</p>; },
  }],
}));

import { AgentWorkspacePage } from '../AgentWorkspacePage.js';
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
    <MemoryRouter initialEntries={['/agents/r1?tab=instructions']}>
      <Link to="/agents/r2?tab=instructions">next agent</Link>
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

describe('agent workspace — feature-contributed Instructions panels (core-shrink Wave 1)', () => {
  it('renders a contributed panel on the Instructions tab, keyed by the roster entry', async () => {
    await mount();
    expect(await screen.findByText('stub instructions panel')).toBeTruthy();
    expect(renderedWith).toContain('r1');
  });

  it('renders nothing while the owning feature is off', async () => {
    access.visible = false;
    await mount();
    await screen.findByRole('tabpanel');
    expect(screen.queryByText('stub instructions panel')).toBeNull();
    expect(renderedWith).toEqual([]);
  });

  it('renders nothing while the feature is on but the plan does not entitle it', async () => {
    access.locked = true;
    await mount();
    await screen.findByRole('tabpanel');
    expect(screen.queryByText('stub instructions panel')).toBeNull();
    expect(renderedWith).toEqual([]);
  });
});

describe('agent workspace — going straight to another agent', () => {
  it('shows and saves the second agent\'s description, not the first one\'s', async () => {
    const of = (rosterId: string, persona: string, description: string): AgentView =>
      ({ ...VIEW, entry: { ...VIEW.entry, rosterId, persona, description } });
    const views: Record<string, AgentView> = { r1: of('r1', 'Ada', 'Ada builds.'), r2: of('r2', 'Bo', 'Bo sells.') };
    loadAgentView.mockImplementation(async (id) => views[id]!);
    updateRosterEntry.mockResolvedValue(views.r2!.entry);
    await mount();
    fireEvent.change(await screen.findByLabelText("Ada's role description"), { target: { value: 'Typed for Ada' } });
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: 'next agent' })); });

    const box = await screen.findByLabelText<HTMLTextAreaElement>("Bo's role description");
    expect(box.value).toBe('Bo sells.');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(updateRosterEntry).toHaveBeenCalledWith('r2', { description: 'Bo sells.' });
  });
});
