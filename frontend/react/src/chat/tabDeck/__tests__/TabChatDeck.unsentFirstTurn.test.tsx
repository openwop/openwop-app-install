/**
 * R2877-1/2: real Deck, TabSession, session/agent hooks, shared submit pipeline,
 * ConversationView, ChatInput and NeedsYouTray. Only the external conversation
 * transport and HTTP, collection descriptions and peripheral feed/picker/voice
 * presentation are controlled. No copied admission/owner state machine.
 * The transport spies capture actual useTurnTransport agentScope/to requests;
 * this is not a provider/backend authorization or full MessageFeed review.
 */
import '@testing-library/jest-dom/vitest';
import { useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationViewProps } from '../../ConversationView.js';
import type { AgentEntry } from '../../../client/agentsClient.js';
import type { ChatMessage } from '../../types.js';
import type { ChatSessionHeader, ChatMessagePersisted } from '../../../client/chatSessionsClient.js';
import type { UseChatSessionsResult } from '../../hooks/useChatSessions.js';
import type { SendResult } from '../../conversationTransport.js';
import { openConversationSession, sendConversationTurn } from '../../conversationTransport.js';
import { listAgents } from '../../../client/agentsClient.js';
import { config, fireAuthChanged } from '../../../client/config.js';
import { resetWireTenant } from '../../../client/v2Wire.js';
import { setStorageSubject } from '../../../platform/storage.js';
import { TabChatDeck } from '../TabChatDeck.js';
import { saveTabDeck, loadTabDeck, workspaceDeckSubject } from '../tabDeckPersistence.js';
import i18n from '../../../i18n/index.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';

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
    useLayoutEffect(() => {
      if (props.voiceConversationId && props.isHydrating) earlyHandlers.set(props.voiceConversationId, props.onSend);
    }, [props.voiceConversationId, props.isHydrating, props.onSend]);
    return <section data-testid="thread" data-sid={props.voiceConversationId} data-voice={props.voiceAgentId ?? 'assistant'}>
      <output aria-label="Actual history readiness">{props.isHydrating ? 'loading' : 'ready'}</output>
      <ConversationView {...props} />
      <button onClick={() => {
        if (!props.voiceConversationId || !props.onReloadConversation) throw new Error('No real persisted-refresh callback');
        void props.onReloadConversation(props.voiceConversationId);
      }}>Refresh persisted page</button>
    </section>;
  }
  return { ConversationView: Observed };
});
const SID = 'owned', DRAFT = 'Research this owned campaign brief.', SUBJECT = workspaceDeckSubject('u1', 'w1');
const STAMP = '2026-11-18T00:00:00Z';
const STRATEGIST: AgentEntry = { agentId: 'qa.brief-strategist', persona: 'Brief Strategist', label: 'Brief Strategist',
  description: 'Campaign research.', modelClass: 'chat', packName: 'qa.campaign', packVersion: '1', toolAllowlist: [], hasHandoffSchemas: false };
const CONFIG = { provider: 'demo', model: 'demo-model', credentialRef: 'managed:demo' };
const earlyHandlers = new Map<string, ConversationViewProps['onSend']>();
const rows = new Map<string, ChatMessagePersisted[]>(), memberRefs = new Set<string>(), runBySession = new Map<string, string>();
const wireRequests: Array<{ method: string; path: string }> = [], unknown: string[] = [];
const participantAdds = vi.fn(async (_id: string, ref: string) => { memberRefs.add(ref); });
const participantRemoves = vi.fn(async () => undefined);
let headerGate: Promise<void> | undefined, headerStatus = 200;
let workspaceReadPlan: number[] | null = null;
const workspaceReadOutcomes: number[] = [];
let pending: ReturnType<typeof deferred<SendResult>>;
const originalBase = config.baseUrl, originalLanguage = i18n.language;
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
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
  const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
  wireRequests.push({ method, path: url.pathname });
  if (method === 'GET' && url.pathname.endsWith('/me/workspaces')) {
    const status = workspaceReadPlan === null ? 200 : workspaceReadPlan.shift();
    if (status === undefined) {
      unknown.push('Unplanned workspace read'); throw new Error('Unplanned workspace read');
    }
    workspaceReadOutcomes.push(status); // Positively entered HTTP reads, not an effect/callback spy.
    if (status !== 200) return json({ error: 'qa_workspace_proof_refused' }, status);
    return json({
      active: 'w1', personal: 'w1', workspaces: [{ workspaceId: 'w1', name: 'QA', slug: 'qa', kind: 'personal', roles: ['owner'], active: true }],
    });
  }
  const prefix = '/host/openwop-app/chat/sessions';
  if (method === 'POST' && url.pathname === prefix) {
    if (!isRecord(body) || typeof body.sessionId !== 'string') throw new Error('Invalid actual create request');
    rows.set(body.sessionId, []);
    const { tenantId: absent, ...ack } = header(body.sessionId); void absent;
    return json(ack, 201); // Clear's existing eager create only; no invented tenant ACK.
  }
  const match = url.pathname.match(/\/chat\/sessions\/([^/]+)(\/messages|\/feedback|\/conversation-run)?$/);
  if (match) {
    const encoded = match[1];
    if (!encoded) throw new Error('Missing matched session ID');
    const id = decodeURIComponent(encoded);
    if (method === 'GET' && match[2] === '/feedback') return json({ feedback: {} });
    if (method === 'GET' && !match[2]) {
      if (id === SID) await headerGate;
      if (headerStatus !== 200 && id === SID) return json({ error: 'private_header_marker' }, headerStatus);
      return rows.has(id) ? json(header(id)) : json({ error: 'not_found' }, 404);
    }
    if (method === 'GET' && match[2] === '/messages') return rows.has(id)
      ? json({ messages: rows.get(id), nextCursor: null, ...(runBySession.has(id) ? { conversationRunId: runBySession.get(id) } : {}) })
      : json({ error: 'not_found' }, 404);
    if (method === 'PUT' && match[2] === '/conversation-run' && isRecord(body) && typeof body.conversationRunId === 'string') {
      runBySession.set(id, body.conversationRunId); return new Response(null, { status: 204 });
    }
    if (method === 'POST' && match[2] === '/messages' && isRecord(body)
      && typeof body.messageId === 'string' && typeof body.content === 'string'
      && (body.role === 'user' || body.role === 'assistant' || body.role === 'system' || body.role === 'workflow_run')) {
      const row: ChatMessagePersisted = { messageId: body.messageId, sessionId: id, role: body.role,
        content: body.content, meta: typeof body.meta === 'string' ? body.meta : null, createdAt: STAMP };
      const stored = rows.get(id);
      if (!stored) throw new Error('Append without real session admission');
      stored.push(row); return json(row, 201);
    }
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
function enter() { fireEvent.keyDown(composer(), { key: 'Enter', code: 'Enter' }); }
async function mountedDraft() {
  await waitFor(() => expect(composer().value).toBe(DRAFT));
  await waitFor(() => expect(wireRequests.some((request) => request.method === 'GET' && request.path.endsWith('/' + SID))).toBe(true));
}
async function admitted(persona = 'Brief Strategist') {
  await waitFor(() => expect(within(panel()).getByRole('button', { name: switchName(persona) })).toHaveAttribute('aria-pressed', 'true'));
  await waitFor(() => expect(sendButton()).toBeEnabled());
}
function settledReply(content = DRAFT, agentId: string | null = STRATEGIST.agentId): SendResult {
  return { turns: [
    { messageId: 'user-wire', from: 'user:qa', role: 'user', content, ts: 1, turnIndex: 0 },
    { messageId: 'agent-wire', from: agentId ?? 'assistant', role: 'agent', ...(agentId ? { agent: { agentId } } : {}), content: 'Owned research reply', ts: 2, turnIndex: 1 },
  ], lastSeq: 2 };
}
function flush() { act(() => window.dispatchEvent(new Event('pagehide'))); }
function assertRetired() {
  flush(); expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.find((tab) => tab.sessionId === SID)?.draftAgentIntent).toBeUndefined();
}
function noUnexpected() { expect(unknown).toEqual([]); expect(participantRemoves).not.toHaveBeenCalled(); }
beforeEach(async () => {
  cleanup(); localStorage.clear(); vi.clearAllMocks(); earlyHandlers.clear(); rows.clear(); memberRefs.clear(); runBySession.clear();
  wireRequests.length = 0; unknown.length = 0; headerGate = undefined; headerStatus = 200;
  workspaceReadPlan = null; workspaceReadOutcomes.length = 0;
  config.baseUrl = 'http://unsent-first-turn.test'; fireAuthChanged(); setStorageSubject('u1');
  vi.stubGlobal('fetch', vi.fn(transport)); vi.stubGlobal('IntersectionObserver', undefined);
  vi.mocked(listAgents).mockReset(); vi.mocked(listAgents).mockResolvedValue([STRATEGIST]);
  pending = deferred<SendResult>(); vi.mocked(sendConversationTurn).mockReset();
  vi.mocked(sendConversationTurn).mockImplementation(() => pending.promise);
  await i18n.changeLanguage('en');
});
afterEach(async () => { cleanup(); vi.unstubAllGlobals(); config.baseUrl = originalBase; setStorageSubject(null); await i18n.changeLanguage(originalLanguage); });

describe('owned unsent first-turn admission and normal readiness', () => {
  it('blocks actual early Click/Enter before routing, then captures one Strategist request and keeps real NeedsYouTray reachable', async () => {
    seed(); const h = deferred<void>(), c = deferred<void>(); headerGate = h.promise;
    vi.mocked(listAgents).mockImplementation(async () => { await c.promise; return [STRATEGIST]; });
    const first = mount(); await mountedDraft();
    fireEvent.click(sendButton()); enter();
    const textWhilePending = composer().value;
    expect(openConversationSession).not.toHaveBeenCalled(); expect(participantAdds).not.toHaveBeenCalled();
    await act(async () => { h.resolve(undefined); });
    expect(sendConversationTurn).not.toHaveBeenCalled();
    await act(async () => { c.resolve(undefined); });
    await admitted();
    // These request oracles run after the old await boundary has been released.
    expect(openConversationSession).not.toHaveBeenCalled();
    expect(sendConversationTurn).not.toHaveBeenCalled();
    expect(textWhilePending).toBe(DRAFT); expect(composer().value).toBe(DRAFT);
    enter();
    await waitFor(() => expect(sendConversationTurn).toHaveBeenCalledTimes(1));
    expect(openConversationSession).toHaveBeenCalledWith(expect.objectContaining({ chatSessionId: SID, agentScope: STRATEGIST.agentId }), expect.objectContaining({ isCurrent: expect.any(Function), own: expect.any(Function) }));
    expect(sendConversationTurn).toHaveBeenCalledWith('qa-conversation', 'gate', expect.objectContaining({ content: DRAFT, to: STRATEGIST.agentId }), 0, expect.objectContaining({ isCurrent: expect.any(Function), own: expect.any(Function) }));
    expect(participantAdds).toHaveBeenCalledExactlyOnceWith(SID, 'agent:' + STRATEGIST.agentId);
    expect(within(thread()).getByLabelText('Actual history readiness')).toHaveTextContent('ready');
    expect(within(thread()).getByTestId('feed')).toHaveTextContent(DRAFT);
    assertRetired(); // The current owner's actual optimistic local turn committed.
    await act(async () => { pending.resolve(settledReply()); });
    await within(thread()).findByText('Owned research reply');
    const approval: ChatMessage = { id: 'approval-note', role: 'assistant', content: 'Approval required', createdAt: STAMP,
      activeInterrupts: [{ interruptId: 'qa-approval', nodeId: 'approve', kind: 'approval', data: { question: 'Continue?' }, createdAt: STAMP }],
      meta: { runId: 'qa-conversation' } };
    const savedRows = rows.get(SID);
    if (!savedRows) throw new Error('Missing positively admitted owned server rows');
    savedRows.push({ messageId: approval.id, sessionId: SID, role: approval.role, content: JSON.stringify(approval), meta: null, createdAt: STAMP });
    fireEvent.click(within(thread()).getByRole('button', { name: 'Refresh persisted page' }));
    await within(thread()).findByText('Approval required'); // Real persisted-page merge, not setSession injection.
    const tray = await within(thread()).findByRole('region', { name: i18n.t('chat:needsYouRegion') });
    expect(tray).toBeVisible();
    fireEvent.click(within(tray).getByRole('button', { name: i18n.t('chat:needsYouReview') }));
    expect(document.activeElement).toBe(thread().querySelector('[data-interrupt-id="qa-approval"]'));
    expect(within(panel()).getByRole('button', { name: switchName('Brief Strategist') })).toHaveAttribute('aria-pressed', 'true');
    assertRetired(); flush(); first.unmount();
    mount();
    await waitFor(() => expect(thread()).toBeInTheDocument());
    await within(thread()).findByText('Owned research reply');
    expect(await within(panel()).findByRole('button', { name: switchName('Brief Strategist') })).toBeVisible(); // Ordinary saved membership, not old local intent.
    expect(openConversationSession).toHaveBeenCalledTimes(1); noUnexpected();
  });
  it('retires the first failed local turn without permanent hydration and permits a deliberate neutral retry', async () => {
    seed(); mount(); await mountedDraft(); await admitted(); enter();
    await waitFor(() => expect(sendConversationTurn).toHaveBeenCalledTimes(1));
    await act(async () => { pending.reject(Object.assign(new Error('Controlled exchange refusal'), { code: 'qa_exchange_refused' })); });
    await within(thread()).findByText('Controlled exchange refusal');
    expect(within(thread()).getByLabelText('Actual history readiness')).toHaveTextContent('ready');
    expect(within(thread()).getByTestId('feed')).toHaveTextContent(DRAFT);
    expect(within(panel()).getByRole('button', { name: switchName('Brief Strategist') })).toHaveAttribute('aria-pressed', 'true');
    assertRetired();
    fireEvent.click(within(panel()).getByRole('button', { name: switchName('Assistant') }));
    fireEvent.change(composer(), { target: { value: 'Deliberate neutral retry' } });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    pending = deferred<SendResult>(); enter();
    await waitFor(() => expect(sendConversationTurn).toHaveBeenCalledTimes(2));
    const retry = vi.mocked(sendConversationTurn).mock.calls[1]?.[2];
    expect(retry?.content).toBe('Deliberate neutral retry');
    expect(retry).not.toHaveProperty('to');
    await act(async () => { pending.resolve(settledReply('Deliberate neutral retry', null)); });
    expect(within(thread()).getByLabelText('Actual history readiness')).toHaveTextContent('ready');
    expect(within(thread()).getByTestId('feed')).toHaveTextContent('Deliberate neutral retry'); noUnexpected();
  });
  it('admits an explicit neutral descriptor after the held read and intentionally sends without an agent target', async () => {
    seed(null); const h = deferred<void>(); headerGate = h.promise; mount(); await mountedDraft();
    enter(); const pendingText = composer().value;
    await act(async () => { h.resolve(undefined); });
    expect(openConversationSession).not.toHaveBeenCalled(); expect(pendingText).toBe(DRAFT);
    await admitted('Assistant');
    enter(); await waitFor(() => expect(sendConversationTurn).toHaveBeenCalledTimes(1));
    expect(vi.mocked(openConversationSession).mock.calls[0]?.[0]).not.toHaveProperty('agentScope');
    expect(vi.mocked(sendConversationTurn).mock.calls[0]?.[2]).not.toHaveProperty('to');
    await act(async () => { pending.resolve(settledReply(DRAFT, null)); });
    assertRetired(); noUnexpected();
  });
  it('preserves a refused-header draft, blocks actual Enter, and permits the real explicit clear command', async () => {
    seed(); headerStatus = 403; mount(); await mountedDraft();
    await within(thread()).findByText(i18n.t('common:loadFailed'));
    enter(); expect(composer().value).toBe(DRAFT);
    expect(openConversationSession).not.toHaveBeenCalled(); expect(sendConversationTurn).not.toHaveBeenCalled();
    expect(thread().textContent).not.toContain('private_header_marker');
    fireEvent.change(composer(), { target: { value: '/clear' } });
    await waitFor(() => expect(sendButton()).toBeEnabled()); enter();
    await waitFor(() => expect(screen.queryAllByTestId('thread').some((element) => element.getAttribute('data-sid') === SID)).toBe(false));
    expect(openConversationSession).not.toHaveBeenCalled(); expect(sendConversationTurn).not.toHaveBeenCalled();
    flush(); expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.every((tab) => !tab.draftAgentIntent)).toBe(true);
    expect(screen.getAllByTestId('thread').every((element) => element.querySelector('textarea')?.value !== '/clear')).toBe(true);
    noUnexpected();
  });
  it('checks a held pre-admission callback before dispatch and uses committed routing when the same callback is later allowed', async () => {
    seed(); const h = deferred<void>(); headerGate = h.promise; mount(); await mountedDraft();
    const held = earlyHandlers.get(SID);
    if (!held) throw new Error('No actual committed pending ConversationView callback');
    await act(async () => { held(DRAFT); }); // Existing non-composer callers cannot bypass admission either.
    await act(async () => { h.resolve(undefined); });
    expect(openConversationSession).not.toHaveBeenCalled(); expect(sendConversationTurn).not.toHaveBeenCalled();
    await admitted();
    await act(async () => { held(DRAFT); });
    await waitFor(() => expect(sendConversationTurn).toHaveBeenCalledTimes(1));
    expect(openConversationSession).toHaveBeenCalledWith(expect.objectContaining({ agentScope: STRATEGIST.agentId, chatSessionId: SID }), expect.objectContaining({ isCurrent: expect.any(Function), own: expect.any(Function) }));
    expect(vi.mocked(sendConversationTurn).mock.calls[0]?.[2].to).toBe(STRATEGIST.agentId);
    await act(async () => { pending.resolve(settledReply()); }); noUnexpected();
  });
  it('preserves an unsent draft through a failed proof read and retries only after the real Retry action', async () => {
    seed(); resetWireTenant();
    // Outer Deck bootstrap, genuine proof revalidation, then the separate
    // workspace-default-agent read. Only the proof read fails.
    workspaceReadPlan = [200, 503, 200];
    const first = mount();
    await screen.findByText(i18n.t('common:loadFailed'));
    const retry = screen.getByRole('button', { name: i18n.t('common:retry') });
    expect(retry).toBeEnabled();
    expect(workspaceReadOutcomes).toEqual([200, 503, 200]);
    expect(screen.queryAllByTestId('thread')).toHaveLength(0); // No restored local owner mounted without proof.
    expect(localStorage.getItem('openwop-app.chat.draft:u1:' + SID)).toBe(DRAFT);
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.find((tab) => tab.sessionId === SID)?.draftAgentIntent?.selectedAgent).toBe(STRATEGIST.agentId);
    expect(openConversationSession).not.toHaveBeenCalled(); expect(sendConversationTurn).not.toHaveBeenCalled();
    expect(participantAdds).not.toHaveBeenCalled();

    // A normal committed parent render must not automatically retry the failed
    // read. An exhausted finite HTTP plan refuses any unexpected extra read.
    await act(async () => {
      first.rerender(<MemoryRouter initialEntries={['/chat']}><TabChatDeck config={CONFIG} byokStored onReconfigureBYOK={vi.fn()} /></MemoryRouter>);
    });
    expect(screen.getByText(i18n.t('common:loadFailed'))).toBeVisible();
    expect(workspaceReadOutcomes).toEqual([200, 503, 200]);
    expect(localStorage.getItem('openwop-app.chat.draft:u1:' + SID)).toBe(DRAFT);
    expect(openConversationSession).not.toHaveBeenCalled(); expect(sendConversationTurn).not.toHaveBeenCalled();

    workspaceReadPlan = [200]; // Healthy data alone performs no request.
    expect(workspaceReadOutcomes).toEqual([200, 503, 200]);
    fireEvent.click(retry);
    await mountedDraft(); await admitted();
    expect(workspaceReadOutcomes).toEqual([200, 503, 200, 200]);
    expect(composer().value).toBe(DRAFT);
    expect(within(panel()).getByRole('button', { name: switchName('Brief Strategist') })).toHaveAttribute('aria-pressed', 'true');
    expect(sendButton()).toBeEnabled();
    flush();
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.find((tab) => tab.sessionId === SID)?.draftAgentIntent?.selectedAgent).toBe(STRATEGIST.agentId);
    expect(openConversationSession).not.toHaveBeenCalled(); expect(sendConversationTurn).not.toHaveBeenCalled();
    expect(participantAdds).not.toHaveBeenCalled();
    expect(wireRequests.every((request) => request.method === 'GET')).toBe(true); // Retry itself starts no exchange or persistence write.
    noUnexpected();
  });
});
