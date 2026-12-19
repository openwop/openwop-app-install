/**
 * Core-shrink W4 (ADR 1241 U9, builder w4a): `multi-tab-chat` left core for the
 * non-sellable `chat-extras` grouping. A build without it never registers the
 * backend toggle, so the assignments the shell resolves simply do not name it.
 * The chat must then fall back to the single-session `ChatSidebar` shell, which is
 * what this pins through the REAL `FeatureAccessProvider` (only the two network
 * reads are stubbed):
 *  - assignments WITHOUT `multi-tab-chat` (the excluded build) → ChatSidebar, no deck;
 *  - the same id present and ON (the stock build) → the deck, no sidebar (positive
 *    control: without it the first case would pass for any reason).
 *
 * Sabotage-witnessed: make ChatTab treat an unresolved/absent toggle as on (e.g.
 * `multiTab.enabled || multiTab.status === 'off'`) → the absent case reds.
 *
 * unique-kill: frontend/react/src/chat/ChatTab.tsx — the deck chosen when the multi-tab-chat id is missing from the resolved assignments, so a build without chat-extras loses the single-session shell
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { UseBYOKConfigResult } from '../../byok/lib/useBYOKConfig.js';

const { fetchAssignments, fetchEntitlements } = vi.hoisted(() => ({ fetchAssignments: vi.fn(), fetchEntitlements: vi.fn() }));
vi.mock('../../client/featureTogglesClient.js', () => ({ fetchAssignments, fetchEntitlements }));
vi.mock('../../client/config.js', async (orig) => ({ ...(await orig<typeof import('../../client/config.js')>()), onAuthChange: () => () => {} }));
vi.mock('../../platform/telemetry.js', () => ({ telemetry: { reportError: vi.fn() } }));

const useBYOKConfig = vi.fn<() => UseBYOKConfigResult>();
vi.mock('../../byok/lib/useBYOKConfig.js', () => ({ useBYOKConfig: () => useBYOKConfig() }));
vi.mock('../ChatSidebar.js', () => ({ ChatSidebar: () => <div data-testid="single-session-shell" /> }));
vi.mock('../tabDeck/TabChatDeck.js', () => ({ TabChatDeck: () => <div data-testid="tab-deck" /> }));
vi.mock('../ChatFeatureMounts.js', () => ({ ChatFeatureMounts: () => null }));
vi.mock('../../auth/useAuth.js', () => ({
  useAuth: () => ({ user: null, loading: false, isConfigured: true, signIn: { google: vi.fn(), github: vi.fn() }, signOut: vi.fn() }),
}));

const { FeatureAccessProvider } = await import('../../featureToggles/FeatureAccessContext.js');
const { ChatTab } = await import('../ChatTab.js');
await import('../tabDeck/TabChatDeck.js');

const settle = (): Promise<void> => act(async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => { setTimeout(r, 0); });
});

beforeEach(() => {
  vi.clearAllMocks();
  fetchEntitlements.mockResolvedValue('*');
  useBYOKConfig.mockReturnValue({
    config: { provider: 'google', model: 'gemini-3.1-flash-lite', credentialRef: 'byok:google' },
    status: 'ready', isValid: true, isLoading: false, storedRefs: [], error: null,
    setConfig: vi.fn(async () => undefined), refresh: vi.fn(async () => undefined),
    stored: true, signInRequired: false,
  });
});
afterEach(cleanup);

const view = (): void => {
  render(<MemoryRouter><FeatureAccessProvider><ChatTab /></FeatureAccessProvider></MemoryRouter>);
};

describe('ChatTab without multi-tab-chat in the build (core-shrink W4, U9)', () => {
  it('assignments that do not name multi-tab-chat → the single-session ChatSidebar shell', async () => {
    fetchAssignments.mockResolvedValue({ assignments: [{ id: 'crm', status: 'on', enabled: true, variant: null }] });
    view();
    await settle();
    expect(fetchAssignments, 'the real provider resolved').toHaveBeenCalled();
    expect(screen.getByTestId('single-session-shell')).toBeTruthy();
    expect(screen.queryByTestId('tab-deck')).toBeNull();
  });

  it('positive control: the stock build (multi-tab-chat ON) renders the deck, not the sidebar', async () => {
    fetchAssignments.mockResolvedValue({ assignments: [{ id: 'multi-tab-chat', status: 'on', enabled: true, variant: null }] });
    view();
    await settle();
    expect(screen.getByTestId('tab-deck')).toBeTruthy();
    expect(screen.queryByTestId('single-session-shell')).toBeNull();
  });
});
