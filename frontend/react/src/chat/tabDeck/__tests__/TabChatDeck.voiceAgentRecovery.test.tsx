/**
 * ADR1149 follow-up: actual Deck/TabSession/session+selection owners, real
 * ConversationView/ChatInput/live controllers and real realtime client through
 * a closed HTTP transport. WebRTC/audio are structural browser API substitutes;
 * no microphone/provider/vendor is accessed. Catalog contents, collection
 * descriptions, feed formatting and external turn transport are controlled.
 */
import '@testing-library/jest-dom/vitest';
import type { ButtonProps } from '../../../ui/Button.js';
import { reloadIntoSession } from '../../../auth/reloadIntoSession.js';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationViewProps } from '../../ConversationView.js';
import type { AgentEntry } from '../../../client/agentsClient.js';
import type { ChatMessage } from '../../types.js';
import type { ChatSessionHeader, ChatMessagePersisted } from '../../../client/chatSessionsClient.js';
import type { UseChatSessionsResult } from '../../hooks/useChatSessions.js';
import { sendConversationTurn } from '../../conversationTransport.js';
import { listAgents } from '../../../client/agentsClient.js';
import { config, fireAuthChanged } from '../../../client/config.js';
import { resetWireTenant } from '../../../client/v2Wire.js';
import { clearRequestCache } from '../../../client/requestCache.js';
import { setStorageSubject } from '../../../platform/storage.js';
import { TabChatDeck } from '../TabChatDeck.js';
import { saveTabDeck, loadTabDeck, workspaceDeckSubject } from '../tabDeckPersistence.js';
import { rememberedVoiceTarget } from '../../voice/VoiceAgentPicker.js';
import { stageComposerDraft } from '../../composerSeed.js';
import { GlobalLiveRegion, announce } from '../../../ui/announce.js';
import i18n from '../../../i18n/index.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../../../auth/reloadIntoSession.js', () => ({ reloadIntoSession: vi.fn() }));
// Observe the real committed Button handler without replacing its DOM/control.
vi.mock('../../../ui/Button.js', async (original) => {
  const { Button } = await original<typeof import('../../../ui/Button.js')>();
  const { forwardRef, useLayoutEffect } = await import('react');
  return { Button: forwardRef<HTMLButtonElement, ButtonProps>(function ObservedButton(props, ref) {
    useLayoutEffect(() => {
      const handler = props.onClick;
      if (handler && (props.children === i18n.t('chat:draftAgentUseAssistant') || props.children === i18n.t('common:refresh'))) {
        recoveryAction = () => Reflect.apply(handler, undefined, []);
      }
    }, [props.children, props.onClick]);
    return <Button {...props} ref={ref} />;
  }) };
});
vi.mock('../../../auth/useAuth.js', () => ({ useAuth: () => ({ user: { uid: 'u1' } }) }));
vi.mock('../../../client/agentsClient.js', () => ({ listAgents: vi.fn() }));
vi.mock('../../hooks/useChatSessions.js', () => ({ useChatSessions: () => collection() }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: (id: string) => (id === 'voice' ? makeFeatureAccess() : makeFeatureAccess({ enabled: false, status: 'off' })),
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
  return { ConversationView: (props: ConversationViewProps) => (
    <section data-testid="thread" data-sid={props.voiceConversationId} data-voice={props.voiceAgentId ?? 'assistant'}>
      <output aria-label="Actual history readiness">{props.isHydrating ? 'loading' : 'ready'}</output>
      <ConversationView {...props} />
    </section>
  ) };
});
vi.mock('../../../agents/rosterClient.js', () => ({ listRoster: vi.fn(async () => []) }));
vi.mock('../../../features/advisory-board/advisoryBoardClient.js', () => ({ listBoards: vi.fn(async () => []) }));
// Transcript delivery/rendering is outside NEW-session admission. Avoid an unrelated SSE loop.
vi.mock('../../voice/useVoiceTranscriptStream.js', () => ({ useVoiceTranscriptStream: () => undefined }));
vi.mock('../../voice/VoiceWaveform.js', () => ({ VoiceWaveform: () => null }));

const SID = 'owned', DRAFT = 'Keep this campaign research prompt.', SUBJECT = workspaceDeckSubject('u1', 'w1');
const STAMP = '2026-11-18T00:00:00Z';
const STRATEGIST: AgentEntry = { agentId: 'qa.brief-strategist', persona: 'Brief Strategist', label: 'Brief Strategist',
  description: 'Campaign research.', modelClass: 'chat', packName: 'qa.campaign', packVersion: '1', toolAllowlist: [], hasHandoffSchemas: false };
const CONFIG = { provider: 'demo', model: 'demo-model', credentialRef: 'managed:demo' };
const rows = new Map<string, ChatMessagePersisted[]>(), memberRefs = new Set<string>();
const wire: Array<{ method: string; path: string; body: unknown }> = [], unknown: string[] = [];
const participantAdds = vi.fn(async (_id: string, ref: string) => { memberRefs.add(ref); });
const participantRemoves = vi.fn(async () => undefined);
let headerGate: Promise<void> | undefined, capabilityGate: Promise<void> | undefined;
let capabilityCompletions = 0, sdpPreparations = 0;
let realtimeProvider: 'openai-realtime' | 'off' = 'openai-realtime';
let sdpGate: Promise<void> | undefined, connectGate: Promise<void> | undefined, remoteGate: Promise<void> | undefined;
let remotePreparations = 0;
let recoveryAction: (() => void) | null = null;
const originalBase = config.baseUrl, originalLanguage = i18n.language;
const trackStop = vi.fn(), peerClose = vi.fn(), getUserMedia = vi.fn();
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function header(id: string): ChatSessionHeader {
  return { sessionId: id, tenantId: 'w1', title: id === 'other' ? 'Other conversation' : 'Owned campaign', createdAt: STAMP, updatedAt: STAMP,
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
  wire.push({ method, path: url.pathname, body });
  if (method === 'GET' && url.pathname.endsWith('/me/workspaces')) return json({
    active: 'w1', personal: 'w1', workspaces: [{ workspaceId: 'w1', name: 'QA', slug: 'qa', kind: 'personal', roles: ['owner'], active: true }],
  });
  if (method === 'GET' && url.pathname.endsWith('/voice/realtime/capability')) {
    await capabilityGate; capabilityCompletions += 1; return json({ provider: realtimeProvider });
  }
  if (method === 'POST' && url.pathname.endsWith('/voice/realtime/openai/connect')) {
    await connectGate; return json({ sessionId: 'closed-rtc', sdp: 'v=0' });
  }
  if (method === 'POST' && url.pathname.endsWith('/chat/sessions') && record(body) && typeof body.sessionId === 'string') {
    rows.set(body.sessionId, []);
    const { tenantId: omitted, ...ack } = header(body.sessionId); void omitted;
    return json(ack, 201); // Actual create ACK is not an owned tenant/history proof.
  }
  const match = url.pathname.match(/\/chat\/sessions\/([^/]+)(\/messages|\/feedback|\/conversation-run)?$/);
  if (match) {
    const encoded = match[1]; if (!encoded) throw new Error('Missing actual session id');
    const id = decodeURIComponent(encoded);
    if (method === 'GET' && !match[2]) { await headerGate; return rows.has(id) ? json(header(id)) : json({ error: 'not_found' }, 404); }
    if (method === 'GET' && match[2] === '/messages') return rows.has(id) ? json({ messages: rows.get(id), nextCursor: null }) : json({ error: 'not_found' }, 404);
    if (method === 'GET' && match[2] === '/feedback') return json({ feedback: {} });
    if (method === 'PUT' && match[2] === '/conversation-run') return new Response(null, { status: 204 });
    if (method === 'POST' && match[2] === '/messages' && record(body) && typeof body.messageId === 'string' && typeof body.content === 'string'
      && (body.role === 'user' || body.role === 'assistant' || body.role === 'system' || body.role === 'workflow_run')) {
      const row: ChatMessagePersisted = { messageId: body.messageId, sessionId: id, role: body.role, content: body.content,
        meta: typeof body.meta === 'string' ? body.meta : null, createdAt: STAMP };
      const saved = rows.get(id); if (!saved) throw new Error('Append to unadmitted session'); saved.push(row); return json(row, 201);
    }
  }
  unknown.push(method + ' ' + url.pathname); throw new Error('Unplanned closed transport: ' + unknown.at(-1));
}
function seed(selectedAgent: string | null = STRATEGIST.agentId) {
  rows.set(SID, []);
  saveTabDeck({ tabs: [{ sessionId: SID, pinned: false, lastActiveSeq: 1,
    draftAgentIntent: { v: 1, headerIds: [STRATEGIST.agentId], selectedAgent, clientOrgId: null } }], activeSessionId: SID, seq: 1 },
  SUBJECT, { includeDraftAgentIntent: true });
  localStorage.setItem('openwop-app.chat.draft:u1:' + SID, DRAFT);
}
function mount(url = '/chat') { return render(<MemoryRouter initialEntries={[url]}><GlobalLiveRegion /><TabChatDeck config={CONFIG} byokStored onReconfigureBYOK={vi.fn()} /></MemoryRouter>); }
function thread() {
  const node = screen.getAllByTestId('thread').find((element) => element.getAttribute('data-sid') === SID);
  if (!node) throw new Error('Owned thread not mounted'); return node;
}
function composer() {
  const node = thread().querySelector('textarea');
  if (!(node instanceof HTMLTextAreaElement)) throw new Error('Real composer not mounted'); return node;
}
function sendButton() { return within(thread()).getByRole('button', { name: i18n.t('chat:send') }); }
function startMic() { return within(thread()).getByRole('button', { name: i18n.t('chat:voiceLiveStartAria') }); }
const voicePosts = () => wire.filter((request) => request.method === 'POST' && request.path.includes('/voice/'));
function flush() { act(() => window.dispatchEvent(new Event('pagehide'))); }
function savedIntent() { return loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.find((tab) => tab.sessionId === SID)?.draftAgentIntent; }
async function ready() { await waitFor(() => expect(sendButton()).toBeEnabled()); await waitFor(() => expect(startMic()).toBeEnabled()); }
class FakePeer {
  connectionState = 'connected'; onconnectionstatechange: (() => void) | null = null; ontrack: unknown = null;
  addTrack(): void { /* structural audio leg */ }
  async createOffer() { return { sdp: 'v=0' }; }
  async setLocalDescription(): Promise<void> { sdpPreparations += 1; await sdpGate; }
  async setRemoteDescription(): Promise<void> { remotePreparations += 1; await remoteGate; }
  close(): void { peerClose(); this.connectionState = 'closed'; }
}
class FakeAudioContext {
  createAnalyser() { return { fftSize: 0 }; }
  createMediaStreamSource() { return { connect: () => undefined }; }
  async close(): Promise<void> { /* structural audio cleanup */ }
}
beforeEach(async () => {
  cleanup(); localStorage.clear(); vi.clearAllMocks(); rows.clear(); memberRefs.clear(); clearRequestCache(); resetWireTenant();
  wire.length = 0; unknown.length = 0; headerGate = undefined; capabilityGate = undefined; capabilityCompletions = 0; realtimeProvider = 'openai-realtime'; sdpPreparations = 0; sdpGate = undefined; connectGate = undefined; remoteGate = undefined; remotePreparations = 0; recoveryAction = null;
  announce(''); announce('', { assertive: true });
  config.baseUrl = 'http://closed-voice-agent.test'; fireAuthChanged(); setStorageSubject('u1');
  vi.stubGlobal('fetch', vi.fn(transport)); vi.stubGlobal('IntersectionObserver', undefined);
  vi.stubGlobal('MediaRecorder', undefined); vi.stubGlobal('RTCPeerConnection', FakePeer); vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('Audio', class { autoplay = false; srcObject: unknown = null; });
  getUserMedia.mockReset(); getUserMedia.mockResolvedValue({ getTracks: () => [{ stop: trackStop }] });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.mocked(listAgents).mockReset(); vi.mocked(listAgents).mockResolvedValue([STRATEGIST]);
  vi.mocked(sendConversationTurn).mockReset(); vi.mocked(sendConversationTurn).mockResolvedValue({ turns: [
    { messageId: 'u-wire', from: 'user:qa', role: 'user', content: DRAFT, ts: 1, turnIndex: 0 },
    { messageId: 'a-wire', from: 'assistant', role: 'agent', content: 'Closed reply', ts: 2, turnIndex: 1 },
  ], lastSeq: 2 });
  await i18n.changeLanguage('en');
});
afterEach(async () => {
  cleanup();
  try { expect(unknown).toEqual([]); }
  finally {
    vi.unstubAllGlobals(); clearRequestCache(); config.baseUrl = originalBase;
    setStorageSubject(null); await i18n.changeLanguage(originalLanguage);
  }
});

describe('current draft voice starts and finite agent recovery', () => {
  it('keeps pending catalog distinct, then explicitly commits Assistant for a missing exact ID and sends the preserved prompt', async () => {
    seed(); const catalog = deferred<readonly AgentEntry[]>();
    vi.mocked(listAgents).mockImplementation(() => catalog.promise);
    mount(); await waitFor(() => expect(composer().value).toBe(DRAFT));
    await waitFor(() => expect(within(thread()).getByLabelText('Actual history readiness')).toHaveTextContent('ready'));
    expect(screen.queryByText(i18n.t('chat:draftAgentUnavailableTitle'), { selector: '.state-card__title' })).toBeNull();
    expect(sendButton()).toBeDisabled(); await waitFor(() => expect(startMic()).toBeDisabled());
    expect(voicePosts()).toEqual([]);
    await act(async () => { catalog.resolve([{ ...STRATEGIST, agentId: 'different.exact-id' }]); });
    await screen.findByText(i18n.t('chat:draftAgentUnavailableTitle'), { selector: '.state-card__title' });
    expect(composer().value).toBe(DRAFT); expect(sendButton()).toBeDisabled();
    fireEvent.keyDown(composer(), { key: 'Enter', code: 'Enter' });
    expect(sendConversationTurn).not.toHaveBeenCalled(); expect(participantAdds).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat:draftAgentUseAssistant') }));
    await ready(); flush();
    expect(savedIntent()).toEqual({ v: 1, headerIds: [], selectedAgent: null, clientOrgId: null });
    expect(composer().value).toBe(DRAFT); expect(voicePosts()).toEqual([]); expect(sendConversationTurn).not.toHaveBeenCalled();
    fireEvent.keyDown(composer(), { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(sendConversationTurn).toHaveBeenCalledTimes(1));
    expect(participantAdds).not.toHaveBeenCalled();
    await within(thread()).findByText('Closed reply');
    expect(vi.mocked(sendConversationTurn).mock.calls[0]?.[2].content).toBe(DRAFT);
    expect(vi.mocked(sendConversationTurn).mock.calls[0]?.[2].to).toBeUndefined();
  });

  it('offers the same explicit Assistant recovery for a fresh unavailable deep link after real ACK and owned empty reads', async () => {
    seed(); stageComposerDraft(DRAFT); mount('/chat?agent=not-an-offered-exact-id');
    const fresh = () => {
      const node = screen.getAllByTestId('thread').find((element) => element.getAttribute('data-sid') !== SID
        && element.querySelector('textarea')?.value === DRAFT);
      if (!node) throw new Error('Fresh launch composer not mounted'); return node;
    };
    await screen.findByText(i18n.t('chat:draftAgentUnavailableTitle'), { selector: '.state-card__title' });
    await waitFor(() => expect(within(fresh()).getByLabelText('Actual history readiness')).toHaveTextContent('ready'));
    expect(wire.some((request) => request.method === 'POST' && request.path.endsWith('/chat/sessions'))).toBe(true);
    expect(within(fresh()).getByRole('button', { name: i18n.t('chat:send') })).toBeDisabled();
    expect(sendConversationTurn).not.toHaveBeenCalled(); expect(participantAdds).not.toHaveBeenCalled(); expect(voicePosts()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat:draftAgentUseAssistant') }));
    await waitFor(() => expect(within(fresh()).getByRole('button', { name: i18n.t('chat:send') })).toBeEnabled());
    flush(); const id = fresh().getAttribute('data-sid');
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.find((tab) => tab.sessionId === id)?.draftAgentIntent)
      .toEqual({ v: 1, headerIds: [], selectedAgent: null, clientOrgId: null });
    expect(sendConversationTurn).not.toHaveBeenCalled(); expect(voicePosts()).toEqual([]);
  });

  it('surfaces catalog failure with explicit refresh, retains its descriptor/prompt and never treats the failure as unavailable', async () => {
    seed(); vi.mocked(listAgents).mockRejectedValue(new Error('private_catalog_marker'));
    mount(); await screen.findByText(i18n.t('chat:draftAgentCatalogFailedTitle'), { selector: '.state-card__title' });
    expect(screen.queryByText(i18n.t('chat:draftAgentUnavailableTitle'), { selector: '.state-card__title' })).toBeNull();
    const refresh = screen.getByRole('button', { name: i18n.t('common:refresh') });
    expect(refresh).toBeEnabled();
    expect(thread().textContent).not.toContain('private_catalog_marker'); expect(sendButton()).toBeDisabled();
    expect(composer().value).toBe(DRAFT); flush(); expect(savedIntent()?.selectedAgent).toBe(STRATEGIST.agentId);
    expect(voicePosts()).toEqual([]); expect(sendConversationTurn).not.toHaveBeenCalled();
    fireEvent.click(refresh); expect(reloadIntoSession).toHaveBeenCalledTimes(1);
    expect(composer().value).toBe(DRAFT);
  });

  it.each(['unavailable', 'failed'] as const)('does not revive a retained %s recovery handler across identity A→B→A', async (kind) => {
    seed();
    if (kind === 'failed') vi.mocked(listAgents).mockRejectedValue(new Error('closed catalog failure'));
    else vi.mocked(listAgents).mockResolvedValue([]);
    mount(); const title = i18n.t(kind === 'failed' ? 'chat:draftAgentCatalogFailedTitle' : 'chat:draftAgentUnavailableTitle');
    await screen.findByText(title, { selector: '.state-card__title' });
    const oldAction = recoveryAction; if (!oldAction) throw new Error('No committed recovery handler observed');
    act(() => setStorageSubject('u2'));
    act(() => setStorageSubject('u1'));
    await screen.findByText(title, { selector: '.state-card__title' });
    act(() => oldAction()); flush();
    expect(reloadIntoSession).not.toHaveBeenCalled(); expect(savedIntent()?.selectedAgent).toBe(STRATEGIST.agentId);
    expect(sendButton()).toBeDisabled(); expect(composer().value).toBe(DRAFT); expect(voicePosts()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: i18n.t(kind === 'failed' ? 'common:refresh' : 'chat:draftAgentUseAssistant') }));
    if (kind === 'failed') expect(reloadIntoSession).toHaveBeenCalledTimes(1);
    else { await ready(); flush(); expect(savedIntent()?.selectedAgent).toBeNull(); }
  });

  it('does not start voice while the actual owned header is pending', async () => {
    seed(); const held = deferred<void>(); headerGate = held.promise; mount();
    await waitFor(() => expect(composer().value).toBe(DRAFT));
    await waitFor(() => expect(startMic()).toBeDisabled());
    expect(within(thread()).getByLabelText('Actual history readiness')).toHaveTextContent('loading');
    fireEvent.click(startMic()); expect(getUserMedia).not.toHaveBeenCalled(); expect(voicePosts()).toEqual([]);
    await act(async () => { held.resolve(undefined); }); await ready();
    expect(voicePosts()).toEqual([]); expect(composer().value).toBe(DRAFT);
  });

  it('releases a prepared microphone rather than connecting after a held permission resolves for a retired owner', async () => {
    seed(); mount(); await ready();
    const mic = { getTracks: () => [{ stop: trackStop }] }, held = deferred<typeof mic>();
    getUserMedia.mockImplementation(() => held.promise);
    fireEvent.click(startMic()); await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
    act(() => setStorageSubject('u2'));
    await act(async () => { held.resolve(mic); });
    await waitFor(() => expect(trackStop).toHaveBeenCalledTimes(1));
    expect(peerClose).toHaveBeenCalledTimes(1); expect(voicePosts()).toEqual([]); expect(composer().value).toBe(DRAFT);
  });

  it('rechecks after actual local SDP preparation before the host connect effect', async () => {
    seed(); mount(); await ready(); const held = deferred<void>(); sdpGate = held.promise;
    fireEvent.click(startMic()); await waitFor(() => expect(sdpPreparations).toBe(1));
    act(() => setStorageSubject('u2'));
    await act(async () => { held.resolve(undefined); });
    await waitFor(() => expect(trackStop).toHaveBeenCalledTimes(1));
    expect(peerClose).toHaveBeenCalledTimes(1); expect(voicePosts()).toEqual([]);
  });

  it('refuses a pending capability continuation after identity retirement without touching the microphone or creating a session', async () => {
    seed(); mount(); await ready(); const before = capabilityCompletions;
    const held = deferred<void>(); capabilityGate = held.promise;
    fireEvent.click(startMic());
    await waitFor(() => expect(wire.filter((request) => request.path.endsWith('/voice/realtime/capability'))).toHaveLength(before + 1));
    act(() => setStorageSubject('u2'));
    await act(async () => { held.resolve(undefined); });
    await waitFor(() => expect(capabilityCompletions).toBe(before + 1));
    await waitFor(() => expect(composer()).toHaveAttribute('placeholder', i18n.t('chat:composerPlaceholder')));
    expect(getUserMedia).not.toHaveBeenCalled(); expect(voicePosts()).toEqual([]); expect(composer().value).toBe(DRAFT);
  });

  it('does not revive a prepared start when the same identity returns with a fresh admitted owner', async () => {
    seed(); mount(); await ready(); const before = capabilityCompletions;
    const held = deferred<void>(); capabilityGate = held.promise; fireEvent.click(startMic());
    await waitFor(() => expect(wire.filter((request) => request.path.endsWith('/voice/realtime/capability'))).toHaveLength(before + 1));
    act(() => setStorageSubject('u2')); act(() => setStorageSubject('u1'));
    await waitFor(() => expect(sendButton()).toBeEnabled());
    await act(async () => { held.resolve(undefined); });
    await waitFor(() => expect(startMic()).toBeEnabled());
    expect(capabilityCompletions).toBe(before + 1); expect(getUserMedia).not.toHaveBeenCalled(); expect(voicePosts()).toEqual([]);
    // A genuinely new request in the returned owner's lifetime still starts.
    capabilityGate = undefined; fireEvent.click(startMic());
    await waitFor(() => expect(composer()).toHaveAttribute('placeholder', i18n.t('chat:voicePhaseLive')));
    expect(voicePosts()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat:voiceLiveStopAria') }));
    await waitFor(() => expect(trackStop).toHaveBeenCalledTimes(1));
  });

  it('refuses the recorded-voice onboarding continuation after the actual owner retires', async () => {
    seed(null); realtimeProvider = 'off';
    vi.stubGlobal('MediaRecorder', class { static isTypeSupported() { return true; } });
    // The demo model has no clip-audio input, so this real composer exposes
    // the direct live-start control rather than the two-mode Voice menu.
    mount(); await ready(); fireEvent.click(startMic());
    await screen.findByRole('dialog', { name: i18n.t('chatVoice:voiceRtOnbTitle') });
    act(() => setStorageSubject('u2'));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chatVoice:voiceRtOnbLater') }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: i18n.t('chatVoice:voiceRtOnbTitle') })).toBeNull());
    expect(voicePosts()).toEqual([]); expect(getUserMedia).not.toHaveBeenCalled(); expect(composer().value).toBe(DRAFT);
  });

  it('refuses the actual portal picker after retirement, including its remembered-target write', async () => {
    seed(null); mount(); await ready(); fireEvent.click(startMic());
    await screen.findByRole('dialog', { name: i18n.t('chatVoice:voicePickerTitle') });
    act(() => setStorageSubject('u2'));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chatVoice:voicePickerGeneric') }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: i18n.t('chatVoice:voicePickerTitle') })).toBeNull());
    expect(rememberedVoiceTarget(SID)).toBeUndefined(); expect(getUserMedia).not.toHaveBeenCalled();
    expect(voicePosts()).toEqual([]); expect(composer().value).toBe(DRAFT);
  });

  it('starts a genuinely admitted call through the real client, and keeps Stop usable after admission retires', async () => {
    seed(); mount(); await ready(); fireEvent.click(startMic());
    const stop = await screen.findByRole('button', { name: i18n.t('chat:voiceLiveStopAria') });
    await waitFor(() => expect(voicePosts()).toHaveLength(1));
    await waitFor(() => expect(composer()).toHaveAttribute('placeholder', i18n.t('chat:voicePhaseLive')));
    expect(voicePosts()[0]).toMatchObject({ path: expect.stringContaining('/voice/realtime/openai/connect'),
      body: { sdp: 'v=0', conversationId: SID, agentId: STRATEGIST.agentId } });
    // Retain the same real Stop control. A hidden ancestor cannot turn it into a new start.
    act(() => setStorageSubject('u2')); fireEvent.click(stop);
    await waitFor(() => expect(trackStop).toHaveBeenCalledTimes(1));
    expect(peerClose).toHaveBeenCalledTimes(1); expect(voicePosts()).toHaveLength(1);
    expect(composer().value).toBe(DRAFT); expect(sendConversationTurn).not.toHaveBeenCalled();
  });
  it('disposes a retired owner after the actual entered connect response returns, before remote SDP/live publication', async () => {
    seed(); mount(); await ready(); const held = deferred<void>(); connectGate = held.promise;
    fireEvent.click(startMic()); await waitFor(() => expect(voicePosts()).toHaveLength(1));
    act(() => setStorageSubject('u2'));
    await act(async () => { held.resolve(undefined); });
    await waitFor(() => expect(trackStop).toHaveBeenCalledTimes(1));
    expect(peerClose).toHaveBeenCalledTimes(1); expect(remotePreparations).toBe(0);
    expect(composer()).toHaveAttribute('placeholder', i18n.t('chat:composerPlaceholder'));
    expect(composer().value).toBe(DRAFT); expect(voicePosts()).toHaveLength(1); // Dispatched work was not rolled back.
  });

  it('finishes the same held-connect path when the actual owner remains admitted', async () => {
    seed(); mount(); await ready(); const held = deferred<void>(); connectGate = held.promise;
    fireEvent.click(startMic()); await waitFor(() => expect(voicePosts()).toHaveLength(1));
    expect(remotePreparations).toBe(0); expect(trackStop).not.toHaveBeenCalled();
    await act(async () => { held.resolve(undefined); });
    await waitFor(() => expect(composer()).toHaveAttribute('placeholder', i18n.t('chat:voicePhaseLive')));
    expect(remotePreparations).toBe(1); expect(trackStop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat:voiceLiveStopAria') }));
    await waitFor(() => expect(trackStop).toHaveBeenCalledTimes(1));
  });

  it('does not publish a retired owner after actual remote-description preparation', async () => {
    seed(); mount(); await ready(); const held = deferred<void>(); remoteGate = held.promise;
    fireEvent.click(startMic()); await waitFor(() => expect(remotePreparations).toBe(1));
    act(() => setStorageSubject('u2')); await act(async () => { held.resolve(undefined); });
    await waitFor(() => expect(trackStop).toHaveBeenCalledTimes(1));
    expect(peerClose).toHaveBeenCalledTimes(1);
    expect(composer()).toHaveAttribute('placeholder', i18n.t('chat:composerPlaceholder'));
  });

  // Integration dependency: Root must pass the actual map isActive to TabSession.
  // This is intentionally an ordinary assertion, not a skipped/expected-failure case.
  it('announces recovery created in a hidden kept-alive tab only when that tab actually becomes active', async () => {
    seed(); rows.set('other', []);
    const own = loadTabDeck(SUBJECT, { includeDraftAgentIntent: true });
    if (!own) throw new Error('Missing seeded working set');
    saveTabDeck({ ...own, tabs: [...own.tabs, { sessionId: 'other', pinned: false, lastActiveSeq: 0 }] }, SUBJECT, { includeDraftAgentIntent: true });
    const catalog = deferred<readonly AgentEntry[]>(); vi.mocked(listAgents).mockImplementation(() => catalog.promise);
    mount(); await waitFor(() => expect(composer().value).toBe(DRAFT));
    await waitFor(() => expect(within(thread()).getByLabelText('Actual history readiness')).toHaveTextContent('ready'));
    fireEvent.click(screen.getByRole('tab', { name: 'Other conversation' }));
    await act(async () => { catalog.resolve([]); });
    const title = await screen.findByText(i18n.t('chat:draftAgentUnavailableTitle'), { selector: '.state-card__title' });
    expect(title).not.toBeVisible();
    const region = document.querySelector('[data-owp-live="polite"]');
    if (!region) throw new Error('Missing real global announcement host');
    expect(region.textContent).not.toContain(i18n.t('chat:draftAgentUnavailableTitle'));
    fireEvent.click(screen.getByRole('tab', { name: 'Owned campaign' }));
    await waitFor(() => expect(title).toBeVisible());
    await waitFor(() => expect(region.textContent).toContain(i18n.t('chat:draftAgentUnavailableTitle')));
  });

});
