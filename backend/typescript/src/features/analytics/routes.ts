/**
 * Analytics feature routes (host-extension, ADR 0018).
 *   Public beacon (unauthed):  POST /v1/host/openwop-app/public-analytics/:orgId/collect
 *   Authed (org-scoped, RBAC):  GET  /v1/host/openwop-app/analytics/orgs/:orgId/{summary,events}
 * The public prefix is on PUBLIC_PATH_PREFIXES (auth.ts). The beacon is
 * consent-gated through the ADR 0020 helper (one consent rule — which is PERMISSIVE when the `consent` feature is off, the default; ADR 0651 D4) and relies on the
 * global per-IP rate-limit middleware for abuse control.
 */

import type { Request } from 'express';
import { HEAT_SOURCES, type HeatSource } from './heatSource.js';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { authorizeOrgScope, requireTenantScope } from '../featureRoute.js';
import { checkEntitlement } from '../../host/entitlementSeam.js';
import { resolveOne, resolveToggle } from '../../host/featureToggles/service.js';
import { getOrg } from '../../host/accessControlService.js';
import { visitorConsentContextOf, analyticsConsentAllows } from './consentGate.js';
import { BUILT_IN_DEFINITIONS, EVENT_CATEGORIES, LIMITS as EVENT_DEFINITION_LIMITS, checkEvent, countProblem, customerDataEventTypes, definitionVersions, getSettings as getEventDefinitionSettings, listDefinitions, problemSummary, retireDefinition, saveDefinition, setStrict, type EventCheck } from './eventDefinitions.js';
import { eventNameKey } from '../../host/eventNameKey.js';

/** AN-G1 — the reporting window from `?days=`. Bounded and fail-open-to-all-time:
 *  an absent or unparseable value keeps the previous behaviour exactly, so an
 *  older client (or a bookmarked URL) sees no change. */
const WINDOW_DAYS = new Set([7, 30, 90]);
function windowDaysFor(req: Request): number | undefined {
  const raw = typeof req.query.days === 'string' ? Number(req.query.days) : NaN;
  return WINDOW_DAYS.has(raw) ? raw : undefined;
}
function windowFor(req: Request): string | undefined {
  return sinceIsoForDays(windowDaysFor(req));
}
import { FORM_SUBMITTED_EVENT, isServerRecordedEvent, recordEvent, listEvents, summarizeForReport, sinceIsoForDays, trendForDays, toEventView, trackingCheck, pageBreakdown } from './analyticsService.js';
import { pageSpeed, SPEED_DEVICES, type SpeedDevice } from './pageSpeed.js';
import { aiVisits } from './aiVisits.js';
import { recordNav, navReport } from './navTelemetryService.js';
import { notePaywallEvent, isValidPaywallEvent, type PaywallEventInput } from '../../host/paywallFunnel.js';
import { visitorHashFor } from './visitorIdentity.js';
import { gzipSync } from 'node:zlib';
import {
  HEATMAPS_TOGGLE, SESSION_REPLAY_TOGGLE, REPLAY_DEFAULT_RETENTION_DAYS, replayStorageStatus,
  listReplaySessionsForOrg, putReplayChunk, readReplayChunkForViewer, isReplayOrgEligible, setReplayOrgEligibility,
  assertReplaySessionKey, readReplayOrgFences,
} from './replayStore.js';
import { decodeReplayEventsGzip, ReplayEventFormatError } from './replayEvents.js';
import { recordHeat, countBotBatch, listHeatPages, readHeatmap, withholdSmallMap, DEVICE_CLASSES, type DeviceClass } from './heatStore.js';
import { parseHeatBatch, normalizePageKey, heatmapsEnabled } from './heatIngest.js';
import { recordFormBehavior, readFormBehavior } from './formBehavior.js';
import { readCountableFormFields } from '../../host/formFieldReader.js';
import { heatPageVersions, heatVersionKnown, resolveHeatSections } from '../../host/heatSectionResolver.js';
import { deviceClassOf, isAutomatedTraffic } from './botTraffic.js';
import { visitorRegionOf } from '../consent/visitorRegion.js';
import { countExcludedAutomated, excludedAutomatedSince } from './excludedTraffic.js';
import { liveVisitors } from './liveVisitors.js';
import { offeredVisitorChoices } from '../consent/consentService.js';
import { resolveExperimentStamp } from './experimentStampResolver.js';
import { analyticsQuery, AnalyticsBudgetError, AnalyticsBusyError, AnalyticsDeadlineError, AnalyticsEngineUnavailableError, AnalyticsRangeError } from '../../host/analytics/analyticsQuery.js';
import { readAnalyticsExportState } from '../../host/analytics/analyticsExporter.js';
const FEATURE = { toggleId: 'analytics', label: 'Analytics' };
/** Most paywall events one beacon may carry (a page shows a handful of locks). */
const PAYWALL_BATCH_MAX = 50;
const ORG = '/host/openwop-app/analytics/orgs/:orgId';
const PUB = '/host/openwop-app/public-analytics';

// ANL-7 — per-org beacon budget (fixed 60 s window, per instance). Env-tunable
// like the IP limiter; `0` disables. Reset for tests via the exported helper.
// Read per call (cheap) so an operator's env change and a test's shrink both take
// effect without a re-import; `0` disables.
function orgBeaconPerMin(): number { const n = Number(process.env.OPENWOP_ANALYTICS_BEACON_ORG_REQS_PER_MIN ?? 600); return Number.isFinite(n) && n >= 0 ? n : 600; }
const orgBeaconWindows = new Map<string, { windowStart: number; count: number }>();
function takeOrgBeaconBudget(orgId: string, now = Date.now()): boolean {
  const limit = orgBeaconPerMin();
  if (limit === 0) return true;
  const w = orgBeaconWindows.get(orgId);
  if (!w || now - w.windowStart >= 60_000) { orgBeaconWindows.set(orgId, { windowStart: now, count: 1 }); return true; }
  if (w.count >= limit) return false;
  w.count += 1; return true;
}
/** Test affordance — never routed. */
export function __resetOrgBeaconBudgetForTests(): void { orgBeaconWindows.clear(); }

export function registerAnalyticsRoutes(deps: RouteDeps): void {
  const { app } = deps;
  // ADR 0419 — gate on the tenant's plan/bundle entitlement at the ONE authz choke
  // (the commerce precedent). No-op unless an operator narrows OPENWOP_BILLING_PLAN_FEATURES
  // with billing on; an active `crm`-bundle grant re-includes `analytics`.
  // NOTE: the ADR 0419 CENTRAL gate (`requireFeatureEnabled`, which authorizeOrgScope
  // calls) now ALSO enforces this — kept here as deliberate defense-in-depth on a
  // revenue path (a central-gate regression must not silently un-paywall), not churn.
  const authz = async (req: Request, scope: 'workspace:read') => {
    const ctx = await authorizeOrgScope(req, FEATURE, scope);
    await checkEntitlement(req, FEATURE.toggleId);
    return ctx;
  };

  // org → tenant, gated on the org-tenant's `analytics` toggle (uniform 404).
  const resolvePublicTenant = async (orgId: string): Promise<string> => {
    const notFound = (): never => { throw new OpenwopError('not_found', 'Not found.', 404, {}); };
    const org = await getOrg(orgId);
    if (!org) return notFound();
    // ADR 0819 §1 opt-out — a PUBLIC lane (tenant from the resource): ADR 0419 never paywalls a shopper/visitor on the operator's plan.
    const a = await resolveToggle(FEATURE.toggleId, { tenantId: org.tenantId });
    if (!a || !a.enabled) return notFound();
    return org.tenantId;
  };

  // ───────────────────────── public beacon ───────────────────────────────────
  app.post(`${PUB}/:orgId/collect`, async (req, res, next) => {
    try {
      const tenantId = await resolvePublicTenant(req.params.orgId);
      // ANL-7 / ANL-19 — a per-ORG write budget. The per-IP limiter is the only
      // abuse control an unauthenticated beacon otherwise has, and the public
      // renderer is an assignment oracle (`vk` is client-chosen), so the honest
      // control on stamp/conversion flooding is a budget on the SITE, not the
      // caller. Per-instance fixed window, like the IP limiter; a 429 is fine to
      // reveal AFTER the org resolved (the uniform 404 covers unknown/toggle-off).
      if (!takeOrgBeaconBudget(req.params.orgId)) {
        res.status(429).set('Retry-After', '60').json({ error: 'rate_limited', message: 'analytics beacon budget for this site is exhausted; retry in a minute' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      // ADR 0236 correction 2026-12-15 — the server records these itself; a post here
      // would be anyone's claim of a sale or a lead.
      if (isServerRecordedEvent(body.name)) {
        throw new OpenwopError('validation_error', 'This event is recorded by the server and cannot be sent to the beacon.', 400, { field: 'name' });
      }
      const subjectKey = typeof body.sessionKey === 'string' ? body.sessionKey : '';
      // ADR 0857 D3 — the visitor's consent-lane token, when the caller carries
      // one. Validated FIRST, outside the outage catch below, so an invalid token
      // is its own typed 400 and never reads as a consent-store 503.
      // ADR 0860 D3 — plus the request's region, for a visitor with no record.
      const visitorCtx = visitorConsentContextOf(req, tenantId, body.consentToken);
      // Consent gate (ADR 0020) — the ONE helper; honest 202 when analytics is
      // not consented (no error, simply not recorded).
      let consented: boolean;
      try { consented = await analyticsConsentAllows(tenantId, subjectKey, visitorCtx); }
      catch (err) { throw new OpenwopError('consent_unreadable', 'The consent store could not be read; the event was not recorded. Retry.', 503, { cause: String(err) }); } // ADR 0657 D5 — an outage is a 503, never a 500
      if (!consented) { res.status(202).json({ recorded: false, reason: 'consent' }); return; }
      // Campaign Studio ANL-16 — a bot, crawler, AI fetcher or automation is not a
      // visitor: nothing is recorded (no pageview, visitor or experiment unit), and the
      // day's excluded count goes up so the page can say how many were left out. After
      // the consent decision on purpose: an unconsented caller leaves no trace here either.
      if (isAutomatedTraffic(typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined, body.automation === true)) {
        await countExcludedAutomated(tenantId, req.params.orgId);
        res.status(202).json({ recorded: false, reason: 'automated' });
        return;
      }
      // ADR 0569 — SERVER-computed cookieless visitor hash (daily-rotating
      // salt; raw IP/UA never persisted). Undefined when the tenant's
      // `analytics-visitor-identity` toggle is off ⇒ counts only.
      // ADR 1282 (ANL-01) — a named event is checked against the site's event list.
      // Unlisted, retired or mismatched events are counted for the list's screen; a
      // workspace in strict mode refuses them. A check that cannot read the list never
      // blocks an event (an outage must not lose visitor data).
      if (typeof body.name === 'string' && body.name.trim()) {
        let check: EventCheck = { outcome: 'ok', strict: false };
        try {
          const props = body.props && typeof body.props === 'object' && !Array.isArray(body.props) ? body.props as Record<string, unknown> : undefined;
          check = await checkEvent(tenantId, req.params.orgId, body.name, props);
        } catch { /* fail open: recorded as before */ }
        if (check.outcome !== 'ok') {
          await countProblem(tenantId, req.params.orgId, body.name, check, check.strict);
          if (check.strict) {
            throw new OpenwopError('validation_error', check.outcome === 'mismatch'
              ? 'This event does not match its definition in the site\'s event list.'
              : check.outcome === 'retired' ? 'This event is retired in the site\'s event list.' : 'This event is not in the site\'s event list.', 400, {
              field: 'name', reason: `event_${check.outcome}`, ...(check.missing ? { missing: check.missing } : {}), ...(check.wrongType ? { wrongType: check.wrongType } : {}),
            });
          }
        }
      }
      const visitorHash = await visitorHashFor(tenantId, req.params.orgId, req);
      // ADR 1276 D1 (ANL-03) — the device class and country, read by the server here
      // (never from the body) and stored as the class and the code only.
      const device = deviceClassOf(typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined);
      const country = visitorRegionOf(req)?.country;
      const e = await recordEvent({ tenantId, orgId: req.params.orgId, raw: body, ...(visitorHash ? { visitorHash } : {}), ...(device ? { device } : {}), ...(country ? { country } : {}) });
      res.status(201).json({ recorded: true, eventId: e.eventId });
    } catch (err) { next(err); }
  });

  // ───────────────────────── behavior capture (ADR 0951 P1) ──────────────────
  // Whether this site collects heat data. Not visitor-specific (the visitor's own
  // consent is decided per batch, server-side), so it is publicly cacheable. The
  // capture script asks only after the visitor's analytics decision allows it.
  app.get(`${PUB}/:orgId/capture-config`, async (req, res, next) => {
    try {
      const tenantId = await resolvePublicTenant(req.params.orgId);
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json({ heatmaps: await heatmapsEnabled(tenantId) });
    } catch (err) { next(err); }
  });

  // D3 — batched heat events. EVERY outcome that is not a malformed request is the
  // same `204` (consent refused, heat maps off, bot, page cap, recorded), so the
  // lane is not an oracle for anyone's consent or the org's settings. The
  // `sessionKey` is read for the consent decision and the experiment arm only and
  // is never stored (heatStore.ts).
  app.post(`${PUB}/:orgId/heat`, async (req, res, next) => {
    try {
      const orgId = req.params.orgId;
      const tenantId = await resolvePublicTenant(orgId);
      if (!takeOrgBeaconBudget(orgId)) {
        res.status(429).set('Retry-After', '60').json({ error: 'rate_limited', message: 'analytics beacon budget for this site is exhausted; retry in a minute' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const batch = parseHeatBatch(body); // typed 400 on a malformed batch
      const sessionKey = typeof body.sessionKey === 'string' ? body.sessionKey : '';
      const visitorCtx = visitorConsentContextOf(req, tenantId, body.consentToken);
      if (!(await heatmapsEnabled(tenantId))) { res.status(204).end(); return; }
      let consented: boolean;
      try { consented = await analyticsConsentAllows(tenantId, sessionKey, visitorCtx); }
      catch (err) { throw new OpenwopError('consent_unreadable', 'The consent store could not be read; nothing was recorded. Retry.', 503, { cause: String(err) }); }
      if (!consented) { res.status(204).end(); return; }
      let arm = '';
      if (batch.experimentId && sessionKey) {
        const outcome = await resolveExperimentStamp(tenantId, orgId, batch.experimentId, sessionKey);
        if (outcome.ok) arm = `${outcome.id}/${outcome.variant}`;
      }
      // ADR 1279 — a version is kept only when the page has stored it: a stale or
      // forged number is recorded as no version, never under a layout nobody saw.
      const version = batch.version !== undefined && (await heatVersionKnown(tenantId, orgId, batch.pageKey, batch.version)) ? batch.version : undefined;
      const target = { tenantId, orgId, pageKey: batch.pageKey, arm, ...(batch.source ? { source: batch.source } : {}), device: batch.device, now: new Date(), ...(version !== undefined ? { version } : {}) };
      if (isAutomatedTraffic(typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined, batch.automation)) {
        await countBotBatch(target);
      } else {
        await recordHeat(target, batch.events);
        // ADR 1322 D1 — each form's counts, kept only for the form's countable keys.
        if (batch.forms.length > 0) {
          await recordFormBehavior({ tenantId, orgId, device: batch.device, now: target.now }, batch.forms, async (formId) => {
            const fields = await readCountableFormFields(tenantId, orgId, formId);
            return fields ? { formId, fieldKeys: new Set(fields.map((f) => f.key)) } : null;
          });
        }
      }
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // ADR 0951 D3/P2 — one masked recording chunk. The body is the client's gzipped
  // geometry chunk (base64). The server decodes it through the closed P2.1 format
  // and stores ONLY the re-encoded validated result, never the client's bytes.
  // Every refusal that is not a malformed request (replay off, no grant, not
  // sampled, daily limit, session length, bot) is the same `{recorded:false}`:
  // the recorder stops, and the lane says nothing about why. The subject is the
  // consent token's `visitor:` subject; a chunk without one records nothing.
  const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  app.post(`${PUB}/:orgId/replay/:sessionId/chunk`, async (req, res, next) => {
    try {
      const { orgId, sessionId } = req.params;
      const tenantId = await resolvePublicTenant(orgId);
      if (!SESSION_ID_RE.test(sessionId)) throw new OpenwopError('validation_error', 'Invalid session id.', 400, { field: 'sessionId' });
      if (!takeOrgBeaconBudget(orgId)) {
        res.status(429).set('Retry-After', '60').json({ error: 'rate_limited', message: 'analytics beacon budget for this site is exhausted; retry in a minute' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const index = body.index;
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
        throw new OpenwopError('validation_error', '`index` must be a non-negative integer.', 400, { field: 'index' });
      }
      if (typeof body.content !== 'string' || body.content.length === 0) {
        throw new OpenwopError('validation_error', '`content` must be the base64 gzip chunk.', 400, { field: 'content' });
      }
      const visitorCtx = visitorConsentContextOf(req, tenantId, body.consentToken);
      // P2 review #8: bounded like a subject key (a malformed request, not a refusal).
      if (body.sessionKey !== undefined && body.sessionKey !== '') assertReplaySessionKey(body.sessionKey);
      const sessionKey = typeof body.sessionKey === 'string' && body.sessionKey ? body.sessionKey : undefined;
      const skip = (): void => { res.status(202).json({ recorded: false }); };
      // Cheap refusals first: no decompression work for a caller with no consent token, or a bot.
      if (!visitorCtx.tokenSubject) return skip();
      if (isAutomatedTraffic(typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined, body.automation === true)) return skip();
      // P2 review #9: then the org fences (storage configured, attestation, replay
      // on), still before the gunzip and parse, and as the same uniform refusal.
      const fences = await readReplayOrgFences(tenantId, orgId);
      if (!fences) return skip();
      let events;
      try { events = decodeReplayEventsGzip(Buffer.from(body.content, 'base64')); }
      catch (err) {
        if (err instanceof ReplayEventFormatError) throw new OpenwopError('validation_error', 'The recording chunk is not in the accepted format.', 400, { field: 'content' });
        throw err;
      }
      const now = new Date().toISOString();
      try {
        await putReplayChunk({
          tenantId, orgId, sessionId, subjectKey: visitorCtx.tokenSubject, ...(sessionKey ? { sessionKey } : {}),
          pageIds: [], startedAt: now, updatedAt: now, durationMs: 0, bytes: 0, chunkCount: 0, flags: {},
        }, index, gzipSync(Buffer.from(JSON.stringify(events))).toString('base64'), fences);
      } catch (err) {
        const status = (err as { httpStatus?: unknown }).httpStatus;
        if (err instanceof OpenwopError && (status === 409 || status === 429)) return skip();
        throw err;
      }
      res.status(202).json({ recorded: true });
    } catch (err) { next(err); }
  });

  // ───────────────────────── authed reporting ────────────────────────────────
  app.get(`${ORG}/summary`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const days = windowDaysFor(req);
      // AN-G3 — the prior period of EQUAL length (e.g. days=30 → [-60d, -30d)),
      // so the page can say "+12% vs prior 30 days". All-time has no prior
      // period, so `comparison` is simply absent (additive; older clients and
      // the all-time window see the previous response shape exactly).
      // R2 AN-SP-4 — ONE indexed scan for both windows (was two full scans);
      // ANL-UX-2/4 — and for the org's lifetime facts, at no extra scan.
      const { summary, prior, lifetime } = await summarizeForReport(tenantId, orgId, days);
      // ANL-16 — automated visits left out of `summary` over the same window (by UTC day).
      const excludedAutomated = await excludedAutomatedSince(tenantId, orgId, sinceIsoForDays(days));
      res.json({
        summary,
        excludedAutomated,
        // ANL-UX-2 — the beacon-ever-recorded signal the page had to invent.
        // ADDITIVE and OMITTED when this org has never recorded anything, which
        // an older client simply ignores.
        ...(lifetime.firstEventAt ? { firstEventAt: lifetime.firstEventAt } : {}),
        // ANL-UX-2 R2 — the ABSENCE GUARD. The line above used to claim absence
        // means "never, not an old backend that did not send it" — but that is
        // only true from the SERVER's side. A client cannot tell the two apart
        // from an omitted field, so a NEW SPA against an OLDER backend (or a
        // stale cached summary) shows "analytics is not installed" to a tenant
        // with real history — the exact inverse of the claim ANL-UX-2 removed.
        // `lifetime` is therefore ALWAYS present on a backend that knows the
        // answer; its own absence is the "unknown" the client must not read as
        // "never". Same object the ANL-UX-3/4 fields come from.
        lifetime: {
          ...(lifetime.firstEventAt ? { firstEventAt: lifetime.firstEventAt } : {}),
          ...(lifetime.uniqueVisitorsSince ? { uniqueVisitorsSince: lifetime.uniqueVisitorsSince } : {}),
        },
        ...(days !== undefined && prior
          ? {
              comparison: {
                days,
                total: prior.total,
                sessions: prior.sessions,
                pageviews: prior.byType.pageview,
                conversions: prior.byType.conversion,
                // ANL-UX-3 — STILL conditional, deliberately: an absent prior
                // measurement must stay absent on the wire so the client can
                // tell "did not exist" from "measured zero". The defect was the
                // client coalescing it to 0, not the omission.
                ...(prior.uniqueVisitors !== undefined ? { uniqueVisitors: prior.uniqueVisitors } : {}),
              },
            }
          : {}),
      });
    }
    catch (err) { next(err); }
  });

  // ADR 1276 D3 (Campaign Studio ANL-03) — one page's views broken down by source,
  // device, location, variant and new or returning visitor. Same access as the
  // summary (workspace:read in the org); the path is a pathname, as ingest stores it.
  app.get(`${ORG}/pages/breakdown`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const raw = typeof req.query.path === 'string' ? req.query.path : '';
      const path = raw.split(/[?#]/)[0] ?? '';
      if (!path.startsWith('/') || path.length > 512) {
        throw new OpenwopError('validation_error', 'path must be a page address starting with "/".', 400, { field: 'path' });
      }
      res.json(await pageBreakdown(tenantId, orgId, path, windowDaysFor(req)));
    } catch (err) { next(err); }
  });

  // ADR 1377 item 7 — speed by page for one kind of device (phones unless asked).
  app.get(`${ORG}/page-speed`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const device = req.query.device === undefined ? 'mobile' : req.query.device;
      if (typeof device !== 'string' || !(SPEED_DEVICES as readonly string[]).includes(device)) {
        throw new OpenwopError('validation_error', `Query \`device\` must be one of: ${SPEED_DEVICES.join(', ')}.`, 400, { field: 'device' });
      }
      res.json(await pageSpeed(tenantId, orgId, device as SpeedDevice, windowDaysFor(req)));
    } catch (err) { next(err); }
  });

  // ADR 1377 item 19 — visits from AI tools and hits of AI crawlers, by page.
  app.get(`${ORG}/ai-visits`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      res.json(await aiVisits(tenantId, orgId, windowDaysFor(req)));
    } catch (err) { next(err); }
  });

  // ADR 0951 P0 — behavior-capture status for the settings section. Read-only and
  // workspace:read: it reports whether each capability is on and, for session
  // replay, whether storage is configured ("not configured" fails closed — the
  // recorder is never served). No backend name or bucket leaves the host.
  // ADR 0951 P1 — heat maps are aggregate reads (workspace:read, D4), gated on the
  // sub-toggle with the same uniform 404 as a toggle-off feature.
  const requireHeatmaps = async (tenantId: string): Promise<void> => {
    if (!(await heatmapsEnabled(tenantId))) throw new OpenwopError('not_found', 'Heat maps are not enabled for this workspace.', 404, {});
  };
  // ADR 1322 D1 (BEH-06) — where a form loses people: counts and timing per field,
  // never content. Rides the heat-map toggle (same purpose and data class). Under 30
  // starts it returns the counts and the shortfall, and no field figures.
  app.get(`${ORG}/forms/:formId/behavior`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      await requireHeatmaps(tenantId);
      const formId = req.params.formId ?? '';
      const fields = /^[A-Za-z0-9_:-]{1,80}$/.test(formId) ? await readCountableFormFields(tenantId, orgId, formId) : null;
      if (!fields) throw new OpenwopError('not_found', 'Form not found.', 404, {});
      const deviceQ = typeof req.query.device === 'string' ? req.query.device : 'all';
      if (deviceQ !== 'all' && !(DEVICE_CLASSES as readonly string[]).includes(deviceQ)) {
        throw new OpenwopError('validation_error', `Query \`device\` must be one of: all, ${DEVICE_CLASSES.join(', ')}.`, 400, { field: 'device' });
      }
      const days = windowDaysFor(req) ?? 30;
      const view = await readFormBehavior({ tenantId, orgId, formId, days, device: deviceQ as DeviceClass | 'all', order: fields.map((f) => f.key) });
      // The server's own count of stored sends for the same days, shown beside the
      // browser's and never divided by it (the two are counted differently).
      const serverSubmitted = (await listEvents(tenantId, orgId, Number.MAX_SAFE_INTEGER, sinceIsoForDays(days)))
        .filter((e) => e.name === FORM_SUBMITTED_EVENT && e.props?.formId === formId).length;
      const labels = new Map(fields.map((f) => [f.key, f.label]));
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ ...view, serverSubmitted, fields: view.fields.map((f) => ({ ...f, label: labels.get(f.key) ?? f.key })) });
    } catch (err) { next(err); }
  });
  app.get(`${ORG}/heatmap/pages`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      await requireHeatmaps(tenantId);
      res.json({ pages: (await listHeatPages(tenantId, orgId)).map((p) => ({ pageKey: p.pageKey, firstSeen: p.firstSeen, lastSeen: p.lastSeen })) });
    } catch (err) { next(err); }
  });
  app.get(`${ORG}/heatmap`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      await requireHeatmaps(tenantId);
      const pageKey = typeof req.query.page === 'string' ? normalizePageKey(req.query.page) : null;
      if (!pageKey) throw new OpenwopError('validation_error', 'Query `page` is required: a page key from `heatmap/pages`.', 400, { field: 'page' });
      const deviceQ = typeof req.query.device === 'string' ? req.query.device : 'all';
      if (deviceQ !== 'all' && !(DEVICE_CLASSES as readonly string[]).includes(deviceQ)) {
        throw new OpenwopError('validation_error', `Query \`device\` must be one of: all, ${DEVICE_CLASSES.join(', ')}.`, 400, { field: 'device' });
      }
      const days = windowDaysFor(req) ?? 30;
      const arm = typeof req.query.arm === 'string' && req.query.arm ? req.query.arm.slice(0, 200) : undefined;
      // BEH-01 — where the visits came from; 'all' (or absent) is every source.
      const sourceQ = typeof req.query.source === 'string' && req.query.source !== 'all' ? req.query.source : undefined;
      if (sourceQ !== undefined && !(HEAT_SOURCES as readonly string[]).includes(sourceQ)) {
        throw new OpenwopError('validation_error', `Query \`source\` must be one of: all, ${HEAT_SOURCES.join(', ')}.`, 400, { field: 'source' });
      }
      // ADR 1279 (BEH-09) — one page version's visits, drawn on that version's layout.
      const versionQ = typeof req.query.version === 'string' && req.query.version ? req.query.version : undefined;
      const version = versionQ === undefined ? undefined : Number(versionQ);
      if (version !== undefined && (!/^\d{1,7}$/.test(versionQ!) || !Number.isInteger(version) || version < 1)) {
        throw new OpenwopError('validation_error', 'Query `version` must be a page version number from `versions`.', 400, { field: 'version' });
      }
      res.setHeader('Cache-Control', 'private, no-store');
      // BEH-18 — under the minimum, the counts are returned and the shapes are not.
      const [raw, stored] = await Promise.all([
        readHeatmap({ tenantId, orgId, pageKey, device: deviceQ as DeviceClass | 'all', days, ...(arm ? { arm } : {}), ...(sourceQ ? { source: sourceQ as HeatSource } : {}), ...(version !== undefined ? { version } : {}) }),
        heatPageVersions(tenantId, orgId, pageKey),
      ]);
      const view = withholdSmallMap(raw);
      // Each measured version with where its layout is kept; `versionId` is absent when
      // the page no longer stores that version (only the newest 50 are kept).
      const layouts = new Map((stored?.versions ?? []).map((v) => [v.version, v]));
      const versions = view.versions.map((v) => {
        const l = layouts.get(v.version);
        return { ...v, ...(l ? { versionId: l.versionId, ...(l.publishedAt ? { publishedAt: l.publishedAt } : {}) } : {}) };
      });
      const ids = new Set([...view.attention.map((a) => a.section), ...view.clicks.flatMap((c) => (c.cell.startsWith('s:') ? [c.cell.slice(2)] : []))]);
      // Every section now on the page comes back too (BEH-03), so a section with no
      // time recorded can be shown as such. With nothing measured there is nothing
      // to compare it with, and no names are read.
      res.json({
        ...view,
        versions,
        ...(stored ? { cmsPageId: stored.pageId } : {}),
        sections: await resolveHeatSections(tenantId, orgId, pageKey, [...ids], version),
      });
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/behavior/settings`, async (req, res, next) => {
    try {
      const { tenantId, orgId } = await authz(req, 'workspace:read');
      const on = async (id: string) => Boolean((await resolveOne(id, { tenantId }).catch(() => null))?.enabled);
      const [heatmaps, replay, consent] = await Promise.all([on(HEATMAPS_TOGGLE), on(SESSION_REPLAY_TOGGLE), on('consent')]);
      const storageConfigured = replayStorageStatus().configured;
      const recordingOffered = (await offeredVisitorChoices(tenantId, orgId)).includes('analytics.replay');
      const orgEligible = await isReplayOrgEligible(tenantId, orgId);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({
        heatmaps: { enabled: heatmaps },
        replay: {
          enabled: replay,
          storageConfigured,
          consentEnabled: consent,
          // The existing choice registry is also the capture-availability owner.
          // Storage and toggles alone cannot advertise an uninstalled recorder.
          available: recordingOffered && replay && storageConfigured && consent,
          // David 2026-10-28: health and finance clients are excluded. Nothing
          // records for this org until an owner/admin attests it is neither.
          orgEligible,
          retentionDays: REPLAY_DEFAULT_RETENTION_DAYS,
        },
      });
    } catch (err) { next(err); }
  });

  // The eligibility attestation: an owner/admin of THIS org says the client is not
  // in a health or finance category (true) or withdraws that (false, which fences
  // and then deletes the org's recordings). Same permission as playback
  // (`host:analytics:replay`, built-in owner/admin only, never a custom role):
  // attesting is the risky direction and is audited before it takes effect;
  // withdrawing only stops recording and deletes, so asking for MORE permission
  // to delete than to watch would make the protective act the harder one
  // (ADR 0951 P2 review #5).
  app.put(`${ORG}/replay/eligibility`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'host:analytics:replay');
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.notHealthOrFinance !== 'boolean') {
        throw new OpenwopError('validation_error', '`notHealthOrFinance` must be true or false.', 400, { field: 'notHealthOrFinance' });
      }
      await setReplayOrgEligibility(tenantId, orgId, body.notHealthOrFinance, user.userId);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ orgEligible: body.notHealthOrFinance });
    } catch (err) { next(err); }
  });

  // ADR 0951 P2.4 — the recordings list and one chunk, for owners/admins of the
  // EXACT org (`host:analytics:replay`, built-in admin/owner only). The list
  // carries no visitor identifier. Each chunk read goes through the audited
  // store path: audit before bytes, integrity, re-check after the fetch.
  app.get(`${ORG}/replay/sessions`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'host:analytics:replay');
      const cursor = typeof req.query.cursor === 'string' && req.query.cursor.length <= 200 ? req.query.cursor : undefined;
      const page = await listReplaySessionsForOrg(tenantId, orgId, cursor ? { cursor } : {});
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ sessions: page.sessions.map((r) => ({
        sessionId: r.sessionId, startedAt: r.startedAt, updatedAt: r.updatedAt, durationMs: r.durationMs,
        bytes: r.bytes, chunkCount: r.chunkCount, flags: r.flags,
      })), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) });
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/replay/sessions/:sessionId/chunks/:index`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'host:analytics:replay');
      const index = Number(req.params.index);
      const chunk = await readReplayChunkForViewer({ tenantId, orgId, sessionId: req.params.sessionId, chunkIndex: index, viewer: user.userId });
      // Re-validate on the way out: a stored chunk is served only as the closed format.
      const decoded = decodeReplayEventsGzip(Buffer.from(chunk.contentBase64, 'base64'));
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ chunkIndex: chunk.chunkIndex, version: decoded.version, events: decoded.events });
    } catch (err) { next(err); }
  });

  // ANL-13 — distinct visitors in the last few minutes. Read-scoped like every
  // other figure here; never cached (`no-store`), since a stale "right now" is wrong.
  app.get(`${ORG}/live`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      res.setHeader('cache-control', 'no-store');
      res.json(await liveVisitors(tenantId, orgId));
    } catch (err) { next(err); }
  });

  // R2 AN-R2-1 — the trend chart's aggregate. Windowed ONLY (the same
  // `?days=` allowlist as the summary); all-time has no meaningful buckets.
  // Campaign Studio ANL-06 — the tracking check: the last arrival of a page view, a
  // stored form submission and a paid order for this org. Aggregate, no visitor data.
  app.get(`${ORG}/tracking-check`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(await trackingCheck(tenantId, orgId));
    } catch (err) { next(err); }
  });

  // ADR 1282 (Campaign Studio ANL-01) — the event list: built-in, the workspace's own
  // (versioned), customer-data types (read-only), the strict setting and what the
  // site sent that the list did not cover. Editing needs write access; strict mode,
  // which makes the public intake refuse events, needs an admin.
  const EVENT_DEFS = `${ORG}/event-definitions`;
  app.get(EVENT_DEFS, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const [definitions, settings, problems, customerData] = await Promise.all([
        listDefinitions(tenantId, orgId), getEventDefinitionSettings(tenantId, orgId), problemSummary(tenantId, orgId), customerDataEventTypes(tenantId),
      ]);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({
        definitions, builtIn: BUILT_IN_DEFINITIONS, categories: EVENT_CATEGORIES, limits: EVENT_DEFINITION_LIMITS,
        customerData: customerData ?? [], customerDataUnavailable: customerData === null,
        strict: settings.strict, problems,
      });
    } catch (err) { next(err); }
  });
  app.get(`${EVENT_DEFS}/:nameKey/versions`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const versions = await definitionVersions(tenantId, orgId, eventNameKey(req.params.nameKey));
      if (!versions.length) throw new OpenwopError('not_found', 'No such event definition.', 404, {});
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ versions });
    } catch (err) { next(err); }
  });
  const writeDefs = async (req: Request) => {
    const ctx = await authorizeOrgScope(req, FEATURE, 'workspace:write');
    await checkEntitlement(req, FEATURE.toggleId);
    return ctx;
  };
  app.post(EVENT_DEFS, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await writeDefs(req);
      const b = (req.body ?? {}) as Record<string, unknown>;
      const def = await saveDefinition(tenantId, orgId, { name: b.name, category: b.category, description: b.description, props: b.props, expectedVersion: b.expectedVersion ?? 0 }, user.userId);
      res.status(201).json({ definition: def });
    } catch (err) { next(err); }
  });
  app.put(`${EVENT_DEFS}/:nameKey`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await writeDefs(req);
      const b = (req.body ?? {}) as Record<string, unknown>;
      const def = await saveDefinition(tenantId, orgId, { name: b.name, category: b.category, description: b.description, props: b.props, expectedVersion: b.expectedVersion }, user.userId, eventNameKey(req.params.nameKey));
      res.json({ definition: def });
    } catch (err) { next(err); }
  });
  app.post(`${EVENT_DEFS}/:nameKey/retire`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await writeDefs(req);
      const b = (req.body ?? {}) as Record<string, unknown>;
      const def = await retireDefinition(tenantId, orgId, eventNameKey(req.params.nameKey), b.expectedVersion, user.userId);
      res.json({ definition: def });
    } catch (err) { next(err); }
  });
  app.put(`${ORG}/event-definition-settings`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, FEATURE, 'host:members:manage');
      await checkEntitlement(req, FEATURE.toggleId);
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (typeof b.strict !== 'boolean') throw new OpenwopError('validation_error', '`strict` must be true or false.', 400, { field: 'strict' });
      res.json(await setStrict(tenantId, orgId, b.strict, user.userId));
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/trend`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const days = windowDaysFor(req);
      if (days === undefined) throw new OpenwopError('validation_error', '`days` is required for the trend (7, 30, or 90).', 400, { field: 'days' });
      res.json({ trend: await trendForDays(tenantId, orgId, days) });
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/events`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      // R2 AN-SP-5 — project internals out of the HTTP response: `tenantId` is
      // an implementation detail (the caller IS the tenant). (This line used to
      // say "the way the workflow surface always has" — the surface was the
      // leakier exit; ADR 0857 D2.)
      const rows = await listEvents(tenantId, orgId, 100, windowFor(req));
      // ANL-15 — project to the DECLARED client shape (`analyticsClient.ts`
      // `AnalyticsEvent`). Stripping only `tenantId` shipped `visitorHash`,
      // `clickIds` (cross-site ad identifiers), `owx` and the experiment stamp
      // to every `workspace:read` member — none rendered, all re-identifying.
      // ADR 0857 D2 — the projection now lives in ONE place, shared with the run surface.
      res.json({ events: rows.map(toEventView) });
    }
    catch (err) { next(err); }
  });

  // ── ADR 1192 (ANA-4) — event counts from the exported Parquet files, read by
  // the embedded engine in this process. Non-normative host extension: no wire
  // change.
  //
  // AUTHORITY (review M1). The outbox rows carry no org: run events take their
  // tenant from the run row, and a run is not org-keyed. So the counts are
  // TENANT-WIDE, and an org-scoped `workspace:read` would let a member of one
  // org read the activity of every org in the tenant. The route therefore
  // takes the org's usual gate (toggle + entitlement + `workspace:read`) AND
  // tenant-wide admin authority, `requireTenantScope('host:org:manage')`, the
  // scope the CDP event-schema route uses for the same tenant-wide reason.
  //
  // BOUNDED (review H1): 429 over the tenant's rate, 503 + Retry-After over
  // the process's concurrency or past the deadline, 422 over the byte budget,
  // 400 for a bad or too-wide range, 503 when the engine is not installed.
  app.get(`${ORG}/warehouse/event-counts`, async (req, res, next) => {
    try {
      const { tenantId } = await authz(req, 'workspace:read');
      await requireTenantScope(req, 'host:org:manage');
      const from = typeof req.query.from === 'string' ? req.query.from : '';
      const to = typeof req.query.to === 'string' ? req.query.to : '';
      try {
        const result = await analyticsQuery.eventCountsByTypeAndDay({ tenantId, from, to });
        res.setHeader('Cache-Control', 'private, no-store');
        // ADR 1226 D2 — always the warehouse here; `asOf` is the last export, and
        // closed days with fresh rollups were read from them (`rollupDays`).
        const asOf = (await readAnalyticsExportState(deps.storage)).lastExportAt;
        res.json({ from: result.from, to: result.to, files: result.files, rollupDays: result.rollupDays, rows: result.rows, source: 'warehouse', asOf });
      } catch (err) {
        if (err instanceof AnalyticsRangeError) throw new OpenwopError('invalid_request', err.message, 400, {});
        if (err instanceof AnalyticsBudgetError) throw new OpenwopError('invalid_request', err.message, 422, { reason: 'analytics_range_too_large', bytes: err.bytes, maxBytes: err.maxBytes });
        if (err instanceof AnalyticsBusyError) {
          if (err.kind === 'rate') {
            res.setHeader('Retry-After', String(err.retryAfterSeconds));
            throw new OpenwopError('rate_limited', err.message, 429, { reason: 'analytics_query_rate', retryAfterSeconds: err.retryAfterSeconds });
          }
          throw new OpenwopError('service_unavailable', err.message, 503, { reason: 'analytics_query_busy', retryAfterSeconds: err.retryAfterSeconds });
        }
        if (err instanceof AnalyticsDeadlineError) throw new OpenwopError('service_unavailable', 'The analytics query ran out of time; narrow the range or retry.', 503, { reason: 'analytics_query_timeout', retryAfterSeconds: 10 });
        if (err instanceof AnalyticsEngineUnavailableError) throw new OpenwopError('service_unavailable', 'The analytics engine is not installed on this server.', 503, { reason: 'analytics_engine_unavailable' });
        throw err;
      }
    } catch (err) { next(err); }
  });

  // ── ADR 0512 — workspace navigation telemetry (counts-only, tenant-scoped) ──
  // Sub-toggle gate per ADR 0404 §P4: BOTH `workspace-nav-telemetry` AND the
  // parent `analytics` toggle must resolve enabled for the caller's tenant;
  // uniform 404 otherwise (the surface does not exist when off). Any authed
  // member may record + read: the aggregate holds no individual data, and
  // member-visible reporting is part of the disclosure posture.
  const navEnabled = async (req: Request): Promise<string> => {
    const tenantId = req.tenantId;
    if (!tenantId || !req.principal) throw new OpenwopError('not_found', 'Not found.', 404, {});
    const sub = await resolveOne('workspace-nav-telemetry', { tenantId });
    const parent = await resolveOne('analytics', { tenantId });
    if (!sub?.enabled || !parent?.enabled) throw new OpenwopError('not_found', 'Not found.', 404, {});
    return tenantId;
  };

  const paywallBeaconEnabled = async (req: Request): Promise<string> => {
    const tenantId = req.tenantId;
    if (!tenantId || !req.principal) throw new OpenwopError('not_found', 'Not found.', 404, {});
    const sub = await resolveToggle('workspace-nav-telemetry', { tenantId });
    const parent = await resolveToggle('analytics', { tenantId });
    if (!sub?.enabled || !parent?.enabled) throw new OpenwopError('not_found', 'Not found.', 404, {});
    return tenantId;
  };

  app.post('/host/openwop-app/analytics/nav', async (req, res, next) => {
    try {
      const tenantId = await navEnabled(req);
      const body = (req.body ?? {}) as { route?: unknown; source?: unknown };
      const result = await recordNav(tenantId, body.route, body.source);
      // Invalid/capped input is DROPPED, honestly labeled, never an error page
      // for a background beacon.
      res.status(202).json({ recorded: result === 'recorded', ...(result !== 'recorded' ? { reason: result } : {}) });
    } catch (err) { next(err); }
  });

  // Strategy §8 — paywall impressions/clicks from the SPA's lock affordances, on
  // the nav beacon's posture (both toggles, 404 when off; counts per day ×
  // feature × surface, no user id) with ONE deliberate difference: the toggles
  // are read WITHOUT the plan (`resolveToggle`, ADR 0819 opt-out, pinned in
  // `test/feature-toggle-access-ratchet.test.ts`). `analytics` is sold in the CRM
  // bundle, so `resolveOne` would 404 exactly the tenants who meet a lock — the
  // funnel would only ever count workspaces that already paid. This lane serves
  // no paid capability: it only accepts a count. The disclosure toggle still rules. Only the frontend
  // metrics are accepted here: `refusal` is the server's own count and a client
  // cannot add to it. A batch is bounded; malformed entries are dropped.
  app.post('/host/openwop-app/analytics/paywall', async (req, res, next) => {
    try {
      const tenantId = await paywallBeaconEnabled(req);
      const raw = (req.body ?? {}) as { events?: unknown };
      const events = Array.isArray(raw.events) ? raw.events.slice(0, PAYWALL_BATCH_MAX) : [];
      let recorded = 0;
      for (const e of events) {
        if (!e || typeof e !== 'object') continue;
        const ev = e as Record<string, unknown>;
        if (ev.metric !== 'impression' && ev.metric !== 'click') continue;
        if (!isValidPaywallEvent(ev)) continue;
        const input: PaywallEventInput = { tenantId, metric: ev.metric, featureId: ev.featureId as string, surface: ev.surface as PaywallEventInput['surface'] };
        if (notePaywallEvent(input)) recorded += 1;
      }
      res.status(202).json({ recorded });
    } catch (err) { next(err); }
  });

  app.get('/host/openwop-app/analytics/nav/report', async (req, res, next) => {
    try {
      const tenantId = await navEnabled(req);
      res.json(await navReport(tenantId));
    } catch (err) { next(err); }
  });
}
