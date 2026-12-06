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
import { useCallback, useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from 'react';
import type { ChatSession } from '../types.js';
import type { AgentMentionEntry } from '../lib/agentMentions.js';
import {
  DEFAULT_ASSISTANT_ID,
  DEFAULT_ASSISTANT_ROW,
} from './constants.js';
import type { ActiveAgentRow } from './types.js';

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
}

/** ADR 0763 — rows in canonical agent-id form (legacy saved sessions). */
function canonicalRows(rows: readonly ActiveAgentRow[]): ActiveAgentRow[] {
  return rows.map((r) => ({ ...r, agentId: canonicalAgentId(r.agentId) }));
}

export function useActiveAgents(
  session: ChatSession,
  setSession: Dispatch<SetStateAction<ChatSession>>,
): UseActiveAgentsResult {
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
    const persisted = (session.activeAgents?.lineup ?? []).map((r) => ({ ...r, agentId: canonicalAgentId(r.agentId) }));
    // Spread so the row's persona is read now (brand/locale), not cached in the getter's object.
    return [{ ...DEFAULT_ASSISTANT_ROW }, ...persisted];
  }, [session.activeAgents?.lineup]);

  const currentAgentId = canonicalAgentId(session.activeAgents?.currentAgentId ?? DEFAULT_ASSISTANT_ID);

  const activateAgent = useCallback((rawEntry: AgentMentionEntry): string => {
    const entry = { ...rawEntry, agentId: canonicalAgentId(rawEntry.agentId) };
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
  }, [setSession, session.id]);

  /** `opts.continueLastAgent` (CC-CHAT-4, ADR 0140 correction 2026-11-14) selects the
   *  member that answered the loaded conversation's latest assistant turn, instead of
   *  starting on the default Assistant. A 1:1 reopen only; the caller decides. */
  const setLineup = useCallback((rows: readonly ActiveAgentRow[], opts?: { continueLastAgent?: boolean }): void => {
    setSession((s) => {
      const lineup = canonicalRows(rows);
      let currentAgentId: string | null = null;
      if (opts?.continueLastAgent) {
        const last = [...s.messages].reverse().find((m) => m.role === 'assistant' && typeof m.agentId === 'string' && m.agentId)?.agentId;
        const id = last ? canonicalAgentId(last) : null;
        if (id && id !== DEFAULT_ASSISTANT_ID && lineup.some((r) => r.agentId === id)) currentAgentId = id;
      }
      return { ...s, activeAgents: { lineup, currentAgentId } };
    });
  }, [setSession]);

  /**
   * CC-CHAT-4 (ADR 0140 correction 2026-11-14) — `preferredCurrent` fills an EMPTY
   * routing choice on reopen with the agent that last answered, when it is a restored
   * member. It never replaces a choice already made (the late-restore guarantee).
   */
  const restoreLineup = useCallback((expectedSessionId: string, rows: readonly ActiveAgentRow[], preferredCurrent?: string): void => {
    // Snapshot event-owned intent before the pure updater; no ref/storage writes
    // inside an updater React may replay. Late work cannot hydrate another tab.
    const removed = removedBeforeRestore.current.sessionId === expectedSessionId
      ? new Set(removedBeforeRestore.current.ids) : new Set<string>();
    const restored = canonicalRows(rows);
    setSession((s) => {
      if (s.id !== expectedSessionId) return s;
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
      const nextCurrent = current ?? (preferred && preferred !== DEFAULT_ASSISTANT_ID && lineup.some((r) => r.agentId === preferred) ? preferred : null);
      if (additions.length === 0 && nextCurrent === current) return s;
      return { ...s, activeAgents: { lineup, currentAgentId: nextCurrent } };
    });
  }, [setSession]);

  const switchTo = useCallback((rawAgentId: string): void => {
    const agentId = canonicalAgentId(rawAgentId);
    setSession((s) => {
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
  }, [setSession]);

  const remove = useCallback((rawAgentId: string): void => {
    const agentId = canonicalAgentId(rawAgentId);
    if (agentId === DEFAULT_ASSISTANT_ID) return; // default is sticky
    if (removedBeforeRestore.current.sessionId !== session.id) {
      removedBeforeRestore.current = { sessionId: session.id, ids: new Set<string>() };
    }
    removedBeforeRestore.current.ids.add(agentId);
    setSession((s) => {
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
  }, [setSession, session.id]);

  return { lineup, currentAgentId, activateAgent, setLineup, restoreLineup, switchTo, remove };
}
