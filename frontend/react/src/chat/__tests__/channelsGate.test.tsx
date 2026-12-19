/**
 * Core-shrink W3 (ADR 1241 P5 Wave 3) — `channels` left core for the sellable
 * `team-collaboration` bundle. The `type:'channel'` conversation and its chat surface stay
 * core chat, so the rail's channel entry points are gated on the feature id
 * (`chat/chatFeatureGates.ts` `useChannelsShown`). Pinned here:
 *
 *  1. ON (or still resolving, or a failed read): the rail lists channel rows and
 *     offers New channel / Browse channels, exactly as before.
 *  2. Resolved OFF, plan-LOCKED, or ABSENT from the build (no toggle registered):
 *     the Channels section, its rows and both actions are gone; other rows stay.
 *  3. A `?conversation=<channelId>` deep link opens nothing while channels are not
 *     shown (it waits, as for an id not in the list) and opens once they are; a
 *     loading or failed read keeps it openable. Both chat shells (ChatSidebar and the
 *     multi-tab deck) route the link through the one `deepLinkOpenable` check.
 *  4. ChatSidebar skips the channel role probe while channels are not usable, and the
 *     Mentions dashboard tile (it lists channels) is the feature's own tile now.
 *
 * Sabotage-witnessed: make `useChannelsShown` return true → the OFF/LOCKED/ABSENT
 * cases red; drop the `{ ...g, Channels: [] }` branch in the rail → the rows case reds
 * while the actions cases stay green (each leg is pinned on its own).
 *
 * unique-kill: frontend/react/src/chat/chatFeatureGates.ts — the chat rail showing channel rows or opening a channel deep link while channels are resolved off or absent
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, renderHook, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatSessionHeader } from '../../client/chatSessionsClient.js';

type State = 'on' | 'off' | 'locked' | 'absent' | 'loading' | 'failed';
const access = vi.hoisted(() => ({ state: 'on' as State }));
vi.mock('../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<typeof import('../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureAccess: (id: string) => {
    const s = id === 'channels' ? access.state : 'on';
    const enabled = s === 'on' || s === 'locked';
    return {
      status: enabled ? 'on' : 'off', enabled, isBeta: false, variant: null,
      entitled: s !== 'locked', locked: s === 'locked',
      loading: s === 'loading', resolutionFailed: s === 'failed',
    };
  },
}));

const { ConversationsRail } = await import('../conversations/ConversationsRail.js');
const { deepLinkOpenable, useChannelsShown } = await import('../chatFeatureGates.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const src = (rel: string): string => readFileSync(join(HERE, '..', rel), 'utf8');

const AT = '2026-12-18T00:00:00.000Z';
const CONVERSATIONS: ChatSessionHeader[] = [
  { sessionId: 'ag-1', tenantId: 't', title: 'Support Triage', type: 'agent', messageCount: 2, createdAt: AT, updatedAt: AT },
  { sessionId: 'ch-1', tenantId: 't', title: 'launch-room', type: 'channel', messageCount: 3, createdAt: AT, updatedAt: AT },
];

function renderRail(): void {
  render(
    <ConversationsRail
      conversations={CONVERSATIONS}
      isLoading={false}
      error={null}
      activeSessionId="ag-1"
      onRefresh={vi.fn(() => Promise.resolve())}
      onSelect={vi.fn()}
      onRename={vi.fn(() => Promise.resolve())}
      onDelete={vi.fn(() => Promise.resolve())}
      onNewChat={vi.fn()}
      onOpenWorkspace={vi.fn()}
      onCreateChannel={vi.fn()}
      onBrowseChannels={vi.fn()}
      onClose={vi.fn()}
    />,
  );
}

afterEach(() => { cleanup(); access.state = 'on'; });

describe('channels gate (the rail)', () => {
  it.each<State>(['on', 'loading', 'failed'])('%s: the channel row and both actions show', (state) => {
    access.state = state;
    renderRail();
    expect(screen.getByText('launch-room')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New channel' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Browse channels' })).toBeTruthy();
    expect(screen.getByText('Support Triage')).toBeTruthy();
  });

  it.each<State>(['off', 'locked', 'absent'])('%s: no channel row, no section, no actions; other rows stay', (state) => {
    access.state = state;
    renderRail();
    expect(screen.queryByText('launch-room')).toBeNull();
    expect(screen.queryByText('Channels')).toBeNull();
    expect(screen.queryByRole('button', { name: 'New channel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Browse channels' })).toBeNull();
    expect(screen.getByText('Support Triage'), 'positive control: the agent row stays').toBeTruthy();
  });
});

describe('channels gate (other surfaces)', () => {
  it('ChatSidebar runs the role probe only while channels are usable', () => {
    const sidebar = src('ChatSidebar.tsx');
    expect(sidebar).toMatch(/const channelsUsable = useChatFeatureUsable\(CHANNELS_FEATURE\)/);
    expect(sidebar).toMatch(/if \(!channelsUsable\) return undefined;\s*let live = true;\s*void import\('\.\.\/client\/channelsClient\.js'\)/);
  });

  it('the Mentions dashboard tile is owned by the channels toggle', () => {
    const tiles = readFileSync(join(HERE, '..', '..', 'features', 'channels', 'dashboardTiles.ts'), 'utf8');
    expect(tiles).toMatch(/id: 'mentions-inbox',[\s\S]{0,400}?owningFeatureToggle: 'channels'/);
    expect(readFileSync(join(HERE, '..', '..', 'features', 'dashboard', 'allTiles.ts'), 'utf8')).not.toContain('mentions-inbox');
  });
});

describe('channels gate (the ?conversation= deep link)', () => {
  const shownFor = (state: State): boolean => {
    access.state = state;
    return renderHook(() => useChannelsShown()).result.current;
  };

  it.each<[State, boolean]>([['on', true], ['loading', true], ['failed', true], ['off', false], ['locked', false], ['absent', false]])(
    'a channel link with channels %s: openable = %s; an agent conversation always opens; an unknown id never does',
    (state, expected) => {
      const shown = shownFor(state);
      expect(deepLinkOpenable(CONVERSATIONS, 'ch-1', shown)).toBe(expected);
      expect(deepLinkOpenable(CONVERSATIONS, 'ag-1', shown), 'positive control').toBe(true);
      expect(deepLinkOpenable(CONVERSATIONS, 'nope', shown)).toBe(false);
    },
  );

  it.each(['ChatSidebar.tsx', 'tabDeck/TabChatDeck.tsx'])('%s opens a deep-linked conversation only through deepLinkOpenable', (file) => {
    const s = src(file);
    expect(s).toMatch(/const deepLinkChannelsShown = useChannelsShown\(\);/);
    expect(s).toMatch(/if \(!deepLinkOpenable\([^)]*sessions, wanted, deepLinkChannelsShown\)\) return;/);
    expect(s, 'the old list-only check is gone').not.toMatch(/sessions\.some\(\(s\) => s\.sessionId === wanted\)/);
  });
});

