/**
 * Analytics service (host-extension, ADR 0018) — the MEASURE leg. An APPEND-ONLY
 * event store fed by a public beacon + read-time aggregates. Does NOT re-implement
 * A/B — the host toggle/variant engine owns experiments; Analytics only reports.
 * The beacon is consent-gated through `consentService.isAllowed` (ADR 0020) — which is
 * PERMISSIVE when the `consent` feature is off, the default (ADR 0651 D4) — the
 * one consent rule, never a second copy.
 */

import { randomUUID } from 'node:crypto';
import { eventNameKey } from '../../host/eventNameKey.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { registerRetentionPurger, purgeRowsByAge } from '../../host/retentionPurger.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { linkSession, isLinkableSessionKey } from './identityLinkService.js';
import { resolveExperimentStamp, type ExperimentStampDropReason } from './experimentStampResolver.js';
import { createLogger } from '../../observability/logger.js';

// ANL-11 (grade-code 2026-09-10) — this feature had ZERO log calls; a public write
// endpoint whose refusals are invisible cannot be operated.
const log = createLogger('analytics');
// Cross-feature READ (the documented precedent): resolve the opaque email-click
// token through its owning service (ADR 0226) — never a direct store read.
import { claimClickTokenForSession } from '../email/engagementService.js';
import { answerEngineOf } from './answerEngines.js';

/** ANL-12 — everything from the first `?` or `#` on is dropped (a referrer's
 *  query can carry the referring site's session/email; ours can carry `owx`). */
function stripQueryAndFragment(v: string | undefined): string | undefined {
  if (!v) return v;
  const cut = v.search(/[?#]/);
  return cut === -1 ? v : v.slice(0, cut) || undefined;
}

export type EventType = 'pageview' | 'event' | 'conversion';
const EVENT_TYPES: readonly EventType[] = ['pageview', 'event', 'conversion'];

export interface Utm {
  source?: string; medium?: string; campaign?: string; term?: string; content?: string;
  /** ADR 0956 D6 — `utm_id`: the ad reference `buildTrackedUrl` stamps on a
   *  published ad's landing link, so a landing session joins back to its ad. */
  id?: string;
}
export interface ClickIds { fbclid?: string; gclid?: string; ttclid?: string; li_fat_id?: string }

export interface AnalyticsEvent {
  eventId: string;
  tenantId: string;
  orgId: string;
  type: EventType;
  path?: string;
  name?: string;
  ts: string;
  sessionKey?: string;
  referrer?: string;
  utm?: Utm;
  clickIds?: ClickIds;
  /** ADR 0226: the opaque email-click token echoed by the destination page's
   *  beacon — an id-less server-side token, never an address or contact id. */
  owx?: string;
  /** ADR 0236 (D1): the page-experiment assignment the public read stamped on
   *  the renderer — an experiment id + variant key, ADDITIVE (the `owx`
   *  precedent). Only present on events from an assigned, consented visitor. */
  experiment?: {
    id: string; variant: string;
    /** ADR 0651 D3 / ANL-18 — `true` iff the variant was RE-DERIVED at ingest from
     *  the owner's deterministic assignment. Absent on pre-D3 rows, which carry
     *  the client's claim verbatim and are NOT counted by the results projection. */
    derived?: true;
  };
  /** ADR 0651 D3 / ANL-21 — a stamp the beacon requested and ingest REFUSED. The
   *  `id` is present only when the experiment is known to this tenant+org (never
   *  the client's string), so the results projection can count its own drops. */
  experimentDropped?: { reason: ExperimentStampDropReason; id?: string };
  /** ADR 0569 — the cookieless daily-rotating visitor hash, computed AT INGEST
   *  (`visitorIdentity.ts`); the raw IP/UA are never persisted. Absent on
   *  pre-deployment rows and when the tenant's `analytics-visitor-identity`
   *  toggle is off. Cross-day linking is impossible by construction (the salt
   *  rotates daily and is discarded). */
  visitorHash?: string;
  /** ADR 1276 D1 (ANL-03) — the visit's device class, SERVER-read from the user agent at
   *  ingest (`botTraffic.ts` `deviceClassOf`); the agent itself is never stored. Absent
   *  on rows recorded before this, and on a request with no agent. */
  device?: 'mobile' | 'tablet' | 'desktop';
  /** ADR 1276 D1 — the visitor's country (ISO 3166-1 alpha-2), SERVER-read from the
   *  configured geo header (`consent/visitorRegion.ts`) and never from the body. Absent
   *  when no header is configured, which is the default: Location then reads unknown. */
  country?: string;
  props?: Record<string, string | number | boolean>;
}

/** Conversions only this server records, after the real action: a stored form submission
 *  and a paid order. Goals count them by name, so the public beacon refuses those names
 *  (`routes.ts`): anyone can post to it. That covers these two names only. The beacon
 *  still takes any other conversion, unproven, and one with no name serves any goal. */
export const FORM_SUBMITTED_EVENT = 'form.submitted';
export const ORDER_PAID_EVENT = 'commerce.order.paid';
const SERVER_RECORDED_EVENTS: ReadonlySet<string> = new Set([FORM_SUBMITTED_EVENT, ORDER_PAID_EVENT]);
/** Compared as it would be STORED: cut to length first, then normalised. */
export const isServerRecordedEvent = (name: unknown): boolean => SERVER_RECORDED_EVENTS.has(eventNameKey(cap(name)));

const MAX_STR = 1024;
const MAX_PROPS_CHARS = 4096;
// GOV-1: `tenantOf` arms the tenant secondary index (bounded retention-purge scan).
const events = new DurableCollection<AnalyticsEvent>('analytics:event', (e) => e.eventId, undefined, (e) => e.tenantId);
declareCollection('analytics:event', { // ADR 1169 P2
  owner: 'analytics', description: 'One analytics beacon event of an org: type, path, referrer, session key, UTM and click ids, email click token, experiment stamp, daily visitor hash, device class and country (ADR 1276) and props', tenantKey: 'indexed', pii: ['sessionKey', 'visitorHash', 'clickIds', 'owx', 'path', 'referrer', 'props', 'device', 'country'], erasure: 'eraser', eraser: 'eraseSubjectAnalytics', retention: { kind: 'permanent', reason: 'no fixed window in code; a tenant confidential-pii retention policy, when set, purges events older than it' },
});

/**
 * ANL-3 (ADR 0077 P1) — the analytics row's PII fields, declared to the
 * classification registry. `features/analytics` called `declarePiiFields` ZERO
 * times before this, so `classificationOf('analytics.event')` read plain
 * `internal` over a row carrying cross-site advertising identifiers — while the
 * retention purger already classified the same store `confidential-pii`.
 *
 * SPLIT INTO TWO CALLS ON PURPOSE (the CSM `maskGloballyByFieldName` lesson).
 * The default joins each NAME to an ENTITY-AGNOSTIC union that drives app-wide
 * log masking off the leaf key alone. `visitorHash` / `clickIds` / `owx` are
 * distinctive, so masking them anywhere they appear is right. `path`,
 * `referrer`, `props` and `sessionKey` are NOT: MEASURED on this tree, `path` is
 * a live operational log key in at least four places — `byok/encryption.ts:85`
 * logs the master-key FILE path, and `routes/mcp.ts:70,96` + `chat-widget/
 * publicGateway.ts:62` log `req.path` as a security/enumeration signal.
 * Declaring it globally would rewrite all of those to `pii_<sha>` and make the
 * logs actively misleading. TRADE-OFF, stated: a value logged under a bare
 * `path`/`referrer`/`props`/`sessionKey` key is then not masked for THIS entity
 * either — accepted because `features/analytics` emits no logs at all, and
 * entity-aware callers (`isPiiField`, `maskRecordForRead`, erasure, exports,
 * retention) are unaffected either way.
 */
declarePiiFields('analytics.event', ['visitorHash', 'clickIds', 'owx']);
declarePiiFields('analytics.event', ['path', 'referrer', 'props', 'sessionKey'], { maskGloballyByFieldName: false });

const cap = (v: unknown): string | undefined => (typeof v === 'string' && v ? v.slice(0, MAX_STR) : undefined);

function pick<T extends string>(v: unknown, keys: readonly T[]): Partial<Record<T, string>> | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const out: Partial<Record<T, string>> = {};
  for (const k of keys) { const s = cap(o[k]); if (s) out[k] = s; }
  return Object.keys(out).length > 0 ? out : undefined;
}

function pickProps(v: unknown): Record<string, string | number | boolean> | undefined {
  if (!v || typeof v !== 'object') return undefined;
  if (JSON.stringify(v).length > MAX_PROPS_CHARS) throw new OpenwopError('validation_error', '`props` too large.', 413, {});
  const out: Record<string, string | number | boolean> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string') out[k] = val.slice(0, MAX_STR);
    else if (typeof val === 'number' && Number.isFinite(val)) out[k] = val;
    else if (typeof val === 'boolean') out[k] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Record one event (APPEND-ONLY); eventId/tenantId/orgId/ts are server-set.
 *  `visitorHash` (ADR 0569) is SERVER-computed by the collect route — never
 *  read from the client body (a client-supplied hash could inflate uniques). */
export async function recordEvent(input: { tenantId: string; orgId: string; raw: Record<string, unknown>; visitorHash?: string; device?: AnalyticsEvent['device']; country?: string }): Promise<AnalyticsEvent> {
  const r = input.raw;
  const e: AnalyticsEvent = {
    eventId: `evt:${randomUUID()}`,
    tenantId: input.tenantId,
    orgId: input.orgId,
    type: EVENT_TYPES.includes(r.type as EventType) ? (r.type as EventType) : 'event',
    ts: new Date().toISOString(),
  };
  if (input.visitorHash) e.visitorHash = input.visitorHash;
  // ADR 1276 D1 — server-read like the hash: a body's `device` / `country` is ignored.
  if (input.device) e.device = input.device;
  if (input.country && /^[A-Z]{2}$/.test(input.country)) e.country = input.country;
  // ANL-12 — the query string / fragment is where tokens, emails and ids ride;
  // the pathname is the analytic unit. Stripped at ingest, never stored.
  const path = stripQueryAndFragment(cap(r.path)); if (path) e.path = path;
  const name = cap(r.name); if (name) e.name = name;
  const sessionKey = cap(r.sessionKey); if (sessionKey) e.sessionKey = sessionKey;
  const referrer = stripQueryAndFragment(cap(r.referrer)); if (referrer) e.referrer = referrer;
  const utm = pick(r.utm, ['source', 'medium', 'campaign', 'term', 'content', 'id'] as const); if (utm) e.utm = utm;
  const clickIds = pick(r.clickIds, ['fbclid', 'gclid', 'ttclid', 'li_fat_id'] as const); if (clickIds) e.clickIds = clickIds;
  const owx = cap(r.owx); if (owx) e.owx = owx;
  // ADR 0236 (D1) — optional bounded experiment stamp {id, variant}; both parts
  // must be present + non-empty strings or the field is dropped whole.
  // ANLWF-3 / ADR 0651 D3 — the stamp is RE-DERIVED, never trusted. This used to
  // accept `{id, variant}` verbatim (caps + both-or-neither were the whole check),
  // and `experimentResults` computed a significance verdict from it — so any
  // anonymous caller could place conversions on a variant no visitor was ever
  // assigned. Only the client's `id` is read; the variant is the deterministic
  // assignment for THIS session, resolved by the cms-registered seam. Unknown,
  // not-running, wrong-org, or no resolver ⇒ the stamp is dropped (the EVENT is
  // still recorded — capture-before-effect).
  if (r.experiment && typeof r.experiment === 'object') {
    const id = cap((r.experiment as Record<string, unknown>).id);
    if (id) {
      const outcome = await resolveExperimentStamp(input.tenantId, input.orgId, id.slice(0, 128), e.sessionKey ?? '');
      if (outcome.ok) e.experiment = { id: outcome.id, variant: outcome.variant, derived: true };
      else e.experimentDropped = outcome.id ? { reason: outcome.reason, id: outcome.id } : { reason: outcome.reason };
    }
  }
  const props = pickProps(r.props); if (props) e.props = props;
  await events.put(e);
  // D4 (ADR 0226): when the beacon carries an `owx` email-click token AND a
  // session, resolve it and write the deterministic session↔contact link.
  // BEST-EFFORT — never fails (or delays the semantics of) the beacon write;
  // the tenant on the token MUST match the beacon's tenant (no cross-tenant
  // linking from a leaked/replayed token).
  // ADR 0857 A2 — the grammar is checked BEFORE the claim. A session outside the
  // D1 grammar would otherwise CLAIM the token (first-session-wins) and then have
  // its link refused, stranding the token so the real recipient's click links nothing.
  if (owx && e.sessionKey && !isLinkableSessionKey(e.sessionKey)) {
    log.info('analytics_click_token_unlinked', { tenantId: input.tenantId, orgId: input.orgId, reason: 'session_key_not_linkable' });
  } else if (owx && e.sessionKey) {
    try {
      // ANLWF-1 / ADR 0651 D1 — the token is CLAIMED by the first session that links
      // through it; a later session presenting the same token gets no link. Before
      // this, `resolveClickToken` bound the token to nothing but tenant+contact,
      // never expired it and never consumed it, and `sessionKey` is caller-chosen —
      // so a forwarded newsletter's token plus ANY session key durably linked that
      // session to the original recipient's contact, and the ADR 0381 DSAR resolver
      // then expanded the recipient's erasure to a stranger's history. The
      // cross-tenant guard below was read as protection; the same-tenant forge
      // was the hole. The event itself still lands (capture-before-effect).
      const resolved = await claimClickTokenForSession(owx, e.sessionKey);
      if (resolved && resolved.tenantId === input.tenantId) {
        await linkSession(input.tenantId, e.sessionKey, resolved.contactId, 'email-click');
      } else {
        // ANL-11 — a refused/unknown/foreign-tenant token is the abuse signal this
        // lane produces; it used to vanish. No token or session in the log line.
        log.info('analytics_click_token_unlinked', { tenantId: input.tenantId, orgId: input.orgId, reason: resolved ? 'foreign_tenant' : 'unclaimable' });
      }
    } catch { /* best-effort — the event row is already durable */ }
  }
  return e;
}

/** ADR 0857 D2 — the ONE projection of an event row for every exit that is not
 *  the store itself: the `/events` route AND `ctx.features.analytics.events`.
 *  ANL-15 projected the route to this shape because `visitorHash`, `clickIds`
 *  (cross-site ad identifiers), `owx` and the experiment stamp were reaching
 *  every `workspace:read` member — and left the run surface stripping only
 *  `tenantId`, so every run (and any model reading one) still got all four.
 *  An allowlist, not a denylist: a column added to `AnalyticsEvent` stays
 *  internal until someone adds it here on purpose. */
export interface AnalyticsEventView {
  eventId: string; orgId: string; type: EventType; ts: string;
  path?: string; name?: string; sessionKey?: string; referrer?: string; utm?: Utm;
  props?: Record<string, string | number | boolean>;
}
export function toEventView(e: AnalyticsEvent): AnalyticsEventView {
  return {
    eventId: e.eventId, orgId: e.orgId, type: e.type, ts: e.ts,
    ...(e.path !== undefined ? { path: e.path } : {}),
    ...(e.name !== undefined ? { name: e.name } : {}),
    ...(e.sessionKey !== undefined ? { sessionKey: e.sessionKey } : {}),
    ...(e.referrer !== undefined ? { referrer: e.referrer } : {}),
    ...(e.utm !== undefined ? { utm: e.utm } : {}),
    ...(e.props !== undefined ? { props: e.props } : {}),
  };
}

/** Every event stamped for one experiment (ADR 0236 D1), plus every conversion by a
 *  visitor it was shown to — a form submission or a paid order carries the visitor's
 *  key but no stamp, since it happens away from the tested page. The cross-feature
 *  READ the CMS results projection goes through (the resolveClickToken
 *  precedent: through the owning service, never a direct store read).
 *  Tenant+org-scoped; bounded only by the analytics retention purger. */
export async function listEventsForExperiment(tenantId: string, orgId: string, experimentId: string): Promise<AnalyticsEvent[]> {
  // Tenant-INDEXED (EXP-1): the armed secondary index bounds the scan to this
  // tenant's rows instead of a full cross-tenant `events.list()`.
  const all = (await events.listForTenantIndexed(tenantId)).filter((e) => e.orgId === orgId);
  const exposed = new Set<string>();
  for (const e of all) if (e.sessionKey && e.experiment?.id === experimentId && e.experiment.derived === true) exposed.add(e.sessionKey);
  // ANL-18 — dropped-stamp rows for this experiment ride along so the results
  // projection can COUNT what it refused (it never attributes them).
  return all.filter((e) => e.experiment?.id === experimentId || e.experimentDropped?.id === experimentId
    || (e.type === 'conversion' && e.sessionKey !== undefined && exposed.has(e.sessionKey)));
}

/**
 * Campaign Studio EXP-05 — the distinct visitors (session keys) with a page view on a
 * matching path in `[sinceIso, untilIso)`, and when the first of those views was.
 * A visitor is counted once however many days they came back: a page test enrols a
 * visitor once, so this is the rate at which a test on that page would fill.
 * A view with no session key is a visitor who did not allow analytics. A page test
 * never enrols them, so they are not counted. Automated visits are not stored here.
 * The same through-the-service read as `listEventsForExperiment` (tenant-indexed).
 */
export async function pageVisitorsInWindow(
  tenantId: string, orgId: string, matches: (path: string) => boolean, sinceIso: string, untilIso: string,
): Promise<{ visitors: number; firstAt: string | null }> {
  const seen = new Set<string>();
  let firstAt: string | null = null;
  for (const e of await events.listForTenantIndexed(tenantId)) {
    if (e.orgId !== orgId || e.type !== 'pageview' || !e.sessionKey || !e.path) continue;
    if (e.ts < sinceIso || e.ts >= untilIso || !matches(e.path)) continue;
    seen.add(e.sessionKey);
    if (firstAt === null || e.ts < firstAt) firstAt = e.ts;
  }
  return { visitors: seen.size, firstAt };
}

/** ADR 1369 — distinct visitors per page path in each window `[from, to)`, in one read.
 *  Counted as above. */
export async function pathVisitorsInWindows(tenantId: string, orgId: string, windows: ReadonlyArray<readonly [string, string]>): Promise<Array<Map<string, number>>> {
  const seen = windows.map(() => new Map<string, Set<string>>());
  for (const e of await events.listForTenantIndexed(tenantId)) {
    if (e.orgId !== orgId || e.type !== 'pageview' || !e.sessionKey || !e.path) continue;
    const w = windows.findIndex(([from, to]) => e.ts >= from && e.ts < to);
    if (w < 0) continue;
    const at = seen[w]!;
    (at.get(e.path) ?? at.set(e.path, new Set()).get(e.path)!).add(e.sessionKey);
  }
  return seen.map((m) => new Map([...m].map(([path, who]) => [path, who.size])));
}

/** Every `conversion` event for a tenant+org — UNCAPPED (bounded only by the
 *  retention purger), unlike `listEvents`' recency slice. The C5 attribution
 *  join MUST see all conversions: a `listEvents(…, 5000)` window is consumed by
 *  high-volume pageviews on a real-traffic tenant, silently dropping older
 *  conversions and undercounting attribution (grade-code AUDIT-1). Same
 *  through-the-service read as `listEventsForExperiment`. */
export async function listConversions(tenantId: string, orgId: string): Promise<AnalyticsEvent[]> {
  // Tenant-INDEXED (EXP-1): the armed secondary index bounds the scan to this
  // tenant instead of a full cross-tenant `events.list()`.
  const all = await events.listForTenantIndexed(tenantId);
  return all.filter((e) => e.orgId === orgId && e.type === 'conversion');
}

/** ADR 0956 D1 — what the attribution join and the touch paths read, in ONE
 *  tenant-indexed scan: every conversion, plus every event that is a marketing
 *  touch (it carries UTMs, an ad click id, or an email-click token). Uncapped
 *  for the same reason as `listConversions` (AUDIT-1). Paths are computed from
 *  these rows at read time, so the analytics eraser and retention purger are
 *  the only copies to clean — there is no derived touch store. */
export async function listAttributionEvents(tenantId: string, orgId: string): Promise<AnalyticsEvent[]> {
  const all = await events.listForTenantIndexed(tenantId);
  return all.filter((e) => e.orgId === orgId && (e.type === 'conversion' || e.utm !== undefined || e.clickIds !== undefined || e.owx !== undefined));
}

/** ADR 1275 (CRM-03) — the marketing touches (UTMs, an ad click id, or an
 *  email-click token) of the given sessions, across every org of the tenant; the
 *  caller filters orgs by who may see them. One tenant-indexed scan, read at
 *  request time like the touch paths (ADR 0956: no derived touch store, so the
 *  analytics eraser and retention purger stay the only copies to clean). */
export async function listTouchEventsForSessions(tenantId: string, sessions: ReadonlySet<string>): Promise<AnalyticsEvent[]> {
  if (!tenantId || sessions.size === 0) return [];
  const all = await events.listForTenantIndexed(tenantId);
  return all.filter((e) => e.tenantId === tenantId && e.sessionKey !== undefined && sessions.has(e.sessionKey)
    && (e.utm !== undefined || e.clickIds !== undefined || e.owx !== undefined));
}

/** UX_UPGRADE-analytics AN-G1 — the reporting window, as an ISO lower bound.
 *  `undefined` means all time, which is what both reads did unconditionally. */
export function sinceIsoForDays(days: number | undefined): string | undefined {
  if (days === undefined || !Number.isFinite(days) || days <= 0) return undefined;
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

export async function listEvents(tenantId: string, orgId: string, limit = 100, sinceIso?: string): Promise<AnalyticsEvent[]> {
  // R2 AN-SP-4 — the INDEXED tenant slice (used 3× elsewhere in this file);
  // the bare list() was a full cross-tenant scan.
  const all = await events.listForTenantIndexed(tenantId);
  return all
    // R2 AN-SP-6 — web-vital telemetry rows are excluded from `total` (they
    // are TELEMETRY, not business events); the stream must agree with the
    // figures it sits under, so exclude them here too.
    .filter((e) => e.orgId === orgId && (!sinceIso || e.ts >= sinceIso) && !(e.type === 'event' && e.name === 'web-vital'))
    .sort((a, b) => b.ts.localeCompare(a.ts))
    .slice(0, limit);
}

export interface AnalyticsSummary {
  total: number;
  byType: Record<EventType, number>;
  /** ANL-UX-15 — omitted when no business row in the window carried a sessionKey. */
  sessions?: number;
  /** ADR 0569 — "daily uniques (cookieless)": distinct visitor hashes per UTC
   *  day, SUMMED across the window's days (the Plausible definition — a 7-day
   *  figure is the sum of daily uniques, and the UI says so).
   *
   *  THREE states, and the difference between the last two is the point
   *  (ANL-UX-3 R2): `> 0` measured; `0` measured zero — the dimension existed
   *  for the whole window and nobody visited; ABSENT — the dimension did not
   *  exist across this window (pre-deployment history, or the
   *  `analytics-visitor-identity` opt-out), so no number is claimed at all.
   *  Only `summarizeForReport` can tell `0` from absent, because only it holds
   *  the org's history; `computeSummary` alone can never emit `0`. */
  uniqueVisitors?: number;
  /** When the visitor dimension began for this ORG — deployment-scoped, not
   *  window-scoped, so it does not move when the user changes the picker
   *  (ADR 0569 §5). Set ONLY by `summarizeForReport`. */
  uniqueVisitorsSince?: string;
  topPaths: { path: string; count: number }[];
  /** ANL-UX-10 — distinct counts before the top-10 cut. */
  topPathsTotal?: number;
  utmSourcesTotal?: number;
  utmSources: { source: string; count: number }[];
  /** ANL-15 — pageviews that arrived from an AI answer engine (a maintained list,
   *  `answerEngines.ts`), by engine, most first. Empty = none in this window. */
  answerEngines: { engine: string; name: string; count: number }[];
  /** ADR 0018 CWV fold-in — real-user Core Web Vitals, the p75 per metric over
   *  client-measured (approximate) samples. Absent when no `web-vital` events. */
  vitals?: { metric: string; p75: number; rating: VitalRating; count: number }[];
}

export const PAGE_VITAL_MIN = 50;

export type VitalRating = 'good' | 'needs-improvement' | 'poor';

/** web.dev "good / needs-improvement" thresholds; a value at-or-below the first
 *  is good, at-or-below the second is needs-improvement, else poor. CLS is
 *  unitless ×1000-free; the rest are milliseconds. */
export const VITAL_THRESHOLDS: Record<string, [number, number]> = {
  LCP: [2500, 4000], INP: [200, 500], CLS: [0.1, 0.25], TTFB: [800, 1800], FCP: [1800, 3000],
};
export function rateVital(metric: string, value: number): VitalRating {
  const t = VITAL_THRESHOLDS[metric];
  if (!t) return 'needs-improvement';
  return value <= t[0] ? 'good' : value <= t[1] ? 'needs-improvement' : 'poor';
}
/** The readings of a `web-vital` event: one a visit, `{ LCP, INP, CLS, … }`, or one metric
 *  a row, `{ metric, value }`, as older copies of the site script send them. The beacon is
 *  public, so only known metrics count and each value is bounded. A value no browser can
 *  measure is dropped: nothing is drawn, answered or fetched in no time. So is the CLS of an
 *  older script, which said 0 wherever the browser could not measure it. */
export function vitalReadings(e: Pick<AnalyticsEvent, 'props'>): Array<[metric: string, value: number]> {
  const props = e.props ?? {};
  const said: Array<[string, unknown]> = typeof props.metric === 'string' ? [[props.metric, props.value]] : Object.entries(props);
  return said.flatMap(([metric, value]) => {
    if (!Object.prototype.hasOwnProperty.call(VITAL_THRESHOLDS, metric) || typeof value !== 'number' || !Number.isFinite(value)) return [];
    if (metric === 'CLS' ? value < 0 || isOldVital(e) : value <= 0) return [];
    return [[metric, Math.min(metric === 'CLS' ? 100 : 900_000, value)] as [string, number]];
  });
}
/** One metric a row: sent by a site script from before 2026-12-26. */
export const isOldVital = (e: Pick<AnalyticsEvent, 'props'>): boolean => typeof e.props?.metric === 'string';
export const isVitalEvent = (e: Pick<AnalyticsEvent, 'type' | 'name'>): boolean => e.type === 'event' && e.name === 'web-vital';

/** Every kept row of one org since `sinceIso`, web vitals included. For the reports beside
 *  the summary; an exit to a client projects what it needs. */
export async function orgEventsSince(tenantId: string, orgId: string, sinceIso?: string): Promise<AnalyticsEvent[]> {
  return (await events.listForTenantIndexed(tenantId)).filter((e) => e.orgId === orgId && (!sinceIso || e.ts >= sinceIso));
}

/** Nearest-rank 75th percentile (web.dev RUM convention — no interpolation). */
export function p75(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(0.75 * s.length) - 1)] ?? 0;
}

/** ADR 0569 — daily uniques over a row set: distinct visitor hashes per UTC
 *  day, summed. PURE (mechanism tested apart from route wiring — the ADR 0502
 *  lesson). Rows without a hash contribute nothing; a hash seen on two days
 *  counts twice BY DESIGN (cross-day identity does not exist — the daily salt
 *  rotation makes same-visitor-two-days indistinguishable from two visitors,
 *  so summing is the only honest definition). */
export function countDailyUniques(rows: readonly Pick<AnalyticsEvent, 'ts' | 'visitorHash'>[]): { uniques: number; since?: string } {
  const perDay = new Set<string>();
  let since: string | undefined;
  for (const r of rows) {
    if (!r.visitorHash) continue;
    perDay.add(`${r.ts.slice(0, 10)}|${r.visitorHash}`);
    if (!since || r.ts < since) since = r.ts;
  }
  return { uniques: perDay.size, ...(since ? { since } : {}) };
}

/** R2 AN-R2-1 — the trend aggregate behind the table-stakes chart: per-UTC-day
 *  counts over the window (web-vital telemetry excluded, matching `total`).
 *
 *  `ANL-UX-5` — BUCKETS AND FILTER NOW AGREE. The buckets have always been
 *  CALENDAR UTC days, but the row filter used a ROLLING-INSTANT cutoff
 *  (`now − N×86 400 000`), so rows on the oldest partially-covered UTC day
 *  passed the filter and were then SILENTLY DROPPED by the `if (!p) continue`
 *  below — a bucket the chart drew as a real day while discarding part of it.
 *  The cutoff is now the START of the oldest seeded UTC day, so every row that
 *  passes lands in a bucket and nothing is discarded.
 *
 *  The right edge is a DIFFERENT fact and is not "fixed", it is DISCLOSED:
 *  today's bucket is inherently partial (the day is still running), which is
 *  why the last point carries `partial: true` and the UI says so instead of
 *  drawing a dip that looks like a collapse in traffic.
 *
 *  STATED, because the numbers still differ: this window is CALENDAR-aligned
 *  while the key figures above the chart use the summary's ROLLING window, so
 *  the trend's sum and the Pageviews figure are answers to two different
 *  questions and will not match. The copy names both rather than implying one
 *  number (`trendSrSummary` / `trendPartialNote`). */
/** `uniques` (ADR 0569) — distinct visitor hashes that UTC day; 0 when the
 *  day's rows carry no hash (pre-deployment, or the opt-out). Additive.
 *  `partial` — the bucket does not cover a whole UTC day yet (today). */
export interface TrendPoint { day: string; pageviews: number; events: number; conversions: number; uniques: number; partial?: boolean }
export async function trendForDays(tenantId: string, orgId: string, days: number): Promise<TrendPoint[]> {
  const byDay = new Map<string, TrendPoint>();
  const today = new Date(Date.now()).toISOString().slice(0, 10);
  // Seed every day in the window so quiet days render as ZERO, not a gap the
  // chart silently skips (a missing point reads as "no data collected").
  for (let i = 0; i < days; i += 1) {
    const day = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    byDay.set(day, { day, pageviews: 0, events: 0, conversions: 0, uniques: 0, ...(day === today ? { partial: true } : {}) });
  }
  // ANL-UX-5 — the CALENDAR cutoff that matches the seeded buckets, not a
  // rolling instant. `YYYY-MM-DDT00:00:00.000Z` compares correctly against the
  // ISO `ts` lexicographically, like every other read in this file.
  const oldestDay = [...byDay.keys()].sort()[0]!;
  const since = `${oldestDay}T00:00:00.000Z`;
  const rows = (await events.listForTenantIndexed(tenantId)).filter((e) =>
    e.orgId === orgId && e.ts >= since && !(e.type === 'event' && e.name === 'web-vital'));
  const seenHashes = new Set<string>(); // day|hash — per-day distinct (ADR 0569)
  for (const e of rows) {
    const day = e.ts.slice(0, 10);
    const p = byDay.get(day);
    if (!p) continue; // a future-dated row (clock skew) — never a windowed one now
    if (e.type === 'pageview') p.pageviews += 1;
    else if (e.type === 'conversion') p.conversions += 1;
    else p.events += 1;
    if (e.visitorHash && !seenHashes.has(`${day}|${e.visitorHash}`)) {
      seenHashes.add(`${day}|${e.visitorHash}`);
      p.uniques += 1;
    }
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * Facts about an org's WHOLE recorded history — deliberately NOT window-scoped,
 * because both of these answer questions the window cannot.
 *
 * `ANL-UX-2` — `firstEventAt` is the only honest "has this beacon ever recorded
 * anything" signal. Nothing on the wire carried one, so the page asserted "The
 * beacon is connected — this window is just quiet" from `summary.total === 0`
 * alone. That is false in at least three reachable states: the snippet was
 * never embedded; every visitor declined consent (the beacon 202s and stores
 * nothing); and all traffic was `web-vital` telemetry, which `total` excludes.
 * This field counts EVERY row including web-vitals, precisely so the third case
 * reads as "connected" rather than "never installed".
 *
 * `ANL-UX-4` — `uniqueVisitorsSince` is the date ADR 0569 §5 requires the UI to
 * name ("uniques begin at deployment"). `computeSummary` derives it from rows
 * ALREADY filtered to the window, so on a 7-day view it always read "began ~8
 * days ago" and MOVED every time the user changed the picker — the opposite of
 * what the ADR asks. Computed here over the org's full history instead, so the
 * disclosure names a fixed date.
 */
export interface OrgLifetimeFacts {
  /** Earliest recorded event of ANY type for this org, web-vitals included.
   *  Absent ⇒ this org has never recorded a single beacon hit. */
  firstEventAt?: string;
  /** Earliest event carrying a `visitorHash` — when the visitor dimension began
   *  for this org. Absent ⇒ no hashed row has ever been recorded. */
  uniqueVisitorsSince?: string;
}

function lifetimeFactsOf(orgRows: readonly AnalyticsEvent[]): OrgLifetimeFacts {
  let firstEventAt: string | undefined;
  let firstHashedAt: string | undefined;
  for (const e of orgRows) {
    if (!firstEventAt || e.ts < firstEventAt) firstEventAt = e.ts;
    if (e.visitorHash && (!firstHashedAt || e.ts < firstHashedAt)) firstHashedAt = e.ts;
  }
  return { ...(firstEventAt ? { firstEventAt } : {}), ...(firstHashedAt ? { uniqueVisitorsSince: firstHashedAt } : {}) };
}

/**
 * The whole summary route in ONE indexed read: the window's summary, the AN-G3
 * prior window (windowed views only), and the org's lifetime facts. Replaces
 * the route's separate `summarize` / `summarizeWithPrior` calls so adding the
 * ANL-UX-2/4 signals costs no extra scan.
 */
export async function summarizeForReport(
  tenantId: string,
  orgId: string,
  days?: number,
): Promise<{ summary: AnalyticsSummary; current: AnalyticsSummary; prior?: AnalyticsSummary; lifetime: OrgLifetimeFacts }> {
  const orgRows = (await events.listForTenantIndexed(tenantId)).filter((e) => e.orgId === orgId);
  const lifetime = lifetimeFactsOf(orgRows);
  // ANL-UX-3 R2 — see `withVisitorDimension`. Resolved ONCE per report and
  // fail-CLOSED: if the toggle read throws we treat the dimension as inactive,
  // which yields ABSENT — the conservative answer. Claiming a measured zero we
  // cannot back would be the same defect in a new place.
  const visitorDimensionActive = await resolveOne('analytics-visitor-identity', { tenantId })
    .then((t) => t?.enabled === true)
    .catch(() => false);
  /**
   * Attach the visitor dimension's DEPLOYMENT-scoped facts to a windowed
   * summary. Two things, both of which the window alone gets wrong:
   *
   * ANL-UX-4 — the disclosure date is deployment-scoped, never window-scoped
   * (`computeSummary` no longer produces one at all).
   *
   * ANL-UX-3 R2 — "measured zero" was UNREACHABLE on the wire. `computeSummary`
   * emits `uniqueVisitors` only when `uniques > 0`, so a window in which the
   * dimension was live and nobody visited looked IDENTICAL to a window in which
   * the dimension did not exist — and a tenant going 0 → N therefore got no
   * delta, because the client (correctly) refuses to invent one from an absent
   * prior. A `0` is only emitted where it is a MEASUREMENT, which needs both:
   *   - the dimension was already recording before this window opened
   *     (`uniqueVisitorsSince <= windowStart`), and
   *   - it is still switched on (`analytics-visitor-identity`) — otherwise the
   *     window is UNMEASURED, and "0 visitors" would be the absence-as-a-claim
   *     defect wearing a number.
   * Otherwise the field stays absent, which is the honest "no measurement here".
   * `windowStartIso` is `''` for all-time, which nothing can precede —
   * correctly, since "before the org's first event" is not a period in which
   * the dimension existed.
   *
   * Known residual, stated rather than papered over: a toggle flipped OFF and
   * back ON inside the window reads as active throughout, so its dark stretch
   * is folded into the measured zero. Nothing in the row data records a toggle
   * flip, so this is the limit of what can be told without a new signal.
   */
  const withVisitorDimension = (s: AnalyticsSummary, windowStartIso: string): AnalyticsSummary => {
    const since = lifetime.uniqueVisitorsSince;
    if (!since) return s;
    if (s.uniqueVisitors !== undefined) return { ...s, uniqueVisitorsSince: since };
    return visitorDimensionActive && since <= windowStartIso
      ? { ...s, uniqueVisitors: 0, uniqueVisitorsSince: since }
      : s;
  };
  if (days === undefined) {
    const summary = withVisitorDimension(computeSummary(orgRows), '');
    return { summary, current: summary, lifetime };
  }
  const since = sinceIsoForDays(days)!;
  const priorSince = sinceIsoForDays(days * 2)!;
  const rows = orgRows.filter((e) => e.ts >= priorSince);
  const current = withVisitorDimension(computeSummary(rows.filter((e) => e.ts >= since)), since);
  // The prior window gets the SAME treatment against ITS OWN start — otherwise
  // the 0 → N delta this fix exists for is still unavailable, because the prior
  // side is the one that is zero.
  const prior = withVisitorDimension(computeSummary(rows.filter((e) => e.ts < since)), priorSince);
  return { summary: current, current, prior, lifetime };
}

export async function summarize(tenantId: string, orgId: string, sinceIso?: string, untilIso?: string): Promise<AnalyticsSummary> {
  // `ts` is an ISO string, so a lexicographic `>=` is a correct instant compare
  // — no parsing per row on what is already a full-table scan. `untilIso`
  // (exclusive) exists for the AN-G3 prior-period aggregate; the primary
  // window never passes it.
  // R2 AN-SP-4 — indexed tenant slice, not a cross-tenant scan.
  const all = (await events.listForTenantIndexed(tenantId)).filter((e) => e.orgId === orgId && (!sinceIso || e.ts >= sinceIso) && (!untilIso || e.ts < untilIso));
  return computeSummary(all);
}

function computeSummary(all: AnalyticsEvent[]): AnalyticsSummary {
  const byType: Record<EventType, number> = { pageview: 0, event: 0, conversion: 0 };
  const paths = new Map<string, number>();
  const sources = new Map<string, number>();
  const engines = new Map<string, { name: string; count: number }>();
  const sessions = new Set<string>();
  let keyedRows = 0;
  const vitalSamples = new Map<string, number[]>(); // metric → client-measured values
  let webVitalCount = 0;
  for (const e of all) {
    // CWV fold-in: a web-vital rides `type:'event'`, `name:'web-vital'`, its readings in
    // props (rating derived here from p75, never ingested). It is
    // TELEMETRY, not a business event — do NOT inflate byType/sessions/topPaths.
    // The public beacon is unauthenticated, so ALLOWLIST the metric name (an open
    // namespace would let a client inflate `vitals[]` with junk keys) and CLAMP the
    // client-measured value (nearest-rank p75 resists outliers, but bound anyway).
    if (isVitalEvent(e)) {
      webVitalCount += 1;
      for (const [metric, value] of vitalReadings(e)) {
        (vitalSamples.get(metric) ?? vitalSamples.set(metric, []).get(metric)!).push(value);
      }
      continue;
    }
    byType[e.type] += 1;
    if (e.sessionKey) { sessions.add(e.sessionKey); keyedRows += 1; }
    if (e.type === 'pageview' && e.path) paths.set(e.path, (paths.get(e.path) ?? 0) + 1);
    const src = e.utm?.source; if (src) sources.set(src, (sources.get(src) ?? 0) + 1);
    // ANL-15 — a VISIT from an answer engine is a pageview; a later event or
    // conversion in the same visit is not a second arrival.
    if (e.type === 'pageview') {
      const engine = answerEngineOf({ referrer: e.referrer, utmSource: src });
      if (engine) engines.set(engine.id, { name: engine.name, count: (engines.get(engine.id)?.count ?? 0) + 1 });
    }
  }
  const answerEngines = [...engines.entries()].map(([engine, v]) => ({ engine, name: v.name, count: v.count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const topPaths = [...paths.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([path, count]) => ({ path, count }));
  const utmSources = [...sources.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([source, count]) => ({ source, count }));
  // Aggregate p75 + rating per metric (rating derived server-side from p75, not
  // the client's per-hit rating — the honest aggregate).
  const vitals = [...vitalSamples.entries()]
    .map(([metric, values]) => { const v = p75(values); return { metric, p75: Math.round(v * 1000) / 1000, rating: rateVital(metric, v), count: values.length }; })
    .sort((a, b) => a.metric.localeCompare(b.metric));
  // `total` counts BUSINESS events only — web-vitals are telemetry (CWV-2).
  // ADR 0569 — daily uniques over the same business rows (web-vital telemetry
  // carries no hash relevance either way; excluded for consistency with total).
  const { uniques } = countDailyUniques(all.filter((e) => !(e.type === 'event' && e.name === 'web-vital')));
  return {
    total: all.length - webVitalCount, byType, topPaths, utmSources, answerEngines,
    // ANL-UX-15 — `sessions` is OMITTED when business rows exist but none carried a
    // sessionKey: a confident 0 was a claim about traffic the beacon never keyed.
    ...(keyedRows > 0 || all.length - webVitalCount === 0 ? { sessions: sessions.size } : {}),
    // ANL-UX-10 — the distinct counts BEFORE the top-10 cut, so the page can say so.
    topPathsTotal: paths.size, utmSourcesTotal: sources.size,
    // ANL-UX-4 R2 — `uniqueVisitorsSince` is DELIBERATELY not set here. This
    // function only ever sees rows already filtered to a window, so any date it
    // derived was the window's edge wearing a deployment date's meaning ("began
    // ~8 days ago" on a 7-day view). The route learned to override it, but the
    // fabricated value still reached the LLM tool, the feature surface and the
    // strategy metric sync, which call `summarize` and never saw the override.
    // Fixing it at the OVERRIDE was fixing one caller; the value is unsourceable
    // here, so it is not produced here. Only `summarizeForReport`, which holds
    // the org's full history, may set it.
    ...(uniques > 0 ? { uniqueVisitors: uniques } : {}),
    ...(vitals.length ? { vitals } : {}),
  };
}

/** The outcome of one subject erasure over the event store. Reported rather
 *  than reduced to a single number so an INCOMPLETE erasure cannot present as a
 *  clean one (ANL-2). */
export interface SubjectEventErasure {
  /** Rows the store CONFIRMED deleted. A `delete()` that returned false is not
   *  counted here — it is counted in `failed`. */
  removed: number;
  /** Rows targeted for deletion whose delete did not take. `> 0` means the
   *  subject's data is still present; the registered eraser THROWS on it so the
   *  ADR 0381 fan-out records `erasure_partial` instead of a green receipt. */
  failed: number;
  /** Distinct `visitorHash` values reached from the subject's own rows — the
   *  SECOND key form, and the only way a sessionless-but-hashed row of the same
   *  visitor is reachable at all. */
  hashesReached: number;
}

/** The rows `deleteSubjectEvents` deletes and `exportSubjectAnalytics` returns:
 *  this tenant's events whose `sessionKey` or `visitorHash` equals the key, plus
 *  every event sharing a `visitorHash` one of those carries. ONE matcher, so the
 *  export cannot drift from the erasure. */
async function subjectEventTargets(tenantId: string, subjectKey: string): Promise<{ targets: Map<string, AnalyticsEvent>; hashes: Set<string> }> {
  const all = (await events.listForTenantIndexed(tenantId)).filter((e) => e.tenantId === tenantId);
  const direct = all.filter((e) => e.sessionKey === subjectKey || e.visitorHash === subjectKey);
  const hashes = new Set<string>();
  for (const e of direct) if (e.visitorHash) hashes.add(e.visitorHash);
  const targets = new Map<string, AnalyticsEvent>();
  for (const e of direct) targets.set(e.eventId, e);
  for (const e of all) if (e.visitorHash && hashes.has(e.visitorHash)) targets.set(e.eventId, e);
  return { targets, hashes };
}

/**
 * GDPR data-subject erasure over the event store.
 *
 * ANL-2 (CODEBASE-ASSESSMENT, 2026-08-18) — WHAT THIS USED TO MISS. The match
 * was `e.sessionKey === sessionKey` and nothing else, while the row also carries
 * `visitorHash`, `clickIds` (gclid/fbclid/ttclid/li_fat_id — cross-site
 * advertising identifiers), `owx`, a full `referrer` URL, a query-bearing `path`
 * and free-text `props`. Sessionless rows are ROUTINE, not hypothetical: the
 * `consent` feature defaults OFF, so `isAllowed` returns permissively and the
 * beacon records with `subjectKey = ''`; and `commerce/commerceService.ts:1261`
 * writes a `conversion` carrying `props.orderId` with no `sessionKey` at all.
 * Nothing but tenant teardown reclaimed those.
 *
 * THE REACH NOW, in two hops:
 *  1. DIRECT — a row whose `sessionKey` OR `visitorHash` equals the subject key
 *     (the second form matters because ADR 0381 resolves a subject to several
 *     key spaces, and because an operator may erase by the hash itself).
 *  2. TRANSITIVE — every row carrying a `visitorHash` seen on one of those rows.
 *     This is what reaches the same visitor's sessionless hashed rows.
 *
 * RESIDUAL, stated instead of claimed away (two of them):
 *  - A `visitorHash` is `sha256(salt|orgId|ip|ua)`, so two people behind one NAT
 *    on the same browser build collapse to one hash for that day. Hop 2 can
 *    therefore over-reach onto a co-located visitor's anonymous telemetry. That
 *    is accepted deliberately: on an anonymous beacon row, over-erasure costs a
 *    count and under-erasure leaves advertising identifiers behind — and the
 *    decision is now recorded in ADR 0569, not only here.
 *    CORRECTED (review): this used to say the over-reach is "bounded to one org
 *    and one UTC day". The DAY half was wrong, and understated the blast radius
 *    of the fix's own second hop. `hashes` collects a hash from EVERY direct
 *    row, and the subject's direct rows span every day they were active — each
 *    day contributing a DIFFERENT hash (the salt rotates), each of which hop 2
 *    then expands across that day's co-located visitors. So the true bound is
 *    "one org × every UTC day the subject was active". One org still holds:
 *    `orgId` is inside the hash, so a hash cannot collide across orgs.
 *  - A row with NEITHER a `sessionKey` NOR a `visitorHash` (the commerce
 *    conversion above; any tenant with the visitor-identity toggle off) is
 *    unreachable by ANY subject key, because it is linked to no subject
 *    identifier. It is RETAINED, not erased — the `crm:suppression` precedent of
 *    saying so in the eraser rather than implying coverage by silence. The
 *    retention purger and tenant teardown are what reclaim it.
 *
 * ANL-5 / WF-ANL-7 — reads through `listForTenantIndexed`, like the file's five
 * other reads. This was the ONE analytics read still doing a bare cross-tenant
 * `events.list()`, and the DSAR path invokes it once per ADR 0381-resolved key.
 */
export async function deleteSubjectEvents(tenantId: string, subjectKey: string): Promise<SubjectEventErasure> {
  const empty: SubjectEventErasure = { removed: 0, failed: 0, hashesReached: 0 };
  if (!tenantId || !subjectKey) return empty;
  const { targets, hashes } = await subjectEventTargets(tenantId, subjectKey);
  let removed = 0;
  let failed = 0;
  for (const e of targets.values()) {
    // A delete that returns FALSE means the row is still there. Counting it as
    // removed is precisely the "success with data remaining" shape this fix is
    // about — so it counts against the erasure, not for it.
    if (await events.delete(e.eventId)) removed += 1; else failed += 1;
  }
  return { removed, failed, hashesReached: hashes.size };
}

/**
 * Erasure of a person whose order or form came from a tracked visit. A contact's key never
 * matches an event (events carry the visitor key), so the owning eraser names the person's
 * orders or submissions and the visit comes off their events here: visitor key, campaign
 * tags and referrer. The event stays, as the order and the submission do.
 * Throws when a visit is still there, so the erasure is reported as failed.
 */
export const clearOrderEventVisits = (tenantId: string, orderIds: ReadonlySet<string>): Promise<number> =>
  clearEventVisits(tenantId, ORDER_PAID_EVENT, 'orderId', orderIds);
export const clearFormEventVisits = (tenantId: string, submissionIds: ReadonlySet<string>): Promise<number> =>
  clearEventVisits(tenantId, FORM_SUBMITTED_EVENT, 'submissionId', submissionIds);

async function clearEventVisits(tenantId: string, name: string, idProp: 'orderId' | 'submissionId', ids: ReadonlySet<string>): Promise<number> {
  if (!tenantId || ids.size === 0) return 0;
  let n = 0;
  for (const e of await events.listForTenantIndexed(tenantId)) {
    const id = e.props?.[idProp];
    if (e.tenantId !== tenantId || e.name !== name || typeof id !== 'string' || !ids.has(id)) continue;
    if (e.sessionKey === undefined && e.utm === undefined && e.referrer === undefined) continue;
    const { sessionKey: _key, utm: _utm, referrer: _referrer, ...rest } = e;
    // A swap, not a `put`: the visitor's own erasure may have deleted the row meanwhile.
    if (await events.compareAndSwap(e, rest)) { n += 1; continue; }
    if ((await events.get(e.eventId))?.sessionKey !== undefined) {
      throw new OpenwopError('internal_error', `analytics: a ${name} event still names its visitor.`, 500, {});
    }
  }
  return n;
}

// Register the analytics purge handler so Consent's data-subject delete cascades
// here (the subject-erasure seam — ADR 0020 / 0018). Module-load once per process.
// NAMED (not an anonymous arrow) so `eraseSubject`'s `failedFeatures` can name
// the feature an operator has to escalate about (CN-SP-6).
async function eraseSubjectAnalytics(tenantId: string, subjectKey: string): Promise<void> {
  const outcome = await deleteSubjectEvents(tenantId, subjectKey);
  // ANL-2 — an erasure that could not delete what it targeted MUST NOT report
  // success. Throwing is how this seam reports failure: `eraseSubject` counts
  // the eraser as failed, `consentService.deleteSubject` then records the
  // governance decision as `erasure_partial`/`deny` instead of a green receipt.
  // A key that simply MATCHES NOTHING is a no-op, not a failure — that is the
  // normal case for a key from another identity space (see `SubjectEraser`).
  if (outcome.failed > 0) {
    throw new OpenwopError(
      'internal_error',
      `analytics: ${outcome.failed} event row(s) targeted for erasure were not deleted.`,
      500,
      {},
    );
  }
}
registerSubjectEraser(eraseSubjectAnalytics);

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSubjectAnalytics`, matched by
 * the SAME `subjectEventTargets` the eraser deletes through:
 *  - `analyticsEvents`: each behavioural event recorded for the person in this
 *    tenant: type, page path, name, time, session key, referrer, UTM and ad click
 *    ids, the experiment variant they were shown, and the event props.
 * Left out: the daily visitor hash (a derived identifier) and the `owx`
 * email-click token (a server-side credential for the click lane). Read only.
 */
export async function exportSubjectAnalytics(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const out = [...(await subjectEventTargets(tenantId, subjectKey)).targets.values()]
    .sort((a, b) => a.ts.localeCompare(b.ts) || a.eventId.localeCompare(b.eventId))
    .map((e) => ({
      ...toEventView(e),
      ...(e.clickIds !== undefined ? { clickIds: e.clickIds } : {}),
      ...(e.experiment !== undefined ? { experiment: { id: e.experiment.id, variant: e.experiment.variant } } : {}),
      // ADR 1276 D1 — held about the person on the same row, so it is in their copy
      // (review of #7242: `toEventView` names its fields, and these were not among them).
      ...(e.device !== undefined ? { device: e.device } : {}),
      ...(e.country !== undefined ? { country: e.country } : {}),
    }));
  return out.length ? { analyticsEvents: out } : {};
}
registerSubjectExporter(exportSubjectAnalytics, { mirrors: ['eraseSubjectAnalytics'] });

// ADR 0077 P3 — time-based retention. Analytics events are session/behavior data
// (confidential-pii). Delete this tenant's events older than the cutoff. No-op on a
// falsy tenant (fail-closed — never a cross-tenant/global purge).
registerRetentionPurger({
  feature: 'analytics',
  dryRun: 'rows-by-age',
  async purge(tenantId, classification, cutoffIso) {
    if (!tenantId || classification !== 'confidential-pii') return 0;
    // Analytics ages on `ts` (event time); map it onto the helper's `updatedAt` slot.
    const outcome = await purgeRowsByAge('analytics', await events.listForTenantIndexed(tenantId), tenantId, cutoffIso,
      (e) => ({ tenantId: e.tenantId, updatedAt: e.ts, id: e.eventId }),
      (id) => events.delete(id));
    // ADR 0949 P2a — experiment results over these events must know some are
    // gone (the CDP purger's watermark, ADR 0949 P1b).
    if (outcome.deleted > 0) await advanceRetentionWatermark(tenantId, cutoffIso);
    return outcome;
  },
});

/** ADR 0949 P2a — per tenant, the newest retention cutoff that deleted events.
 *  A subject erasure is not recorded: it removes one person, not a time range. */
const watermarks = new DurableCollection<{ tenantId: string; purgedBefore: string }>(
  'analytics:retention-watermark', (w) => w.tenantId, undefined, (w) => w.tenantId,
);
declareCollection('analytics:retention-watermark', { // ADR 1169 P2
  owner: 'analytics', description: 'Per tenant, the newest retention cutoff that deleted analytics events, so experiment results know some are gone', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'one row per tenant, advanced in place and never deleted' },
});

async function advanceRetentionWatermark(tenantId: string, cutoffIso: string): Promise<void> {
  const cur = await watermarks.get(tenantId);
  if (!cur || cur.purgedBefore < cutoffIso) await watermarks.put({ tenantId, purgedBefore: cutoffIso });
}

/** Events recorded before this instant may have been purged (null: none were). */
export async function analyticsEventsRetainedSince(tenantId: string): Promise<string | null> {
  return (await watermarks.get(tenantId))?.purgedBefore ?? null;
}

/**
 * Campaign Studio ANL-06 — the tracking check: has each kind of signal ever arrived
 * for this org, and when did the last one? Three kinds this store can prove:
 *   - `pageview`  a page view from the beacon;
 *   - `form`      a stored form submission (`form.submitted`, server-recorded);
 *   - `purchase`  a paid order (`commerce.order.paid`, server-recorded).
 * The beacon refuses the two server-recorded names (`isServerRecordedEvent`), so a
 * form or purchase line cannot be faked from a browser. Ad-platform events are not
 * in this store and are not judged here.
 *
 * `lastAt` null means none is RETAINED, which is "never" only when `retainedSince` is
 * null too; otherwise older events were purged and the answer is "none since then".
 */
export type TrackingSignal = 'pageview' | 'form' | 'purchase';
export interface TrackingCheck {
  signals: Array<{ signal: TrackingSignal; lastAt: string | null; count: number }>;
  retainedSince: string | null;
}

const signalOf = (e: Pick<AnalyticsEvent, 'type' | 'name'>): TrackingSignal | null => {
  if (e.type === 'pageview') return 'pageview';
  if (e.type !== 'conversion' || !e.name) return null;
  const key = eventNameKey(e.name);
  return key === FORM_SUBMITTED_EVENT ? 'form' : key === ORDER_PAID_EVENT ? 'purchase' : null;
};

/** The fold, pure: one line per signal, always all three, in a fixed order. */
export function foldTrackingCheck(rows: readonly Pick<AnalyticsEvent, 'type' | 'name' | 'ts'>[]): TrackingCheck['signals'] {
  const acc: Record<TrackingSignal, { lastAt: string | null; count: number }> = {
    pageview: { lastAt: null, count: 0 }, form: { lastAt: null, count: 0 }, purchase: { lastAt: null, count: 0 },
  };
  for (const e of rows) {
    const signal = signalOf(e);
    if (!signal) continue;
    const a = acc[signal];
    a.count += 1;
    if (a.lastAt === null || e.ts > a.lastAt) a.lastAt = e.ts;
  }
  return (['pageview', 'form', 'purchase'] as const).map((signal) => ({ signal, ...acc[signal] }));
}

export async function trackingCheck(tenantId: string, orgId: string): Promise<TrackingCheck> {
  const orgRows = (await events.listForTenantIndexed(tenantId)).filter((e) => e.orgId === orgId);
  return { signals: foldTrackingCheck(orgRows), retainedSince: await analyticsEventsRetainedSince(tenantId) };
}

/** Test-only: clear the event store. */
export async function __resetAnalyticsStore(): Promise<void> { await events.__clear(); }
/** Test-only: seed a row the INGEST path can no longer produce (a pre-ADR 0651 D3
 *  client-claimed stamp, a back-dated `ts` for the retention purger). Never routed. */
export async function __putRawEventForTests(e: AnalyticsEvent): Promise<void> { await events.put(e); }

// ─────────────────── ADR 1276 D3 (ANL-03) — one page's breakdowns ───────────────────

/** A visit ends after this long with no event from the visitor (the usual web session). */
const VISIT_GAP_MS = 30 * 60 * 1000;
/** Rows per dimension; the rest are summed into `otherViews`. */
const BREAKDOWN_ROWS = 20;

export interface BreakdownRow { value: string; views: number; visitors: number; experimentId?: string }
export interface BreakdownDimension { rows: BreakdownRow[]; otherViews: number }
export interface PageBreakdown {
  path: string;
  views: number;
  /** Distinct visitors with a key (the persistent visitor key, else the daily hash). */
  visitors: number;
  /** Views with neither: counted in `views`, never as a visitor. */
  viewsWithoutVisitor: number;
  source: BreakdownDimension;
  device: BreakdownDimension;
  location: BreakdownDimension;
  variant: BreakdownDimension;
  visitorType: BreakdownDimension;
}

const CLICK_SOURCE: Record<keyof ClickIds, string> = {
  gclid: 'google / cpc', fbclid: 'facebook / paid', ttclid: 'tiktok / paid', li_fat_id: 'linkedin / paid',
};

/** The source an event itself names: its tags, an ad click id, or an outside referrer. */
function ownSourceOf(e: AnalyticsEvent): string | undefined {
  if (e.utm?.source) return e.utm.medium ? `${e.utm.source} / ${e.utm.medium}` : e.utm.source;
  for (const k of Object.keys(CLICK_SOURCE) as Array<keyof ClickIds>) if (e.clickIds?.[k]) return CLICK_SOURCE[k];
  if (e.referrer) {
    try { return `${new URL(e.referrer).hostname.replace(/^www\./, '')} / referral`; } catch { return undefined; }
  }
  return undefined;
}

/**
 * ADR 1276 D3 — one page's views over the window, broken down by source, device,
 * location, variant and new or returning visitor. Read from the stored rows on each
 * request (no derived store, ADR 0956's reason).
 *
 * - **Source** is the VISIT's: a page view that names none (a second page of the visit)
 *   takes the source of the visit it belongs to, so one arrival from an ad is not split
 *   into one ad view and several "direct" ones. A visit with no source is `(direct)`.
 * - **New or returning** needs the persistent visitor key: a view is `returning` when the
 *   same key had an earlier visit (a gap of more than 30 minutes), in any of the org's
 *   rows kept. A view with no key is `unknown`, never guessed.
 * - **Variant** counts only a variant the server derived (ADR 0651 D3); others are `none`.
 * - **Device** and **location** are what ingest stored, `unknown` on older rows.
 */
export async function pageBreakdown(tenantId: string, orgId: string, path: string, days: number | undefined): Promise<PageBreakdown> {
  const since = sinceIsoForDays(days);
  const orgRows = (await events.listForTenantIndexed(tenantId)).filter((e) => e.orgId === orgId);
  orgRows.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  // Each event's visit source and whether its visitor was seen before, from one pass
  // over every kept row of the org in time order.
  const lastSeen = new Map<string, number>();
  const visitSource = new Map<string, string>();
  const visitsOf = new Map<string, number>();
  const sourceOf = new Map<AnalyticsEvent, string>();
  const returningOf = new Map<AnalyticsEvent, boolean>();
  for (const e of orgRows) {
    const key = e.sessionKey;
    const at = Date.parse(e.ts);
    if (!key) { sourceOf.set(e, ownSourceOf(e) ?? '(direct)'); continue; }
    const prev = lastSeen.get(key);
    const newVisit = prev === undefined || at - prev > VISIT_GAP_MS;
    const own = ownSourceOf(e);
    if (own) visitSource.set(key, own);
    else if (newVisit) visitSource.set(key, '(direct)');
    sourceOf.set(e, visitSource.get(key) ?? '(direct)');
    // Returning: this event belongs to the visitor's second visit or later (a long
    // single visit never turns into a returning one partway through).
    if (newVisit) visitsOf.set(key, (visitsOf.get(key) ?? 0) + 1);
    returningOf.set(e, (visitsOf.get(key) ?? 1) > 1);
    lastSeen.set(key, at);
  }
  const views = orgRows.filter((e) => e.type === 'pageview' && e.path === path && (!since || e.ts >= since));
  const tally = () => new Map<string, { views: number; visitors: Set<string>; experimentId?: string }>();
  const dims = { source: tally(), device: tally(), location: tally(), variant: tally(), visitorType: tally() };
  const allVisitors = new Set<string>();
  let withoutVisitor = 0;
  const add = (m: ReturnType<typeof tally>, value: string, visitor: string | undefined, experimentId?: string): void => {
    const k = experimentId ? `${experimentId}\u0000${value}` : value;
    const row = m.get(k) ?? { views: 0, visitors: new Set<string>(), ...(experimentId ? { experimentId } : {}) };
    row.views += 1;
    if (visitor) row.visitors.add(visitor);
    m.set(k, row);
  };
  for (const e of views) {
    const visitor = e.sessionKey ? `k:${e.sessionKey}` : e.visitorHash ? `h:${e.visitorHash}` : undefined;
    if (visitor) allVisitors.add(visitor); else withoutVisitor += 1;
    add(dims.source, sourceOf.get(e) ?? '(direct)', visitor);
    add(dims.device, e.device ?? 'unknown', visitor);
    add(dims.location, e.country ?? 'unknown', visitor);
    if (e.experiment?.derived) add(dims.variant, e.experiment.variant, visitor, e.experiment.id);
    else add(dims.variant, 'none', visitor);
    add(dims.visitorType, e.sessionKey ? (returningOf.get(e) ? 'returning' : 'new') : 'unknown', visitor);
  }
  const finish = (m: ReturnType<typeof tally>): BreakdownDimension => {
    const rows = [...m.entries()].map(([k, r]) => ({
      value: r.experimentId ? k.slice(r.experimentId.length + 1) : k, views: r.views, visitors: r.visitors.size,
      ...(r.experimentId ? { experimentId: r.experimentId } : {}),
    })).sort((a, b) => b.views - a.views || a.value.localeCompare(b.value));
    return { rows: rows.slice(0, BREAKDOWN_ROWS), otherViews: rows.slice(BREAKDOWN_ROWS).reduce((n, r) => n + r.views, 0) };
  };
  return {
    path, views: views.length, visitors: allVisitors.size, viewsWithoutVisitor: withoutVisitor,
    source: finish(dims.source), device: finish(dims.device), location: finish(dims.location),
    variant: finish(dims.variant), visitorType: finish(dims.visitorType),
  };
}

/** ADR 1227 P5 (PRV-7) — one export page of the analytics events, through the tenant index with
 *  the tenant re-checked on every row. Read only. */
export async function exportAnalyticsEventsPage(tenantId: string, after: string | undefined, limit: number): Promise<{ items: AnalyticsEvent[]; lastId?: string }> {
  const got = await events.listForTenantIndexedPage(tenantId, { limit, ...(after !== undefined ? { afterId: after } : {}) });
  return { items: got.items.filter((r) => r.tenantId === tenantId), ...(got.lastId ? { lastId: got.lastId } : {}) };
}
