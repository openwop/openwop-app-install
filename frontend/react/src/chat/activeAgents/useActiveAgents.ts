/**
 * Active-agents state hook (phase D1 + D3).
 *
 * Owns the lineup + currently-routing agent state for a chat session.
 * Backed by `ChatSession.activeAgents` so it survives a reload + the
 * BE persistence cycle in `useChatSession`.
 *
 * Surface:
 *   - `lineup` — readonly array always starting with the default
 *     OpenWOP Assistant row, then any user-activated agents in
 *     activation order.
 *   - `currentAgentId` — the agentId the chat is currently routing
 *     through. `DEFAULT_ASSISTANT_ID` when no agent is active.
 *   - `activateAgent(entry)` — D3 wires this to the `@`-mention
 *     submit path. If the agent is already in the lineup it just
 *     switches; otherwise it's added + switched-to in one step.
 *   - `switchTo(agentId)` — D1's panel uses this when the user
 *     clicks a row in the panel.
 *   - `remove(agentId)` — D1's `×` button. Pack-installed agents +
 *     user-authored agents are both removable; only the default
 *     assistant resists removal (the hook silently no-ops on it).
 *
 * The hook reaches *into* `setSession` from `useChatSession` rather
 * than holding its own state — the lineup is part of the session and
 * has to ride along through persistence, reload, and the chat
 * session-switcher. A standalone `useState` here would double-source
 * the truth and drift.
 */

import { canonicalAgentId } from '../agentIdAliases.js';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ChatSession } from '../types.js';
import type { AgentMentionEntry } from '../lib/agentMentions.js';
import {
  DEFAULT_ASSISTANT_ID,
  DEFAULT_ASSISTANT_ROW,
} from './constants.js';
import type { ActiveAgentRow } from './types.js';

/** Commit-owned local selection metadata, never a dispatch or membership grant. */
export interface DraftAgentCommit {
  readonly headerIds: readonly string[];
  readonly selectedAgent: string | null;
  readonly admitted: boolean;
}
export interface DraftAgentContext {
  readonly owner: object;
  readonly sessionId: string;
  /** A successful raw header/history read; object identity retires old callbacks. */
  readonly admissionKey: object | null;
  readonly admitted: boolean;
  /** Actual saved history ends the local-only contract, unlike temporary loading. */
  readonly retired: boolean;
  isCurrent(): boolean;
  onCommittedSelection?(selection: DraftAgentCommit): void;
}
type AgentState = NonNullable<ChatSession['activeAgents']>;
interface DraftCommand {
  readonly owner: object;
  readonly sessionId: string;
  readonly serial: number;
  readonly admissionKey: object | null;
  readonly admissionToken: object;
  readonly isCurrent: () => boolean;
  readonly kind: 'manual' | 'restore';
  readonly expected: ChatSession['activeAgents'];
  readonly previous: ChatSession['activeAgents'];
  readonly target: AgentState;
  committed: boolean;
  notified: boolean;
  notifiedKey: object | null;
  notifiedAdmitted: boolean;
}

export interface UseActiveAgentsResult {
  /** Default-assistant row first, then user-activated agents in
   *  activation order. */
  lineup: readonly ActiveAgentRow[];
  /** `DEFAULT_ASSISTANT_ID` when no agent is active; otherwise the
   *  agentId of the routing agent. Guaranteed to reference an entry
   *  in `lineup`. */
  currentAgentId: string;
  /** Used by phase D3's `@`-mention submit path. Returns the agentId
   *  that's now current — caller can include it on the dispatch. */
  activateAgent: (entry: AgentMentionEntry) => string;
  /** Replace the lineup wholesale from a conversation's stored participants
   *  (ADR 0043 — derive on open so the lineup survives a cross-device reload).
   *  Resets the routing voice to the default assistant, unless
   *  `continueLastAgent` (CC-CHAT-4) selects the member that answered last. */
  setLineup: (rows: readonly ActiveAgentRow[], opts?: { continueLastAgent?: boolean }) => void;
  /** Initial participant hydration for THIS session only. Merges membership without
   *  stealing the current voice/local additions or resurrecting a local removal.
   *  Unlike setLineup, this is not a wholesale conversation selection.
   *  `preferredCurrent` (CC-CHAT-4) fills an EMPTY voice only, never a made choice. */
  restoreLineup: (sessionId: string, rows: readonly ActiveAgentRow[], preferredCurrent?: string) => void;
  /** Used by the panel's row-click. */
  switchTo: (agentId: string) => void;
  /** Used by the panel's `×` button. */
  remove: (agentId: string) => void;
  /** Pending explicit intent, not a committed selection receipt. */
  readonly hasDraftChoice?: boolean;
  /** Queue a local draft restore. Only onCommittedSelection is commit evidence. */
  restoreDraftLineup?: (rows: readonly ActiveAgentRow[], selectedAgent: string | null) => void;
}

/** ADR 0763 — rows in canonical agent-id form (legacy saved sessions). */
function canonicalRows(rows: readonly ActiveAgentRow[]): ActiveAgentRow[] {
  return rows.map((r) => ({ ...r, agentId: canonicalAgentId(r.agentId) }));
}

export function useActiveAgents(
  session: ChatSession,
  setSession: Dispatch<SetStateAction<ChatSession>>,
  draft?: DraftAgentContext,
): UseActiveAgentsResult {
  // Allocation alone grants nothing: only the committed lease publishes this
  // token. Revocation/readmission (even identical header key) and A-B-A create
  // new tokens, so an old queued restore cannot rejoin the later lifetime.
  const admissionToken = useMemo(() => ({ owner: draft?.owner, sessionId: draft?.sessionId,
    key: draft?.admissionKey, admitted: draft?.admitted, retired: draft?.retired }),
    [draft?.owner, draft?.sessionId, draft?.admissionKey, draft?.admitted, draft?.retired]);
  // Render never publishes ownership. A suspended B render cannot poison committed A.
  const committedSession = useRef(session);
  const [, publishOwnershipCommit] = useState(0);
  const leaseRef = useRef<{ context: DraftAgentContext; admissionToken: object; live: boolean } | null>(null);
  const choiceRef = useRef<{ owner: object | null; sessionId: string; serial: number; explicit: boolean }>({ owner: null, sessionId: session.id, serial: 0, explicit: false });
  const commands = useRef(new WeakMap<AgentState, DraftCommand>());
  const pendingManual = useRef<DraftCommand | null>(null);
  useLayoutEffect(() => { committedSession.current = session; }, [session]);
  useLayoutEffect(() => {
    if (!draft) { leaseRef.current = null; return; }
    const ownerChanged = leaseRef.current?.context.owner !== draft.owner || leaseRef.current.context.sessionId !== draft.sessionId;
    if (choiceRef.current.owner !== draft.owner || choiceRef.current.sessionId !== draft.sessionId) {
      choiceRef.current = { owner: draft.owner, sessionId: draft.sessionId, serial: 0, explicit: false };
      pendingManual.current = null;
    }
    if (draft.retired) choiceRef.current.explicit = false;
    const lease = { context: draft, admissionToken, live: true };
    leaseRef.current = lease;
    if (ownerChanged) publishOwnershipCommit((value) => value + 1);
    return () => { lease.live = false; };
  }, [draft, admissionToken]);

  const sameOwner = useCallback((context: DraftAgentContext | undefined): boolean => {
    const lease = leaseRef.current;
    return !!context && !!lease?.live && lease.context.owner === context.owner
      && lease.context.sessionId === context.sessionId && committedSession.current.id === context.sessionId
      && context.isCurrent() && lease.context.isCurrent();
  }, []);
  const capturedCurrent = useCallback((): boolean => {
    if (!draft) return leaseRef.current === null;
    const current = leaseRef.current?.context;
    return sameOwner(draft) && leaseRef.current?.admissionToken === admissionToken && current?.admissionKey === draft.admissionKey && current.retired === draft.retired;
  }, [draft, admissionToken, sameOwner]);
  const requestCurrent = useCallback((command: DraftCommand): boolean => {
    const lease = leaseRef.current, choice = choiceRef.current;
    return !!lease?.live && lease.context.owner === command.owner && lease.context.sessionId === command.sessionId
      && committedSession.current.id === command.sessionId && !lease.context.retired
      && command.isCurrent() && lease.context.isCurrent() && choice.owner === command.owner && choice.serial === command.serial
      && (command.kind === 'manual' || (lease.context.admitted && lease.context.admissionKey === command.admissionKey && lease.admissionToken === command.admissionToken));
  }, []);
  const viewCurrent = useCallback((command: DraftCommand, context: DraftAgentContext): boolean => {
    if (!sameOwner(context) || command.owner !== context.owner || command.sessionId !== context.sessionId || !command.isCurrent()) return false;
    // A newer queued manual attempt does not erase the actually committed old choice.
    if (command.committed) return true;
    return !context.retired && requestCurrent(command)
      && (command.kind !== 'restore' || (context.admitted && context.admissionKey === command.admissionKey));
  }, [sameOwner, requestCurrent]);
  const visibleState = useCallback((raw: ChatSession['activeAgents'], context = draft): ChatSession['activeAgents'] => {
    if (!context) return raw;
    if (!sameOwner(context) || session.id !== context.sessionId) return undefined;
    let current = raw;
    for (let depth = 0; current && depth < 64; depth += 1) {
      const command = commands.current.get(current);
      if (!command || viewCurrent(command, context)) return current;
      // R2: never copy A's previous selection into a different committed owner B.
      if (command.owner !== context.owner || command.sessionId !== context.sessionId) return undefined;
      current = command.previous;
    }
    return current;
  }, [draft, session.id, sameOwner, viewCurrent]);
  const queueSelection = useCallback((kind: DraftCommand['kind'], target: AgentState): void => {
    if (!draft || !capturedCurrent() || draft.retired) return;
    if (kind === 'restore' && (!draft.admitted || !draft.admissionKey || choiceRef.current.explicit)) return;
    const current = committedSession.current;
    const previous = visibleState(current.activeAgents);
    if (kind === 'restore' && previous && previous.currentAgentId === target.currentAgentId
      && previous.lineup.length === target.lineup.length && previous.lineup.every((row, i) => row.agentId === target.lineup[i]?.agentId)) return;
    const choice = choiceRef.current;
    if (kind === 'manual') { choice.serial += 1; choice.explicit = true; }
    const command: DraftCommand = {
      owner: draft.owner, sessionId: draft.sessionId, serial: choice.serial, admissionKey: draft.admissionKey, admissionToken,
      isCurrent: draft.isCurrent, kind, expected: current.activeAgents, previous, target,
      committed: false, notified: false, notifiedKey: null, notifiedAdmitted: false,
    };
    commands.current.set(target, command);
    if (kind === 'manual') pendingManual.current = command;
    setSession((state) => {
      if (!requestCurrent(command) || state.id !== command.sessionId
        || (command.kind === 'restore' && (state.messages.length > 0 || state.conversationRunId))) return state;
      const prior = state.activeAgents ? commands.current.get(state.activeAgents) : undefined;
      const composedManual = command.kind === 'manual' && prior?.owner === command.owner
        && prior.sessionId === command.sessionId && prior.serial < command.serial
        && (prior.expected === command.expected || prior.target === command.expected);
      if (state.activeAgents !== command.expected && !composedManual) return state;
      return { ...state, activeAgents: target };
    });
  }, [draft, admissionToken, capturedCurrent, visibleState, requestCurrent, setSession]);
  const manualBase = useCallback((): ChatSession['activeAgents'] => {
    const pending = pendingManual.current;
    return pending && !pending.committed && requestCurrent(pending) ? pending.target : visibleState(committedSession.current.activeAgents);
  }, [requestCurrent, visibleState]);
  useLayoutEffect(() => {
    if (!draft || !sameOwner(draft)) return;
    const raw = session.activeAgents;
    const command = raw ? commands.current.get(raw) : undefined;
    if (!raw || !command) return; // In particular, placeholder Assistant is never a choice.
    if (!viewCurrent(command, draft)) {
      if (command.owner !== draft.owner || command.sessionId !== draft.sessionId) return;
      setSession((state) => {
        const lease = leaseRef.current;
        if (!lease?.live || lease.context.owner !== command.owner || state.id !== command.sessionId
          || state.activeAgents !== command.target || viewCurrent(command, lease.context)) return state;
        const { activeAgents: discarded, ...rest } = state;
        void discarded;
        return command.previous ? { ...rest, activeAgents: command.previous } : rest;
      });
      return;
    }
    command.committed = true; // Identity readback in a committed layout effect, never updater evaluation.
    if (draft.retired || (command.kind === 'restore' && (!draft.admitted || command.admissionKey !== draft.admissionKey))) return;
    if (command.notified && command.notifiedKey === draft.admissionKey && command.notifiedAdmitted === draft.admitted) return;
    command.notified = true; command.notifiedKey = draft.admissionKey; command.notifiedAdmitted = draft.admitted;
    const headerIds = raw.lineup.map((row) => canonicalAgentId(row.agentId)).filter((id) => id !== DEFAULT_ASSISTANT_ID);
    const selected = canonicalAgentId(raw.currentAgentId ?? DEFAULT_ASSISTANT_ID);
    try {
      draft.onCommittedSelection?.({ headerIds, selectedAgent: selected === DEFAULT_ASSISTANT_ID ? null : selected, admitted: draft.admitted });
    } catch { /* Local cache feedback is best effort; it never changes selection. */ }
  }, [draft, session, setSession, sameOwner, viewCurrent]);

  const projectedActiveAgents = visibleState(session.activeAgents);

  // Local intent while the initial participants/catalog read is outstanding.
  // Not persisted membership and never a second catalog; reset on session change.
  const removedBeforeRestore = useRef({ sessionId: session.id, ids: new Set<string>() });
  useEffect(() => {
    if (removedBeforeRestore.current.sessionId !== session.id) {
      removedBeforeRestore.current = { sessionId: session.id, ids: new Set<string>() };
    }
  }, [session.id]);
  const lineup = useMemo<readonly ActiveAgentRow[]>(() => {
    // ADR 0763 — a lineup saved (or derived) before the agent-id rename carries
    // legacy ids; read it in canonical form so every comparison below agrees.
    const persisted = (projectedActiveAgents?.lineup ?? []).map((r) => ({ ...r, agentId: canonicalAgentId(r.agentId) }));
    // Spread so the row's persona is read now (brand/locale), not cached in the getter's object.
    return [{ ...DEFAULT_ASSISTANT_ROW }, ...persisted];
  }, [projectedActiveAgents?.lineup]);

  const currentAgentId = canonicalAgentId(projectedActiveAgents?.currentAgentId ?? DEFAULT_ASSISTANT_ID);

  const activateAgent = useCallback((rawEntry: AgentMentionEntry): string => {
    const entry = { ...rawEntry, agentId: canonicalAgentId(rawEntry.agentId) };
    if (!capturedCurrent()) return entry.agentId;
    if (draft && !draft.retired) {
      if (removedBeforeRestore.current.sessionId === session.id) removedBeforeRestore.current.ids.delete(entry.agentId);
      const base = manualBase(), rows = canonicalRows(base?.lineup ?? []);
      const addedAt = new Date().toISOString();
      queueSelection('manual', { lineup: rows.some((row) => row.agentId === entry.agentId) ? rows : [...rows, {
        agentId: entry.agentId, persona: entry.displayName, slug: entry.slug, modelClass: entry.modelClass, addedAt,
      }], currentAgentId: entry.agentId });
      return entry.agentId;
    }
    // A deliberate re-add supersedes an earlier local removal.
    if (removedBeforeRestore.current.sessionId === session.id) removedBeforeRestore.current.ids.delete(entry.agentId);
    let resolvedAgentId = entry.agentId;
    setSession((s) => {
      const existing = canonicalRows(s.activeAgents?.lineup ?? []);
      const already = existing.find((it) => it.agentId === entry.agentId);
      const nextLineup = already
        ? existing
        : [
            ...existing,
            {
              agentId: entry.agentId,
              persona: entry.displayName,
              slug: entry.slug,
              modelClass: entry.modelClass,
              addedAt: new Date().toISOString(),
            },
          ];
      resolvedAgentId = entry.agentId;
      return {
        ...s,
        activeAgents: {
          lineup: nextLineup,
          currentAgentId: entry.agentId,
        },
      };
    });
    return resolvedAgentId;
  }, [setSession, session.id, capturedCurrent, draft, manualBase, queueSelection]);

  /** `opts.continueLastAgent` (CC-CHAT-4, ADR 0140 correction 2026-11-14) selects the
   *  member that answered the loaded conversation's latest assistant turn, instead of
   *  starting on the default Assistant. A 1:1 reopen only; the caller decides. */
  const setLineup = useCallback((rows: readonly ActiveAgentRow[], opts?: { continueLastAgent?: boolean }): void => {
    if (!capturedCurrent()) return;
    if (draft) { choiceRef.current.serial += 1; choiceRef.current.explicit = false; }
    setSession((s) => {
      if (!capturedCurrent()) return s;
      const lineup = canonicalRows(rows);
      let currentAgentId: string | null = null;
      if (opts?.continueLastAgent) {
        const last = [...s.messages].reverse().find((m) => m.role === 'assistant' && typeof m.agentId === 'string' && m.agentId)?.agentId;
        const id = last ? canonicalAgentId(last) : null;
        if (id && id !== DEFAULT_ASSISTANT_ID && lineup.some((r) => r.agentId === id)) currentAgentId = id;
      }
      return { ...s, activeAgents: { lineup, currentAgentId } };
    });
  }, [setSession, capturedCurrent, draft]);

  /**
   * CC-CHAT-4 (ADR 0140 correction 2026-11-14) — `preferredCurrent` fills an EMPTY
   * routing choice on reopen with the agent that last answered, when it is a restored
   * member. It never replaces a choice already made (the late-restore guarantee).
   */
  const restoreLineup = useCallback((expectedSessionId: string, rows: readonly ActiveAgentRow[], preferredCurrent?: string): void => {
    if (!capturedCurrent()) return;
    // Snapshot event-owned intent before the pure updater; no ref/storage writes
    // inside an updater React may replay. Late work cannot hydrate another tab.
    const removed = removedBeforeRestore.current.sessionId === expectedSessionId
      ? new Set(removedBeforeRestore.current.ids) : new Set<string>();
    const restored = canonicalRows(rows);
    setSession((s) => {
      if (s.id !== expectedSessionId || !capturedCurrent()) return s;
      const existing = canonicalRows(s.activeAgents?.lineup ?? []);
      const seen = new Set(existing.map((r) => r.agentId));
      const additions = restored.filter((r) => {
        if (seen.has(r.agentId) || removed.has(r.agentId) || r.agentId === DEFAULT_ASSISTANT_ID) return false;
        seen.add(r.agentId);
        return true;
      });
      const lineup = additions.length > 0 ? [...existing, ...additions] : existing;
      const current = s.activeAgents?.currentAgentId ?? null;
      const preferred = preferredCurrent ? canonicalAgentId(preferredCurrent) : null;
      const nextCurrent = current ?? (!(draft && !draft.retired && choiceRef.current.explicit) && preferred && preferred !== DEFAULT_ASSISTANT_ID && lineup.some((r) => r.agentId === preferred) ? preferred : null);
      if (additions.length === 0 && nextCurrent === current) return s;
      return { ...s, activeAgents: { lineup, currentAgentId: nextCurrent } };
    });
  }, [setSession, capturedCurrent, draft]);

  const switchTo = useCallback((rawAgentId: string): void => {
    const agentId = canonicalAgentId(rawAgentId);
    if (!capturedCurrent()) return;
    if (draft && !draft.retired) {
      const base = manualBase(), rows = canonicalRows(base?.lineup ?? []);
      if (agentId !== DEFAULT_ASSISTANT_ID && !rows.some((row) => row.agentId === agentId)) return;
      queueSelection('manual', { lineup: rows, currentAgentId: agentId === DEFAULT_ASSISTANT_ID ? null : agentId });
      return;
    }
    setSession((s) => {
      if (!capturedCurrent()) return s;
      const existing = canonicalRows(s.activeAgents?.lineup ?? []);
      const isDefault = agentId === DEFAULT_ASSISTANT_ID;
      const isInLineup = existing.some((it) => it.agentId === agentId);
      // Refuse to switch to an id that isn't in the lineup AND isn't
      // the default assistant — that would be a UX bug (panel can't
      // show a row that isn't backed). Silently no-op rather than
      // throw so a stale BroadcastChannel message can't break the
      // session.
      if (!isDefault && !isInLineup) return s;
      return {
        ...s,
        activeAgents: {
          lineup: existing,
          currentAgentId: isDefault ? null : agentId,
        },
      };
    });
  }, [setSession, capturedCurrent, draft, manualBase, queueSelection]);

  const remove = useCallback((rawAgentId: string): void => {
    const agentId = canonicalAgentId(rawAgentId);
    if (agentId === DEFAULT_ASSISTANT_ID || !capturedCurrent()) return; // default is sticky
    if (removedBeforeRestore.current.sessionId !== session.id) {
      removedBeforeRestore.current = { sessionId: session.id, ids: new Set<string>() };
    }
    removedBeforeRestore.current.ids.add(agentId);
    if (draft && !draft.retired) {
      const base = manualBase(), rows = canonicalRows(base?.lineup ?? []).filter((row) => row.agentId !== agentId);
      queueSelection('manual', { lineup: rows, currentAgentId: canonicalAgentId(base?.currentAgentId ?? '') === agentId ? null : (base?.currentAgentId ?? null) });
      return;
    }
    setSession((s) => {
      if (!capturedCurrent()) return s;
      const existing = canonicalRows(s.activeAgents?.lineup ?? []);
      const filtered = existing.filter((it) => it.agentId !== agentId);
      if (filtered.length === existing.length) return s; // wasn't there
      const wasCurrent = canonicalAgentId(s.activeAgents?.currentAgentId ?? '') === agentId;
      return {
        ...s,
        activeAgents: {
          lineup: filtered,
          currentAgentId: wasCurrent ? null : (s.activeAgents?.currentAgentId ?? null),
        },
      };
    });
  }, [setSession, session.id, capturedCurrent, draft, manualBase, queueSelection]);

  const restoreDraftLineup = useCallback((rows: readonly ActiveAgentRow[], selectedAgent: string | null): void => {
    if (!draft || !capturedCurrent() || draft.retired || !draft.admitted || !draft.admissionKey || choiceRef.current.explicit) return;
    const lineup = canonicalRows(rows).filter((row, i, all) => row.agentId !== DEFAULT_ASSISTANT_ID && all.findIndex((item) => item.agentId === row.agentId) === i);
    const selected = selectedAgent === null ? null : canonicalAgentId(selectedAgent);
    if (selected !== null && !lineup.some((row) => row.agentId === selected)) return;
    queueSelection('restore', { lineup, currentAgentId: selected });
  }, [capturedCurrent, draft, queueSelection]);
  const hasDraftChoice = !!draft && !draft.retired && choiceRef.current.owner === draft.owner && choiceRef.current.explicit;
  return { lineup, currentAgentId, activateAgent, setLineup, restoreLineup, switchTo, remove, hasDraftChoice, restoreDraftLineup };
}
