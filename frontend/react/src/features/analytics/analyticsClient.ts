/**
 * Analytics API client (ADR 0018). Authed org-scoped reporting under
 * /host/openwop-app/analytics/orgs/:orgId — read-only summary + recent events.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { noteRequestStatus } from '../../client/entitlementRefresh.js';

export interface Org { orgId: string; name: string }

export interface AnalyticsSummary {
  total: number;
  byType: { pageview: number; event: number; conversion: number };
  /** ANL-UX-15 — OMITTED when no row in the window carried a sessionKey. */
  sessions?: number;
  /** ADR 0569 — daily uniques (cookieless): distinct daily-rotating visitor
   *  hashes per UTC day, summed across the window. Absent ⇒ counts only (the
   *  operator opt-out, or no hashed rows yet). */
  uniqueVisitors?: number;
  /** First hashed event — uniques begin at deployment; the UI names it. */
  uniqueVisitorsSince?: string;
  topPaths: { path: string; count: number }[];
  /** ANL-UX-10 — distinct counts BEFORE the top-10 cut, so the UI can say "top 10 of N". */
  topPathsTotal?: number;
  utmSourcesTotal?: number;
  utmSources: { source: string; count: number }[];
  /** ANL-15 — pageviews that arrived from an AI answer engine, by engine. Absent
   *  from a server that does not report it; empty when there were none. */
  answerEngines?: { engine: string; name: string; count: number }[];
  /** ADR 0018 CWV fold-in — real-user Core Web Vitals p75 per metric. */
  vitals?: { metric: string; p75: number; rating: 'good' | 'needs-improvement' | 'poor'; count: number }[];
}

export interface AnalyticsEvent {
  eventId: string;
  orgId: string;
  type: 'pageview' | 'event' | 'conversion';
  path?: string;
  name?: string;
  ts: string;
  sessionKey?: string;
  referrer?: string;
  utm?: Record<string, string>;
  props?: Record<string, string | number | boolean>;
}

const root = `${config.baseUrl}/host/openwop-app`;

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  // ANL-UX-19 / ADR 0857 — a plan refusal (403) re-resolves entitlements through
  // the shared seam, so the EXISTING route guard renders the locked/upgrade panel
  // instead of an "Analytics didn't load — Retry" card that fails forever. The
  // UI-ENT-1b behaviour `requestJson` already has; this client hand-rolls fetch.
  noteRequestStatus(res.status);
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    throw new Error(detail || `${ctx} returned ${res.status}`);
  }
  return (await res.json()) as T;
}

export async function listOrgs(): Promise<Org[]> {
  const res = await fetch(`${root}/orgs`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ orgs: Org[] }>(res, 'listOrgs')).orgs;
}

const base = (orgId: string): string => `${root}/analytics/orgs/${encodeURIComponent(orgId)}`;

/** The reporting window, in days. `undefined` = all time (the historical
 *  behaviour, and still what the server does when the param is absent). */
export type AnalyticsWindow = 7 | 30 | 90 | undefined;
const windowQuery = (days: AnalyticsWindow): string => (days ? `?days=${days}` : '');

/** AN-G3 — the prior period of equal length; absent on the all-time window
 *  (all-time has no prior period) and from older backends (additive field). */
export interface AnalyticsComparison { days: number; total: number; sessions?: number; pageviews: number; conversions: number; uniqueVisitors?: number }

/** ANL-UX-2 R2 — the org's lifetime facts, ALWAYS sent by a backend that knows
 *  them. Its own absence is what tells this client "unknown" — an omitted
 *  `firstEventAt` alone cannot distinguish "this org never reported" from "the
 *  backend predates the field", and reading the second as the first shows a
 *  "not installed" page to a tenant with real history. */
export interface AnalyticsLifetime { firstEventAt?: string; uniqueVisitorsSince?: string }

export async function getSummary(
  orgId: string,
  days?: AnalyticsWindow,
): Promise<{ summary: AnalyticsSummary; comparison?: AnalyticsComparison; firstEventAt?: string; lifetime?: AnalyticsLifetime; excludedAutomated?: number }> {
  const res = await fetch(`${base(orgId)}/summary${windowQuery(days)}`, fetchOpts({ headers: authedHeaders() }));
  const body = await asJson<{ summary: AnalyticsSummary; comparison?: AnalyticsComparison; firstEventAt?: string; lifetime?: AnalyticsLifetime; excludedAutomated?: number }>(res, 'getSummary');
  return {
    summary: body.summary,
    ...(body.comparison ? { comparison: body.comparison } : {}),
    ...(body.firstEventAt ? { firstEventAt: body.firstEventAt } : {}),
    ...(body.lifetime && typeof body.lifetime === 'object' ? { lifetime: body.lifetime } : {}),
    // ANL-16 — absent from an older backend, which is "unknown", never zero.
    ...(typeof body.excludedAutomated === 'number' ? { excludedAutomated: body.excludedAutomated } : {}),
  };
}

/** ANL-06 — the tracking check: the last arrival of each signal for this org. */
export type TrackingSignal = 'pageview' | 'form' | 'purchase';
export interface TrackingCheck {
  signals: Array<{ signal: TrackingSignal; lastAt: string | null; count: number }>;
  /** Events before this instant may have been purged; null when none were. */
  retainedSince: string | null;
}
export async function getTrackingCheck(orgId: string): Promise<TrackingCheck> {
  const res = await fetch(`${base(orgId)}/tracking-check`, fetchOpts({ headers: authedHeaders() }));
  return asJson<TrackingCheck>(res, 'getTrackingCheck');
}

export interface TrendPoint {
  day: string; pageviews: number; events: number; conversions: number; uniques: number;
  /** ANL-UX-5 — this bucket does not cover a whole UTC day yet (today). The
   *  right-edge dip is the day still running, not a collapse in traffic. */
  partial?: boolean;
}
/** ANL-13 — distinct visitors with stored activity in the last few minutes. */
export interface LiveVisitors {
  visitors: number;
  windowMinutes: number;
  /** What was counted: daily visitor hashes, page sessions, both, or nothing. */
  basis: 'visitor' | 'session' | 'mixed' | 'none';
  /** Events with no identity: seen, not counted. */
  unattributed: number;
  /** The read hit its cap, so the true count may be higher. */
  capped: boolean;
  asOf: string;
}
export async function getLiveVisitors(orgId: string): Promise<LiveVisitors> {
  const res = await fetch(`${base(orgId)}/live`, fetchOpts({ headers: authedHeaders() }));
  return asJson<LiveVisitors>(res, 'getLiveVisitors');
}

/** R2 AN-R2-1 — per-UTC-day counts behind the trend chart (windowed only). */
export async function getTrend(orgId: string, days: number): Promise<TrendPoint[]> {
  const res = await fetch(`${base(orgId)}/trend?days=${days}`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ trend: TrendPoint[] }>(res, 'getTrend')).trend;
}

export async function getEvents(orgId: string, days?: AnalyticsWindow): Promise<AnalyticsEvent[]> {
  const res = await fetch(`${base(orgId)}/events${windowQuery(days)}`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ events: AnalyticsEvent[] }>(res, 'getEvents')).events;
}

/** ADR 0512 — the tenant-scoped workspace-navigation aggregate (route pattern ×
 *  source × count over the last weeks). 404 when the sub-toggle is off. */
export interface NavReport { weeks: string[]; rows: { route: string; source: string; count: number }[] }
export async function getNavReport(): Promise<NavReport> {
  const res = await fetch(`${root}/analytics/nav/report`, fetchOpts({ headers: authedHeaders() }));
  return asJson<NavReport>(res, 'getNavReport');
}

/** ADR 0951 P0 — behavior-capture status (heat maps, session replay). Replay is
 *  `available` only with its toggle ON, durable blob storage configured, and the
 *  consent regime ON; `storageConfigured:false` is the "not configured" state. */
export interface BehaviorSettings {
  heatmaps: { enabled: boolean };
  replay: { enabled: boolean; storageConfigured: boolean; consentEnabled: boolean; available: boolean; orgEligible?: boolean; retentionDays: number };
}
export async function getBehaviorSettings(orgId: string): Promise<BehaviorSettings> {
  const res = await fetch(`${base(orgId)}/behavior/settings`, fetchOpts({ headers: authedHeaders() }));
  return asJson<BehaviorSettings>(res, 'getBehaviorSettings');
}

/** ADR 0951 P1 — heat maps (aggregate, identifier-free). */
export type HeatDevice = 'all' | 'mobile' | 'tablet' | 'desktop';
export interface HeatPageRef { pageKey: string; firstSeen: string; lastSeen: string }
/** Which page section a counted section id is. `position` is its place on the page
 *  now; absent for one no longer on it (or shown only to an experiment version). */
export interface HeatSectionLabel { id: string; type: string; heading: string; position?: number }
export interface HeatFold { avg: number; views: number; past: number }
export interface HeatmapView {
  pageKey: string;
  device: HeatDevice;
  days: number;
  views: number;
  bots: number;
  /** `g<x>.<y>` squares (each click once), then `s:<id>` elements and sections (the
   *  same clicks again, by name). */
  clicks: Array<{ cell: string; count: number }>;
  totalClicks: number;
  scrollReach: number[];
  /** BEH-02 — where the first screen ends on average (a share of the page), the page
   *  views that reported it, and the share of those that went past it. Absent when too
   *  few reported one, and from an older host. */
  fold?: HeatFold;
  /** The same per device, when all devices were asked for. */
  foldByDevice?: Array<HeatFold & { device: Exclude<HeatDevice, 'all'> }>;
  attention: Array<{ section: string; avgMs: number; views: number }>;
  arms: Array<{ arm: string; views: number; suppressed: boolean }>;
  /** BEH-18 — false when the page has fewer page views than `minViews`: the counts
   *  above are real and the shapes (clicks, scrollReach, attention) are empty. Both
   *  are absent from an older host, which is read as enough. */
  sufficient?: boolean;
  minViews?: number;
  /** Names for the section ids above. Absent from an older host. */
  sections?: HeatSectionLabel[];
}
export async function getHeatPages(orgId: string): Promise<HeatPageRef[]> {
  const res = await fetch(`${base(orgId)}/heatmap/pages`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ pages: HeatPageRef[] }>(res, 'getHeatPages')).pages;
}
export async function getHeatmap(orgId: string, q: { page: string; device: HeatDevice; days: 7 | 30 | 90; arm?: string }): Promise<HeatmapView> {
  const params = new URLSearchParams({ page: q.page, device: q.device, days: String(q.days), ...(q.arm ? { arm: q.arm } : {}) });
  const res = await fetch(`${base(orgId)}/heatmap?${params.toString()}`, fetchOpts({ headers: authedHeaders() }));
  return asJson<HeatmapView>(res, 'getHeatmap');
}

// ── ADR 0951 P2.4 session replay (owners/admins of the exact org) ────────────
// Own fetch helper, NOT `asJson`: a 403 here is a missing per-org permission
// (or one revoked mid-view), never a plan refusal, so it must not trigger the
// entitlement refresh that would lock the whole Analytics page.
export interface ReplaySessionRef { sessionId: string; startedAt: string; updatedAt: string; durationMs: number; bytes: number; chunkCount: number }
export type ReplayNode = { id: number; parent: number | null; kind: 'box' | 'masked'; x: number; y: number; width: number; height: number };
export type ReplayEvent =
  | { type: 'frame'; at: number; viewport: { width: number; height: number }; nodes: ReplayNode[] }
  | { type: 'pointer'; at: number; action: 'move' | 'down' | 'up'; x: number; y: number }
  | { type: 'scroll'; at: number; x: number; y: number };
export class ReplayRequestError extends Error {
  constructor(readonly status: number) { super(`replay request returned ${status}`); this.name = 'ReplayRequestError'; }
}
async function replayJson<T>(path: string): Promise<T> {
  const res = await fetch(path, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw new ReplayRequestError(res.status);
  return (await res.json()) as T;
}
/** David 2026-10-28 — attest (true) or withdraw (false) that this client is
 *  not in a health or finance category. Withdrawing fences and then deletes
 *  the org's recordings. Owners/admins of the exact org only. */
export async function setReplayEligibility(orgId: string, notHealthOrFinance: boolean): Promise<boolean> {
  const res = await fetch(`${base(orgId)}/replay/eligibility`, fetchOpts({
    method: 'PUT', headers: { ...authedHeaders(), 'content-type': 'application/json' }, body: JSON.stringify({ notHealthOrFinance }),
  }));
  if (!res.ok) throw new ReplayRequestError(res.status);
  return ((await res.json()) as { orgEligible: boolean }).orgEligible;
}
/** One page of the org's recordings, newest first. Pass the previous page's
 *  `nextCursor` for the next one; no `nextCursor` means this was the last. */
export async function listReplaySessions(orgId: string, cursor?: string): Promise<{ sessions: ReplaySessionRef[]; nextCursor?: string }> {
  const page = await replayJson<{ sessions: ReplaySessionRef[]; nextCursor?: string }>(
    `${base(orgId)}/replay/sessions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
  );
  return { sessions: page.sessions, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
}
export async function getReplayChunk(orgId: string, sessionId: string, index: number): Promise<ReplayEvent[]> {
  return (await replayJson<{ events: ReplayEvent[] }>(
    `${base(orgId)}/replay/sessions/${encodeURIComponent(sessionId)}/chunks/${index}`,
  )).events;
}
