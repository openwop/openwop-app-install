/**
 * What this browser remembers about displays, per site (ADR-1324 D3).
 *
 * With analytics consent it is kept in `localStorage`, with the first day the visitor
 * was here, which is what makes them "returning" on a later day. Without consent it is
 * kept in `sessionStorage` and holds no day, so it ends with the tab. A withdrawal
 * moves it there and removes the kept copy. The server is told nothing.
 *
 * React-free, so the custom-domain site runtime can use it.
 */
import { readJson, removeRaw, writeJson, type StorageKeySpec } from '../../platform/storage.js';
import { decisionFor } from './visitorConsent.js';
import type { DisplaySeen } from './displayRules.js';

interface Memory { firstDay?: string; seen: Record<string, DisplaySeen> }

const spec = (orgId: string, area: 'local' | 'session'): StorageKeySpec =>
  ({ key: `owp:displays:${orgId}`, area, cls: 'pref', note: 'which overlays this visitor has already seen on a public site' });
const isMemory = (v: unknown): v is Memory => {
  if (!v || typeof v !== 'object') return false;
  const { seen, firstDay } = v as { seen?: unknown; firstDay?: unknown };
  return Boolean(seen) && typeof seen === 'object' && (firstDay === undefined || typeof firstDay === 'string');
};
const NONE: Memory = { seen: {} };
const dayOf = (now: number): string => new Date(now).toISOString().slice(0, 10);

/** What was last written, per site. Storage can be blocked: then this is the memory,
 *  so nothing opens twice in one tab. */
const inTab = new Map<string, { memory: Memory; written: string }>();

/** Read what is known, first moving it to where the decision says it belongs. */
export function readDisplayMemory(orgId: string, now: number): { seen: Record<string, DisplaySeen>; returning: boolean } {
  return settle(orgId, now, {});
}

export function rememberDisplay(orgId: string, displayId: string, what: DisplaySeen, now: number): void {
  settle(orgId, now, { [displayId]: what });
}

function settle(orgId: string, now: number, add: Record<string, DisplaySeen>): { seen: Record<string, DisplaySeen>; returning: boolean } {
  const decision = decisionFor(orgId);
  const allowed = decision === 'allowed';
  const kept = readJson(spec(orgId, 'local'), isMemory, NONE);
  const seen: Record<string, DisplaySeen> = {
    ...kept.seen, ...readJson(spec(orgId, 'session'), isMemory, NONE).seen, ...inTab.get(orgId)?.memory.seen,
  };
  for (const [id, what] of Object.entries(add)) seen[id] = { ...seen[id], ...what };
  const today = dayOf(now);
  const firstDay = allowed ? kept.firstDay ?? today : undefined;
  const memory: Memory = { ...(firstDay ? { firstDay } : {}), seen };
  const written = `${decision}:${JSON.stringify(memory)}`;
  if (inTab.get(orgId)?.written !== written) {
    inTab.set(orgId, { memory, written });
    // `unknown` (the consent read failed) removes nothing, as for the visitor key.
    if (decision === 'denied') removeRaw(spec(orgId, 'local'));
    if (allowed) removeRaw(spec(orgId, 'session'));
    // Nothing seen and no day to keep: leave the device untouched.
    if (firstDay !== undefined || Object.keys(seen).length > 0) writeJson(spec(orgId, allowed ? 'local' : 'session'), memory);
  }
  return { seen, returning: firstDay !== undefined && firstDay < today };
}

/** Test seam: module state is per page load. */
export function __resetDisplayMemoryForTests(): void { inTab.clear(); }
