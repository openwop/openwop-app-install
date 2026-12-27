/**
 * TabSession — ONE keep-alive conversation in the multi-tab chat deck (ADR 0140 P3).
 *
 * A full instance of the one AI chat (NOT a second chat): it drives the existing
 * `useChatSession` in the P1 backend-keyed mode (`{ sessionId }`) so N tabs each own
 * an isolated thread that hydrates from the backend and never clobbers the singleton
 * localStorage cache. The submit path is a near-verbatim mirror of
 * `EmbeddedConversation.onUserSubmit` (the shared CORE subset: command → /workflow →
 * @agent → send) — the two are deliberately kept identical so they don't drift; the
 * shared submit pipeline (`runCoreSubmit` + the shared convene interceptors).
 *
 * Convene/board (`@@`) works per-tab (ADR 0140 G3): `@@<board-handle>` summons a board
 * into THIS tab (advisors join the lineup, the boardroom cadence runs), and a bare `@@`
 * convenes the owning project's team when the tab is a project conversation. Each tab
 * has its OWN `useBoardroomCadence` + interceptors over its own session.
 *
 * Keep-alive: the DECK renders this mounted at all times and hides inactive tabs with
 * `display:none` on the wrapper (NOT React <Activity>, which tears down effects and
 * would close the live SSE subscription). A `display:none` subtree is removed from the
 * tab order AND the a11y tree by the browser. The deck also passes its actual
 * active-panel state so hidden recovery cards cannot publish to the global live region.
 */

import { collectSources, type ConversationSources } from '../workbench/sources.js';
import { attachmentCaps } from '../lib/attachmentCaps.js';
import { Button } from '../../ui/Button.js';
import { StateCard } from '../../ui/StateCard.js';
import { reloadIntoSession } from '../../auth/reloadIntoSession.js';
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CHAT_EXPORT_FEATURE, useChatFeatureUsable } from '../chatFeatureGates.js';
import { useChatSession, type ContentPart, type DraftHistoryLoadOutcome, type OwnedDraftSession } from '../hooks/useChatSession.js';
import { useAgentMentions, type AgentMentionEntry } from '../lib/agentMentions.js';
import type { DraftAgentCommit, UseActiveAgentsResult } from '../activeAgents/useActiveAgents.js';
import { readDraftAgentIntent, sameDraftAgentIntent, type DraftAgentIntent } from './tabDeckModel.js';
import { useComposerModifiers } from '../hooks/useComposerModifiers.js';
import { useConversationActions } from '../hooks/useConversationActions.js';
import { ConversationView } from '../ConversationView.js';
import { ConversationLineup } from '../conversations/ConversationLineup.js';
// Entry-weight (deck parity with ChatSidebar): the strip pulls the review-card
// tree — lazy keeps it out of the entry chunk.
const ClientMemoryChip = lazy(() => import('../ClientMemoryChip.js').then((m) => ({ default: m.ClientMemoryChip })));
const ConversationReviewsStrip = lazy(() => import('../reviews/ConversationReviewsStrip.js').then((m) => ({ default: m.ConversationReviewsStrip })));
import { useChannelRoster, CHANNEL_READ_ONLY_COPY } from '../conversations/useChannelRoster.js';
import { useChannelMessageActions } from '../conversations/useChannelMessageActions.js';
import { submitChannelPost } from '../conversations/channelSubmit.js';
import { useScopeToAgent } from '../activeAgents/useScopeToAgent.js';
import { useDefaultChatAgent } from '../useWorkspaceChatAgent.js';
import { runCoreSubmit } from '../lib/chatSubmit.js';
import { buildBoardInterceptor, buildProjectConveneInterceptor, runProjectConvene, type ConveneDeps } from '../conversations/convene.js';
import { useBoardroomCadence } from '../conversations/useBoardroomCadence.js';
import { registerDefaultCommands } from '../registry/defaultCommands.js';
import { formatUsd, sessionCostUsd } from '../lib/cost.js';
import { DEFAULT_ASSISTANT_ID, defaultAssistantPersona } from '../activeAgents/constants.js';
import { participantsToLineup } from '../conversations/participantLineup.js';
import { useChannelMessageStream } from '../conversations/useChannelMessageStream.js';
import { deriveActivity } from './useTabBadges.js';
import { resolveActiveModel } from '../../byok/lib/providers.js';
import { ConfiguredProviderCard } from '../../byok/ConfiguredProviderCard.js';
import { Menu, type MenuEntry } from '../../ui/Menu.js';
import { MoreHorizontalIcon, SparklesIcon, UsersIcon } from '../../ui/icons/index.js';
import type { BYOKActiveConfig } from '../../byok/lib/useBYOKConfig.js';
import type { ConversationParticipant, ConversationType } from '../../client/chatSessionsClient.js';
import { messageText, type ChatMessage } from '../types.js';
import { useRecordDecision } from '../decisions/useRecordDecision.js';
import { useClarificationAnswer } from '../hooks/useClarificationAnswer.js';
import { chatDraftKey } from '../composerSeed.js';
import { useChatHeaderMenuActions } from '../ChatHeaderFeatureActions.js';
import { CompactChatBar, useCompactModelMenu } from '../CompactChatBar.js';
import { useCompactWindow } from '../lib/useCompactWindow.js';
import { useConversationSubjectName } from '../lib/useConversationSubjectName.js';
import type { CompactDeckControls } from './compactTabSwitcher.js';

// ADR 0117 Phase 3 — the read-only side-by-side compare view; lazy (zero entry-budget),
// mirrors ChatSidebar.
const CompareView = lazy(() => import('../CompareView.js').then((m) => ({ default: m.CompareView })));
// ADR 0992 D9 — the ChatGPT-archive picker, lazy (only an archive import opens it).
const ImportArchivePicker = lazy(() => import('../ImportArchivePicker.js').then((m) => ({ default: m.ImportArchivePicker })));
// ADR 0154 — channel-only chrome, lazy (deck parity with ChatSidebar): keeps
// channelsClient's SSE code out of the eager chat entry chunk.
const ChannelPresenceBar = lazy(() => import('../conversations/ChannelPresenceBar.js').then((m) => ({ default: m.ChannelPresenceBar })));
// ADR 0154 FU-1 — deck parity: channel settings reachable from the tab's ⋯ menu.
const ChannelManageDialog = lazy(() => import('../conversations/ChannelManageDialog.js').then((m) => ({ default: m.ChannelManageDialog })));
// ADR 0192 — channel-only chrome, lazy (entry-budget posture, deck parity).
const ChannelRosterPanel = lazy(() => import('../conversations/ChannelRosterPanel.js').then((m) => ({ default: m.ChannelRosterPanel })));
const ChannelEmptyState = lazy(() => import('../conversations/ChannelEmptyState.js').then((m) => ({ default: m.ChannelEmptyState })));
// ADR 0140 follow-on — the right-docked "who's in this conversation" pane (the
// competitive right-hand members panel; NOT the left rail). Shared with ChatSidebar.
// Lazy: only when opened.
const MembersPane = lazy(() => import('../conversations/MembersPane.js').then((m) => ({ default: m.MembersPane })));

registerDefaultCommands();

export interface DraftAgentScope {
  readonly workspaceId: string;
  readonly generation: number;
  readonly ready: boolean;
  readonly intent?: DraftAgentIntent;
  registerOwner(sessionId: string, owner: object, clientOrgId: string | null): () => void;
  isCurrent(sessionId: string, owner: object, clientOrgId: string | null): boolean;
  onIntent(sessionId: string, owner: object, clientOrgId: string | null, intent: DraftAgentIntent | undefined): void;
}
export interface TabSessionRekeyContext {
  readonly reason: 'reset' | 'not_found';
  readonly owner?: object;
  readonly intent?: DraftAgentIntent;
}
export interface TabSessionProps {
  /** The conversation id this tab is bound to (P1 backend-keyed mode). */
  sessionId: string;
  /** The deck's actual visible panel; standalone callers are active by default. */
  isActive?: boolean;
  config: BYOKActiveConfig;
  /** ADR 0711 OQ1 — false when `config` is the effective managed default, not a choice.
   *  This render site is why `stored` is a REQUIRED prop on the card: it was missed. */
  byokStored: boolean;
  /** Scopes ONLY local UI keys (the composer draft). The deck passes the signed-in
   *  uid, exactly as ChatSidebar does (CS-FE-6, ADR 0978 D5); feeds no API call. */
  tenantId?: string;
  /** The conversation's server-side participants (from the deck's single
   *  `useChatSessions()`), used to restore the agent lineup. Undefined for a
   *  brand-new tab with no participants yet. */
  participants?: readonly ConversationParticipant[];
  /** The conversation type (ADR 0154) — `channel` routes the composer to the
   *  channels host-ext post route instead of a chat.turn run (deck parity with
   *  the standalone ChatSidebar). */
  conversationType?: ConversationType;
  /** ADV-UX-1 — the bound board, when this tab is a boardroom. */
  boardId?: string;
  /** Fired when the hook's session id changes (e.g. `/clear` mints a new chat) so
   *  the deck can re-key the working set. */
  onSessionIdChange: (oldId: string, newId: string, context?: TabSessionRekeyContext) => void;
  /** Workspace-bound local unsent intent. Absent leaves legacy callers unchanged. */
  draftAgentScope?: DraftAgentScope;
  /** Fired on each isSending transition so the deck can protect streaming tabs from
   *  eviction. */
  onStreamingChange: (sessionId: string, isSending: boolean) => void;
  /** Fired when this tab's last FINALIZED inbound message or blocked state changes, so
   *  the deck can badge a background tab (ADR 0140 P5). */
  onActivity: (sessionId: string, lastInboundId: string | null, blocked: boolean, running?: boolean) => void;
  /** Persist/forget an agent as a conversation participant (ADR 0140 G2) — threaded from
   *  the deck's single `useChatSessions()` so the per-tab lineup is reconstructible
   *  server-side. Best-effort (a fresh tab not yet in the backend 404s harmlessly). */
  onAddParticipant?: (sessionId: string, subjectRef: string) => void;
  onRemoveParticipant?: (sessionId: string, subjectRef: string) => void;
  /** Attach a board to this conversation (ADR 0140 G3 `@@<handle>` summon) — threaded
   *  from the deck's single useChatSessions. Best-effort. */
  onAttachBoard?: (sessionId: string, boardId: string, participants: string[]) => Promise<void>;
  /** The conversation's owning subject (ADR 0140 G3) — when it's a `project:<id>`, a bare
   *  `@@` convenes that project's team in this tab. Undefined for a plain tab. */
  ownerSubject?: { kind: string; id: string };
  /** ADR 0944 D2 — the client this conversation's agent memory is bound to. */
  client?: { orgId: string; name: string };
  /** Scope this tab to an agent on mount (the `?agent=` deep-link, ADR 0140 G3). */
  scopeAgentId?: string;
  /** ADR 0975 D12 — the active workspace's chat agent; an empty plain chat opens on it. */
  defaultAgentId?: string;
  onReconfigureBYOK: () => void;
  /** Report this tab's `workflow_run` messages (most-recent first) + a cancel handler up
   *  to the deck, so the deck's shared Runs rail can bind to the ACTIVE tab (ADR 0140 P2).
   *  Mirrors `onActivity` — fired on change only; the deck no-ops on an unchanged array. */
  onWorkflowRuns?: (sessionId: string, runs: readonly ChatMessage[], cancel: (messageId: string) => Promise<void>) => void;
  /** ADR 0768 B4 — this tab's sources for the deck's Workbench Sources tab. */
  onSources?: (sessionId: string, sources: ConversationSources) => void;
  /** Open a conversation on the deck (open-or-focus a tab) — used by the per-conversation
   *  actions (branch / branch-from / import open their result). Supplied by TabChatDeck. */
  onOpenConversation: (sessionId: string) => void;
  /** Refresh the deck's single conversation list after a branch/import. Supplied by
   *  TabChatDeck (`sessions.refresh`). */
  refreshConversations: () => Promise<void> | void;
  /** Close THIS tab (ADR 0154 FU-1) — used when a channel is archived so the tab
   *  doesn't linger on a now-dead channel. Supplied by TabChatDeck (`handleClose`). */
  onRequestClose?: () => void;
  /** ADR 0768 follow-up P2 — open a run's durable artifact in the deck's Workbench. */
  onOpenArtifact?: (a: { artifactId: string }) => void;
  /** ADR 1284 — open a new conversation tab: the compact (phone) header's New chat
   *  icon. Supplied by TabChatDeck (`newTab`, stable). */
  onNewChat?: () => void;
  /** ADR 1284 P2 — on a phone the deck hides its tab strip and hands its controls to
   *  this tab's compact header: the rail toggle, the open-tab switcher, and the deck's
   *  own ⋮ entries. Absent (a wide window, or a test of the tab alone): no switcher. */
  compactDeck?: CompactDeckControls;
}

function TabSessionImpl({
  sessionId, config, byokStored, tenantId = 'anon', isActive = true, participants, conversationType, boardId, onSessionIdChange, onStreamingChange, onActivity, onAddParticipant, onRemoveParticipant, onAttachBoard, ownerSubject, client, scopeAgentId, defaultAgentId, draftAgentScope, onReconfigureBYOK, onWorkflowRuns, onSources, onOpenConversation, refreshConversations, onRequestClose, onOpenArtifact, onNewChat, compactDeck,
}: TabSessionProps): JSX.Element {
  const { t } = useTranslation('chat');
  const scopeIntent = draftAgentScope?.intent;
  const scopeReady = draftAgentScope?.ready ?? false;
  const scopeGeneration = draftAgentScope?.generation;
  const scopeWorkspaceId = draftAgentScope?.workspaceId;
  const registerDraftOwner = draftAgentScope?.registerOwner;
  const checkDraftOwner = draftAgentScope?.isCurrent;
  const reportIntent = draftAgentScope?.onIntent;
  const hasDraftScope = draftAgentScope !== undefined;
  const clientOrgId = client?.orgId ?? scopeIntent?.clientOrgId ?? null;
  const owner = useMemo(() => ({ sessionId, clientOrgId, generation: scopeGeneration, ready: scopeReady }),
    [sessionId, clientOrgId, scopeGeneration, scopeReady]);
  const ownLease = useRef<{ owner: object; live: boolean } | null>(null);
  const lastCommittedChoice = useRef<{ owner: object; sessionId: string; clientOrgId: string | null; intent: DraftAgentIntent } | null>(null);
  const committedCatalog = useRef<readonly AgentMentionEntry[]>([]);
  const submission = useRef<{ owner: object; key: object | null; live: boolean; ready: boolean; sending: boolean;
    voiceKey: object; recovery: object | null; agents: UseActiveAgentsResult; entries: readonly AgentMentionEntry[] } | null>(null);
  const [, publishSubmission] = useState(0);
  useLayoutEffect(() => {
    if (!registerDraftOwner) { ownLease.current = null; return; }
    const lease = { owner, live: true };
    ownLease.current = lease;
    const release = registerDraftOwner(sessionId, owner, clientOrgId);
    return () => { lease.live = false; release(); };
  }, [owner, sessionId, clientOrgId, registerDraftOwner]);
  const isOwnedCurrent = useCallback((): boolean =>
    !!checkDraftOwner && ownLease.current?.owner === owner && ownLease.current.live
      && checkDraftOwner(sessionId, owner, clientOrgId),
  [owner, sessionId, clientOrgId, checkDraftOwner]);
  useLayoutEffect(() => {
    const previous = lastCommittedChoice.current;
    if (previous && (previous.sessionId !== sessionId || previous.clientOrgId !== clientOrgId)) lastCommittedChoice.current = null;
  }, [sessionId, clientOrgId]);
  const heldIntent = lastCommittedChoice.current?.sessionId === sessionId
    && lastCommittedChoice.current.clientOrgId === clientOrgId ? lastCommittedChoice.current.intent : undefined;
  const [historyOutcome, setHistoryOutcome] = useState<DraftHistoryLoadOutcome | null>(null);
  const latestHistory = useRef<{ owner: object; epoch: number } | null>(null);
  const [admission, setAdmission] = useState<{ owner: object | null; key: object | null; admitted: boolean; retired: boolean }>({ owner: null, key: null, admitted: false, retired: false });
  const [receipt, setReceipt] = useState<{ owner: object; key: object; intent: DraftAgentIntent } | null>(null);
  const [localRetirement, setLocalRetirement] = useState<{ owner: object; key: object } | null>(null);
  const { entries: agentEntries, isLoading: agentsLoading, error: agentsError } = useAgentMentions(hasDraftScope && !scopeReady);
  const onHistoryLoadOutcome = useCallback((outcome: DraftHistoryLoadOutcome): void => {
    if (outcome.owner !== owner || outcome.sessionId !== sessionId || !isOwnedCurrent()
      || (latestHistory.current?.owner === owner && latestHistory.current.epoch > outcome.epoch)) return;
    latestHistory.current = { owner, epoch: outcome.epoch };
    if (submission.current?.owner === owner) submission.current.ready = false;
    setHistoryOutcome((previous) => !isOwnedCurrent() || (previous?.owner === owner && previous.epoch > outcome.epoch) ? previous : outcome);
  }, [owner, sessionId, isOwnedCurrent]);
  const handleSessionIdChange = useCallback((newId: string, reason?: 'reset' | 'not_found') => {
    if (!hasDraftScope) { onSessionIdChange(sessionId, newId, reason ? { reason } : undefined); return; }
    if (!isOwnedCurrent()) return;
    const carry = reason === 'not_found'
      ? (lastCommittedChoice.current?.owner === owner ? lastCommittedChoice.current.intent : scopeIntent)
      : undefined;
    onSessionIdChange(sessionId, newId, { reason: reason ?? 'reset', owner, ...(carry ? { intent: carry } : {}) });
  }, [owner, sessionId, hasDraftScope, isOwnedCurrent, onSessionIdChange, scopeIntent]);
  const readyOutcome = historyOutcome?.status === 'ready' && historyOutcome.owner === owner && historyOutcome.sessionId === sessionId ? historyOutcome : null;
  const retiredLocally = localRetirement !== null && localRetirement.owner === owner && localRetirement.key === readyOutcome;
  const onCommittedSelection = useCallback((choice: DraftAgentCommit): void => {
    if (!hasDraftScope || !isOwnedCurrent()
      || choice.headerIds.some((id) => !committedCatalog.current.some((entry) => entry.agentId === id))) return;
    const intent = readDraftAgentIntent({ v: 1, headerIds: choice.headerIds, selectedAgent: choice.selectedAgent, clientOrgId });
    if (!intent) return;
    lastCommittedChoice.current = { owner, sessionId, clientOrgId, intent };
    if (choice.admitted && readyOutcome) {
      setReceipt((previous) => !isOwnedCurrent() ? previous
        : previous?.owner === owner && previous.key === readyOutcome && sameDraftAgentIntent(previous.intent, intent)
          ? previous : { owner, key: readyOutcome, intent });
      reportIntent?.(sessionId, owner, clientOrgId, intent);
    }
  }, [owner, sessionId, clientOrgId, hasDraftScope, isOwnedCurrent, readyOutcome, reportIntent]);
  const networkRetired = !!readyOutcome && (readyOutcome.header.messageCount > 0 || !readyOutcome.rawHistoryEmpty
    || !!readyOutcome.conversationRunId || readyOutcome.header.type !== 'agent' || !!readyOutcome.header.boardId
    || !!readyOutcome.header.ownerSubject || !!readyOutcome.header.participants?.some((row) => row.subjectRef.startsWith('agent:') || row.role !== 'owner'));
  const ownedOptions: OwnedDraftSession | undefined = hasDraftScope && scopeWorkspaceId ? {
    owner, sessionId, workspaceId: scopeWorkspaceId, clientOrgId, isCurrent: isOwnedCurrent,
    onHistoryLoadOutcome, onCommittedSelection, admissionKey: readyOutcome,
    admitted: scopeReady && !agentsLoading && !agentsError && !networkRetired && !!readyOutcome
      && admission.owner === owner && admission.key === readyOutcome && admission.admitted,
    retired: retiredLocally || historyOutcome?.status === 'retired'
      || (admission.owner === owner && admission.key === readyOutcome && admission.retired),
  } : undefined;
  const {
    session, isSending, isHydrating, thinkingAgentId, error, send, cancel, reset, resolveInterrupt, runWorkflowMention,
    regenerate, setFeedback, hasOlderMessages, isLoadingEarlier, loadEarlierMessages, activeAgents, emitSystem, cancelWorkflowRun, loadSessionFromBackend, upsertTranscriptTurn, refreshNewestMessages,
  } = useChatSession({ sessionId, onSessionIdChange: handleSessionIdChange, ...(ownedOptions ? { draftAgentSession: ownedOptions } : {}) });
  const readback = !!readyOutcome && session.id === sessionId && session.messages === readyOutcome.messages && !isHydrating && error === null && isOwnedCurrent();
  const canAdmit = scopeReady && readback && !networkRetired && readyOutcome?.header.messageCount === 0
    && !agentsLoading && !agentsError && !isSending && session.messages.length === 0 && !session.conversationRunId
    && (!conversationType || conversationType === 'agent') && !boardId && !ownerSubject;
  useLayoutEffect(() => { committedCatalog.current = agentEntries; }, [agentEntries]);
  useLayoutEffect(() => {
    if (!hasDraftScope) return;
    const next = { owner, key: readyOutcome, admitted: canAdmit, retired: readback && networkRetired };
    setAdmission((previous) => previous.owner === next.owner && previous.key === next.key
      && previous.admitted === next.admitted && previous.retired === next.retired ? previous : next);
  }, [owner, readyOutcome, canAdmit, readback, networkRetired, hasDraftScope]);
  const hasCommittedReceipt = receipt !== null && receipt.owner === owner && receipt.key === readyOutcome;
  useLayoutEffect(() => {
    // Only a current core-owned session that already committed an admitted
    // selection may retire on its first LOCAL turn. A retained/foreign state or
    // a merely queued restore supplies no such receipt.
    if (!hasDraftScope || !readyOutcome || retiredLocally || !hasCommittedReceipt
      || session.id !== sessionId || isHydrating || !isOwnedCurrent()
      || (session.messages.length === 0 && !session.conversationRunId)) return;
    setLocalRetirement({ owner, key: readyOutcome });
    lastCommittedChoice.current = null;
    reportIntent?.(sessionId, owner, clientOrgId, undefined);
  }, [hasDraftScope, readyOutcome, retiredLocally, hasCommittedReceipt, session.id, sessionId,
    session.messages.length, session.conversationRunId, isHydrating, isOwnedCurrent, owner, clientOrgId, reportIntent]);
  useEffect(() => {
    if (readback && networkRetired && isOwnedCurrent()) lastCommittedChoice.current = null;
    if (scopeIntent && readback && (networkRetired || scopeIntent.clientOrgId !== clientOrgId) && isOwnedCurrent()) reportIntent?.(sessionId, owner, clientOrgId, undefined);
  }, [owner, sessionId, clientOrgId, scopeIntent, readback, networkRetired, isOwnedCurrent, reportIntent]);
  const currentIds = activeAgents.lineup.filter((row) => row.agentId !== DEFAULT_ASSISTANT_ID).map((row) => row.agentId);
  const currentSelected = activeAgents.currentAgentId === DEFAULT_ASSISTANT_ID ? null : activeAgents.currentAgentId;
  const choiceReadback = receipt !== null && hasCommittedReceipt && receipt.intent.selectedAgent === currentSelected
    && receipt.intent.headerIds.length === currentIds.length && receipt.intent.headerIds.every((id, index) => id === currentIds[index]);
  const submissionReady = !isHydrating && session.id === sessionId
    && (!!ownedOptions?.retired || (canAdmit && choiceReadback));
  const pendingIntent = heldIntent ?? scopeIntent;
  const unavailableChoice = pendingIntent
    ? pendingIntent.headerIds.some((id) => !agentEntries.some((entry) => entry.agentId === id))
    : !!scopeAgentId && !agentEntries.some((entry) => entry.agentId === scopeAgentId);
  const recoveryKind = hasDraftScope && scopeReady && readback && !networkRetired && !retiredLocally
    && !agentsLoading
    ? agentsError ? 'failed' : !activeAgents.hasDraftChoice && unavailableChoice ? 'unavailable' : null : null;
  const draftRecovery = useMemo(() => recoveryKind ? { owner, key: readyOutcome, kind: recoveryKind } : null,
    [owner, readyOutcome, recoveryKind]);
  // Readmission or a changed committed voice is a new start lifetime, even A→B→A.
  const voiceKey = useMemo(() => ({ owner, readyOutcome, receipt, submissionReady, currentSelected }), [owner, readyOutcome, receipt, submissionReady, currentSelected]);
  useLayoutEffect(() => {
    if (!hasDraftScope) { submission.current = null; return; }
    const previous = submission.current;
    const frame = { owner, key: readyOutcome, live: true, ready: submissionReady, sending: isSending,
      voiceKey, recovery: draftRecovery, agents: activeAgents, entries: agentEntries };
    submission.current = frame;
    // A bounded follow-up exposes the commit-published gate to the real button.
    if (!previous || previous.owner !== owner || previous.key !== readyOutcome || previous.ready !== submissionReady) publishSubmission((value) => value + 1);
    return () => { frame.live = false; };
  }, [hasDraftScope, owner, readyOutcome, submissionReady, isSending, activeAgents, agentEntries, voiceKey, draftRecovery]);
  const isSubmissionAllowed = useCallback((text: string, hasAttachments: boolean): boolean => {
    if (!hasDraftScope) return true;
    const frame = submission.current;
    return !!frame?.live && frame.owner === owner && !frame.sending && isOwnedCurrent()
      && (frame.ready || (!hasAttachments && text.trim() === '/clear'));
  }, [hasDraftScope, owner, isOwnedCurrent]);
  const canStartVoice = useCallback((): boolean => {
    if (!hasDraftScope) return true;
    const frame = submission.current;
    return !!frame?.live && frame.owner === owner && frame.voiceKey === voiceKey
      && frame.ready && !frame.sending && isOwnedCurrent();
  }, [hasDraftScope, owner, voiceKey, isOwnedCurrent]);
  const recoverDraft = useCallback((): void => {
    const frame = submission.current;
    if (!draftRecovery || !frame?.live || frame.owner !== owner || frame.recovery !== draftRecovery || !isOwnedCurrent()) return;
    if (draftRecovery.kind === 'failed') { reloadIntoSession(); return; }
    frame.ready = false;
    // An explicit manual choice uses the ordinary commit/receipt path. Never send.
    frame.agents.switchTo(DEFAULT_ASSISTANT_ID);
  }, [owner, draftRecovery, isOwnedCurrent]);

  // ADR 0154 FU-6 — live channel message delivery (deck parity with ChatSidebar).
  useChannelMessageStream(sessionId, conversationType === 'channel', refreshNewestMessages); // ADR 0327 P2 slice — incremental merge, not a full session reset per frame
  // ADR 0192 D2/D8 — resolved roster for a channel tab (strip, empty state,
  // @ entries, attribution). Inert for non-channel tabs (enabled=false).
  const channelRoster = useChannelRoster(sessionId, conversationType === 'channel');
  // ADR 0195 D3b/D5 — deck parity: public reactions on multi-party tabs; the
  // private feedback thumbs stay the 1:1 affordance.
  const isMultiParty = conversationType === 'channel' || conversationType === 'group';
  const baseChannelMessageActions = useChannelMessageActions(sessionId, loadSessionFromBackend);
  // ADR 0879 — parity with ChatSidebar: no react/edit for a read-only role
  // (CH2UX-2), delete-others for the owner/an admin (D3, CH2UX-4).
  const channelMessageActions = useMemo(() => (conversationType === 'channel' ? {
    ...baseChannelMessageActions,
    canWrite: channelRoster.viewerCanWrite !== false,
    canModerate: channelRoster.viewerCanManage,
  } : baseChannelMessageActions), [baseChannelMessageActions, conversationType, channelRoster.viewerCanWrite, channelRoster.viewerCanManage]);

  // ?agent= deep-link (ADR 0140 G3): activate the agent in THIS tab's lineup once.
  const freshExplicitAgent = hasDraftScope
    ? (scopeReady && !scopeIntent && !heldIntent && !activeAgents.hasDraftChoice
      && !networkRetired && !agentsLoading && !agentsError
      && agentEntries.some((entry) => entry.agentId === scopeAgentId) ? scopeAgentId ?? null : null)
    : scopeAgentId ?? null;
  useScopeToAgent(activeAgents, agentEntries, freshExplicitAgent);
  useDefaultChatAgent({
    agentId: defaultAgentId ?? null, explicitScope: scopeAgentId, activateAgent: activeAgents.activateAgent,
    agentEntries, session, isHydrating, conversationType, localDraftIntent: hasDraftScope,
  });

  // Per-tab convene (ADR 0140 G3): board summon (`@@<handle>`) works in ANY tab; a bare
  // `@@` convenes the owning project's team only when this is a project chat. Cadence +
  // the shared interceptors run on THIS tab's own activeAgents/send/session, so convened
  // turns land here.
  const personaOf = useCallback(
    (agentId: string) => activeAgents.lineup.find((a) => a.agentId === agentId)?.persona ?? t('advisorFallbackPersona'),
    [activeAgents.lineup, t],
  );
  const cadence = useBoardroomCadence({ isSending, errored: error !== null, send, personaOf, emitSystem });
  const conveneProjectId = ownerSubject?.kind === 'project' ? ownerSubject.id : null;
  // ADR 0853 D2 — "Record as decision" in a project's chat or a bound channel.
  const recordDecision = useRecordDecision({ sessionId, projectIdHint: conveneProjectId, isChannel: conversationType === 'channel' });
  const sessionMessagesLenRef = useRef(0);
  sessionMessagesLenRef.current = session.messages.length;
  const conveneDeps: ConveneDeps = useMemo(() => ({
    agentEntries,
    activeAgents: { activateAgent: activeAgents.activateAgent, switchTo: activeAgents.switchTo },
    cadenceStart: cadence.start,
    send, config, emitSystem, t,
    attachBoard: (sid, boardId, parts) => (onAttachBoard ? onAttachBoard(sid, boardId, parts) : Promise.resolve()),
    getSessionId: () => sessionId,
    conveneProjectId,
    // ADR 0278 summon routing — a pure @@summon in an EMPTY tab opens (or
    // focuses) the board's canonical conversation on the deck.
    isSessionEmpty: () => sessionMessagesLenRef.current === 0,
    openBoardConversation: onOpenConversation,
    // Stable members only (not activeAgents.lineup, which is a fresh array each render and
    // would churn the memoized onUserSubmit) — matches ChatSidebar.
  }), [agentEntries, activeAgents.activateAgent, activeAgents.switchTo, cadence.start, send, config, emitSystem, t, onAttachBoard, sessionId, conveneProjectId, onOpenConversation]);
  const conveneInterceptor = useMemo(() => buildProjectConveneInterceptor(conveneDeps), [conveneDeps]);
  const boardInterceptor = useMemo(() => buildBoardInterceptor(conveneDeps), [conveneDeps]);
  // The "Convene the team" button (ADR 0054 D6) calls this directly — mirrors ChatSidebar.
  const conveneProject = useCallback((topic: string) => runProjectConvene(topic, conveneDeps), [conveneDeps]);
  // Count of agent participants — gates the convene footer (mirrors ChatSidebar).
  const conveneAgentCount = (participants ?? []).filter((p) => p.subjectRef.startsWith('agent:')).length;

  // ADR 0140 — initial membership needs BOTH the saved participants and a
  // successfully settled catalog. A loading [] must not consume the one-shot.
  // Restoration adds known members without replacing a newer local choice;
  // ordinary participant edits remain owned by the existing callbacks below.
  const lineupDerivedRef = useRef<string | null>(null);
  const restoreLineup = activeAgents.restoreLineup;
  useEffect(() => {
    if (!participants || participants.length === 0 || agentsLoading || agentsError || isHydrating || session.id !== sessionId) return;
    if (lineupDerivedRef.current === sessionId) return;
    lineupDerivedRef.current = sessionId;
    // CC-CHAT-4 — reopen continues with the agent that last answered (a 1:1 agent
    // chat), never in a channel, group or board chat, and never over a made choice.
    const lastAgent = isMultiParty || boardId ? undefined
      : [...session.messages].reverse().find((m) => m.role === 'assistant' && typeof m.agentId === 'string' && m.agentId)?.agentId;
    restoreLineup(sessionId, participantsToLineup(participants, (agentId) => {
      const e = agentEntries.find((x) => x.agentId === agentId);
      return e ? { persona: e.displayName, slug: e.slug, modelClass: e.modelClass } : null;
    }), lastAgent);
  }, [participants, sessionId, session.id, isHydrating, agentEntries, agentsLoading, agentsError, restoreLineup, isMultiParty, boardId, session.messages]);

  // Local bookmarks are dormant until both the real empty read and its actual
  // session commit are admitted. A queued restore is not a storage receipt.
  const restoreDraftLineup = activeAgents.restoreDraftLineup;
  useEffect(() => {
    const intent = heldIntent ?? scopeIntent;
    if (!intent || !canAdmit || !ownedOptions?.admitted || activeAgents.hasDraftChoice
      || intent.clientOrgId !== clientOrgId || !isOwnedCurrent()
      || intent.headerIds.some((id) => !agentEntries.some((entry) => entry.agentId === id))) return;
    const rows = intent.headerIds.flatMap((id) => {
      const entry = agentEntries.find((candidate) => candidate.agentId === id);
      return entry ? [{ agentId: entry.agentId, persona: entry.displayName, slug: entry.slug,
        modelClass: entry.modelClass, addedAt: new Date().toISOString() }] : [];
    });
    restoreDraftLineup?.(rows, intent.selectedAgent);
  }, [heldIntent, scopeIntent, canAdmit, ownedOptions?.admitted, activeAgents.hasDraftChoice,
    clientOrgId, isOwnedCurrent, agentEntries, restoreDraftLineup, sessionId]);
  const removeActiveAgent = activeAgents.remove;
  const switchActiveAgent = activeAgents.switchTo;
  const switchAgent = useCallback((id: string): void => {
    if (hasDraftScope && !isOwnedCurrent()) return;
    if (submission.current?.owner === owner) submission.current.ready = false;
    switchActiveAgent(id);
  }, [hasDraftScope, isOwnedCurrent, owner, switchActiveAgent]);
  const removeAgent = useCallback((id: string): void => {
    if (hasDraftScope && !isOwnedCurrent()) return;
    if (submission.current?.owner === owner) submission.current.ready = false;
    removeActiveAgent(id);
    if (!hasDraftScope || ownedOptions?.retired || session.messages.length > 0 || session.conversationRunId) {
      onRemoveParticipant?.(sessionId, `agent:${id}`);
    }
  }, [hasDraftScope, isOwnedCurrent, owner, removeActiveAgent, ownedOptions?.retired,
    session.messages.length, session.conversationRunId, onRemoveParticipant, sessionId]);

  // Surface streaming transitions to the deck (eviction protection). Fires only on
  // change (effect dep), and the deck's handler no-ops on an unchanged value.
  useEffect(() => { onStreamingChange(sessionId, isSending); }, [isSending, sessionId, onStreamingChange]);

  // Background-badge signal (ADR 0140 P5) — the pure `deriveActivity` keeps the
  // O(messages) scan off the per-token path (memoized on the two inputs).
  const activity = useMemo(() => deriveActivity(session.messages, isSending), [session.messages, isSending]);
  useEffect(() => { onActivity(sessionId, activity.lastInboundId, activity.blocked, activity.running); }, [activity.lastInboundId, activity.blocked, activity.running, sessionId, onActivity]);

  const onRegenerate = useCallback((id: string) => { void regenerate(id, config); }, [regenerate, config]);

  // Per-model capability hints (mirror ChatSidebar/EmbeddedConversation) so the
  // composer flags unsupported attachments honestly. Falls back to the provider default
  // when `config.model` is stale (renamed by a catalog refresh) so the controls don't vanish.
  const activeModel = resolveActiveModel(config.provider, config.model);
  const supportsAudioInput = activeModel?.audioInput === true;
  const supportsWebSearch = activeModel?.webSearch === true;
  const supportsTools = activeModel?.capabilities?.includes('tools') === true;

  // ADR 0140 — the SHARED next-turn composer modifiers (web search · tools · capability
  // scope) + the per-exchange model switcher, scoped to THIS tab's session. Identical to
  // the standalone ChatSidebar's controls (same hook). The deck tab has no ChatHeader, so
  // the model switcher folds into the same modifier group below.
  const approvalContinueRef = useRef<((text: string) => void) | null>(null);
  // ADR 1156 — the held-call card's Continue: the same submit as the approvals dialog's.
  const heldCallHost = useMemo(() => ({ sessionId: session.id, onContinue: (text: string) => approvalContinueRef.current?.(text) }), [session.id]);
  const { composerModifiers, modelSwitcher, getSubmitExtras, selectedModel } = useComposerModifiers({
    sessionId, supportsWebSearch, supportsTools, activeProvider: config.provider, activeModel: config.model,
    // ADR 0834 D6 — re-read pending tool approvals after each turn; the approvals
    // dialog's Continue sends through this surface's own submit (bound below).
    // FW2-UX-1 — the hook re-reads when the turn SETTLES (both are needed for that).
    messageCount: session.messages.length, isSending, continueRef: approvalContinueRef,
  });
  const answerClarification = useClarificationAnswer({ send, config, baseSendOptions: getSubmitExtras });
  // ADR 0768 D2 — judge attachments by the model that will ACTUALLY answer (the
  // per-message override, else the default).
  const { supportsImageInput, supportsPdfInput } = attachmentCaps(config.provider, config.model, selectedModel);

  // ADR 0140 parity — the SHARED per-conversation actions (branch · branch-from · import ·
  // export · share + compare state), identical to ChatSidebar (same hook). The deck opens a
  // result as a tab (onOpenConversation → open-or-focus) and refreshes the deck's one list.
  const { onBranch, onBranchFrom, onImport, onExport, onShare, compareOpen, openCompare, closeCompare, archiveEntries, onPickArchiveConversation, closeArchive } = useConversationActions({
    sessionId, refreshList: refreshConversations, onOpenConversation,
  });
  // Share is always-on, as in ChatSidebar: `sharing` graduated off its toggle (its
  // feature.ts), and owner-only minting is enforced server-side. Export/Import show only
  // while `chat-export` is on (core-shrink W2, ADR 1241: it left core for `chat-extras`).
  const exportOn = useChatFeatureUsable(CHAT_EXPORT_FEATURE);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const hasTurns = session.messages.length > 0;
  const [showChannelDetails, setShowChannelDetails] = useState(false); // ADR 0154 FU-1 (deck parity)
  // ADR 0140 follow-on — the right-docked members pane, per tab. Default closed
  // (progressive disclosure: the roster is contextual detail, not always-on).
  const [membersOpen, setMembersOpen] = useState(false);
  // ADR 0304 P2 residue — the live-boardroom floor, mirrored up from the view so
  // the strip + members pane can pulse the agent being voiced right now.
  const [voiceSpeakingAgentId, setVoiceSpeakingAgentId] = useState<string | null>(null);
  // The roster summary strip + members toggle render only when there's a real
  // roster to show (a channel with members, or a chat with turns / a team > 1).
  const isChannel = conversationType === 'channel';
  const showRoster = isChannel ? channelRoster.roster.length > 0 : (hasTurns || activeAgents.lineup.length > 1);
  const memberCount = isChannel ? channelRoster.roster.length : activeAgents.lineup.length;
  // The per-tab ⋯ actions menu — the standalone's ChatHeader ⋯ More. It now lives in the
  // COMPOSER toolbar (next to web · tools · model), NOT a separate top header row — the deck
  // has no ChatHeader and that second row was dead chrome. Same ui/Menu primitive + i18n +
  // gates. Memoized so a streamed token (new session.messages identity) doesn't rebuild it.
  // Core-shrink Wave 4 (ADR 1241) — the deck form of the chat header's feature actions
  // (`chatHeaderActions` with a `menu`), each shown only while its feature is on. The
  // intent ledger's Mission entry is one (features/intent-ledger).
  const lastUserMessage = useMemo(() => { const m = [...session.messages].reverse().find((x) => x.role === 'user'); return m ? messageText(m) : ''; }, [session.messages]);
  const featureMenu = useChatHeaderMenuActions({ sessionId, hasTurns, ...(lastUserMessage ? { lastUserMessage } : {}) });
  const actionMenuItems: MenuEntry[] = useMemo(() => [
    ...(conversationType === 'channel' ? [{ id: 'channel-settings', label: t('channelSettingsAria'), onSelect: () => setShowChannelDetails(true) }] : []),
    ...(hasTurns ? [{ id: 'branch', label: t('branch'), title: t('branchConversationTitle'), onSelect: () => { void onBranch(); } }] : []),
    ...(hasTurns ? [{ id: 'compare', label: t('compare'), title: t('compareTitle'), onSelect: openCompare }] : []),
    ...featureMenu.items,
    ...(hasTurns && exportOn ? [
      { id: 'export', label: t('export'), title: t('exportConversationTitle'), onSelect: () => { void onExport('md'); } },
      { id: 'export-json', label: t('exportAsJson'), onSelect: () => { void onExport('json'); } },
    ] : []),
    ...(exportOn ? [{ id: 'import', label: t('importConversation'), title: t('importConversationTitle'), onSelect: () => importInputRef.current?.click() }] : []),
    ...(hasTurns ? [{ id: 'share', label: t('share', { defaultValue: 'Share link' }), title: t('shareConversationTitle', { defaultValue: 'Create a public read-only link to this conversation' }), onSelect: () => { void onShare(); } }] : []),
  ], [hasTurns, exportOn, conversationType, onBranch, openCompare, onExport, onShare, featureMenu.items, t]);

  // ADR 0140 — the next-turn composer modifiers (web · tools · capability scope) + the
  // per-exchange model switcher + the ⋯ actions menu, assembled into the ONE composer
  // toolbar. Memoized so streamed tokens don't re-identify the composer chrome.
  // ADR 0164 — the BYOK provider card (active `provider · model` + "Change" → the BYOK
  // wizard) leads the model zone, exactly as the standalone header (ChatHeader.tsx
  // `chathdr-model`). Restores BYOK/Try-for-free/key-entry parity to each tab — the
  // bare `modelSwitcher` is only the SECONDARY per-exchange override. `onRemoved` routes
  // to the wizard: compact mode surfaces no remove button (disconnect lives in the
  // wizard), so this is never invoked here but satisfies the required prop honestly.
  // ADR 1284 — on a phone (M3 compact window) the model zone and the ⋯ menu leave the
  // composer for the compact header at the top of the tab (`CompactChatBar`), which leads
  // with the agent and the conversation's subject.
  const compact = useCompactWindow();
  const currentAgentName = activeAgents.lineup.find((a) => a.agentId === (activeAgents.currentAgentId ?? DEFAULT_ASSISTANT_ID))?.persona;
  const subjectName = useConversationSubjectName(ownerSubject, client, compact && isActive);
  const compactTitle = conversationType === 'channel' && channelRoster.detail?.channel?.name ? `#${channelRoster.detail.channel.name}` : (currentAgentName ?? defaultAssistantPersona());
  const modelMenu = useCompactModelMenu({
    config, stored: byokStored, onChangeProvider: onReconfigureBYOK, onRemoveProvider: onReconfigureBYOK, modelSwitcher, costUsd: sessionCostUsd(session),
  });
  const tabComposerModifiers = useMemo(
    () => compact ? composerModifiers : (
      <>
        {composerModifiers}
        <span className="chathdr-model">
          <ConfiguredProviderCard config={config} onChange={onReconfigureBYOK} onRemoved={onReconfigureBYOK} compact stored={byokStored} />
          {modelSwitcher}
        </span>
        {actionMenuItems.length > 0 ? (
          <Menu
            label={t('moreActions')}
            triggerClassName="secondary chathdr-more-btn"
            triggerContent={<MoreHorizontalIcon size={15} />}
            items={actionMenuItems}
            dropUp
          />
        ) : null}
      </>
    ),
    [compact, composerModifiers, modelSwitcher, actionMenuItems, config, byokStored, onReconfigureBYOK, t],
  );

  // Lift this tab's workflow runs (most-recent first) + cancel handler to the deck so the
  // shared Runs rail binds to the ACTIVE tab (ADR 0140 P2). Mirrors `onActivity`.
  // STREAMING ISOLATION (ADR 0140 P3/P5): `session.messages` gets a new identity every
  // streamed token, but the `workflow_run` SUBSET is unchanged while plain text streams
  // (those are assistant messages). Keep `workflowRunMessages` REFERENTIALLY STABLE
  // (return the prior array when the run-message objects are identical) so the lift
  // effect — and the deck re-render it triggers — fires only on a real run change, not
  // per token. `cancelWorkflowRun` is read via a ref so it stays out of the effect deps.
  const stableRunsRef = useRef<readonly ChatMessage[]>([]);
  const workflowRunMessages = useMemo(() => {
    const next = session.messages.filter((m) => m.role === 'workflow_run').reverse();
    const prev = stableRunsRef.current;
    if (prev.length === next.length && prev.every((m, i) => m === next[i])) return prev;
    stableRunsRef.current = next;
    return next;
  }, [session.messages]);
  const cancelRunRef = useRef(cancelWorkflowRun);
  cancelRunRef.current = cancelWorkflowRun;
  useEffect(() => {
    onWorkflowRuns?.(sessionId, workflowRunMessages, cancelRunRef.current);
  }, [workflowRunMessages, sessionId, onWorkflowRuns]);
  // Reported only when the LIST changes (the key), not on every streamed token.
  const sources = useMemo(() => collectSources(session.messages), [session.messages]);
  useEffect(() => {
    onSources?.(sessionId, sources);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources.key, sessionId, onSources]);

  // Shared CORE submit (ADR 0140 G1) + per-tab convene/board interceptors (G3):
  // command → /workflow → [project-convene, board-summon] → @agent → send. The shared
  // per-turn modifier options (web search · model · tools) ride in via baseSendOptions —
  // identical to ChatSidebar.
  const onUserSubmit = useCallback(async (text: string, attachments?: readonly ContentPart[]) => {
    // Before runCoreSubmit captures a routing option or participant effect.
    if (!isSubmissionAllowed(text, attachments !== undefined)) return;
    const routing = hasDraftScope ? submission.current : null;
    // ADR 0154 — channel parity with ChatSidebar: post to the channels host-ext
    // route (not a chat.turn run), then reload (no message-delivery SSE). v1 is
    // text-only.
    if (conversationType === 'channel') {
      // ADR 0192 D5 — the shared channel submit (attachments ride the
      // ChatMessage envelope; shared with ChatSidebar so the copies can't drift).
      await submitChannelPost(sessionId, text, attachments, {
        loadSessionFromBackend,
        refreshConversations: () => { void refreshConversations(); },
        draftKey: `openwop-app.chat.draft:${tenantId}:${sessionId}`,
      });
      return;
    }
    await runCoreSubmit(text, attachments, {
      config, send, reset, cancel, runWorkflowMention, activeAgents: routing?.agents ?? activeAgents, agentEntries: routing?.entries ?? agentEntries, emitSystem,
      baseSendOptions: getSubmitExtras,
      // Persist an @-mentioned agent as a participant so the per-tab lineup is
      // reconstructible server-side (ADR 0140 G2), mirroring ChatSidebar.
      onAgentActivated: (agentId) => onAddParticipant?.(sessionId, `agent:${agentId}`),
      // CC-CHAT-4 — a deep-link-scoped agent becomes a member on its first turn, so a
      // reopened conversation lists it again and (ADR 0140 correction 2026-11-14)
      // continues with it when it answered last. Skip when already a member.
      onAgentRouted: (agentId) => {
        if (!(participants ?? []).some((p) => p.subjectRef === `agent:${agentId}`)) onAddParticipant?.(sessionId, `agent:${agentId}`);
      },
    }, [conveneInterceptor, boardInterceptor]);
  approvalContinueRef.current = (text: string) => { void onUserSubmit(text); };
  }, [isSubmissionAllowed, hasDraftScope, send, cancel, reset, config, runWorkflowMention, agentEntries, activeAgents, emitSystem, getSubmitExtras, onAddParticipant, participants, sessionId, conveneInterceptor, boardInterceptor, conversationType, loadSessionFromBackend, refreshConversations, tenantId]);

  return (
    <div className="u-flex u-flex-col u-flex-1 u-minh-0 u-relative">
      {/* The per-tab ⋯ actions menu (Branch / Compare / Export / Import / Share) moved INTO
          the composer toolbar (see tabComposerModifiers above) — no separate top header row. */}
      {/* Hidden file input the ⋯ Import item triggers (mirrors ChatHeader). */}
      {exportOn && (
        <input
          ref={importInputRef}
          type="file"
          accept=".json,application/json"
          className="u-hidden"
          aria-label={t('importConversation')}
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void onImport(f); e.target.value = ''; }}
        />
      )}
      {compareOpen ? (
        <Suspense fallback={null}>
          <CompareView currentSessionId={sessionId} onClose={closeCompare} />
        </Suspense>
      ) : null}
      {archiveEntries ? (
        <Suspense fallback={null}>
          <ImportArchivePicker entries={archiveEntries} onPick={(i) => { void onPickArchiveConversation(i); }} onClose={closeArchive} />
        </Suspense>
      ) : null}
      {featureMenu.dialog}
      {showChannelDetails && conversationType === 'channel' ? (
        <Suspense fallback={null}>
          <ChannelManageDialog
            channelId={sessionId}
            onClose={() => setShowChannelDetails(false)}
            // CH2UX-6 — refresh the ROSTER too: a posting-policy or manager change
            // must reach this tab's composer, not wait for the next open.
            onChanged={async () => { await refreshConversations(); await channelRoster.refresh(); }}
            onArchived={() => { setShowChannelDetails(false); void refreshConversations(); onRequestClose?.(); }}
            // CH2UX-6 — leaving from the dialog (now offered to an admin who manages
            // a room it does not own) closes the tab, as archiving does.
            onLeft={() => { setShowChannelDetails(false); void refreshConversations(); onRequestClose?.(); }}
          />
        </Suspense>
      ) : null}
      {compact ? (
        <>
          <CompactChatBar
            title={compactTitle}
            subject={subjectName}
            onNewChat={hasTurns ? onNewChat : undefined}
            menuItems={[modelMenu.item, ...actionMenuItems, ...(compactDeck?.menuItems ?? [])]}
            leading={compactDeck?.leading}
            switcher={compactDeck ? {
              label: t('compactTabSwitcher', { title: subjectName ? `${compactTitle} · ${subjectName}` : compactTitle, count: compactDeck.tabCount }),
              items: compactDeck.switcherItems,
            } : undefined}
          />
          {modelMenu.dialog}
        </>
      ) : null}
      {/* Per-tab "in this conversation" lineup (ADR 0140 G2) — restores the standalone's
          always-visible active-agents tracking (CHAT-PARITY.md R1): show it once a chat has
          substance (turns) OR a real team (>1), so a fresh empty tab stays clean but any
          actual conversation shows who you're talking to. Driven by THIS tab's own
          activeAgents (no lifting to the deck). */}
      {conversationType === 'channel' ? (
        <>
          {/* ADR 0192 D8 — deck parity: the channel roster strip above the
              presence bar (mirrors the sidebar's Zone-1 roster swap). */}
          {channelRoster.roster.length > 0 && (
            <Suspense fallback={null}>
              <ChannelRosterPanel
                variant="strip"
                roster={channelRoster.roster}
                viewerCanManage={channelRoster.viewerCanManage}
                viewerSubjectRef={channelRoster.viewerSubjectRef}
                onManage={() => setShowChannelDetails(true)}
                onLeave={() => setShowChannelDetails(true)}
              />
            </Suspense>
          )}
          <Suspense fallback={null}><ChannelPresenceBar channelId={sessionId} /></Suspense>
        </>
      ) : hasTurns || activeAgents.lineup.length > 1 ? (
        <ConversationLineup
          variant="strip"
          lineup={activeAgents.lineup}
          currentAgentId={activeAgents.currentAgentId ?? DEFAULT_ASSISTANT_ID}
          thinkingAgentId={thinkingAgentId}
          speakingAgentId={voiceSpeakingAgentId}
          onSwitchAgent={switchAgent}
          onRemoveAgent={removeAgent}
        />
      ) : null}
      {/* Members toggle (ADR 0140 follow-on) — the top-right people affordance that opens
          the right-docked members pane (Discord/Slack/Teams entry-point → right panel).
          Only when there's a roster to show; the pane is the contextual DETAIL surface. */}
      {showRoster && (
        <button
          type="button"
          className={`tabsession-members-toggle${membersOpen ? ' is-active' : ''}`}
          aria-expanded={membersOpen}
          aria-controls="members-pane"
          onClick={() => setMembersOpen((o) => !o)}
          title={t('membersToggleAria', { count: memberCount })}
        >
          <UsersIcon size={14} />
          <span className="tabsession-members-toggle__count" aria-hidden>{memberCount}</span>
          <span className="sr-only">{t('membersToggleAria', { count: memberCount })}</span>
        </button>
      )}
      {/* ADR 0768 follow-up C6 — the phone subline: who answers, on which model,
          what the conversation has cost. On a phone the composer's model chip is
          below the fold of attention; this states the same facts under the tab
          title. Hidden above the content breakpoint (CSS), where the composer
          toolbar already shows them. */}
      {/* ADR 1284 — on a compact window the header above states the agent; the model and
          cost are in its ⋮. The subline still serves 600–640px. */}
      {compact ? null : <TabSubline
        agent={currentAgentName}
        // A model is named only once one is actually in force: an explicit
        // per-exchange pick, or a stored provider. `config.model` alone is the
        // DEFAULT of a provider the user has not chosen yet — the composer chip
        // says "not chosen" in that state, and the subline must not contradict it.
        model={selectedModel?.model ?? (byokStored ? config.model : undefined)}
        costUsd={sessionCostUsd(session)}
      />}
      <div className="u-flex u-flex-1 u-minh-0">
      <div className="u-flex-1 u-minw-0 u-flex u-flex-col">
      {draftRecovery ? <StateCard announce={isActive}
        title={t(draftRecovery.kind === 'failed' ? 'draftAgentCatalogFailedTitle' : 'draftAgentUnavailableTitle')}
        body={t(draftRecovery.kind === 'failed' ? 'draftAgentCatalogFailedBody' : 'draftAgentUnavailableBody')}
        action={<Button variant="secondary" size="sm" onClick={recoverDraft}>
          {t(draftRecovery.kind === 'failed' ? 'common:refresh' : 'draftAgentUseAssistant')}
        </Button>}
      /> : null}
      <ConversationView
        messages={session.messages}
        tenantId={tenantId}
        {...(onOpenArtifact ? { onOpenArtifact } : {})}
        draftKey={chatDraftKey(tenantId, sessionId)}
        // Parity with the standalone (ChatSidebar) — an agent-scoped tab voices live
        // replies in THAT agent's per-agent voice (ADR 0138), not the host default.
        voiceConversationId={sessionId}
        // RT-9 — surface a realtime session's spoken turns into THIS tab's feed
        // (ChatSidebar wired this; the deck didn't, so deck transcripts never landed).
        onLiveTranscript={upsertTranscriptTurn}
        // OpenAI realtime: transcripts are server-persisted (no client transcript) — reload
        // this tab from the store on each published frame while a session is live.
        onReloadConversation={refreshNewestMessages}
        {...(draftAgentScope
          ? (activeAgents.currentAgentId !== DEFAULT_ASSISTANT_ID ? { voiceAgentId: activeAgents.currentAgentId } : {})
          : (scopeAgentId ? { voiceAgentId: scopeAgentId } : {}))}
        // ADR 0304 D3 — a boardroom cadence running in THIS tab makes voice
        // sessions speak every advisor turn in its own voice. (The deck has no
        // conversation header, so a quiescent attached board doesn't signal here.)
        voiceBoardActive={cadence.active}
        {...(boardId ? { boardId } : {})}
        onVoiceSpeakingAgent={setVoiceSpeakingAgentId}
        {...(conversationType === 'channel' ? {
          // ADR 0192 D8 — full channel parity with ChatSidebar's surface.
          renderEmptyState: () => (
            <Suspense fallback={null}>
              <ChannelEmptyState
                name={channelRoster.detail?.channel?.name ?? session.title}
                description={channelRoster.detail?.channel?.description}
                viewerCanManage={channelRoster.viewerCanManage}
                hasAgents={channelRoster.mentionEntries.length > 0}
                onOpenDetails={() => setShowChannelDetails(true)}
              />
            </Suspense>
          ),
          composerPlaceholder: t('channelComposerPlaceholder', { name: channelRoster.detail?.channel?.name ?? session.title }),
          ...(channelRoster.readOnlyReason ? { composerReadOnlyReason: t(CHANNEL_READ_ONLY_COPY[channelRoster.readOnlyReason]) } : {}),
          mentionEntries: channelRoster.mentionEntries,
          // Gated on a RESOLVED roster (review finding 3) — see ChatSidebar.
          ...(channelRoster.detail ? {
            authorDirectory: channelRoster.authorDirectory,
            ...(channelRoster.viewerSubjectRef ? { viewerSubjectRef: channelRoster.viewerSubjectRef } : {}),
          } : {}),
        } : {})}
        error={error}
        isSending={isSending}
        isHydrating={isHydrating}
        {...(hasDraftScope ? { canSubmit: isSubmissionAllowed, canStartVoice,
          ...(!submissionReady ? { submitBlockedReason: error ?? t(draftRecovery
            ? draftRecovery.kind === 'failed' ? 'draftAgentCatalogFailedTitle' : 'draftAgentUnavailableTitle'
            : 'multiTabHydrating') } : {}) } : {})}
        onPickSuggestion={(t) => onUserSubmit(t)}
        onSend={onUserSubmit}
        onCancel={cancel}
        supportsAudioInput={supportsAudioInput}
        supportsImageInput={supportsImageInput}
        agentEntries={agentEntries}
        supportsPdfInput={supportsPdfInput}
        composerModifiers={tabComposerModifiers}
        onResolveInterrupt={resolveInterrupt}
        onAnswerClarification={answerClarification}
        heldCallHost={heldCallHost}
        onRegenerate={onRegenerate}
        onBranchFrom={(fromSeq) => { void onBranchFrom(fromSeq); }}
        {...(isMultiParty ? { messageActions: channelMessageActions } : { onFeedback: setFeedback })}
        {...(isMultiParty && recordDecision.onRecord ? { onRecordDecision: recordDecision.onRecord } : {})}
        onReconfigureBYOK={onReconfigureBYOK}
        hasOlderMessages={hasOlderMessages}
        isLoadingEarlier={isLoadingEarlier}
        onLoadEarlier={loadEarlierMessages}
        footerSlot={(
          <>
            {/* ADR 0311 P2 (grade-pass parity fix) — same strip as ChatSidebar:
                approvals tracing to THIS conversation render in the deck too. */}
            <Suspense fallback={null}>
              <ConversationReviewsStrip conversationId={sessionId} isSending={isSending} />
            </Suspense>
            {client ? <Suspense fallback={null}><ClientMemoryChip client={client} /></Suspense> : null}
            {conveneProjectId && conveneAgentCount > 0 ? (
          <div className="u-flex u-items-center u-wrap u-gap-2 u-pad-2-4 u-fs-12 muted">
            <Button variant="secondary" size="sm" disabled={isSending} onClick={() => void conveneProject('')}>
              <SparklesIcon size={13} /> {t('conveneTheTeam')}
            </Button>
            <span>{t('conveneHelpPrefix')}<code>@@</code>{t('conveneHelpSuffix')}</span>
          </div>
            ) : null}
          </>
        )}
      />
      </div>
      {recordDecision.dialog}
      {membersOpen && showRoster && (
        <Suspense fallback={null}>
          <MembersPane
            isChannel={isChannel}
            channelId={sessionId}
            lineup={activeAgents.lineup}
            currentAgentId={activeAgents.currentAgentId ?? DEFAULT_ASSISTANT_ID}
            thinkingAgentId={thinkingAgentId}
            speakingAgentId={voiceSpeakingAgentId}
            onSwitchAgent={switchAgent}
            onRemoveAgent={removeAgent}
            {...(isChannel ? { channelRoster: {
              roster: channelRoster.roster,
              viewerCanManage: channelRoster.viewerCanManage,
              viewerSubjectRef: channelRoster.viewerSubjectRef,
              onManage: () => setShowChannelDetails(true),
              onLeave: () => setShowChannelDetails(true),
            } } : {})}
            onClose={() => setMembersOpen(false)}
          />
        </Suspense>
      )}
      </div>
    </div>
  );
}

/** Memoized so a deck re-render (tab list / streaming-set change) doesn't re-render
 *  every keep-alive sibling — only the tab whose props actually changed. */
export const TabSession = memo(TabSessionImpl);

/** The phone subline (ADR 0768 follow-up C6). States only what is known: a
 *  segment with nothing to say is left out, never rendered as a placeholder. */
export function TabSubline({ agent, model, costUsd }: { agent?: string | undefined; model?: string | undefined; costUsd: number }): JSX.Element | null {
  const parts = [agent, model, costUsd > 0 ? formatUsd(costUsd) : undefined].filter((p): p is string => Boolean(p));
  if (parts.length === 0) return null;
  return <div className="tabsession-subline u-truncate">{parts.join(' · ')}</div>;
}
