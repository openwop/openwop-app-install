/**
 * Campaign Studio ANL-13 — how many visitors are on the site right now.
 *
 * A count of distinct visitors with a stored page view or event in the last few
 * minutes. It reads only what the beacon already stored, so it inherits the
 * beacon's rules: a visitor who declined consent was never stored and is never
 * counted. Nothing is persisted here.
 *
 * - A visitor is the cookieless daily visitor hash (ADR 0569) when the event has
 *   one, else the page session key, else the event is not attributable and is
 *   reported apart, never guessed into the count.
 * - `basis` says which identity the count rests on, so the page can say "visitors"
 *   only when that is what was counted.
 * - Server-recorded conversions (a stored form submission, a paid order) and
 *   web-vital telemetry are not presence and are left out.
 */
import { isServerRecordedEvent, listEvents, type AnalyticsEvent } from './analyticsService.js';

export const LIVE_WINDOW_MINUTES = 5;
/** The most recent events one read considers; past this the count says it is capped. */
export const LIVE_EVENT_CAP = 5000;

export interface LiveVisitors {
  visitors: number;
  windowMinutes: number;
  /** `visitor` — every counted event had a visitor hash; `session` — none had one, so
   *  page sessions were counted; `mixed` — both; `none` — nothing to count. */
  basis: 'visitor' | 'session' | 'mixed' | 'none';
  /** Events in the window with neither identity: seen, not counted. */
  unattributed: number;
  /** The read hit its event cap, so the true count may be higher. */
  capped: boolean;
  asOf: string;
}

export function countLiveVisitors(rows: readonly Pick<AnalyticsEvent, 'ts' | 'type' | 'name' | 'visitorHash' | 'sessionKey'>[], now: number, capped = false): LiveVisitors {
  const since = new Date(now - LIVE_WINDOW_MINUTES * 60_000).toISOString();
  const until = new Date(now).toISOString();
  const byHash = new Set<string>();
  const bySession = new Set<string>();
  /** Sessions already seen under a hash: one person, not two. */
  const hashedSessions = new Set<string>();
  let unattributed = 0;
  const live = rows.filter((e) => e.ts >= since && e.ts <= until && !(e.type === 'conversion' && isServerRecordedEvent(e.name)));
  for (const e of live) if (e.visitorHash && e.sessionKey) hashedSessions.add(e.sessionKey);
  for (const e of live) {
    if (e.visitorHash) byHash.add(e.visitorHash);
    else if (e.sessionKey) { if (!hashedSessions.has(e.sessionKey)) bySession.add(e.sessionKey); }
    else unattributed += 1;
  }
  const basis = byHash.size > 0 && bySession.size > 0 ? 'mixed' : byHash.size > 0 ? 'visitor' : bySession.size > 0 ? 'session' : 'none';
  return { visitors: byHash.size + bySession.size, windowMinutes: LIVE_WINDOW_MINUTES, basis, unattributed, capped, asOf: until };
}

export async function liveVisitors(tenantId: string, orgId: string, now = Date.now()): Promise<LiveVisitors> {
  const since = new Date(now - LIVE_WINDOW_MINUTES * 60_000).toISOString();
  const rows = await listEvents(tenantId, orgId, LIVE_EVENT_CAP, since);
  return countLiveVisitors(rows, now, rows.length >= LIVE_EVENT_CAP);
}
