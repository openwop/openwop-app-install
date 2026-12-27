/**
 * Campaign Connectors routes (ADR 0159) — host-extension under
 * /v1/host/openwop-app/campaign-connectors/*. CSV import + performance reads + KPI.
 * Toggle + accessControl gated, fail-closed.
 *
 * @see docs/adr/0159-campaign-studio-connectors-performance.md
 */

import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { assertOrgScope, type Scope } from '../../host/accessControlService.js';
import { resolveCallerUser } from '../users/usersGuards.js';
import { requireFeatureEnabled, requireString, authorizeOrgScope, requireTenantScope } from '../featureRoute.js';
import { resolveToggle, resolveOne } from '../../host/featureToggles/service.js';
import { feedBatches, feedSummary, feedXmlHead, feedXmlItems, FEED_XML_TAIL, getFeedSettings, saveFeedSettings, signedFeedUrl, verifyFeedSignature, pushCatalog, commerceServesStore } from './catalogFeed.js';
import { once } from 'node:events';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('campaign-connectors.routes');
import { publicBaseUrl } from '../featureRoute.js';
import { ownerPublicRuntimeLapsed } from '../../host/publicLapse.js';
import { getOrg } from '../../host/accessControlService.js';
import { upsertPixel, listPixels, removePixel, publicPixelsForOrg, relayConversion, listConversions } from './pixelService.js';
import { advertisingAllowedFor, advertisingDecisionFor } from './adTags.js';
import { deliverQueuedConversions, enabledConversionPlatforms, conversionHealth } from './conversionDelivery.js';
import { clientIp } from '../../host/clientIp.js';
import { importCsv, listRecords, kpiSummary } from './performanceService.js';
import { runMetricsSync, runMetricsBackfill, getSyncStatus, getConnectorSettings, saveConnectorSettings, isLiveSyncPlatform, enabledSyncPlatforms, LIVE_SYNC_PLATFORMS } from './syncService.js';
import { buildAudienceUpload } from './audienceService.js';
import { makeAdsAdapter } from '../../host/adsAdapter.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { randomUUID } from 'node:crypto';
import { AD_PLATFORMS, type AdPlatform } from './types.js';
import type { ColumnMapping } from './csvImport.js';

// The consent gate for both public lanes lives in pixelService (ADR 0907 D7
// hoisted it there so the send-time re-check calls the same function).

const TOGGLE_ID = 'campaign-connectors';
const LABEL = 'Campaign Connectors';

const tenantOf = (req: Request): string => req.tenantId ?? 'default';
const actingUserOf = (req: Request): string | undefined => req.userId ?? req.principal?.principalId;

/** ADR 1022 (CP71WF-11) — the shared org check for the body/query-org routes:
 *  the canonical caller (`resolveCallerUser`) and `assertOrgScope`, the one
 *  existence + scope predicate `requireOrgScope` uses. The local copy this
 *  replaces keyed on the raw principal, never checked the org existed, and let a
 *  subject-less request resolve as the tenant owner. */
async function requireOrgScopeFor(req: Request, orgId: string, scope: Scope): Promise<void> {
  const user = await resolveCallerUser(req);
  await assertOrgScope(tenantOf(req), user.userId, orgId, scope);
}

export function registerCampaignConnectorsRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const BASE = '/host/openwop-app/campaign-connectors';

  // C2 → ADR 0907 D3 — live "Sync Now": pull the 7-day look-back per the org's
  // connector settings (dispatched campaigns, or the whole ad account) through
  // the acting user's connection (the broker resolves it; fail-closed
  // no_connection per ad account). 15-min cooldown.
  app.post(`${BASE}/sync`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const orgId = requireString(body.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const platform = typeof body.platform === 'string' && (AD_PLATFORMS as readonly string[]).includes(body.platform)
        ? (body.platform as AdPlatform) : undefined;
      if (!platform || !isLiveSyncPlatform(platform)) {
        throw new OpenwopError('validation_error', `platform must be one of: ${LIVE_SYNC_PLATFORMS.join(', ')} (the platforms with a live metrics reader).`, 400, { platform: body.platform });
      }
      const storage = hostExtStorage();
      const adapter = makeAdsAdapter({
        storage, tenantId: tenantOf(req), runId: `hostext:sync:${randomUUID()}`,
        ...(actingUserOf(req) ? { actingUserId: actingUserOf(req) as string } : {}), orgId,
      });
      const result = await runMetricsSync(adapter, tenantOf(req), orgId, platform);
      if (result.outcome === 'synced') {
        void storage.appendAudit({
          timestamp: new Date().toISOString(), principalId: actingUserOf(req) ?? 'unknown',
          action: 'campaign.sync.completed', resource: `campaign-connectors:${orgId}`, outcome: 'success',
          payload: { tenantId: tenantOf(req), orgId, actor: actingUserOf(req) ?? 'unknown', platform, scope: result.scope, since: result.since, until: result.until, date: result.date, campaigns: result.campaigns, imported: result.imported, failures: result.failures.length, truncated: result.truncated },
        }).catch(() => undefined);
      }
      // ADR 1022 D7 — a sync where no account answered is a failure, not a 200.
      res.status(result.outcome === 'cooldown' ? 429 : result.outcome === 'sync_failed' ? 502 : 200).json(result);
    } catch (err) { next(err); }
  });

  // ADR 0907 D3 — per-(org, platform) connector settings: which campaigns the
  // sync reads (dispatched vs whole account), the ad accounts, and Meta's
  // conversion action types. No secrets here: the token stays in the broker.
  app.get(`${BASE}/orgs/:orgId/connector-settings/:platform`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:read');
      const platform = req.params.platform;
      if (!isLiveSyncPlatform(platform)) throw new OpenwopError('validation_error', `platform must be one of: ${LIVE_SYNC_PLATFORMS.join(', ')}.`, 400, { platform });
      const { key: _key, tenantId: _t, ...settings } = await getConnectorSettings(tenantId, orgId, platform);
      res.json({ settings });
    } catch (err) { next(err); }
  });
  app.put(`${BASE}/orgs/:orgId/connector-settings/:platform`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:write');
      const platform = req.params.platform;
      if (!isLiveSyncPlatform(platform)) throw new OpenwopError('validation_error', `platform must be one of: ${LIVE_SYNC_PLATFORMS.join(', ')}.`, 400, { platform });
      const b = (req.body ?? {}) as Record<string, unknown>;
      const { key: _key, tenantId: _t, ...settings } = await saveConnectorSettings(tenantId, orgId, platform, { syncScope: b.syncScope, adAccountIds: b.adAccountIds, conversionActionTypes: b.conversionActionTypes }, user.userId);
      res.json({ settings });
    } catch (err) { next(err); }
  });

  // ADR 0907 D3 — bounded, resumable backfill (≤ 90 days). Each call reads a
  // few 7-day windows and reports progress; call again to continue.
  app.post(`${BASE}/orgs/:orgId/sync/backfill`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:write');
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (!isLiveSyncPlatform(b.platform)) throw new OpenwopError('validation_error', `platform must be one of: ${LIVE_SYNC_PLATFORMS.join(', ')}.`, 400, { platform: b.platform });
      const days = typeof b.days === 'number' ? b.days : Number(b.days);
      const adapter = makeAdsAdapter({ storage: hostExtStorage(), tenantId, runId: `hostext:backfill:${randomUUID()}`, actingUserId: user.userId, orgId });
      const result = await runMetricsBackfill(adapter, tenantId, orgId, b.platform, { days });
      if (result.outcome === 'progress' || result.outcome === 'done' || result.outcome === 'rate_limited') {
        void deps.storage.appendAudit({
          timestamp: new Date().toISOString(), principalId: user.userId,
          action: 'campaign.backfill.step', resource: `campaign-connectors:${orgId}`, outcome: 'success',
          payload: { tenantId, orgId, actor: user.userId, platform: b.platform, outcome: result.outcome, remainingDays: result.remainingDays, windowsDone: result.windowsDone, imported: result.imported },
        }).catch(() => undefined);
      }
      res.status(result.outcome === 'busy' || result.outcome === 'rate_limited' ? 429 : 200).json(result);
    } catch (err) { next(err); }
  });

  // C3 (ADR 0217) — segment → platform custom audience. Consent + suppression
  // filtering happens in the build; the adapter's approval gate (default
  // require-approval) guards the actual upload. 202 on approval-pending.
  app.post(`${BASE}/audience-sync`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const orgId = requireString(body.orgId, 'orgId');
      const segmentId = requireString(body.segmentId, 'segmentId');
      const adAccountId = requireString(body.adAccountId, 'adAccountId');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      // ADR 1022 (CP71WF-12) — the build reads the TENANT-wide contact list, so
      // the caller must hold the tenant scope the CRM doors ask, not just write
      // in one org.
      await requireTenantScope(req, 'workspace:write');
      const platform = body.platform === 'meta' || body.platform === 'google' ? body.platform : undefined;
      if (!platform) throw new OpenwopError('validation_error', "platform must be 'meta' or 'google'.", 400, { platform: body.platform });
      const upload = await buildAudienceUpload(tenantOf(req), segmentId, orgId);
      if (upload.size === 0) {
        res.status(200).json({ outcome: 'empty_audience', excluded: upload.excluded });
        return;
      }
      const adapter = makeAdsAdapter({
        storage: hostExtStorage(), tenantId: tenantOf(req), runId: `hostext:audience:${randomUUID()}`,
        ...(actingUserOf(req) ? { actingUserId: actingUserOf(req) as string } : {}), orgId,
      });
      const result = await adapter.syncAudience({
        platform, adAccountId,
        audienceName: typeof body.audienceName === 'string' && body.audienceName.trim() ? body.audienceName.trim().slice(0, 120) : `Segment ${segmentId}`,
        memberHashes: upload.memberHashes, membersKey: upload.membersKey,
      });
      res.status(result.outcome === 'requires_approval' ? 202 : 200).json({ ...result, ...(result.outcome === 'synced' ? { excluded: upload.excluded } : {}) });
    } catch (err) { next(err); }
  });

  // ── ADR 0297 D1 — pixel configs (authed) + the consented public reads ──────

  app.get(`${BASE}/orgs/:orgId/pixels`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:read');
      res.json({ pixels: await listPixels(tenantId, orgId) });
    } catch (err) { next(err); }
  });
  app.put(`${BASE}/orgs/:orgId/pixels`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:write');
      const b = (req.body ?? {}) as { platform?: unknown; pixelId?: unknown; active?: unknown; googleCustomerId?: unknown; conversionActions?: unknown; leadConversionLabel?: unknown };
      res.json({ pixel: await upsertPixel(tenantId, orgId, {
        platform: b.platform, pixelId: b.pixelId, ...(b.active !== undefined ? { active: b.active } : {}),
        ...(b.googleCustomerId !== undefined ? { googleCustomerId: b.googleCustomerId } : {}),
        ...(b.conversionActions !== undefined ? { conversionActions: b.conversionActions } : {}),
        ...(b.leadConversionLabel !== undefined ? { leadConversionLabel: b.leadConversionLabel } : {}),
      }) });
    } catch (err) { next(err); }
  });
  app.delete(`${BASE}/orgs/:orgId/pixels/:platform`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:write');
      const ok = await removePixel(tenantId, orgId, req.params.platform);
      if (!ok) throw new OpenwopError('not_found', 'Pixel not found.', 404, {});
      res.json({ ok: true });
    } catch (err) { next(err); }
  });
  // ADR 0297 D1 follow-on → ADR 0907 D5 — deliver queued conversions through the
  // acting user's ad connections, via the ONE delivery path the scheduled chain
  // also uses (conversionDelivery.ts). The schedule (P4) is the cadence; this is
  // the manual "send now".
  app.post(`${BASE}/orgs/:orgId/conversions/dispatch`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:write');
      const adapter = makeAdsAdapter({
        storage: hostExtStorage(), tenantId, runId: `hostext:capi:${randomUUID()}`,
        actingUserId: user.userId, orgId,
      });
      res.json(await deliverQueuedConversions(adapter, tenantId, orgId));
    } catch (err) { next(err); }
  });

  // ADR 0907 D7 — the health card: queued / delivered / failing, per platform.
  app.get(`${BASE}/orgs/:orgId/conversions/health`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:read');
      res.json(await conversionHealth(tenantId, orgId));
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/orgs/:orgId/conversions`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:read');
      // ADR 0907 D6 — the IP and user agent exist only for delivery; a workspace
      // reader sees the queue, not the visitors' network addresses.
      res.json({ conversions: (await listConversions(tenantId, orgId)).map(({ ip: _ip, userAgent: _ua, ...row }) => row) });
    } catch (err) { next(err); }
  });

  // ── ADR 0952 D6 (P7) — the product feed from the one commerce catalog ──
  // Settings + the signed URL (workspace:read/write). Rotating bumps the version,
  // so every earlier URL stops working.
  const feedView = async (req: Request, tenantId: string, orgId: string) => {
    const s = await getFeedSettings(tenantId, orgId);
    // ADR 1110 P3 — counted a batch at a time and capped, never built whole.
    const feed = await feedSummary(tenantId, orgId, publicBaseUrl(req));
    return {
      enabled: s.enabled, version: s.version, contentLanguage: s.contentLanguage, feedLabel: s.feedLabel,
      ...(s.metaCatalogId ? { metaCatalogId: s.metaCatalogId } : {}),
      ...(s.merchantAccountId ? { merchantAccountId: s.merchantAccountId } : {}),
      ...(s.merchantDataSource ? { merchantDataSource: s.merchantDataSource } : {}),
      ...(s.enabled ? { feedUrl: signedFeedUrl(publicBaseUrl(req), s) } : {}),
      items: feed.items, ...(feed.itemsCapped ? { itemsCapped: true } : {}), excluded: feed.excluded, excludedTotal: feed.excludedTotal,
    };
  };
  app.get(`${BASE}/orgs/:orgId/catalog-feed`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:read');
      res.json(await feedView(req, tenantId, orgId));
    } catch (err) { next(err); }
  });
  app.put(`${BASE}/orgs/:orgId/catalog-feed`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:write');
      await saveFeedSettings(tenantId, orgId, (req.body ?? {}) as Record<string, unknown>);
      res.json(await feedView(req, tenantId, orgId));
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/orgs/:orgId/catalog-feed/rotate`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:write');
      await saveFeedSettings(tenantId, orgId, {}, { rotate: true });
      res.json(await feedView(req, tenantId, orgId));
    } catch (err) { next(err); }
  });
  // Push now: the caller's own ad / merchant connections (fixture-only until verified).
  app.post(`${BASE}/orgs/:orgId/catalog-feed/push`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:write');
      const platform = (req.body ?? {}).platform;
      if (platform !== 'meta' && platform !== 'google') throw new OpenwopError('validation_error', '`platform` must be meta or google.', 400, { field: 'platform' });
      const deps = { storage: hostExtStorage(), tenantId, runId: `hostext:catalog-push:${randomUUID()}`, actingUserId: user.userId, orgId };
      res.json(await pushCatalog(deps, tenantId, orgId, platform, publicBaseUrl(req)));
    } catch (err) { next(err); }
  });

  // PUBLIC: the signed feed Merchant Center / Meta Catalog fetch on a schedule.
  // Only what the public store already shows. Disabled, unknown org, toggle off
  // or a bad / rotated signature all answer the same 404.
  app.get('/host/openwop-app/public/:orgId/catalog/feed.xml', async (req, res, next) => {
    try {
      const notFound = (): never => { throw new OpenwopError('not_found', 'Feed not found.', 404, {}); };
      const org = (await getOrg(req.params.orgId)) ?? notFound();
      const { tenantId } = org;
      // The operator's own marketing feature, so toggle + plan (ADR 0819 resolveOne),
      // and a lapsed owner (ADR 0820 §7) answers like the toggle being off.
      if (!(await resolveOne(TOGGLE_ID, { tenantId }))?.enabled || (await ownerPublicRuntimeLapsed(TOGGLE_ID, tenantId))) notFound();
      // Every item links to the store: while the store does not serve, neither does its feed.
      if (!(await commerceServesStore(tenantId))) notFound();
      const s = await getFeedSettings(tenantId, req.params.orgId);
      if (!s.enabled || !verifyFeedSignature(s, req.query.v, req.query.sig)) notFound();
      const base = publicBaseUrl(req);
      const batches = feedBatches(tenantId, req.params.orgId, base);
      // ADR 1110 P3 — read the first batch before committing to a 200, so a read that
      // fails at once is still an error response; after that the document streams one
      // batch at a time and never holds the catalog.
      const first = await batches.next();
      res.setHeader('content-type', 'application/xml; charset=utf-8');
      // Never a shared (CDN) cache: a rotate or a disable must take effect at once.
      res.setHeader('cache-control', 'private, max-age=300');
      // Backpressure: wait for the socket to drain before the next batch, and stop reading
      // the catalog the moment the fetcher goes away (a slow or gone client must not make
      // the whole feed pile up in memory).
      const send = async (chunk: string): Promise<boolean> => {
        if (res.destroyed) return false;
        if (!res.write(chunk)) await once(res, 'drain');
        return !res.destroyed;
      };
      if (!(await send(feedXmlHead({ title: org.name, brand: org.name, link: `${base}/store/${encodeURIComponent(req.params.orgId)}` })))) return;
      if (!first.done && !(await send(feedXmlItems(first.value.items, org.name)))) return;
      try {
        for await (const b of batches) if (!(await send(feedXmlItems(b.items, org.name)))) return;
      } catch (err) {
        // Mid-stream: the status is already sent, so cut the document short (a truncated
        // XML file fails to parse, which a feed fetcher reports) rather than close it.
        log.warn('catalog_feed_stream_failed', { error: err instanceof Error ? err.message : String(err) });
        res.destroy();
        return;
      }
      res.end(FEED_XML_TAIL);
    } catch (err) { next(err); }
  });

  // PUBLIC: which pixels a consented visitor loads. ADR 1289 D3 — the consent
  // TOKEN's subject must have said yes to the strict `advertising` category (the
  // `vk` parameter judged a subject the banner never records). Anyone else gets an
  // EMPTY list (the page renders, no pixels), and the response never
  // distinguishes "none configured" from "not consented".
  app.get('/host/openwop-app/public/:orgId/pixels', async (req, res, next) => {
    try {
      const org = await getOrg(req.params.orgId);
      if (!org) throw new OpenwopError('not_found', 'Site not found.', 404, {});
      // ADR 0819 §1 opt-out — a PUBLIC lane (tenant from the resource): ADR 0419 never paywalls a shopper/visitor on the operator's plan.
      const assignment = await resolveToggle(TOGGLE_ID, { tenantId: org.tenantId });
      res.setHeader('Cache-Control', 'private, no-store'); // per-visitor answer
      // ADR 0820 §7 — the owner-lapse policy (off unless the grace knob is set) answers like the toggle: no pixels.
      if (!assignment?.enabled || (await ownerPublicRuntimeLapsed(TOGGLE_ID, org.tenantId)) || !(await advertisingAllowedFor(req, org.tenantId, req.query.ct))) {
        res.json({ pixels: [] });
        return;
      }
      res.json({ pixels: await publicPixelsForOrg(org.tenantId, req.params.orgId) });
    } catch (err) { next(err); }
  });

  // PUBLIC: the conversions relay intake. Consent-gated on the visitor's
  // advertising choice (202 recorded:false — never an error a probe can mine); the email
  // identifier is hashed server-side before anything persists.
  app.post('/host/openwop-app/public/:orgId/conversions', async (req, res, next) => {
    try {
      const org = await getOrg(req.params.orgId);
      if (!org) throw new OpenwopError('not_found', 'Site not found.', 404, {});
      // ADR 0819 §1 opt-out — a PUBLIC lane (tenant from the resource): ADR 0419 never paywalls a shopper/visitor on the operator's plan.
      const assignment = await resolveToggle(TOGGLE_ID, { tenantId: org.tenantId });
      // ADR 0820 §7 — a lapsed owner past the grace window answers like the toggle being off.
      if (!assignment?.enabled || (await ownerPublicRuntimeLapsed(TOGGLE_ID, org.tenantId))) { res.status(202).json({ recorded: false, reason: 'not_enabled' }); return; }
      const b = (req.body ?? {}) as Record<string, unknown>;
      // ADR 1289 D7 — the visitor's consent TOKEN, judged for strict `advertising`;
      // the row keeps the token's subject, which is what erasure looks up.
      const decision = await advertisingDecisionFor(req, org.tenantId, b.ct, 'conversions');
      if (!decision || decision.allowed !== true) {
        res.status(202).json({ recorded: false, reason: decision?.allowed === 'unreadable' ? 'consent_unreadable' : 'consent' });
        return;
      }
      // ADR 0907 D6 — match-quality signals: click ids and hashed phone from the
      // site's beacon; the client IP (trusted-proxy walk, ADR 0851) and user
      // agent from the REQUEST, never from the body a page could forge.
      const { event, deduped } = await relayConversion(org.tenantId, req.params.orgId, {
        eventId: b.eventId, eventName: b.eventName, email: b.email, value: b.value, currency: b.currency, visitor: decision.subject,
        phone: b.phone, fbc: b.fbc, fbclid: b.fbclid, fbclidAt: b.fbclidAt, fbp: b.fbp,
        ttclid: b.ttclid, gclid: b.gclid, gbraid: b.gbraid, wbraid: b.wbraid, pageUrl: b.pageUrl,
        ip: clientIp(req), userAgent: req.header('user-agent') ?? undefined,
      });
      res.status(202).json({ recorded: true, eventId: event.eventId, deduped });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/platforms`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      // ADR 0907 D2 — `liveSync` / `liveConversions`: the readers and the
      // conversion senders that may run right now (the rest await a sandbox run).
      res.json({ platforms: AD_PLATFORMS, liveSync: enabledSyncPlatforms(), liveConversions: enabledConversionPlatforms() });
    } catch (err) { next(err); }
  });

  // Import a CSV blob into the performance store (workspace:write in the org).
  app.post(`${BASE}/import`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const orgId = requireString(body.orgId, 'orgId');
      const csv = requireString(body.csv, 'csv');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const defaultPlatform = typeof body.defaultPlatform === 'string' && (AD_PLATFORMS as readonly string[]).includes(body.defaultPlatform)
        ? (body.defaultPlatform as AdPlatform) : undefined;
      const mapping = body.mapping && typeof body.mapping === 'object' ? (body.mapping as ColumnMapping) : undefined;
      const campaignId = typeof body.campaignId === 'string' && body.campaignId.length > 0 ? body.campaignId : undefined;
      const preset = typeof body.preset === 'string' && body.preset ? body.preset : undefined; // ADR 0357 P5
      // Campaign Studio INT-01 — `dryRun: true` checks the file and saves nothing. It needs
      // the same right as the import (it reads which stored rows a file would replace).
      if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') throw new OpenwopError('validation_error', '`dryRun` must be true or false.', 400, { field: 'dryRun' });
      if (body.dryRun === true) {
        res.json(await importCsv(tenantOf(req), orgId, csv, {
          ...(mapping ? { mapping } : {}), ...(preset ? { preset } : {}), ...(defaultPlatform ? { defaultPlatform } : {}), ...(campaignId ? { campaignId } : {}),
          dryRun: true,
        }));
        return;
      }
      const result = await importCsv(tenantOf(req), orgId, csv, {
        ...(mapping ? { mapping } : {}),
        ...(preset ? { preset } : {}),
        ...(defaultPlatform ? { defaultPlatform } : {}),
        ...(campaignId ? { campaignId } : {}),
      });
      // Audit the import (campaign gap plan §5B B1 — payload.tenantId REQUIRED;
      // the governance route pattern: best-effort, inline after the mutation).
      void deps.storage
        .appendAudit({
          timestamp: new Date().toISOString(),
          principalId: actingUserOf(req) ?? 'unknown',
          action: 'campaign.import.completed',
          resource: `campaign-connectors:${orgId}`,
          outcome: 'success',
          payload: { tenantId: tenantOf(req), orgId, actor: actingUserOf(req) ?? 'unknown', imported: result.imported, deduped: result.deduped, invalid: result.invalid, ...(campaignId ? { campaignId } : {}) },
        })
        .catch(() => undefined);
      res.status(201).json(result);
    } catch (err) { next(err); }
  });

  // List records (read in the org).
  app.get(`${BASE}/records`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const campaignId = typeof req.query.campaignId === 'string' && req.query.campaignId.length > 0 ? req.query.campaignId : undefined;
      res.json({ records: await listRecords(tenantOf(req), orgId, campaignId) });
    } catch (err) { next(err); }
  });

  // KPI summary (read in the org).
  app.get(`${BASE}/kpi`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:read');
      const campaignId = typeof req.query.campaignId === 'string' && req.query.campaignId.length > 0 ? req.query.campaignId : undefined;
      res.json(await kpiSummary(tenantOf(req), orgId, campaignId));
    } catch (err) { next(err); }
  });

  // R2 CC-SP-13 — data freshness: when each platform's live sync last landed.
  app.get(`${BASE}/orgs/:orgId/sync-status`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: LABEL }, 'workspace:read');
      res.json({ platforms: await getSyncStatus(tenantId, orgId) });
    } catch (err) { next(err); }
  });
}
