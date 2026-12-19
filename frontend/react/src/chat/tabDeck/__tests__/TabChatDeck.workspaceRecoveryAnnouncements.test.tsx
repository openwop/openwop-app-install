/** Recovery announcements are scoped to the active tab, including a retained
 * admitted draft and a draft never visited before proof retirement. This entry
 * requires a fresh workspace-client realm; it never clears transition uncertainty.
 * Transport and peripheral presentation use the existing closed fixture seams.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationViewProps } from '../../ConversationView.js';
import type { AgentEntry } from '../../../client/agentsClient.js';
import type { ChatMessage } from '../../types.js';
import type { ChatSessionHeader, ChatMessagePersisted } from '../../../client/chatSessionsClient.js';
import type { UseChatSessionsResult } from '../../hooks/useChatSessions.js';
import { openConversationSession, sendConversationTurn } from '../../conversationTransport.js';
import { listAgents } from '../../../client/agentsClient.js';
import { config, fireAuthChanged } from '../../../client/config.js';
import { resetWireTenant } from '../../../client/v2Wire.js';
import { revalidateWorkspace, isCurrentWorkspaceRead, getWorkspaceTransitionSnapshot } from '../../../client/workspaceClient.js';
import { reloadIntoSession } from '../../../auth/reloadIntoSession.js';
import { setStorageSubject } from '../../../platform/storage.js';
import { TabChatDeck } from '../TabChatDeck.js';
import { saveTabDeck, loadTabDeck, workspaceDeckSubject } from '../tabDeckPersistence.js';
import i18n from '../../../i18n/index.js';
import { announce, currentAnnouncements, GlobalLiveRegion } from '../../../ui/announce.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';

vi.mock('../../../auth/reloadIntoSession.js', () => ({ reloadIntoSession: vi.fn() }));
vi.mock('../../../auth/useAuth.js', () => ({ useAuth: () => ({ user: { uid: 'u1' } }) }));
vi.mock('../../../client/agentsClient.js', () => ({ listAgents: vi.fn() }));
vi.mock('../../hooks/useChatSessions.js', () => ({ useChatSessions: () => collection() }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => makeFeatureAccess({ enabled: false, status: 'off' }),
  useFeatureVisible: () => () => false,
  useFeatureLocked: () => () => false,
}));
vi.mock('../../leftRail/LeftRail.js', () => ({ LeftRail: () => null }));
vi.mock('../../workbench/Workbench.js', () => ({ Workbench: () => null }));
vi.mock('../../conversations/useRunningConversations.js', () => ({ useRunningConversations: () => new Set<string>() }));
vi.mock('../../reviews/reviewClient.js', async (original) => ({
  ...(await original<typeof import('../../reviews/reviewClient.js')>()), listReviews: async () => [],
  getReview: async () => { throw new Error('Unexpected review read'); },
}));
vi.mock('../../../client/streamsClient.js', () => ({ subscribeToRun: () => ({ close: vi.fn() }) }));
vi.mock('../../../client/runsClient.js', () => ({
  createRun: vi.fn(), cancelRun: vi.fn(), getRun: vi.fn(), pollEvents: vi.fn(async () => ({ events: [] })), getSdkClient: vi.fn(),
}));
vi.mock('../../../client/interruptsClient.js', () => ({ listOpenInterrupts: vi.fn(async () => []), resolveByRun: vi.fn() }));
vi.mock('../../conversationTransport.js', async (original) => ({
  ...(await original<typeof import('../../conversationTransport.js')>()),
  openConversationSession: vi.fn(async () => ({ runId: 'qa-conversation', nodeId: 'gate' })),
  sendConversationTurn: vi.fn(), closeConversationSession: vi.fn(async () => undefined),
}));
vi.mock('../../hooks/useComposerModifiers.js', () => ({ useComposerModifiers: () => ({
  composerModifiers: null, modelSwitcher: null, getSubmitExtras: () => ({}), selectedModel: null,
}) }));
vi.mock('../../../byok/ConfiguredProviderCard.js', () => ({ ConfiguredProviderCard: () => null }));
vi.mock('../../decisions/useRecordDecision.js', () => ({ useRecordDecision: () => ({ onRecord: undefined, dialog: null }) }));
vi.mock('../../reviews/ConversationReviewsStrip.js', () => ({ ConversationReviewsStrip: () => null }));
vi.mock('../../AgentMentionAutocomplete.js', () => ({ AgentMentionAutocomplete: () => null }));
vi.mock('../../SlashAutocomplete.js', () => ({ SlashAutocomplete: () => null }));
vi.mock('../../BoardMentionAutocomplete.js', () => ({ BoardMentionAutocomplete: () => null }));
vi.mock('../../lib/workflowMentions.js', async (original) => ({
  ...(await original<typeof import('../../lib/workflowMentions.js')>()), refreshWorkflowMentionCache: vi.fn(async () => undefined),
}));
vi.mock('../../WelcomeCard.js', () => ({ WelcomeCard: () => <p>Empty conversation</p> }));
vi.mock('../../SignInRequiredNotice.js', () => ({ SignInRequiredNotice: () => null }));
// Feed formatting/resolver UI is peripheral. The actual ConversationView decides
// to render it; the real NeedsYouTray and its Review focus behavior are retained.
vi.mock('../../MessageFeed.js', () => ({
  MessageFeed: ({ messages }: { messages: readonly ChatMessage[] }) => (
    <div data-testid="feed">
      {messages.map((message) => <article key={message.id} data-message-id={message.id}>
        <p>{typeof message.content === 'string' ? message.content : 'attachment'}</p>
        {message.meta?.error ? <p>{message.meta.error.message}</p> : null}
        {message.activeInterrupts?.map((interrupt) => (
          <button key={interrupt.interruptId} tabIndex={-1} data-interrupt-id={interrupt.interruptId}>{interrupt.kind}</button>
        ))}
      </article>)}
    </div>
  ),
}));
vi.mock('../../ConversationView.js', async (original) => {
  const { ConversationView } = await original<typeof import('../../ConversationView.js')>();
  function Observed(props: ConversationViewProps) {
    return <section data-testid="thread" data-sid={props.voiceConversationId} data-voice={props.voiceAgentId ?? 'assistant'}>
      <output aria-label="Actual history readiness">{props.isHydrating ? 'loading' : 'ready'}</output>
      <ConversationView {...props} />

    </section>;
  }
  return { ConversationView: Observed };
});
const SID = 'owned', DRAFT = 'Research this owned campaign brief.', SUBJECT = workspaceDeckSubject('u1', 'w1');
const STAMP = '2026-11-18T00:00:00Z';
const STRATEGIST: AgentEntry = { agentId: 'qa.brief-strategist', persona: 'Brief Strategist', label: 'Brief Strategist',
  description: 'Campaign research.', modelClass: 'chat', packName: 'qa.campaign', packVersion: '1', toolAllowlist: [], hasHandoffSchemas: false };
const CONFIG = { provider: 'demo', model: 'demo-model', credentialRef: 'managed:demo' };
const rows = new Map<string, ChatMessagePersisted[]>(), memberRefs = new Set<string>();
const wireRequests: Array<{ method: string; path: string }> = [], unknown: string[] = [];
const participantAdds = vi.fn(async (_id: string, ref: string) => { memberRefs.add(ref); });
const participantRemoves = vi.fn(async () => undefined);
type WorkspaceStep = { active: 'w1' | 'w2'; hold?: Promise<void> };
const workspacePlan: WorkspaceStep[] = [], enteredWorkspaceReads: string[] = [], consumedWorkspaceBodies: string[] = [];
const originalBase = config.baseUrl, originalLanguage = i18n.language;
function header(id: string): ChatSessionHeader {
  return { sessionId: id, tenantId: 'w1', title: 'QA owned', createdAt: STAMP, updatedAt: STAMP,
    messageCount: rows.get(id)?.length ?? 0, type: 'agent',
    participants: [{ subjectRef: 'user:qa', role: 'owner', addedAt: STAMP },
      ...[...memberRefs].map((subjectRef) => ({ subjectRef, role: 'member' as const, addedAt: STAMP }))] };
}
function collection(): UseChatSessionsResult {
  return { sessions: [...rows.keys()].map(header), isLoading: false, error: null, refresh: vi.fn(async () => undefined),
    createSession: vi.fn(async () => header('new')), openWith: vi.fn(async () => header('open')),
    createConversation: vi.fn(async () => header('conversation')), openWorkspace: vi.fn(async () => null),
    rename: vi.fn(async () => undefined), remove: vi.fn(async () => undefined), markRead: vi.fn(async () => undefined),
    attachBoard: vi.fn(async () => undefined), addParticipant: participantAdds, removeParticipant: participantRemoves };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function transport(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input), config.baseUrl), method = init.method ?? 'GET';
  wireRequests.push({ method, path: url.pathname });
  if (method === 'GET' && url.pathname.endsWith('/me/workspaces')) {
    const step = workspacePlan.shift();
    if (!step) { unknown.push('Unplanned workspace read'); throw new Error('Unplanned workspace read'); }
    enteredWorkspaceReads.push(step.active);
    await step.hold;
    const response = json({ active: step.active, personal: 'w1', workspaces: [
      { workspaceId: 'w1', name: 'QA A', slug: 'qa-a', kind: 'personal', roles: ['owner'], active: step.active === 'w1' },
      { workspaceId: 'w2', name: 'private_b_marker', slug: 'qa-b', kind: 'shared', roles: ['owner'], active: step.active === 'w2' },
    ] });
    const readBody = response.json.bind(response);
    response.json = async () => { consumedWorkspaceBodies.push(step.active); return readBody(); };
    return response;
  }
  const match = url.pathname.match(/\/chat\/sessions\/([^/]+)(\/messages|\/feedback|\/conversation-run)?$/);
  if (match) {
    const encoded = match[1];
    if (!encoded) throw new Error('Missing matched session ID');
    const id = decodeURIComponent(encoded);
    if (method === 'GET' && match[2] === '/feedback') return json({ feedback: {} });
    if (method === 'GET' && !match[2]) {
      return rows.has(id) ? json(header(id)) : json({ error: 'not_found' }, 404);
    }
    if (method === 'GET' && match[2] === '/messages') return rows.has(id)
      ? json({ messages: rows.get(id), nextCursor: null })
      : json({ error: 'not_found' }, 404);

  }
  unknown.push(method + ' ' + url.pathname); throw new Error('Unadmitted transport: ' + unknown.at(-1));
}
function seed(selectedAgent: string | null = STRATEGIST.agentId) {
  rows.set(SID, []);
  saveTabDeck({ tabs: [{ sessionId: SID, pinned: false, lastActiveSeq: 1,
    draftAgentIntent: { v: 1, headerIds: [STRATEGIST.agentId], selectedAgent, clientOrgId: null } }], activeSessionId: SID, seq: 1 },
  SUBJECT, { includeDraftAgentIntent: true });
  localStorage.setItem('openwop-app.chat.draft:u1:' + SID, DRAFT); // Actual documented raw-string draft format.
}
function mount() {
  return render(<MemoryRouter initialEntries={['/chat']}><TabChatDeck config={CONFIG} byokStored onReconfigureBYOK={vi.fn()} /></MemoryRouter>);
}
function thread() {
  const result = screen.getAllByTestId('thread').find((element) => element.getAttribute('data-sid') === SID);
  if (!result) throw new Error('Same real conversation did not mount'); return result;
}
function composer() {
  const result = thread().querySelector('textarea');
  if (!(result instanceof HTMLTextAreaElement)) throw new Error('Missing real ChatInput textarea'); return result;
}
function panel() {
  const result = thread().closest('[role="tabpanel"]');
  if (!(result instanceof HTMLElement)) throw new Error('Missing actual tab panel'); return result;
}
const sendButton = () => within(thread()).getByRole('button', { name: i18n.t('chat:send') });
const switchName = (persona: string) => i18n.t('chat:switchToPersona', { persona });
async function mountedDraft() {
  await waitFor(() => expect(composer().value).toBe(DRAFT));
  await waitFor(() => expect(wireRequests.some((request) => request.method === 'GET' && request.path.endsWith('/' + SID))).toBe(true));
}
async function admitted(persona = 'Brief Strategist') {
  await waitFor(() => expect(within(panel()).getByRole('button', { name: switchName(persona) })).toHaveAttribute('aria-pressed', 'true'));
  await waitFor(() => expect(sendButton()).toBeEnabled());
}
beforeEach(async () => {
  cleanup(); localStorage.clear(); vi.clearAllMocks(); rows.clear(); memberRefs.clear();
  wireRequests.length = 0; unknown.length = 0; workspacePlan.length = 0;
  enteredWorkspaceReads.length = 0; consumedWorkspaceBodies.length = 0;
  config.baseUrl = 'http://proof-recovery.test'; fireAuthChanged(); setStorageSubject('u1'); resetWireTenant();
  vi.stubGlobal('fetch', vi.fn(transport)); vi.stubGlobal('IntersectionObserver', undefined);
  vi.mocked(listAgents).mockReset(); vi.mocked(listAgents).mockResolvedValue([STRATEGIST]);
  vi.mocked(sendConversationTurn).mockReset();
  vi.mocked(sendConversationTurn).mockRejectedValue(new Error('Unexpected exchange'));
  await i18n.changeLanguage('en');
});
afterEach(async () => { cleanup(); vi.unstubAllGlobals(); config.baseUrl = originalBase; setStorageSubject(null); await i18n.changeLanguage(originalLanguage); });

async function prove(active: 'w1' | 'w2') {
  const request = revalidateWorkspace();
  await act(async () => { await request; });
  const proof = await request;
  expect(proof.result.active).toBe(active);
  expect(isCurrentWorkspaceRead(proof)).toBe(true);
  return proof;
}
function preservedLocalDraft() {
  act(() => window.dispatchEvent(new Event('pagehide')));
  expect(localStorage.getItem('openwop-app.chat.draft:u1:' + SID)).toBe(DRAFT);
  expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.find((tab) => tab.sessionId === SID)?.draftAgentIntent?.selectedAgent).toBe(STRATEGIST.agentId);
}
function noEffects() {
  expect(openConversationSession).not.toHaveBeenCalled();
  expect(sendConversationTurn).not.toHaveBeenCalled();
  expect(participantAdds).not.toHaveBeenCalled();
  expect(participantRemoves).not.toHaveBeenCalled();
  expect(wireRequests.every((request) => request.method === 'GET')).toBe(true);
  expect(unknown).toEqual([]);
}
describe('finite mounted deck recovery for a current contradictory workspace proof', () => {
  it('keeps recovery in hidden draft tabs silent and announces it when each tab becomes active', async () => {
    expect(getWorkspaceTransitionSnapshot()).toMatchObject({ phase: 'unverified', pendingCount: 0 });
    seed();
    rows.set('ordinary', []); rows.set('second-owned', []);
    saveTabDeck({ tabs: [
      { sessionId: 'ordinary', pinned: false, lastActiveSeq: 3 },
      { sessionId: SID, pinned: false, lastActiveSeq: 1,
        draftAgentIntent: { v: 1, headerIds: [STRATEGIST.agentId], selectedAgent: STRATEGIST.agentId, clientOrgId: null } },
      { sessionId: 'second-owned', pinned: false, lastActiveSeq: 2,
        draftAgentIntent: { v: 1, headerIds: [STRATEGIST.agentId], selectedAgent: STRATEGIST.agentId, clientOrgId: null } },
    ], activeSessionId: 'ordinary', seq: 3 }, SUBJECT, { includeDraftAgentIntent: true });
    workspacePlan.push({ active: 'w1' }, { active: 'w1' }, { active: 'w1' });
    const host = render(<GlobalLiveRegion />);
    const polite = host.container.querySelector<HTMLDivElement>('[data-owp-live="polite"]');
    if (!polite) throw new Error('Real global polite region was not mounted');
    const view = mount();
    // A fresh realm performs bootstrap, strict proof and default-agent reads.
    // Admit all three real A bodies before testing tab activation/announcements.
    await waitFor(() => expect(enteredWorkspaceReads).toEqual(['w1', 'w1', 'w1']));
    await waitFor(() => expect(consumedWorkspaceBodies).toEqual(['w1', 'w1', 'w1']));
    await waitFor(() => expect(getWorkspaceTransitionSnapshot()).toMatchObject({ phase: 'ready', pendingCount: 0 }));
    await waitFor(() => expect(wireRequests.some((request) => request.method === 'GET'
      && request.path.endsWith('/ordinary/feedback'))).toBe(true));
    await waitFor(() => {
      const ordinary = screen.getByTestId('thread');
      expect(ordinary).toHaveAttribute('data-sid', 'ordinary');
      expect(within(ordinary).getByLabelText('Actual history readiness')).toHaveTextContent('ready');
    });
    const select = (sid: string) => {
      const tab = screen.getAllByRole('tab').find((element) => element.getAttribute('data-sid') === sid);
      if (!tab) throw new Error('Missing real tab control: ' + sid);
      fireEvent.click(tab);
    };
    // Exercise both fallback call sites: one genuinely admitted keep-alive draft
    // and a second draft that has never been visited, both hidden on failure.
    select(SID); await mountedDraft(); await admitted();
    await waitFor(() => expect(enteredWorkspaceReads).toEqual(['w1', 'w1', 'w1']));
    await waitFor(() => expect(consumedWorkspaceBodies).toEqual(['w1', 'w1', 'w1']));
    expect(thread()).toBeVisible();
    select('ordinary');
    await waitFor(() => expect(within(screen.getByRole('tabpanel')).getByTestId('thread')).toHaveAttribute('data-sid', 'ordinary'));
    expect(thread()).not.toBeVisible();
    const manual = i18n.t('common:workspaceChangeNeedsRefresh'), failureTitle = i18n.t('common:loadFailed');
    expect(screen.queryByText(manual)).not.toBeInTheDocument();
    // A public announcer positive supplies a distinct observed baseline; no global reset.
    const visibleStatus = 'QA visible ordinary conversation remains active';
    act(() => announce(visibleStatus));
    await waitFor(() => expect(polite).toHaveTextContent(visibleStatus));
    const changes: string[] = [];
    const observer = new MutationObserver(() => { changes.push(polite.textContent ?? ''); });
    observer.observe(polite, { childList: true, characterData: true, subtree: true });
    try {
      workspacePlan.push({ active: 'w2' });
      const currentB = await prove('w2');
      await waitFor(() => expect(screen.getAllByText(manual)).toHaveLength(2));
      for (const card of screen.getAllByText(manual)) expect(card).not.toBeVisible();
      await act(async () => {});
      expect(isCurrentWorkspaceRead(currentB)).toBe(true);
      expect(currentAnnouncements().polite).toBe(visibleStatus);
      expect(polite).toHaveTextContent(visibleStatus);
      expect(changes).toEqual([]);

      select(SID);
      await waitFor(() => expect(within(screen.getByRole('tabpanel')).getByText(manual)).toBeVisible());
      await waitFor(() => expect(polite).toHaveTextContent(failureTitle));
      expect(changes.some((text) => text.includes(failureTitle))).toBe(true);
      const firstAnnouncement = currentAnnouncements().polite;
      const firstCount = changes.length;
      select('ordinary');
      await waitFor(() => expect(within(screen.getByRole('tabpanel')).getByTestId('thread')).toHaveAttribute('data-sid', 'ordinary'));
      await act(async () => {});
      expect(currentAnnouncements().polite).toBe(firstAnnouncement);
      expect(changes).toHaveLength(firstCount);
      select('second-owned');
      await waitFor(() => expect(within(screen.getByRole('tabpanel')).getByText(manual)).toBeVisible());
      await waitFor(() => expect(currentAnnouncements().polite).not.toBe(firstAnnouncement));
      expect(polite).toHaveTextContent(failureTitle);
      expect(changes.length).toBeGreaterThan(firstCount);
      expect(view.container.textContent).not.toContain('private_b_marker');
      expect(reloadIntoSession).not.toHaveBeenCalled();
      preservedLocalDraft(); noEffects();
    } finally { observer.disconnect(); }
  });


});
