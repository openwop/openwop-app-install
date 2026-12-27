/**
 * The guardrails, voice and compaction panels each edit part of ONE agent profile,
 * and every save moves its version (`etag`, ADR 0775 P4). A panel therefore tells
 * the others about its save, or their next save is refused as someone else's edit.
 *
 * A panel takes the saved profile only when it held the version that save was built
 * on: a panel that had loaded something else keeps its own, so an edit it never saw
 * is still refused. What the person has typed is each panel's own state, untouched.
 */
import { useEffect, type Dispatch, type SetStateAction } from 'react';
import type { AgentProfile } from './rosterClient.js';

type Listener = (rosterId: string, base: AgentProfile | null, saved: AgentProfile) => void;
const listeners = new Set<Listener>();

/** Announce a save of `rosterId`'s profile that was built on `base` (null = a first save). */
export function announceProfileSaved(rosterId: string, base: AgentProfile | null, saved: AgentProfile): void {
  for (const listener of [...listeners]) listener(rosterId, base, saved);
}

/** Keep a panel's loaded profile current with saves made by the other panels. */
export function useProfileSaves(rosterId: string, setProfile: Dispatch<SetStateAction<AgentProfile | null>>): void {
  useEffect(() => {
    const listener: Listener = (id, base, saved) => {
      if (id === rosterId) setProfile((mine) => (mine?.etag === base?.etag ? saved : mine));
    };
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, [rosterId, setProfile]);
}
