/** Real mounted Deck proof recovery. Current public workspace proofs retire the
 * A deck without admitting B or sending a turn. Only HTTP/conversation transport,
 * collection data, final browser reload and existing peripheral UI are controlled.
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
import { openConversationSession, sendConversationTurn } from '../../conversationTransport.js';
import { listAgents } from '../../../client/agentsClient.js';
import { config, fireAuthChanged } from '../../../client/config.js';
import { resetWireTenant } from '../../../client/v2Wire.js';
import { revalidateWorkspace, isCurrentWorkspaceRead, getWorkspaceTransitionSnapshot, switchWorkspace, WorkspaceLifecycleError } from '../../../client/workspaceClient.js';
import { reloadIntoSession } from '../../../auth/reloadIntoSession.js';
import { setStorageSubject } from '../../../platform/storage.js';
import { TabChatDeck } from '../TabChatDeck.js';
import { saveTabDeck, loadTabDeck, workspaceDeckSubject } from '../tabDeckPersistence.js';
import i18n from '../../../i18n/index.js';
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
    useLayoutEffect(() => {
      if (props.voiceConversationId) earlyHandlers.set(props.voiceConversationId, props.onSend);
    }, [props.voiceConversationId, props.isHydrating, props.onSend]);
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
const earlyHandlers = new Map<string, ConversationViewProps['onSend']>();
const rows = new Map<string, ChatMessagePersisted[]>(), memberRefs = new Set<string>();
const wireRequests: Array<{ method: string; path: string }> = [], unknown: string[] = [];
const participantAdds = vi.fn(async (_id: string, ref: string) => { memberRefs.add(ref); });
const participantRemoves = vi.fn(async () => undefined);
type WorkspaceStep = { active: 'w1' | 'w2'; hold?: Promise<void> };
const workspacePlan: WorkspaceStep[] = [], enteredWorkspaceReads: string[] = [], consumedWorkspaceBodies: string[] = [];
let plannedSwitch: { path: string; hold: Promise<void> } | undefined;
const dispatchedSwitches: string[] = [];
const originalBase = config.baseUrl, originalLanguage = i18n.language;
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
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
  if (method === 'POST' && plannedSwitch && url.pathname === plannedSwitch.path) {
    const plan = plannedSwitch;
    plannedSwitch = undefined; // Only one explicitly planned switch is admitted.
    dispatchedSwitches.push(url.pathname);
    await plan.hold; // The test rejects the actual dispatched HTTP transport.
    throw new Error('Planned switch unexpectedly released without transport failure');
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
  cleanup(); localStorage.clear(); vi.clearAllMocks(); earlyHandlers.clear(); rows.clear(); memberRefs.clear();
  wireRequests.length = 0; unknown.length = 0; workspacePlan.length = 0;
  enteredWorkspaceReads.length = 0; consumedWorkspaceBodies.length = 0;
  plannedSwitch = undefined; dispatchedSwitches.length = 0;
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
function noCounterRenewal(before: ReturnType<typeof getWorkspaceTransitionSnapshot>) {
  const after = getWorkspaceTransitionSnapshot();
  expect(after.authRevision).toBe(before.authRevision);
  expect(after.revision).toBe(before.revision);
  expect(after.pendingCount).toBe(0);
  expect(after.phase).toBe('ready');
}

describe('finite mounted deck recovery for a current contradictory workspace proof', () => {
  it('finishes a held initial B proof for an A bootstrap with manual recovery, preserving the unmounted local draft', async () => {
    seed();
    const held = deferred<void>();
    workspacePlan.push({ active: 'w1' }, { active: 'w2', hold: held.promise }, { active: 'w1' });
    mount();
    await waitFor(() => expect(enteredWorkspaceReads).toEqual(['w1', 'w2', 'w1']));
    expect(consumedWorkspaceBodies).toEqual(['w1', 'w1']);
    expect(screen.queryAllByTestId('thread')).toHaveLength(0);
    const before = getWorkspaceTransitionSnapshot();
    expect(before.pendingCount).toBe(0);
    // A genuine public proof, not a fabricated brand or private state write.
    workspacePlan.push({ active: 'w2' });
    const currentB = await prove('w2');
    noCounterRenewal(before);
    await act(async () => { held.resolve(undefined); });
    await screen.findByText(i18n.t('common:workspaceChangeNeedsRefresh'));
    expect(consumedWorkspaceBodies).toEqual(['w1', 'w1', 'w2', 'w2']);
    expect(isCurrentWorkspaceRead(currentB)).toBe(true);
    noCounterRenewal(before);
    expect(screen.queryAllByTestId('thread')).toHaveLength(0);
    expect(screen.queryByRole('status', { name: i18n.t('chat:multiTabLoadingDeck') })).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('private_b_marker');
    preservedLocalDraft(); noEffects();
    expect(reloadIntoSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:refresh') }));
    expect(reloadIntoSession).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reloadIntoSession).mock.calls[0]).toEqual([]); // A real Button click must pass no MouseEvent/destination.
    expect(enteredWorkspaceReads).toEqual(['w1', 'w2', 'w1', 'w2']);
    preservedLocalDraft(); noEffects();
  });

  it('retires a genuinely admitted A deck on a later current B proof, blocks the retained send callback and offers explicit reload', async () => {
    seed(); workspacePlan.push({ active: 'w1' }, { active: 'w1' }, { active: 'w1' });
    const view = mount(); await mountedDraft(); await admitted();
    expect(composer().value).toBe(DRAFT);
    workspacePlan.push({ active: 'w1' });
    const currentA = await prove('w1');
    const heldSend = earlyHandlers.get(SID);
    if (!heldSend) throw new Error('No real committed ConversationView send callback');
    expect(sendButton()).toBeEnabled();
    const before = getWorkspaceTransitionSnapshot();
    workspacePlan.push({ active: 'w2' });
    const currentB = await prove('w2');
    expect(isCurrentWorkspaceRead(currentA)).toBe(false);
    noCounterRenewal(before);
    await screen.findByText(i18n.t('common:workspaceChangeNeedsRefresh'));
    expect(thread()).not.toBeVisible();
    expect(composer().value).toBe(DRAFT);
    expect(within(panel()).queryByRole('status', { name: i18n.t('chat:multiTabLoadingDeck') })).not.toBeInTheDocument();
    await act(async () => { heldSend(DRAFT); });
    expect(isCurrentWorkspaceRead(currentB)).toBe(true);
    preservedLocalDraft(); noEffects();
    await act(async () => {
      view.rerender(<MemoryRouter initialEntries={['/chat']}><TabChatDeck config={CONFIG} byokStored onReconfigureBYOK={vi.fn()} /></MemoryRouter>);
    });
    expect(screen.getByText(i18n.t('common:workspaceChangeNeedsRefresh'))).toBeVisible();
    expect(enteredWorkspaceReads).toEqual(['w1', 'w1', 'w1', 'w1', 'w2']);
    expect(document.body.textContent).not.toContain('private_b_marker');
    expect(reloadIntoSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:refresh') }));
    expect(reloadIntoSession).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reloadIntoSession).mock.calls[0]).toEqual([]);
    preservedLocalDraft(); noEffects();
  });

  it('keeps manual Refresh after real switch uncertainty when an older held proof read later fails', async () => {
    const heldRead = deferred<void>(), heldSwitch = deferred<void>();
    // Observation only: the spy delegates the actual public implementation.
    const readSpy = vi.spyOn(await import('../../../client/workspaceClient.js'), 'revalidateWorkspace');
    try {
      seed();
      workspacePlan.push({ active: 'w1' }, { active: 'w1', hold: heldRead.promise }, { active: 'w1' });
      const view = mount();
      await waitFor(() => expect(enteredWorkspaceReads).toEqual(['w1', 'w1', 'w1']));
      expect(consumedWorkspaceBodies).toEqual(['w1', 'w1']);
      expect(readSpy).toHaveBeenCalledTimes(1);
      const captured = readSpy.mock.results[0];
      if (!captured || captured.type !== 'return') throw new Error('No genuine held Deck proof promise');
      const lateReadOutcome = captured.value.then(() => null, (error: unknown) => error);
      expect(getWorkspaceTransitionSnapshot().pendingCount).toBe(0);
      expect(screen.queryAllByTestId('thread')).toHaveLength(0);
      preservedLocalDraft(); noEffects();

      const listPath = wireRequests.find((request) => request.method === 'GET' && request.path.endsWith('/me/workspaces'))?.path;
      if (!listPath) throw new Error('No actual workspace list request base');
      const switchPath = listPath.slice(0, -'/me/workspaces'.length) + '/workspaces/w2/switch';
      plannedSwitch = { path: switchPath, hold: heldSwitch.promise };
      const invocation: { outcome?: Promise<unknown> } = {};
      act(() => { invocation.outcome = switchWorkspace('w2').then(() => null, (error: unknown) => error); });
      const switchOutcome = invocation.outcome;
      if (!switchOutcome) throw new Error('No actual switch invocation');
      await waitFor(() => expect(dispatchedSwitches).toEqual([switchPath]));
      expect(getWorkspaceTransitionSnapshot()).toMatchObject({ phase: 'pending', pendingCount: 1 });

      await act(async () => {
        heldSwitch.reject(new TypeError('private_switch_transport_marker'));
        const failure = await switchOutcome;
        expect(failure).toBeInstanceOf(WorkspaceLifecycleError);
        expect(failure).toMatchObject({ code: 'workspace_transition_uncertain' });
      });
      expect(getWorkspaceTransitionSnapshot()).toMatchObject({ phase: 'uncertain', pendingCount: 0 });
      await screen.findByText(i18n.t('common:workspaceChangeNeedsRefresh'));
      expect(screen.getByRole('button', { name: i18n.t('common:refresh') })).toBeEnabled();
      expect(screen.queryByRole('button', { name: i18n.t('common:retry') })).not.toBeInTheDocument();
      // Main's ADR 1148 (D2a) leaves an uncertain switch on the manual Refresh notice;
      // Codex's automatic exit (945913dba6 WorkspaceRecoveryBoundary) was superseded.
      expect(reloadIntoSession).not.toHaveBeenCalled();

      await act(async () => {
        heldRead.reject(new TypeError('private_late_read_marker'));
        // Await the real facade promise: a transport-only signal cannot stand
        // in for the old revalidation's actual rejection/catch scheduling.
        const failure = await lateReadOutcome;
        expect(failure).toBeInstanceOf(WorkspaceLifecycleError);
        expect(failure).toMatchObject({ code: 'workspace_transition_uncertain' });
      });
      await act(async () => {
        view.rerender(<MemoryRouter initialEntries={['/chat']}><TabChatDeck config={CONFIG} byokStored onReconfigureBYOK={vi.fn()} /></MemoryRouter>);
      });
      expect(screen.getByText(i18n.t('common:workspaceChangeNeedsRefresh'))).toBeVisible();
      expect(screen.getByRole('button', { name: i18n.t('common:refresh') })).toBeEnabled();
      expect(screen.queryByRole('button', { name: i18n.t('common:retry') })).not.toBeInTheDocument();
      expect(getWorkspaceTransitionSnapshot()).toMatchObject({ phase: 'uncertain', pendingCount: 0 });
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(enteredWorkspaceReads).toEqual(['w1', 'w1', 'w1']);
      expect(consumedWorkspaceBodies).toEqual(['w1', 'w1']);
      expect(screen.queryAllByTestId('thread')).toHaveLength(0);
      expect(document.body.textContent).not.toContain('private_switch_transport_marker');
      expect(document.body.textContent).not.toContain('private_late_read_marker');
      preservedLocalDraft();
      expect(openConversationSession).not.toHaveBeenCalled();
      expect(sendConversationTurn).not.toHaveBeenCalled();
      expect(participantAdds).not.toHaveBeenCalled(); expect(participantRemoves).not.toHaveBeenCalled();
      expect(wireRequests.filter((request) => request.method !== 'GET')).toEqual([{ method: 'POST', path: switchPath }]);
      expect(dispatchedSwitches).toEqual([switchPath]); expect(unknown).toEqual([]);
      expect(reloadIntoSession).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: i18n.t('common:refresh') }));
      expect(reloadIntoSession).toHaveBeenCalledTimes(1);
      expect(vi.mocked(reloadIntoSession).mock.calls[0]).toEqual([]); // Explicit manual refresh, still no POST/claim reset.
      expect(getWorkspaceTransitionSnapshot()).toMatchObject({ phase: 'uncertain', pendingCount: 0 });
      preservedLocalDraft();
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(enteredWorkspaceReads).toEqual(['w1', 'w1', 'w1']);
      expect(consumedWorkspaceBodies).toEqual(['w1', 'w1']);
      expect(wireRequests.filter((request) => request.method !== 'GET')).toEqual([{ method: 'POST', path: switchPath }]);
      expect(openConversationSession).not.toHaveBeenCalled(); expect(sendConversationTurn).not.toHaveBeenCalled();
      expect(participantAdds).not.toHaveBeenCalled(); expect(participantRemoves).not.toHaveBeenCalled();
      expect(unknown).toEqual([]);
    } finally {
      // Release only owned test gates on early assertion failure. This neither
      // clears nor replaces the real facade's sticky uncertainty.
      heldRead.resolve(undefined); heldSwitch.resolve(undefined);
      readSpy.mockRestore();
    }
  });

});
