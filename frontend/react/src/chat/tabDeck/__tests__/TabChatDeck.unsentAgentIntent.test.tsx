/**
 * R84: actual Deck/TabSession/core/agent/catalog/Lineup/Members and ChatInput.
 * Only peripheral presentation, collection descriptions and HTTP transport are
 * controlled. No synthetic agent receipt, private proof, owner algorithm or AI.
 * A raw create201 deliberately has no tenantId; GET+history supply admission.
 */
import '@testing-library/jest-dom/vitest';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationViewProps } from '../../ConversationView.js';
import type { AgentEntry } from '../../../client/agentsClient.js';
import type { ChatSessionHeader } from '../../../client/chatSessionsClient.js';
import type { UseChatSessionsResult } from '../../hooks/useChatSessions.js';
import { listAgents } from '../../../client/agentsClient.js';
import { projectAgentEntry } from '../../lib/agentMentions.js';
import { config, fireAuthChanged } from '../../../client/config.js';
import { setStorageSubject } from '../../../platform/storage.js';
import { createRun } from '../../../client/runsClient.js';
import { TabChatDeck } from '../TabChatDeck.js';
import { saveTabDeck, loadTabDeck, workspaceDeckSubject } from '../tabDeckPersistence.js';
import { stageComposerDraft, stageComposerDraftFor, takeStagedComposerDraft } from '../../composerSeed.js';
import type { DraftAgentIntent } from '../tabDeckModel.js';
import i18n from '../../../i18n/index.js';

vi.mock('../../../auth/useAuth.js', () => ({ useAuth: () => ({ user: { uid: 'u1' } }) }));
vi.mock('../../../client/agentsClient.js', () => ({ listAgents: vi.fn() }));
vi.mock('../../hooks/useChatSessions.js', () => ({ useChatSessions: () => collection() }));
vi.mock('../../leftRail/LeftRail.js', () => ({ LeftRail: () => null }));
vi.mock('../../workbench/Workbench.js', () => ({ Workbench: () => null }));
vi.mock('../../conversations/useRunningConversations.js', () => ({ useRunningConversations: () => new Set<string>() }));
vi.mock('../../reviews/reviewClient.js', async (original) => ({
  ...(await original<typeof import('../../reviews/reviewClient.js')>()), listReviews: async () => [],
  getReview: async () => { throw new Error('Unexpected review read'); },
}));
vi.mock('../../../client/streamsClient.js', () => ({ subscribeToRun: () => ({ close: vi.fn() }) }));
vi.mock('../../../client/runsClient.js', () => ({
  createRun: vi.fn(), cancelRun: vi.fn(), getRun: vi.fn(), pollEvents: vi.fn(), getSdkClient: vi.fn(),
}));
vi.mock('../../../client/interruptsClient.js', () => ({ listOpenInterrupts: vi.fn(async () => []), resolveByRun: vi.fn() }));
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
vi.mock('../../ConversationView.js', async () => {
  const { ChatInput } = await import('../../ChatInput.js');
  return { ConversationView: ({ voiceConversationId, voiceAgentId, draftKey, isHydrating, error, onSend, messages, canSubmit }: ConversationViewProps) => (
    <section data-testid="thread" data-sid={voiceConversationId} data-voice={voiceAgentId ?? 'assistant'}>
      <output aria-label="History readiness">{isHydrating ? 'loading' : 'ready'}</output>
      {error ? <p role="alert">{error}</p> : null}
      {messages.map((message) => <p key={message.id}>{typeof message.content === 'string' ? message.content : 'attachment'}</p>)}
      <ChatInput {...(draftKey ? { draftKey } : {})} {...(canSubmit ? { canSubmit } : {})} onSend={(text) => onSend(text)} />
      <button onClick={() => { void onSend('/clear'); }}>Submit clear command</button>
    </section>
  ) };
});
const STRATEGIST: AgentEntry = {
  agentId: 'qa.brief-strategist', persona: 'Brief Strategist', label: 'Brief Strategist', description: 'Campaign research.',
  modelClass: 'chat', packName: 'qa.campaign', packVersion: '1', toolAllowlist: [], hasHandoffSchemas: false,
};
const RESEARCH: AgentEntry = { ...STRATEGIST, agentId: 'qa.research', persona: 'Research', label: 'Research' };
const DRAFT = 'Read our QA campaign brief and prepare its research.';
const SUBJECT = workspaceDeckSubject('u1', 'w1');
const CONFIG = { provider: 'demo', model: 'demo-model', credentialRef: 'managed:demo' };
const originalBase = config.baseUrl, originalLanguage = i18n.language;
const participantAdds = vi.fn(), participantRemoves = vi.fn(), remove = vi.fn(async () => undefined);
const unknown: string[] = [], requests: Array<{ path: string; method: string; body: unknown }> = [];
const existing = new Set<string>();
let forcedCount = 0, malformedPage = false, headerStatus = 200, createStatus = 201, declaredDefault: string | undefined;
let headerGate: Promise<void> | undefined, pageGate: Promise<void> | undefined, createGate: Promise<void> | undefined;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const header = (id: string): ChatSessionHeader => ({
  sessionId: id, tenantId: 'w1', title: id === 'previous' ? 'Previous' : 'QA unsent',
  createdAt: '2026-11-18T00:00:00Z', updatedAt: '2026-11-18T00:00:00Z',
  type: 'agent', messageCount: id === 'previous' ? 1 : forcedCount,
  participants: [{ subjectRef: 'user:qa', role: 'owner', addedAt: '2026-11-18T00:00:00Z' }],
});
function collection(): UseChatSessionsResult {
  return { sessions: [header('previous'), ...[...existing].filter((id) => id !== 'previous').map(header)], isLoading: false, error: null,
    refresh: vi.fn(async () => undefined), createSession: vi.fn(async () => header('created')),
    openWith: vi.fn(async () => header('opened')), createConversation: vi.fn(async () => header('conversation')),
    openWorkspace: vi.fn(async () => null), rename: vi.fn(async () => undefined), remove,
    markRead: vi.fn(async () => undefined), addParticipant: participantAdds, removeParticipant: participantRemoves,
    attachBoard: vi.fn(async () => undefined) };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function transport(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input), config.baseUrl), method = init.method ?? 'GET';
  const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
  requests.push({ path: url.pathname, method, body });
  if (url.pathname.endsWith('/me/workspaces') && method === 'GET') return json({
    active: 'w1', personal: 'w1', workspaces: [{ workspaceId: 'w1', name: 'QA', slug: 'qa', kind: 'personal',
      roles: ['owner'], active: true, ...(declaredDefault ? { chatAgent: declaredDefault } : {}) }],
  });
  const prefix = '/host/openwop-app/chat/sessions';
  if (url.pathname === prefix && method === 'POST') {
    if (!body || typeof body !== 'object' || !('sessionId' in body) || typeof body.sessionId !== 'string') throw new Error('Invalid actual create input');
    await createGate;
    if (createStatus !== 201) return json({ error: 'private_create_marker' }, createStatus);
    existing.add(body.sessionId);
    const { tenantId: deliberatelyAbsent, ...ack } = header(body.sessionId);
    void deliberatelyAbsent;
    return json(ack, 201); // Actual route shape: no invented active or tenant.
  }
  const match = url.pathname.match(/\/chat\/sessions\/([^/]+)(\/messages|\/feedback)?$/);
  if (match && method === 'GET') {
    const id = decodeURIComponent(match[1]!);
    if (match[2] === '/feedback') return json({ feedback: {} });
    if (id !== 'previous' && !existing.has(id)) return json({ error: 'not_found' }, 404);
    if (!match[2]) { if (id !== 'previous') await headerGate; return headerStatus === 200 ? json(header(id)) : json({ error: 'private_internal_marker' }, headerStatus); }
    if (id !== 'previous') await pageGate;
    if (malformedPage && id !== 'previous') return json({ messages: 'not-an-array', nextCursor: null });
    const messages = id === 'previous' || forcedCount > 0
      ? [{ messageId: id + '-m1', sessionId: id, role: 'user', content: 'Actual saved history', meta: null, createdAt: '2026-11-18T00:00:00Z' }]
      : [];
    return json({ messages, nextCursor: null });
  }
  unknown.push(method + ' ' + url.pathname);
  throw new Error('Unadmitted transport: ' + method + ' ' + url.pathname);
}
const intent = (selectedAgent: string | null = STRATEGIST.agentId): DraftAgentIntent =>
  ({ v: 1, headerIds: [STRATEGIST.agentId], selectedAgent, clientOrgId: null });
function seedDormant(id = 'owned') {
  existing.add(id);
  saveTabDeck({ tabs: [{ sessionId: id, pinned: false, lastActiveSeq: 1, draftAgentIntent: intent() }],
    activeSessionId: id, seq: 1 }, SUBJECT, { includeDraftAgentIntent: true });
  // Initial fixture only. Every remount helper below reads the actual prior flush.
  stageComposerDraftFor('openwop-app.chat.draft:u1:' + id, DRAFT);
}
function mount(query = '/chat', strict = false) {
  const content = <MemoryRouter initialEntries={[query]}><TabChatDeck config={CONFIG} byokStored onReconfigureBYOK={vi.fn()} /></MemoryRouter>;
  return render(strict ? <StrictMode>{content}</StrictMode> : content);
}
function own(id: string): HTMLElement {
  const thread = screen.getAllByTestId('thread').find((element) => element.getAttribute('data-sid') === id);
  if (!thread) throw new Error('Same conversation did not restore: ' + id);
  return thread;
}
function composer(thread: HTMLElement): HTMLTextAreaElement {
  const element = thread.querySelector('textarea');
  if (!(element instanceof HTMLTextAreaElement)) throw new Error('Missing real composer');
  return element;
}
function panel(thread: HTMLElement): HTMLElement {
  const result = thread.closest('[role="tabpanel"]');
  if (!(result instanceof HTMLElement)) throw new Error('Missing actual deck panel');
  return result;
}
const switchName = (persona: string) => i18n.t('chat:switchToPersona', { persona });
async function restoredDraft(id: string) {
  await waitFor(() => expect(composer(own(id)).value).toBe(DRAFT)); // RESTORE_ADMISSION: identity and own draft, before voice oracle.
  expect(screen.getAllByTestId('thread').filter((thread) => composer(thread).value === DRAFT)).toHaveLength(1);
  return own(id);
}
function flushUnmount(mounted: ReturnType<typeof mount>) {
  act(() => window.dispatchEvent(new Event('pagehide')));
  mounted.unmount();
}
function noDispatch() {
  expect(createRun).not.toHaveBeenCalled();
  expect(participantAdds).not.toHaveBeenCalled();
  expect(participantRemoves).not.toHaveBeenCalled();
  expect(unknown).toEqual([]);
  expect(requests.filter((request) => request.method !== 'GET').every((request) =>
    request.method === 'POST' && request.path === '/host/openwop-app/chat/sessions')).toBe(true);
}
beforeEach(async () => {
  cleanup(); localStorage.clear(); takeStagedComposerDraft(); vi.clearAllMocks();
  unknown.length = 0; requests.length = 0; existing.clear(); existing.add('previous');
  forcedCount = 0; malformedPage = false; headerStatus = 200; createStatus = 201; declaredDefault = undefined;
  headerGate = pageGate = createGate = undefined;
  config.baseUrl = 'http://unsent-fixture.test'; fireAuthChanged(); setStorageSubject('u1');
  vi.mocked(listAgents).mockReset(); vi.mocked(listAgents).mockResolvedValue([STRATEGIST, RESEARCH]);
  vi.stubGlobal('fetch', vi.fn(transport)); await i18n.changeLanguage('en');
});
afterEach(async () => {
  cleanup(); takeStagedComposerDraft(); vi.unstubAllGlobals(); config.baseUrl = originalBase;
  setStorageSubject(null); await i18n.changeLanguage(originalLanguage);
});

describe('fresh unsent agent handoff across real deck persistence', () => {
  it('verifies raw201 recovery, flushes actual selection and restores the same query-free conversation/draft/chips/voice', async () => {
    saveTabDeck({ tabs: [{ sessionId: 'previous', pinned: false, lastActiveSeq: 1 }], activeSessionId: 'previous', seq: 1 }, SUBJECT);
    stageComposerDraft(DRAFT);
    const first = mount('/chat?agent=' + encodeURIComponent(STRATEGIST.agentId));
    await waitFor(() => expect(screen.getAllByTestId('thread').find((thread) => thread.getAttribute('data-voice') === STRATEGIST.agentId)).toBeTruthy());
    await waitFor(() => expect(requests.filter((request) => request.method === 'POST')).toHaveLength(1));
    await waitFor(() => expect(screen.getAllByTestId('thread').filter((thread) =>
      thread.getAttribute('data-sid') !== 'previous' && within(thread).getByLabelText('History readiness').textContent === 'ready')).toHaveLength(1));
    const thread = screen.getAllByTestId('thread').find((node) => node.getAttribute('data-sid') !== 'previous')!;
    const id = thread.getAttribute('data-sid')!;
    expect(existing.has(id)).toBe(true);
    expect(composer(thread).value).toBe(DRAFT);
    expect(within(panel(thread)).getByRole('button', { name: switchName('Brief Strategist') })).toHaveAttribute('aria-pressed', 'true');
    flushUnmount(first);
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.find((tab) => tab.sessionId === id)?.draftAgentIntent).toEqual(intent());
    const posts = requests.filter((request) => request.method === 'POST').length;
    mount('/chat'); // No reseeding agent, descriptor, draft or query.
    const restored = await restoredDraft(id);
    await waitFor(() => expect(restored).toHaveAttribute('data-voice', STRATEGIST.agentId));
    expect(within(panel(restored)).getByRole('button', { name: switchName('Brief Strategist') })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(panel(restored)).getByRole('button', { name: i18n.t('chat:membersToggleAria', { count: 2 }) }));
    const drawer = await screen.findByRole('complementary', { name: i18n.t('chat:inThisConversation') });
    expect(within(drawer).getByRole('button', { name: switchName('Brief Strategist') })).toBeVisible();
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(posts);
    noDispatch();
  });
  it('keeps a real neutral choice from a visible fresh lineup while its recovery header remains held', async () => {
    const h = deferred(), c = deferred(); headerGate = h.promise;
    vi.mocked(listAgents).mockImplementation(async () => { await c.promise; return [STRATEGIST, RESEARCH]; });
    declaredDefault = RESEARCH.agentId;
    saveTabDeck({ tabs: [{ sessionId: 'previous', pinned: false, lastActiveSeq: 1 }], activeSessionId: 'previous', seq: 1 }, SUBJECT);
    stageComposerDraft(DRAFT);
    const first = mount('/chat?agent=' + encodeURIComponent(STRATEGIST.agentId));
    await waitFor(() => expect(requests.filter((request) => request.method === 'POST')).toHaveLength(1));
    const id = [...existing].find((value) => value !== 'previous');
    if (!id) throw new Error('Actual create ACK did not supply the owned recovery target');
    await waitFor(() => expect(requests.some((request) => request.path.endsWith('/' + id) && request.method === 'GET')).toBe(true));
    await act(async () => { c.resolve(); }); // Catalog first; the verified raw header remains pending.
    const oldThread = screen.getAllByTestId('thread').find((node) => composer(node).value === DRAFT);
    if (!oldThread) throw new Error('Missing fresh own draft before held header');
    const strategist = await within(panel(oldThread)).findByRole('button', { name: switchName('Brief Strategist') });
    expect(strategist).toHaveAttribute('aria-pressed', 'true');
    expect(within(oldThread).getByLabelText('History readiness')).toHaveTextContent('loading');
    fireEvent.click(within(panel(oldThread)).getByRole('button', { name: switchName('Assistant') }));
    expect(within(panel(oldThread)).getByRole('button', { name: switchName('Assistant') })).toHaveAttribute('aria-pressed', 'true');
    expect(composer(oldThread).value).toBe(DRAFT);
    expect(createRun).not.toHaveBeenCalled();
    await act(async () => { h.resolve(); });
    const settled = await restoredDraft(id);
    await waitFor(() => expect(within(settled).getByLabelText('History readiness')).toHaveTextContent('ready'));
    expect(settled).toHaveAttribute('data-voice', 'assistant');
    flushUnmount(first);
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.find((tab) => tab.sessionId === id)?.draftAgentIntent).toEqual(intent(null));
    headerGate = undefined; mount('/chat');
    const again = await restoredDraft(id);
    await waitFor(() => expect(within(again).getByLabelText('History readiness')).toHaveTextContent('ready'));
    expect(again).toHaveAttribute('data-voice', 'assistant');
    expect(within(panel(again)).getByRole('button', { name: switchName('Brief Strategist') })).toBeVisible();
    noDispatch();
  });
  it('persists actual local removal through reload without writing saved membership', async () => {
    seedDormant(); const first = mount();
    const thread = await restoredDraft('owned');
    const strategist = await within(panel(thread)).findByRole('button', { name: switchName('Brief Strategist') });
    expect(strategist).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(panel(thread)).getByRole('button', { name: i18n.t('chat:removeFromConversation', { persona: 'Brief Strategist' }) }));
    expect(within(panel(thread)).queryByRole('button', { name: switchName('Brief Strategist') })).toBeNull();
    flushUnmount(first);
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs[0]?.draftAgentIntent).toEqual({ v: 1, headerIds: [], selectedAgent: null, clientOrgId: null });
    mount(); const again = await restoredDraft('owned');
    await waitFor(() => expect(within(again).getByLabelText('History readiness')).toHaveTextContent('ready'));
    expect(again).toHaveAttribute('data-voice', 'assistant');
    expect(within(panel(again)).queryByRole('button', { name: switchName('Brief Strategist') })).toBeNull();
    noDispatch();
  });
  it('retires dormant intent on actual nonempty history and keeps the own unsent composer text', async () => {
    seedDormant(); forcedCount = 1;
    const first = mount(); const thread = await restoredDraft('owned');
    await within(thread).findByText('Actual saved history');
    expect(thread).toHaveAttribute('data-voice', 'assistant');
    flushUnmount(first);
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs[0]?.draftAgentIntent).toBeUndefined();
    noDispatch();
  });
  it('does not infer empty history from malformed transport or hydration completion', async () => {
    seedDormant(); malformedPage = true;
    const first = mount(); const thread = await restoredDraft('owned');
    await within(thread).findByText(i18n.t('common:loadFailed'));
    expect(thread).toHaveAttribute('data-voice', 'assistant');
    expect(within(panel(thread)).queryByRole('button', { name: switchName('Brief Strategist') })).toBeNull();
    flushUnmount(first);
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs[0]?.draftAgentIntent).toEqual(intent());
    noDispatch();
  });
  it('keeps a failed-header descriptor dormant without leaking the server reason or attempting recovery', async () => {
    seedDormant(); headerStatus = 403;
    mount(); const thread = await restoredDraft('owned');
    await within(thread).findByText(i18n.t('common:loadFailed'));
    expect(thread.textContent).not.toContain('private_internal_marker');
    expect(thread).toHaveAttribute('data-voice', 'assistant');
    expect(requests.filter((request) => request.method === 'POST')).toEqual([]);
    noDispatch();
  });
  it('requires an offered exact catalog ID rather than a slug twin', async () => {
    seedDormant();
    const twin = { ...RESEARCH, persona: STRATEGIST.persona, label: STRATEGIST.label };
    expect(projectAgentEntry(twin, new Set()).slug).toBe(projectAgentEntry(STRATEGIST, new Set()).slug);
    expect(twin.agentId).not.toBe(STRATEGIST.agentId);
    vi.mocked(listAgents).mockResolvedValue([twin]);
    mount(); const thread = await restoredDraft('owned');
    await waitFor(() => expect(within(thread).getByLabelText('History readiness')).toHaveTextContent('ready'));
    expect(listAgents).toHaveBeenCalled();
    expect(thread).toHaveAttribute('data-voice', 'assistant');
    expect(within(panel(thread)).queryByRole('button', { name: switchName('Brief Strategist') })).toBeNull();
    noDispatch();
  });
  it('waits for actual create acknowledgement and ignores its late completion after the tab closes', async () => {
    const held = deferred(); createGate = held.promise;
    saveTabDeck({ tabs: [{ sessionId: 'previous', pinned: false, lastActiveSeq: 1 }], activeSessionId: 'previous', seq: 1 }, SUBJECT);
    stageComposerDraft(DRAFT); mount('/chat?agent=' + STRATEGIST.agentId);
    await waitFor(() => expect(requests.some((request) => request.method === 'POST')).toBe(true));
    const thread = screen.getAllByTestId('thread').find((node) => composer(node).value === DRAFT);
    if (!thread) throw new Error('Missing fresh owned composer before held ACK');
    const oldId = thread.getAttribute('data-sid');
    expect(existing.size).toBe(1); // Actual POST dispatched; no successful ACK has settled.
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.some((tab) => tab.draftAgentIntent)).not.toBe(true);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('chat:multiTabCloseTabNamed', { title: i18n.t('chat:multiTabNewTab') }) }));
    await act(async () => { held.resolve(); });
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(screen.queryAllByTestId('thread').some((node) => node.getAttribute('data-sid') === oldId)).toBe(false);
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.some((tab) => tab.draftAgentIntent)).not.toBe(true);
    noDispatch();
  });
  it('rejects post-await admission after the settled storage subject changes', async () => {
    seedDormant(); const held = deferred(); headerGate = held.promise;
    mount(); const thread = await restoredDraft('owned');
    expect(thread).toHaveAttribute('data-voice', 'assistant');
    act(() => setStorageSubject('u2'));
    await act(async () => { held.resolve(); });
    expect(composer(own('owned')).value).toBe(DRAFT);
    expect(own('owned')).toHaveAttribute('data-voice', 'assistant');
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(loadTabDeck(workspaceDeckSubject('u2', 'w1'), { includeDraftAgentIntent: true })).toBeNull();
    noDispatch();
  });
  it('restarts actual owned hydration under StrictMode without consuming a default empty state', async () => {
    seedDormant(); const held = deferred(); pageGate = held.promise;
    mount('/chat', true); const thread = await restoredDraft('owned');
    expect(thread).toHaveAttribute('data-voice', 'assistant');
    await act(async () => { held.resolve(); });
    await waitFor(() => expect(thread).toHaveAttribute('data-voice', STRATEGIST.agentId));
    expect(within(panel(thread)).getAllByRole('button', { name: switchName('Brief Strategist') })).toHaveLength(1);
    noDispatch();
  });
  it('clears descriptor and launch draft through the actual clear command without reviving the agent scope', async () => {
    seedDormant(); mount(); const thread = await restoredDraft('owned');
    await waitFor(() => expect(thread).toHaveAttribute('data-voice', STRATEGIST.agentId));
    fireEvent.click(within(thread).getByRole('button', { name: 'Submit clear command' }));
    await waitFor(() => expect(screen.queryAllByTestId('thread').some((node) => node.getAttribute('data-sid') === 'owned')).toBe(false));
    // /clear remounts an ordinary backend-keyed tab. Keep its real load and
    // detached feedback GET inside this fixture's closed transport lifetime.
    await waitFor(() => {
      const replacement = screen.getByTestId('thread');
      const replacementId = replacement.getAttribute('data-sid');
      expect(replacementId).toBeTruthy();
      expect(replacementId).not.toBe('owned');
      expect(within(replacement).getByLabelText('History readiness')).toHaveTextContent('ready');
      expect(requests).toContainEqual({
        path: '/host/openwop-app/chat/sessions/' + encodeURIComponent(replacementId ?? '') + '/feedback',
        method: 'GET', body: null,
      });
    });
    act(() => window.dispatchEvent(new Event('pagehide')));
    const saved = loadTabDeck(SUBJECT, { includeDraftAgentIntent: true });
    expect(saved?.tabs).toHaveLength(1);
    expect(saved?.tabs[0]?.draftAgentIntent).toBeUndefined();
    expect(screen.getAllByTestId('thread').map((node) => composer(node).value)).not.toContain(DRAFT);
    noDispatch();
  });
  it('keeps an actual committed neutral choice through held same-UID renewal and fresh read admission', async () => {
    seedDormant(); const first = mount(); const thread = await restoredDraft('owned');
    await waitFor(() => expect(thread).toHaveAttribute('data-voice', STRATEGIST.agentId));
    const assistant = within(panel(thread)).getByRole('button', { name: switchName('Assistant') });
    fireEvent.click(assistant); // The real control exists in the admitted lineup.
    expect(assistant).toHaveAttribute('aria-pressed', 'true');
    const held = deferred(); headerGate = held.promise;
    const beforeReads = requests.filter((request) => request.path.endsWith('/owned') && request.method === 'GET').length;
    act(() => fireAuthChanged());
    await waitFor(() => expect(requests.filter((request) => request.path.endsWith('/owned') && request.method === 'GET').length).toBeGreaterThan(beforeReads));
    expect(within(own('owned')).getByLabelText('History readiness')).toHaveTextContent('loading');
    expect(composer(own('owned')).value).toBe(DRAFT);
    await act(async () => { held.resolve(); });
    await waitFor(() => expect(within(own('owned')).getByLabelText('History readiness')).toHaveTextContent('ready'));
    expect(own('owned')).toHaveAttribute('data-voice', 'assistant');
    flushUnmount(first);
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs[0]?.draftAgentIntent?.selectedAgent).toBeNull();
    headerGate = undefined; mount();
    const again = await restoredDraft('owned');
    await waitFor(() => expect(within(again).getByLabelText('History readiness')).toHaveTextContent('ready'));
    expect(again).toHaveAttribute('data-voice', 'assistant');
    noDispatch();
  });
  it('does not rekey or retry after an actual rejected create acknowledgement', async () => {
    createStatus = 403;
    saveTabDeck({ tabs: [{ sessionId: 'previous', pinned: false, lastActiveSeq: 1 }], activeSessionId: 'previous', seq: 1 }, SUBJECT);
    stageComposerDraft(DRAFT); mount('/chat?agent=' + STRATEGIST.agentId);
    await waitFor(() => expect(requests.filter((request) => request.method === 'POST')).toHaveLength(1));
    const thread = screen.getAllByTestId('thread').find((node) => composer(node).value === DRAFT);
    if (!thread) throw new Error('No own composer for refused create');
    const sid = thread.getAttribute('data-sid')!;
    await within(thread).findByText(i18n.t('common:loadFailed'));
    expect(composer(own(sid)).value).toBe(DRAFT);
    expect(existing.size).toBe(1);
    expect(thread.textContent).not.toContain('private_create_marker');
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(loadTabDeck(SUBJECT, { includeDraftAgentIntent: true })?.tabs.some((tab) => tab.draftAgentIntent)).not.toBe(true);
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    noDispatch();
  });

});
