/**
 * Email Marketing routes (host-extension, ADR 0019). Authed + org-scoped + RBAC for
 * templates + campaigns CRUD and a send that resolves the audience live from
 * contactsService and consent-gates on `marketing` — PLUS six UNAUTHENTICATED public
 * endpoints (unsubscribe, preference center, open pixel, click redirect, bounce
 * webhooks), token- or signature-gated, uniform 404 on refusal. (Corrected
 * 2026-09-11 — EM-26: this header said "NO public surface" while registering them.)
 */

import { cancelSchedule, clientDefaultZone, getSchedule, holdSchedule, recordTestSend, resumeSchedule, scheduleCampaign, scheduleReadiness, scheduledSendsOn, schedulesForOrg, summarize } from './scheduledSends.js';
import express, { type Request, type Response } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { authorizeOrgScope, requireFeatureEnabled, requireString, optionalString } from '../featureRoute.js';
import { getSenderHealth, resumeSender, warmupRemaining } from '../crm/senderHealth.js';
import { VENDOR_ROOT } from '../../middleware/protocolVersion.js';
import { checkEntitlement } from '../../host/entitlementSeam.js';
import { CONTACT_STAGES, getContact, resolveContactSurvivor, type ContactStage } from '../crm/contactsService.js';
import { dropHeld, sendHeldAgain } from './unconfirmedSends.js';
import { getConsent, mergeConsentCategories, fullMarketingOptOut, isErasureTombstoned, assertNotErased, recordOwnYes } from '../consent/consentService.js';
import { endEveryOwnYes, endOwnYes } from '../consent/clientChannelConsent.js';

/** The channels the EMAIL preference-center page manages. Deliberately NOT the
 *  full `MARKETING_CHANNELS`: `marketing.whatsapp` (ADR 0394) is strict
 *  explicit-opt-in captured at collection time on the WhatsApp surface — an
 *  umbrella-prefilled checkbox here would misstate the gate. */
const PREFERENCE_CHANNELS = ['email', 'sms', 'push'] as const;
type PreferenceChannel = (typeof PREFERENCE_CHANNELS)[number];
import { addSuppression } from '../crm/suppressionService.js';
import { contactAddresses, keepRefusalFor, liftKeptRefusals, standingRefusal } from '../crm/refusalsOnDelete.js';
import { campaignClientOf } from '../../host/campaignClients.js';
import {
  listTemplates, getTemplate, createTemplate, updateTemplate, deleteTemplate, type EmailBodyFormat,
  listTemplateVersions, getTemplateVersion, restoreTemplateVersion, templateVersionOf, emailApprovalGateOn, emailWarmupOn, setEmailApprovers, assertSendAllowed,
  listTopics, createTopic, updateTopic, deleteTopic, MAX_TOPICS_PER_ORG,
  listCampaigns, getCampaign, createCampaign, deleteCampaign, listSends, listUnconfirmedPeople, sendCampaign, sendTestEmail, campaignAudienceDetail,
  getEmailSettings, setEmailSender,
  setCampaignTest,
} from './emailService.js';
import { recordClick, recordOpen, recordUnsubscribe, unsubscribeClientOf, resolveUnsubscribeToken, siblingPreferencesToken, resolvePreferencesToken, engagementStats, listEngagement } from './engagementService.js';
import { renderMarkdownPreview } from './safeMarkdown.js';
import { diffText } from '../../host/textDiff.js';
import { resolveEligibleApprovers } from '../../host/approverResolution.js';
import { refuseLastingAccess } from '../../host/recentAuth.js';
import { submitForReview, withdrawReview } from './sendApproval.js';
import { setTopicOptOut, clearAddressTopicOptOut, listTopicOptOuts, deleteTopicOptOutsForTopic } from '../consent/topicOptOuts.js';

/** ADR 0256 — narrow an untrusted body field to a known body format (else undefined). */
const parseFormat = (v: unknown): EmailBodyFormat | undefined => (v === 'markdown' ? 'markdown' : v === 'text' ? 'text' : v === 'sms' ? 'sms' : undefined);
/** ADR 0905 D1 — the optimistic-concurrency token: `expectedVersion` in the body, or an
 *  `If-Match` header (`"3"`, `3` or `W/"3"`). Absent ⇒ undefined (last writer wins);
 *  present but not a positive integer ⇒ 400, never silently ignored. */
function parseExpectedVersion(bodyValue: unknown, ifMatch: string | undefined): number | undefined {
  const raw = bodyValue ?? (ifMatch ? ifMatch.replace(/^W\//, '').replace(/"/g, '').trim() : undefined);
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new OpenwopError('validation_error', '`expectedVersion` must be a positive integer.', 400, { field: 'expectedVersion' });
  return n;
}
import { publicPageBundle, resolvePublicLocale, type PublicPageT, type PublicPageKey } from './publicPageStrings.js';
import { setWebhookConfig, listWebhookConfigs, removeWebhookConfig, ingestBounceWebhook, isBounceProvider } from './bounceWebhooks.js';
import { emailSendProviders, resolveEmailProvider } from '../../host/emailAdapter.js';
import { claimDomainRefresh, readDomainAuth, DMARC_START, PROVIDER_GUIDE } from './domainAuth.js';
import { checkSenderDomain } from './senderAuth.js';
import { resolveConnectionCredential } from '../connections/connectionsService.js';
import { makeBrokeredCampaignProvider } from './brokeredProvider.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('email.routes');
const FEATURE = { toggleId: 'email', label: 'Email Marketing' };
const ORG = '/host/openwop-app/email/orgs/:orgId';
// ADR 0848 D3/D4 — sender identity and bounce-webhook verification secrets are org
// identity settings, held at the admin tier (the platform keeps webhook secrets at
// `webhooks:manage`; `host:members:manage` is the admin floor ADR 0838 used).
type Scope = 'workspace:read' | 'workspace:write' | 'host:members:manage' | 'webhooks:manage';

/**
 * ADR 0848 D5 — test-send is metered per (tenant, member) per clock hour.
 *
 * It took any `to` address with no limit, and its idempotency key carries `Date.now()`
 * so nothing dedups: any editor could send unlimited mail from the org's sender
 * identity. The egress floor still runs (tombstone + suppression), but consent only
 * binds an address that resolves to a CRM contact, so an outside address always passed.
 * Recipients are NOT restricted (every competitor lets you test to any address; agencies
 * test to clients) — the count is. Per-instance fixed window, the
 * `analytics/routes.ts` beacon-budget precedent: a durable counter would need a sweep
 * the opt-in retention lane does not give it (architect review M4). With N instances
 * the effective cap is N× — stated, accepted for an abuse brake.
 */
const testSendWindows = new Map<string, number>();
function testSendPerHour(): number {
  const env = (process.env.OPENWOP_EMAIL_TEST_SEND_PER_HOUR ?? '').trim();
  const raw = env === '' ? NaN : Number(env); // '' is UNSET (default), never 0 = off
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 20;
}
/** Seconds until the window frees, or 0 when this send is within budget (and counted). */
function takeTestSendBudget(tenantId: string, userId: string, now = Date.now()): number {
  const limit = testSendPerHour();
  if (limit === 0) return 0;
  const hour = Math.floor(now / 3_600_000);
  const key = `${tenantId}\u0000${userId}\u0000${hour}`;
  if (testSendWindows.size > 5000) { for (const k of testSendWindows.keys()) if (!k.endsWith(`\u0000${hour}`)) testSendWindows.delete(k); }
  const used = testSendWindows.get(key) ?? 0;
  if (used >= limit) return Math.max(1, Math.ceil(((hour + 1) * 3_600_000 - now) / 1000));
  testSendWindows.set(key, used + 1);
  return 0;
}

/**
 * ADR 0848 D8 — the public consent pages refuse to be framed. `/u` and `/p` render
 * forms that change consent; nothing stopped another site from framing them over a
 * known token. Set on EVERY response under the two prefixes (a middleware, so the
 * `next(err)` and error-page exits carry it too — architect review M7). The pages
 * carry no script, one inline `<style>` and inline style attributes, and post to a
 * same-origin relative action.
 */
function publicPageHeaders(_req: Request, res: Response, next: () => void): void {
  res.set({
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  next();
}

export function registerEmailRoutes(deps: RouteDeps): void {
  const { app, storage } = deps;
  // ADR 0419 — gate on the tenant's plan/bundle entitlement at the ONE authz choke
  // (the commerce precedent). No-op unless an operator narrows OPENWOP_BILLING_PLAN_FEATURES
  // with billing on; an active `crm`-bundle grant re-includes `email`.
  // NOTE: the ADR 0419 CENTRAL gate (`requireFeatureEnabled`, called by authorizeOrgScope)
  // now ALSO enforces this — kept as deliberate defense-in-depth on a revenue path.
  const authz = async (req: Request, scope: Scope) => {
    const ctx = await authorizeOrgScope(req, FEATURE, scope);
    await checkEntitlement(req, FEATURE.toggleId);
    return ctx;
  };

  // ── ADR 0955 D7 — sending health (the per-sender breaker) ──
  // Read by any member of the org; RESUME is a person's act only: a browser session (an API key
  // or an agent token carries none) holding `host:members:manage` on that org. No workflow verb,
  // no agent tool — the breaker is never resumed `auto`.
  app.get(`${ORG}/deliverability`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const health = await getSenderHealth(tenantId, orgId);
      const canResume = !!req.cookieSession && await authorizeOrgScope(req, FEATURE, 'host:members:manage').then(() => true, () => false);
      // ADR 0955 D7 (P4b) — the warm-up ceiling, when the workspace has it on.
      const w = (await emailWarmupOn(tenantId)) ? await warmupRemaining(tenantId, orgId) : null;
      const warmup = w && Number.isFinite(w.cap) ? { day: w.day + 1, cap: w.cap, remaining: w.remaining } : null;
      res.json({ ...health, canResume, warmup });
    } catch (err) { next(err); }
  });
  app.post(`${ORG}/deliverability/resume`, async (req, res, next) => {
    try {
      if (!req.cookieSession) {
        throw new OpenwopError('forbidden_scope', 'Only a person signed in to the app can resume sending.', 403, { reason: 'person_required' });
      }
      const { orgId, tenantId, user } = await authz(req, 'host:members:manage');
      const state = await resumeSender(tenantId, orgId, user.userId);
      res.json({ state });
    } catch (err) { next(err); }
  });

  // ── settings (sender identity — required before campaigns can send) ──
  app.get(`${ORG}/settings`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const s = await getEmailSettings(tenantId, orgId);
      // ADR 0848 D4 — what THIS caller may do, from the same gate the PUT runs, so the
      // page disables the field instead of letting an editor type and then fail.
      const canEdit = await authorizeOrgScope(req, FEATURE, 'host:members:manage').then(() => true, (e: unknown) => {
        // A refusal is the expected answer for an editor; anything else fails CLOSED (read-only) but is logged.
        if (!(e instanceof OpenwopError && (e.httpStatus === 403 || e.httpStatus === 404))) log.warn('email_settings_canEdit_unresolved', { error: e instanceof Error ? e.message : String(e) });
        return false;
      });
      res.json({
        senderAddress: s?.senderAddress ?? '', configured: !!s?.senderAddress, postalAddress: s?.postalAddress ?? '', canEdit,
        // ADR 0905 D3/D4 — the org's extra send approvers + whether sends need approval.
        approverRoleRefs: s?.approverRoleRefs ?? [], approverGroupRefs: s?.approverGroupRefs ?? [],
        approvalGate: await emailApprovalGateOn(tenantId),
      });
    } catch (err) { next(err); }
  });
  app.put(`${ORG}/settings`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'host:members:manage'); // ADR 0848 D4
      const body = (req.body ?? {}) as Record<string, unknown>;
      // ADR 1249 — an absent field keeps its value; '' unsets it. A body with neither still unsets
      // the sender, as it always has.
      const postalAddress = typeof body.postalAddress === 'string' ? body.postalAddress : undefined;
      const senderAddress = typeof body.senderAddress === 'string' ? body.senderAddress : postalAddress === undefined ? '' : undefined;
      const s = await setEmailSender(tenantId, orgId, { ...(senderAddress !== undefined ? { senderAddress } : {}), ...(postalAddress !== undefined ? { postalAddress } : {}) }, user.userId);
      res.json({ senderAddress: s.senderAddress, configured: !!s.senderAddress, postalAddress: s.postalAddress ?? '' });
    } catch (err) { next(err); }
  });

  // ADR 0905 D3 — who besides the org's admins may approve a campaign send. Admin-only
  // (an editor naming the `editor` role would approve their peers' sends — the E1 hole),
  // and every ref must resolve now (ADR 0075 §D4 pre-flight: a named-but-broken approver
  // is a config error, never a silently empty gate).
  app.put(`${ORG}/settings/approvers`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'host:members:manage');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const list = (v: unknown, field: string): string[] => {
        if (v === undefined) return [];
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x.trim() === '') || v.length > 20) {
          throw new OpenwopError('validation_error', `\`${field}\` must be an array of at most 20 non-empty ids.`, 400, { field });
        }
        return (v as string[]).map((x) => x.trim());
      };
      const roleRefs = list(body.roleRefs, 'roleRefs');
      const groupRefs = list(body.groupRefs, 'groupRefs');
      if (roleRefs.length + groupRefs.length > 0) {
        const r = await resolveEligibleApprovers({ approverRoleRefs: roleRefs, approverGroupRefs: groupRefs }, { tenantId, orgId }, { includeDelegates: false });
        if (r.unresolved.length > 0) throw new OpenwopError('validation_error', 'Some approver roles or groups do not exist in this organization or have no members.', 400, { unresolved: r.unresolved });
      }
      const s = await setEmailApprovers(tenantId, orgId, { roleRefs, groupRefs }, user.userId);
      res.json({ approverRoleRefs: s.approverRoleRefs ?? [], approverGroupRefs: s.approverGroupRefs ?? [] });
    } catch (err) { next(err); }
  });

  // ── bounce/complaint webhook config (ADR 0241) — operator configures a
  //    provider event webhook; a verified delivery suppresses hard bounces +
  //    complaints. The verification secret is KMS-enveloped and never returned. ──
  app.get(`${ORG}/webhook-configs`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'webhooks:manage'); // the list names each ingest address
      const configs = await listWebhookConfigs(tenantId, orgId);
      // Never leak the secret; return the ingest URL the operator points the provider at.
      res.json({ configs: configs.map((c) => ({ webhookId: c.webhookId, provider: c.provider, enabled: c.enabled, ingestPath: `${VENDOR_ROOT}/public-email/events/${c.webhookId}`, updatedAt: c.updatedAt })) });
    } catch (err) { next(err); }
  });
  app.post(`${ORG}/webhook-configs`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'webhooks:manage'); // ADR 0848 D3
      refuseLastingAccess(req, 'connect a bounce webhook'); // ADR-1345: also replaces a secret
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider = typeof body.provider === 'string' ? body.provider : '';
      if (!isBounceProvider(provider)) throw new OpenwopError('validation_error', 'provider must be sendgrid, postmark or ses.', 400, { field: 'provider' });
      const verificationSecret = requireString(body.verificationSecret, 'verificationSecret');
      const cfg = await setWebhookConfig({
        tenantId, orgId, provider, verificationSecret,
        ...(typeof body.webhookId === 'string' && body.webhookId ? { webhookId: body.webhookId } : {}),
      });
      res.status(201).json({ webhookId: cfg.webhookId, provider: cfg.provider, ingestPath: `${VENDOR_ROOT}/public-email/events/${cfg.webhookId}` });
    } catch (err) { next(err); }
  });
  app.delete(`${ORG}/webhook-configs/:webhookId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'webhooks:manage'); // ADR 0848 D3
      const removed = await removeWebhookConfig(tenantId, orgId, req.params.webhookId);
      res.json({ removed });
    } catch (err) { next(err); }
  });

  // ── provider status (Deferred Phase B.1 / ADM-12; extends ADR 0193) ──
  // Read-only operator visibility: which transactional providers the CALLER
  // can broker (their connections), the host default, and the org's sender
  // identity. No secrets — booleans + identifiers only.
  app.get(`${ORG}/provider-status`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:read');
      const candidates = emailSendProviders();
      // Deliberate: "connected" = the broker can ACTUALLY resolve a usable
      // credential for this caller (a KMS miss honestly reads as not
      // connected), at the cost of touching the secret path for a boolean.
      // A select-only existence check would be cheaper but can lie.
      const providers = await Promise.all(candidates.map(async (provider) => ({
        provider,
        connected: !!(await resolveConnectionCredential({
          egress: { fixedEndpoint: 'presence check: no request is sent' },
          tenantId, provider, actingUserId: user.userId, orgId,
        }).catch(() => null)),
      })));
      const settings = await getEmailSettings(tenantId, orgId);
      // ADR 0994 D1 — which connected provider each kind of email would use, in its
      // purpose's preference order (null = nothing connected).
      const connected = new Set(providers.filter((p) => p.connected).map((p) => p.provider));
      const firstConnected = (purpose: 'transactional' | 'marketing'): string | null =>
        emailSendProviders(purpose).find((p) => connected.has(p)) ?? null;
      res.json({
        providers,
        routing: { transactional: firstConnected('transactional'), marketing: firstConnected('marketing') },
        defaultProvider: process.env.OPENWOP_EMAIL_DEFAULT_PROVIDER ?? null,
        senderAddress: settings?.senderAddress ?? null,
      });
    } catch (err) { next(err); }
  });

  // ── ADR 0955 D12 (P7, LIF-07) — the sending-domain guide's read ──
  // The sender domain's SPF and DMARC (`checkSenderDomain`, the send guard's own read) and the
  // DKIM and return-path records from the provider the marketing lane would use. `unknown` is
  // its own state, never a pass. `?refresh=1` skips the one-hour cache (6 a minute per org).
  // The app never changes DNS.
  app.get(`${ORG}/domain-auth`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:read');
      const settings = await getEmailSettings(tenantId, orgId);
      const sender = settings?.senderAddress?.trim() ?? '';
      const domain = sender.includes('@') ? sender.slice(sender.lastIndexOf('@') + 1).toLowerCase() : '';
      if (!domain) { res.json({ domain: null }); return; }
      const provider = await resolveEmailProvider({ tenantId, actingUserId: user.userId, orgId, purpose: 'marketing' });
      const refresh = req.query.refresh === '1';
      if (refresh) claimDomainRefresh({ tenantId, orgId });
      const auth = provider ? await readDomainAuth({ tenantId, orgId, actingUserId: user.userId }, provider, domain, { refresh }) : null;
      const dns = await checkSenderDomain(domain, Date.now(), refresh);
      res.json({
        domain,
        provider,
        spf: dns.unverifiable ? 'unknown' : dns.missing.includes('spf') ? 'missing' : 'present',
        dmarc: dns.unverifiable ? 'unknown' : dns.missing.includes('dmarc') ? 'missing' : 'present',
        dmarcStart: DMARC_START,
        auth,
        guide: provider ? PROVIDER_GUIDE[provider] ?? null : null,
      });
    } catch (err) { next(err); }
  });

  // ── templates ──
  app.post(`${ORG}/templates`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      // ADR 0955 D8 — an SMS template has no subject line.
      const fmt = parseFormat(body.format);
      const subject = fmt === 'sms' ? (typeof body.subject === 'string' ? body.subject : '') : requireString(body.subject, 'subject');
      const t = await createTemplate({ tenantId, orgId, name: requireString(body.name, 'name'), subject, body: requireString(body.body, 'body'), ...(fmt ? { format: fmt } : {}), createdBy: user.userId });
      res.status(201).json(t);
    } catch (err) { next(err); }
  });
  // ADR 0256 — server-authoritative safe-markdown preview for the compose editor
  //   (single renderer → what you see is what sends, modulo tracked links + pixel).
  app.post(`${ORG}/preview`, async (req, res, next) => {
    try {
      await authz(req, 'workspace:read');
      const body = (req.body ?? {}) as Record<string, unknown>;
      res.json({ html: renderMarkdownPreview(requireString(body.body, 'body')) });
    } catch (err) { next(err); }
  });
  app.get(`${ORG}/templates`, async (req, res, next) => {
    try { const { orgId, tenantId } = await authz(req, 'workspace:read'); res.json({ templates: await listTemplates(tenantId, orgId) }); }
    catch (err) { next(err); }
  });
  // ADR 0519 — ONE template by id, for the `/email/templates/:templateId` editor.
  // That page is reachable by bookmark, shared link, or reload with no list in
  // memory, so it must not depend on the collection page having fetched one.
  // Host-extension route (`/v1/host/openwop-app/*`) — non-normative, no RFC.
  app.get(`${ORG}/templates/:templateId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const tpl = await getTemplate(tenantId, orgId, req.params.templateId);
      if (!tpl) throw new OpenwopError('not_found', 'Template not found.', 404, { templateId: req.params.templateId });
      res.json(tpl);
    } catch (err) { next(err); }
  });
  app.patch(`${ORG}/templates/:templateId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch: { name?: string; subject?: string; body?: string; format?: EmailBodyFormat } = {};
      if (typeof body.name === 'string') patch.name = body.name;
      if (typeof body.subject === 'string') patch.subject = body.subject;
      if (typeof body.body === 'string') patch.body = body.body;
      const fmt = parseFormat(body.format);
      if (fmt) patch.format = fmt;
      const expectedVersion = parseExpectedVersion(body.expectedVersion, req.get('if-match'));
      const t = await updateTemplate(tenantId, orgId, req.params.templateId, patch, { ...(expectedVersion !== undefined ? { expectedVersion } : {}), actor: user.userId });
      if (!t) throw new OpenwopError('not_found', 'Template not found.', 404, { templateId: req.params.templateId });
      res.json(t);
    } catch (err) { next(err); }
  });
  // ADR 0905 D1 — immutable template versions: history, one version, a diff, restore.
  // Host-extension routes (`/v1/host/openwop-app/*`) — non-normative, no RFC.
  app.get(`${ORG}/templates/:templateId/versions`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const versions = await listTemplateVersions(tenantId, orgId, req.params.templateId);
      if (!versions) throw new OpenwopError('not_found', 'Template not found.', 404, { templateId: req.params.templateId });
      res.json({ versions });
    } catch (err) { next(err); }
  });
  app.get(`${ORG}/templates/:templateId/versions/:version`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const v = await getTemplateVersion(tenantId, orgId, req.params.templateId, Number(req.params.version));
      if (!v) throw new OpenwopError('not_found', 'Template version not found.', 404, { templateId: req.params.templateId, version: req.params.version });
      res.json(v);
    } catch (err) { next(err); }
  });
  // The diff is computed server-side by the ONE text differ (`host/textDiff.ts`, ADR 0069)
  // and rendered by the shared `ArtifactDiffView`. `against` defaults to the current version.
  app.get(`${ORG}/templates/:templateId/versions/:version/diff`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const tpl = await getTemplate(tenantId, orgId, req.params.templateId);
      if (!tpl) throw new OpenwopError('not_found', 'Template not found.', 404, { templateId: req.params.templateId });
      const against = req.query.against === undefined ? templateVersionOf(tpl) : Number(req.query.against);
      const [from, to] = await Promise.all([
        getTemplateVersion(tenantId, orgId, tpl.templateId, Number(req.params.version)),
        getTemplateVersion(tenantId, orgId, tpl.templateId, against),
      ]);
      if (!from || !to) throw new OpenwopError('not_found', 'Template version not found.', 404, { templateId: tpl.templateId });
      res.json({
        templateId: tpl.templateId, from: from.version, to: to.version,
        subject: { from: from.subject, to: to.subject, changed: from.subject !== to.subject },
        format: { from: from.format ?? 'text', to: to.format ?? 'text' },
        body: diffText(from.body, to.body),
      });
    } catch (err) { next(err); }
  });
  app.post(`${ORG}/templates/:templateId/versions/:version/restore`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const expectedVersion = parseExpectedVersion(body.expectedVersion, req.get('if-match'));
      const t = await restoreTemplateVersion(tenantId, orgId, req.params.templateId, Number(req.params.version), { ...(expectedVersion !== undefined ? { expectedVersion } : {}), actor: user.userId });
      if (!t) throw new OpenwopError('not_found', 'Template version not found.', 404, { templateId: req.params.templateId, version: req.params.version });
      res.json(t);
    } catch (err) { next(err); }
  });
  app.delete(`${ORG}/templates/:templateId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      if (!(await deleteTemplate(tenantId, orgId, req.params.templateId))) throw new OpenwopError('not_found', 'Template not found.', 404, { templateId: req.params.templateId });
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // ── campaigns ──
  app.post(`${ORG}/campaigns`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const templateId = requireString(body.templateId, 'templateId');
      if (!(await getTemplate(tenantId, orgId, templateId))) throw new OpenwopError('validation_error', 'Unknown templateId for this org.', 400, { templateId });
      const stage = optionalString(body.stage);
      if (stage && !CONTACT_STAGES.includes(stage as ContactStage)) throw new OpenwopError('validation_error', '`stage` is not a valid contact stage.', 400, { field: 'stage' });
      const segmentId = optionalString(body.segmentId);
      // ADR 0941 P2 — the MarketingCampaign this send belongs to; `createCampaign`
      // refuses a dangling or cross-org id (a uniform 404).
      const marketingCampaignId = optionalString(body.marketingCampaignId);
      // Mutual-exclusivity + segment-existence are enforced in `createCampaign`
      // itself (ADR 0211 §2) so every caller — this route, a replay/fork, a
      // future workflow verb — gets the same 400, not just the HTTP path.
      const c = await createCampaign({
        tenantId, orgId, templateId,
        ...(stage ? { stage: stage as ContactStage } : {}),
        ...(segmentId ? { segmentId } : {}),
        ...(marketingCampaignId ? { marketingCampaignId } : {}),
        ...(optionalString(body.topicId) ? { topicId: optionalString(body.topicId)! } : {}),
        createdBy: user.userId,
      });
      res.status(201).json(c);
    } catch (err) { next(err); }
  });
  app.get(`${ORG}/campaigns`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      // ADR 1257 D5 — each campaign carries its schedule, so the page needs no read per row.
      const scheduled = await schedulesForOrg(tenantId, orgId);
      // `canSchedule`: the sub-toggle is on and the campaign is approved, so the page
      // offers "Schedule…" (what else it needs is read when the dialog opens).
      const on = await scheduledSendsOn(tenantId);
      res.json({ campaigns: (await listCampaigns(tenantId, orgId)).map((c) => ({
        ...c,
        ...(scheduled.has(c.campaignId) ? { schedule: scheduled.get(c.campaignId) } : {}),
        ...(on && c.status === 'approved' ? { canSchedule: true } : {}),
      })) });
    }
    catch (err) { next(err); }
  });
  app.delete(`${ORG}/campaigns/:campaignId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      if (!(await deleteCampaign(tenantId, orgId, req.params.campaignId))) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: req.params.campaignId });
      res.status(204).end();
    } catch (err) { next(err); }
  });
  // ── ADR 0905 D7 — subscription topics (opt-out lists; the ASM-group port) ──
  app.get(`${ORG}/topics`, async (req, res, next) => {
    try { const { orgId, tenantId } = await authz(req, 'workspace:read'); res.json({ topics: await listTopics(tenantId, orgId), max: MAX_TOPICS_PER_ORG }); }
    catch (err) { next(err); }
  });
  app.post(`${ORG}/topics`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const t = await createTopic({ tenantId, orgId, name: requireString(body.name, 'name'), ...(typeof body.description === 'string' ? { description: body.description } : {}), createdBy: user.userId });
      res.status(201).json(t);
    } catch (err) { next(err); }
  });
  app.patch(`${ORG}/topics/:topicId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const t = await updateTopic(tenantId, orgId, req.params.topicId, { ...(typeof body.name === 'string' ? { name: body.name } : {}), ...(typeof body.description === 'string' ? { description: body.description } : {}) });
      if (!t) throw new OpenwopError('not_found', 'Topic not found.', 404, { topicId: req.params.topicId });
      res.json(t);
    } catch (err) { next(err); }
  });
  app.delete(`${ORG}/topics/:topicId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      if (!(await deleteTopic(tenantId, orgId, req.params.topicId))) throw new OpenwopError('not_found', 'Topic not found.', 404, { topicId: req.params.topicId });
      // The topic is gone first, so a failure here leaves unread rows, never a live opt-out lost.
      await deleteTopicOptOutsForTopic(tenantId, orgId, req.params.topicId);
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // ADR 0905 D3 — send review. Submit queues (or re-pins) the ONE `email-campaign-send`
  // row; the decision happens in the shared Approvals inbox (`/approvals/:id/claim|reject`).
  app.post(`${ORG}/campaigns/:campaignId/submit-review`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const { campaign, approval } = await submitForReview(tenantId, orgId, req.params.campaignId, user.userId);
      res.json({ campaign, approvalId: approval.approvalId });
    } catch (err) { next(err); }
  });
  // ADR 0955 D9 (P3b-1a) — set (`{ test }`) or clear (`{ test: null }`) a draft campaign's subject,
  // content or send-time test. Needs Experiments ON: the test is an ADR 0949
  // experiment. A campaign with a test cannot send until P3b-1b ships the split.
  app.put(`${ORG}/campaigns/:campaignId/test`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      await requireFeatureEnabled(req, 'experiments', 'Experiments');
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (!('test' in body)) throw new OpenwopError('validation_error', 'Send { test: {…} } to set a test, or { test: null } to remove it.', 400, { field: 'test' });
      res.json({ campaign: await setCampaignTest(tenantId, orgId, req.params.campaignId, body.test) });
    } catch (err) { next(err); }
  });
  app.post(`${ORG}/campaigns/:campaignId/withdraw-review`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      res.json(await withdrawReview(tenantId, orgId, req.params.campaignId));
    } catch (err) { next(err); }
  });
  app.post(`${ORG}/campaigns/:campaignId/send`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const resend = (req.body ?? {} as Record<string, unknown>).resend === true;
      // ADR 0905 D4 — "approval required" is the answer before any provider question.
      const pre = await getCampaign(tenantId, orgId, req.params.campaignId);
      // ADR 1257 — a scheduled campaign is sent by its schedule; a manual send would
      // race the sweep. Cancel or stop the schedule first.
      const sched = pre ? await getSchedule(tenantId, orgId, pre.campaignId) : null;
      if (sched && (sched.state === 'scheduled' || sched.state === 'sending' || sched.state === 'held')) {
        throw new OpenwopError('conflict', sched.state === 'scheduled'
          ? 'This campaign is scheduled. Cancel the schedule to send it now.'
          : 'This campaign is being sent by its schedule. Resume or stop the schedule instead.', 409, { reason: 'campaign_scheduled', campaignId: pre!.campaignId, state: sched.state });
      }
      if (pre && !(pre.status === 'sent' && !resend)) await assertSendAllowed(tenantId, orgId, pre, resend);
      // Order of honest failures: sender address unconfigured → 501
      // capability_not_provided (checked in sendCampaign, before the provider is
      // needed); no SendGrid connection for the acting user → 409
      // credential_required (preflighted here, ONCE, not per-recipient). Real
      // dispatch rides the EXISTING ctx.email.send brokered SendGrid spine
      // (ADR 0024 / ADR 0019 correction note) — no parallel egress path.
      const settingsRow = await getEmailSettings(tenantId, orgId);
      const provider = settingsRow?.senderAddress
        ? await makeBrokeredCampaignProvider({ storage, tenantId, orgId, actingUserId: user.userId, purpose: 'marketing' })
        : undefined; // sendCampaign 501s on the missing sender before any dispatch
      const c = await sendCampaign(tenantId, orgId, req.params.campaignId, { resend, ...(provider ? { provider } : {}) });
      if (!c) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: req.params.campaignId });
      res.json(c);
    } catch (err) { next(err); }
  });
  // R2 EM-G3 — test send: one email to an explicit recipient; marked, never
  // ledgered (stats derive from the ledger, so a test row would corrupt them).
  app.post(`${ORG}/campaigns/:campaignId/test-send`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      // ADR 0848 D5 — metered BEFORE any provider or sender is resolved.
      const retryAfter = takeTestSendBudget(tenantId, user.userId);
      if (retryAfter > 0) {
        res.set('Retry-After', String(retryAfter));
        throw new OpenwopError('rate_limited', `Too many test sends — try again in ${Math.ceil(retryAfter / 60)} minute(s).`, 429, { retryAfterSeconds: retryAfter, limit: 'email_test_send' });
      }
      const to = typeof (req.body ?? {}).to === 'string' ? (req.body as { to: string }).to.trim() : '';
      const settingsRow = await getEmailSettings(tenantId, orgId);
      const provider = settingsRow?.senderAddress
        ? await makeBrokeredCampaignProvider({ storage, tenantId, orgId, actingUserId: user.userId, purpose: 'marketing' })
        : undefined;
      await sendTestEmail(tenantId, orgId, req.params.campaignId, to, provider ? { provider } : {});
      // ADR 1257 D2 guard 3 — which version this member has now seen as a test.
      await recordTestSend(tenantId, orgId, req.params.campaignId, user.userId);
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // ADR 1257 (Campaign Studio LIF-02) — scheduled sends. GET returns the schedule and
  // what scheduling still needs (D5); the writes need the org's write floor.
  app.get(`${ORG}/campaigns/:campaignId/schedule`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:read');
      const campaign = await getCampaign(tenantId, orgId, req.params.campaignId);
      if (!campaign) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: req.params.campaignId });
      const schedule = await getSchedule(tenantId, orgId, campaign.campaignId);
      // ADR 1257 P2 — the client's default zone: the dialog says recipients with no known
      // zone get a recipient-local send at that zone's time.
      const clientZone = await clientDefaultZone(tenantId, orgId).catch(() => undefined);
      res.json({ schedule: schedule ? summarize(schedule, clientZone) : null, readiness: await scheduleReadiness(tenantId, orgId, campaign, user.userId), ...(clientZone ? { clientZone } : {}) });
    } catch (err) { next(err); }
  });
  app.post(`${ORG}/campaigns/:campaignId/schedule`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const extra = Object.keys(body).filter((k) => !['at', 'kind', 'localDate', 'localTime'].includes(k));
      if (extra.length) throw new OpenwopError('validation_error', `Unknown field(s): ${extra.join(', ')}.`, 400, { fields: extra });
      const row = await scheduleCampaign(tenantId, orgId, req.params.campaignId, user.userId, { kind: body.kind, at: body.at, localDate: body.localDate, localTime: body.localTime });
      res.status(201).json({ schedule: summarize(row, row.kind === 'recipient-local' ? await clientDefaultZone(tenantId, orgId).catch(() => undefined) : undefined) });
    } catch (err) { next(err); }
  });
  app.delete(`${ORG}/campaigns/:campaignId/schedule`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      res.json({ schedule: summarize(await cancelSchedule(tenantId, orgId, req.params.campaignId, user.userId)) });
    } catch (err) { next(err); }
  });
  app.post(`${ORG}/campaigns/:campaignId/schedule/hold`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      res.json({ schedule: summarize(await holdSchedule(tenantId, orgId, req.params.campaignId, user.userId)) });
    } catch (err) { next(err); }
  });
  app.post(`${ORG}/campaigns/:campaignId/schedule/resume`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      res.json({ schedule: summarize(await resumeSchedule(tenantId, orgId, req.params.campaignId, user.userId)) });
    } catch (err) { next(err); }
  });

  // C4 (ADR 0218) — engagement read: clicks + unsubscribes for one campaign.
  // ADR 1256 P4 — who this campaign would reach now, by the same rule the send
  // uses (`campaignAudienceDetail`), and how many not-assigned contacts that
  // rule leaves out. A COUNT only: the page shows it in the send confirmation.
  app.get(`${ORG}/campaigns/:campaignId/audience`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const campaign = await getCampaign(tenantId, orgId, req.params.campaignId);
      if (!campaign) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: req.params.campaignId });
      const a = await campaignAudienceDetail(tenantId, campaign);
      res.json({ reached: a.reached.length, leftOutNotAssigned: a.leftOutNotAssigned });
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/campaigns/:campaignId/engagement`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      // R2 EM-SP-3 — the sends route verifies the campaign belongs to THIS
      // org; this route didn't, so any org in the tenant could read another
      // org's engagement events by id.
      if (!(await getCampaign(tenantId, orgId, req.params.campaignId))) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: req.params.campaignId });
      const stats = await engagementStats(tenantId, req.params.campaignId);
      const events = await listEngagement(tenantId, req.params.campaignId);
      res.json({ stats, events: events.slice(0, 200) });
    } catch (err) { next(err); }
  });

  // ADR 1266 P4 — who the provider never confirmed in the current send, and what a
  // person can do about a held one. Names and addresses come from the CRM row, only
  // for contacts in this tenant (a contact from elsewhere is listed by id alone).
  app.get(`${ORG}/campaigns/:campaignId/unconfirmed`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const people = await listUnconfirmedPeople(tenantId, orgId, req.params.campaignId);
      if (!people) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: req.params.campaignId });
      const rows = await Promise.all(people.map(async (p) => {
        const c = await getContact(p.contactId).catch(() => null);
        const mine = c && c.tenantId === tenantId;
        return { contactId: p.contactId, state: p.state, since: p.since, ...(mine && c.name ? { name: c.name } : {}), ...(mine && c.email ? { email: c.email } : {}) };
      }));
      res.json({ people: rows });
    } catch (err) { next(err); }
  });
  app.post(`${ORG}/campaigns/:campaignId/unconfirmed/:contactId/send-again`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      await sendHeldAgain(tenantId, orgId, req.params.campaignId, req.params.contactId, user.userId);
      res.json({ ok: true, campaign: await getCampaign(tenantId, orgId, req.params.campaignId) });
    } catch (err) { next(err); }
  });
  app.post(`${ORG}/campaigns/:campaignId/unconfirmed/:contactId/drop`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      await dropHeld(tenantId, orgId, req.params.campaignId, req.params.contactId, user.userId);
      res.json({ ok: true, campaign: await getCampaign(tenantId, orgId, req.params.campaignId) });
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/campaigns/:campaignId/sends`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      if (!(await getCampaign(tenantId, orgId, req.params.campaignId))) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId: req.params.campaignId });
      res.json({ sends: await listSends(tenantId, req.params.campaignId) });
    } catch (err) { next(err); }
  });

  // ── C4 (ADR 0218) — PUBLIC engagement endpoints ─────────────────────────
  // Unauthed by design (the recipient's mail client follows them); the prefix
  // is allowlisted in middleware/auth.ts. Tokens are opaque server-side rows —
  // no contact id or address ever rides a URL. Toggle-independent: a recipient
  // must always be able to unsubscribe, even if the email feature is later
  // toggled off (CAN-SPAM/GDPR posture).
  const PUB = '/host/openwop-app/public-email';
  const urlencoded = express.urlencoded({ extended: false, limit: '16kb' });
  app.use([`${PUB}/u`, `${PUB}/p`], publicPageHeaders); // ADR 0848 D8

  // ── ADR 0241 — PUBLIC bounce/complaint receive endpoint ─────────────────────
  // Signature-gated (the provider signature IS the credential; no host auth),
  // toggle-independent (a provider keeps POSTing regardless). Resolves the tenant
  // from the opaque :webhookId's stored config, verifies the provider signature
  // BEFORE any parsing, then suppresses hard bounces + complaints. The raw body
  // for signature verification is captured by the scoped parser in index.ts.
  app.post(`${PUB}/events/:webhookId`, async (req, res, next) => {
    try {
      const rawBody = req.rawBody ? req.rawBody.toString('utf8') : '';
      const outcome = await ingestBounceWebhook({
        webhookId: req.params.webhookId,
        rawBody,
        body: req.body,
        headers: {
          sendgridSignature: req.get('x-twilio-email-event-webhook-signature') ?? undefined,
          sendgridTimestamp: req.get('x-twilio-email-event-webhook-timestamp') ?? undefined,
          authorization: req.get('authorization') ?? undefined,
        },
        now: Date.now(),
      });
      switch (outcome.status) {
        case 'not_found': res.status(404).type('text/plain').send('Unknown webhook.'); return;
        case 'unauthorized': res.status(401).type('text/plain').send('Signature verification failed.'); return;
        case 'too_large': res.status(413).type('text/plain').send('Event batch too large.'); return;
        default:
          // ADR 0655 D9 (EM-8) — a signal whose suppression write did not land answers 503
          // so the provider REDELIVERS (hard signals are idempotent); 200 said "received"
          // over a bounce that never suppressed.
          res.status(outcome.failed > 0 ? 503 : 200).json({ received: outcome.failed === 0, suppressed: outcome.suppressed, escalated: outcome.escalated, failed: outcome.failed }); return;
      }
    } catch (err) { next(err); }
  });

  // ADR 0242 — open-tracking pixel. ALWAYS serves the 1×1 transparent GIF (never
  // a broken image in the recipient's inbox); records an open only when the token
  // resolves. `no-store` so a caching proxy can't swallow re-opens. Opens are
  // APPROXIMATE (image-load dependent) — see the ADR.
  const PIXEL_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  app.get(`${PUB}/o/:token`, async (req, res, next) => {
    try {
      await recordOpen(req.params.token).catch(() => undefined); // best-effort
      res.status(200).set('Cache-Control', 'no-store, no-cache, must-revalidate, private').set('Pragma', 'no-cache').type('image/gif').send(PIXEL_GIF);
    } catch (err) { next(err); }
  });

  app.get(`${PUB}/c/:token`, async (req, res, next) => {
    try {
      const url = await recordClick(req.params.token);
      if (!url) { res.status(404).send('Unknown link.'); return; }
      // ENG-1: guard the open-redirect at the SINK — only ever 302 to an http(s)
      // destination, independent of the mint path's `https?://` regex. Belt-and-
      // suspenders: any future writer of a click URL stays safe here. A non-
      // http(s) scheme (javascript:, data:) or an unparseable URL 404s, never
      // redirects. (Not a domain allowlist — email legitimately links to many
      // hosts, so allowlisting would break the feature.)
      if (!isSafeRedirect(url)) { res.status(404).send('Unknown link.'); return; }
      res.redirect(302, url);
    } catch (err) { next(err); }
  });
  // GET renders a CONFIRM page — it MUST NOT mutate (grade-code AUDIT-3):
  // mail-security scanners, corporate link-rewriters, and browser prefetchers
  // issue GET on every link in an email, so a state-changing GET auto-
  // unsubscribes recipients who never clicked, silently eroding the list on
  // every send. The POST below performs the opt-out (RFC 8058 one-click posture,
  // mirroring the /p GET-shows / POST-writes split).
  app.get(`${PUB}/u/:token`, async (req, res, next) => {
    try {
      const row = await resolveUnsubscribeToken(req.params.token);
      // CMPUX-16: localize from the recipient's Accept-Language (their browser).
      const locale = resolvePublicLocale(req.headers['accept-language']);
      if (!row) { log.info('public token refused', { kind: 'unsubscribe' }); sendPublicError(res, 404, 'unknownUnsubscribeLink', locale); return; }
      // ADR 1256 P5 — a client's email offers "this client" first and "all senders" second.
      const client = await unsubscribeClientOf(req.params.token);
      res.status(200).type('html').send(renderUnsubscribePage(req.params.token, 'prompt', publicPageBundle(locale), locale, row.prefsToken, client?.name));
    } catch (err) { next(err); }
  });
  app.post(`${PUB}/u/:token`, urlencoded, async (req, res, next) => {
    try {
      const locale = resolvePublicLocale(req.headers['accept-language']);
      // ENG-2: defense-in-depth same-origin guard (the token remains the primary
      // guard; RFC 8058 no-Origin one-click POSTs pass).
      if (!sameOriginOrAbsent(req)) { sendPublicError(res, 403, 'crossOriginRejected', locale); return; }
      // EM-UX-2: read the sibling BEFORE the mutation — `recordUnsubscribe`
      // resolves the row internally and does not hand it back.
      const prefsToken = await siblingPreferencesToken(req.params.token);
      // ADR 1256 P5 — `scope=all` is the page's second button. Anything else, including
      // an RFC 8058 one-click POST (`List-Unsubscribe=One-Click`), stops only the client
      // whose email carried the link, when it names one.
      const scope = (req.body as Record<string, unknown> | undefined)?.scope === 'all' ? 'all' : 'client';
      const outcome = await recordUnsubscribe(req.params.token, { scope });
      if (outcome.status === 'unknown') { log.info('public token refused', { kind: 'unsubscribe' }); sendPublicError(res, 404, 'unknownUnsubscribeLink', locale); return; }
      // EM-2/EM-UX-1: a failed durable write MUST NOT render the done page. On
      // 'partial' the recipient is still on the list, so we render the honest
      // failure state — which keeps the POST form on the page, because the done
      // state renders no form and left the recipient with no retry path at all.
      // CORRECTED 2026-10-07 (ADR 0848 D7): campaign mail now carries the RFC 8058
      // `List-Unsubscribe` + `List-Unsubscribe-Post` headers, so mail providers DO POST
      // here (Origin-less, form-encoded) and a 503 provokes their retry. The paragraph
      // below was true when written and is kept for its reasoning about the status.
      // The 503 is an HONEST STATUS, and that is the whole of its rationale
      // (review MEDIUM-4). This comment used to justify it as "an RFC 8058
      // one-click POST is a machine caller that reads the status" — that
      // describes a caller THIS PRODUCT DOES NOT HAVE: the host emits no
      // `List-Unsubscribe` / `List-Unsubscribe-Post` header on any send (see the
      // note at the top of engagementService.ts), so no mail provider will ever
      // POST here. The only caller is the human browser submitting the page's own
      // form. The 503 stands because a durable write that did not land must not be
      // reported as 2xx to anyone — a proxy, a log, a curl, a future one-click
      // integration — and the page it renders carries the retry. Every leg is
      // idempotent, so re-submitting completes the opt-out.
      const done = outcome.status === 'revoked';
      res.status(done ? 200 : 503).type('html')
        .send(renderUnsubscribePage(req.params.token, done ? 'done' : 'failed', publicPageBundle(locale), locale, prefsToken ?? undefined,
          done ? outcome.client?.name : (scope === 'client' ? (await unsubscribeClientOf(req.params.token))?.name : undefined), scope));
    } catch (err) { next(err); }
  });

  // ── ADR 0227 — PUBLIC preference center ─────────────────────────────────
  // Same public-token posture as /c and /u (opaque token, no PII in the URL,
  // toggle-independent — a recipient must always be able to narrow consent).
  // Server-rendered, self-contained HTML (inline styles, zero external assets)
  // — deliberately NOT the SPA: it opens from a mail client on any device.
  app.get(`${PUB}/p/:token`, async (req, res, next) => {
    try {
      const locale = resolvePublicLocale(req.headers['accept-language']);
      const row = await resolvePreferencesToken(req.params.token);
      if (!row) { log.info('public token refused', { kind: 'preferences' }); sendPublicError(res, 404, 'unknownPreferencesLink', locale); return; }
      const { effective } = await channelViewFor(row);
      const current = {} as Record<PreferenceChannel, boolean>;
      for (const ch of PREFERENCE_CHANNELS) current[ch] = effective(ch);
      const topicView = await topicViewFor(row);
      res.status(200).type('html').send(renderPreferencesPage(req.params.token, current, 'form', publicPageBundle(locale), locale, topicView));
    } catch (err) { next(err); }
  });
  app.post(`${PUB}/p/:token`, urlencoded, async (req, res, next) => {
    try {
      const locale = resolvePublicLocale(req.headers['accept-language']);
      // ENG-2: defense-in-depth same-origin guard (see /u; the token is primary).
      if (!sameOriginOrAbsent(req)) { sendPublicError(res, 403, 'crossOriginRejected', locale); return; }
      const row = await resolvePreferencesToken(req.params.token);
      if (!row) { log.info('public token refused', { kind: 'preferences' }); sendPublicError(res, 404, 'unknownPreferencesLink', locale); return; }
      const saidAt = new Date().toISOString();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const on = (k: string): boolean => { const v = body[k]; return v === 'on' || v === 'true' || v === '1'; };
      const choice = { email: on('email'), sms: on('sms'), push: on('push') };
      const anyOn = choice.email || choice.sms || choice.push;
      // ADR 0905 D7 — topics: a CLOSED world (only the token's org topics, at most 20), so
      // an unauthenticated form cannot mint rows. Unticking narrows (always accepted);
      // re-ticking an opted-out topic WIDENS and rides the same fresh-link rule below.
      const topicView = await topicViewFor(row);
      const topicChoice = new Map(topicView.topics.map((t) => [t.topicId, on(`topic:${t.topicId}`)]));
      const topicWidening = topicView.topics.some((t) => topicChoice.get(t.topicId) && topicView.optedOut.has(t.topicId));
      // ADR 0655 D3 (EMWF-3 / EM-UX-23) — NARROWING is accepted from this link
      // forever (the opt-out must keep working); WIDENING — any channel turning ON
      // whose EFFECTIVE stored value is off — needs a FRESH link and a clean
      // address. This token binds to nothing (no claim, no TTL — by design for the
      // opt-out), so a forwarded newsletter or a years-old archive used to re-grant
      // marketing consent AND clear the erasure tombstone. "Effective" is the
      // `isAllowed` rule: the channel specific, else the umbrella, else off.
      const { effective, clientOrgId, elsewhere, addresses, standing } = await channelViewFor(row);
      const widening = PREFERENCE_CHANNELS.some((ch) => choice[ch] && !effective(ch)) || topicWidening;
      const ageMs = Date.now() - Date.parse(row.createdAt);
      const fresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= preferenceWidenMs();
      if (widening) {
        let refused: 'refused-stale' | 'refused-suppressed' | 'refused-erased' | null = fresh ? null : 'refused-stale';
        if (!refused && !row.email) refused = 'refused-suppressed'; // no address on the row ⇒ the suppression leg cannot run
        if (!refused && row.email && (await standingRefusal(row.tenantId, undefined, 'email', [row.email])) === 'blocked') refused = 'refused-suppressed';
        // The same for one client's row: only the copy of an earlier no ends with this yes.
        if (!refused && ((topicWidening && standing.email === 'blocked') || PREFERENCE_CHANNELS.some((ch) => choice[ch] && !effective(ch) && standing[ch] === 'blocked'))) refused = 'refused-suppressed';
        if (!refused && ((await isErasureTombstoned(row.tenantId, row.contactId)) || (row.email ? await isErasureTombstoned(row.tenantId, row.email) : false))) refused = 'refused-erased'; // ADR 0657 D7 — the truth, and no instruction nobody can honour
        if (refused) {
          log.info('preference-center re-grant refused', { tenantId: row.tenantId, reason: refused, fresh });
          const current = {} as Record<PreferenceChannel, boolean>;
          for (const ch of PREFERENCE_CHANNELS) current[ch] = effective(ch);
          res.status(409).type('html').send(renderPreferencesPage(req.params.token, current, refused, publicPageBundle(locale), locale, topicView));
          return;
        }
      }
      // Write through the ONE consent service (never a store write): specifics
      // + the umbrella derived from them (any channel on ⇒ umbrella true; all
      // off ⇒ a full marketing opt-out). This page governs MARKETING only —
      // the subject's analytics choice is preserved, not reset.
      //
      // CONS-3 / review F4 — MERGE, never replace. This was the second writer
      // the CONS-3 census ("all three wholesale writers") missed, and like the
      // one-click unsubscribe it is PUBLIC and unauthenticated. `recordConsent`
      // builds the row from `input` alone, so submitting this form DESTROYED
      // the subject's stored `legalBasis`, `purposes` and `region` — the
      // Art. 6 lawful-basis evidence. The merge carries all three forward and
      // makes the hand-preserved `analytics` unnecessary: an unmentioned
      // category keeps its stored value by construction, which is the whole
      // point of `partialCategories`.
      //
      // WHATSAPP is deliberately asymmetric. This page has no whatsapp control,
      // so on a partial opt-in it is NOT mentioned and keeps its stored value —
      // previously the wholesale write dropped it, meaning ticking "email" here
      // silently revoked a whatsapp opt-in the subject never spoke to (CONS-3's
      // shape, in the restrictive direction). On an ALL-OFF submit the subject
      // IS speaking to the whole umbrella, so `fullMarketingOptOut()` turns
      // every channel off explicitly — under merge semantics a stored
      // `marketing.sms: true` would otherwise outlive a `marketing: false`
      // (`isAllowed` prefers the specific), i.e. an opt-out that does not opt
      // out.
      try {
        // ADR 0905 (correction 2026-12-23) — the contact is with another client, whose consent this
        // is now. This link speaks for its own sender only, which keeps the no below.
        if (elsewhere) await assertNotErased(row.tenantId, row.contactId);
        else await mergeConsentCategories({
          tenantId: row.tenantId,
          subjectKey: row.contactId,
          categories: anyOn
            ? {
              marketing: true,
              'marketing.email': choice.email,
              'marketing.sms': choice.sms,
              'marketing.push': choice.push,
            }
            : fullMarketingOptOut(),
          source: `preference-center:${row.campaignId}`,
          // ADR 0655 D3 — a public, unauthenticated form never un-erases a subject.
          });
      } catch (err) {
        // ADR 0657 D10 — the write barrier: an erased subject's link has nothing to manage;
        // say so (refused-erased) instead of 'saved' over a write that never landed.
        if (err instanceof OpenwopError && err.code === 'subject_erased') {
          const current = {} as Record<PreferenceChannel, boolean>;
          for (const ch of PREFERENCE_CHANNELS) current[ch] = effective(ch);
          res.status(409).type('html').send(renderPreferencesPage(req.params.token, current, 'refused-erased', publicPageBundle(locale), locale, topicView));
          return;
        }
        throw err;
      }
      // ADR 0905 D7 — topic opt-outs through the ONE consent owner (narrowing; a re-tick
      // only reaches here past the widening gate above).
      if (topicView.orgId) {
        for (const t of topicView.topics) {
          const want = topicChoice.get(t.topicId) === true;
          if (want === !topicView.optedOut.has(t.topicId)) continue; // unchanged
          await setTokenTopicOptOut(row, topicView.orgId, t.topicId, !want);
        }
      }
      // ADR 0905 — email on, from a fresh link, is the person's own yes to this link's sender: the
      // link reached this address. It is recorded for that sender, and ends the kept copy of their
      // earlier no: the client's own, or the workspace-wide one when the sender is no client and
      // the contact is with none. A text yes is not theirs to prove here (START does). Whatever
      // still stops a channel they turned on is read back: the page never says saved over it.
      let stillStopped = false;
      if (choice.email && fresh && row.email) {
        try {
          await recordOwnYes({ tenantId: row.tenantId, orgId: row.orgId, channel: 'email', address: row.email, source: `preference-center:${row.campaignId}`, at: saidAt });
          if (clientOrgId || !elsewhere) await liftKeptRefusals(row.tenantId, clientOrgId, 'email', addresses.email, saidAt);
        } catch (e) { log.warn('preference-center own yes not recorded', { error: e instanceof Error ? e.message : String(e) }); }
      }
      if (ADDRESSED_CHANNELS.some((ch) => choice[ch])) {
        const { standing: after } = await channelViewFor(row);
        stillStopped = ADDRESSED_CHANNELS.some((ch) => choice[ch] && after[ch] !== 'clear');
      }
      let overlayFailed = false;
      // Left off here, even if it already showed as off: their yes to this sender ends. All off
      // on the workspace's own link is a no to every sender, by text too (the row written below
      // ends the email ones).
      try {
        for (const ch of ADDRESSED_CHANNELS) if (!choice[ch]) for (const address of addresses[ch]) await endOwnYes(row.tenantId, row.orgId, ch, address);
        if (!anyOn && !clientOrgId && !elsewhere) for (const number of addresses.sms) await endEveryOwnYes(row.tenantId, 'sms', number);
      } catch (e) {
        overlayFailed = true;
        log.warn('preference-center own yes not ended', { error: e instanceof Error ? e.message : String(e) });
      }
      if (elsewhere && row.orgId) {
        for (const ch of ADDRESSED_CHANNELS) {
          // Only what this person turned off here; with everything off, every channel.
          if (choice[ch] || (anyOn && !effective(ch))) continue;
          try { await keepRefusalFor(row.tenantId, row.orgId, ch, addresses[ch]); }
          catch (e) {
            overlayFailed = true;
            log.warn('preference-center client refusal not kept', { error: e instanceof Error ? e.message : String(e) });
          }
        }
        // A channel ticked here that this sender still may not use is not "saved".
        const now = await channelViewFor(row);
        if (PREFERENCE_CHANNELS.some((ch) => choice[ch] && !now.effective(ch))) stillStopped = true;
      } else if (!anyOn && row.email) {
        // All channels off = an unsubscribe: mirror `recordUnsubscribe`'s
        // operational overlay (idempotent upsert; removal is an operator act
        // via the authed suppression API — consent alone doesn't un-suppress).
        try { await addSuppression(row.tenantId, row.email, 'unsubscribed', `contact:${row.contactId}`, `preference-center:${row.campaignId}`); }
        catch (e) {
          // EM-2: this used to swallow the failure and render the SAVED page —
          // the same false-success shape as the unsubscribe route one file over.
          // The consent write above did land, but suppression is the overlay
          // `suppressionBlocksSend` reads, so a full opt-out is not enforced.
          overlayFailed = true;
          log.warn('preference-center suppression failed', { error: e instanceof Error ? e.message : String(e) });
        }
      }
      // The form re-renders in every state, so 'partial' already carries its own
      // retry (re-submitting is idempotent). 503 for the same reason as /u — a
      // durable write that did not land is not a 2xx. (NOT a machine-caller
      // argument: nothing but a human browser ever posts here. See /u above.)
      res.status(overlayFailed ? 503 : 200).type('html')
        .send(renderPreferencesPage(req.params.token, choice, overlayFailed ? 'partial' : stillStopped ? 'stopped' : 'saved', publicPageBundle(locale), locale, await topicViewFor(row)));
    } catch (err) { next(err); }
  });
}

/** ENG-1: a click destination is safe to 302 to only if it parses as an http(s)
 *  URL. Rejects javascript:/data:/mailto: schemes and malformed URLs at the
 *  redirect sink, independent of the mint path's `https?://` regex. */
function isSafeRedirect(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch { return false; }
}

/** The hosts a public-email POST may legitimately originate from: the request's
 *  own Host PLUS any configured public base URL. Behind the Firebase→Cloud Run
 *  proxy the browser Origin is the public host (app.openwop.dev) while Express
 *  may see the internal *.run.app Host — so a bare Origin==Host check would
 *  falsely reject legitimate unsubscribe POSTs (a compliance path). Accepting the
 *  configured bases too keeps the guard robust across that hop. */
function allowedOriginHosts(req: Request): Set<string> {
  const hosts = new Set<string>();
  const reqHost = typeof req.headers.host === 'string' ? req.headers.host : '';
  if (reqHost) hosts.add(reqHost);
  for (const env of [process.env.OPENWOP_EMAIL_LINK_BASE_URL, process.env.OPENWOP_PUBLIC_BASE_URL, process.env.OPENWOP_OAUTH_CALLBACK_BASE_URL]) {
    if (typeof env === 'string' && env.trim()) { try { hosts.add(new URL(env.trim()).host); } catch { /* ignore a malformed base */ } }
  }
  return hosts;
}

/** ENG-2: a lenient, null-tolerant same-origin guard for the PUBLIC unauthenticated
 *  POST forms (/u, /p). The opaque per-recipient token is the PRIMARY capability;
 *  this is defense-in-depth against a browser-based cross-site auto-submit by a
 *  token-knowing attacker. Classic CSRF is structurally N/A here — these routes
 *  carry NO ambient credential (no cookie/session; auth is the URL token). Reject
 *  ONLY a PRESENT Origin (fallback Referer) whose host is NOT one of the allowed
 *  hosts; an absent/`null` Origin is ALLOWED so RFC 8058 one-click POSTs
 *  (server-to-server, no Origin) and privacy-stripped mail clients keep working. */
function sameOriginOrAbsent(req: Request): boolean {
  const raw = (typeof req.headers.origin === 'string' && req.headers.origin)
    || (typeof req.headers.referer === 'string' ? req.headers.referer : '');
  if (!raw || raw === 'null') return true; // absent/opaque → allow (the token is the guard)
  let originHost: string;
  try { originHost = new URL(raw).host; } catch { return false; } // present but unparseable → reject
  return originHost !== '' && allowedOriginHosts(req).has(originHost);
}

/** Minimal HTML escaping for the server-rendered preference page — every
 *  interpolated value passes through here (defense in depth; the only dynamic
 *  values are the opaque token and boolean checkbox states). */
function escapeHtml(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Shared inline style for the public email pages (grade-ux): a visible
 *  keyboard focus ring on the interactive controls + reduced-motion respect —
 *  these open in mail-client in-app browsers where native rings are often
 *  suppressed. Self-contained (no external assets). */
const PUBLIC_PAGE_STYLE = `<style>
  a:focus-visible, button:focus-visible, input:focus-visible { outline: 2px solid #1c1c1c; outline-offset: 2px; }
  @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
</style>`;

/**
 * EM-UX-2 — the public lane's refusals, as a real page.
 *
 * These were `res.status(404).type('text/plain').send('Unknown preferences
 * link.')`: untranslated, unstyled, no heading, no explanation, no way forward
 * — served to a recipient who had just clicked a link in a marketing email and
 * whose realistic conclusion is that the opt-out is broken. They are the SAME
 * regulated surface as the pages either side of them, so they get the same
 * shell, the same localization, and copy that says what to do next. Still no
 * "back" link, because there is nowhere honest to send them: the host does not
 * know the operator's site from a token that did not resolve.
 */
function sendPublicError(res: Response, status: 403 | 404, key: PublicPageKey, locale: string): void {
  const t = publicPageBundle(locale);
  res.status(status).type('html').send(`<!doctype html>
<html lang="${escapeHtml(locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="robots" content="noindex">
${PUBLIC_PAGE_STYLE}
<title>${escapeHtml(t('linkProblemTitle'))}</title>
</head>
<body style="margin:0;padding:24px;background:#f4f4f2;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#1c1c1c">
  <main style="max-width:460px;margin:5vh auto;background:#ffffff;border:1px solid #e0e0de;border-radius:12px;padding:28px">
    <h1 style="font-size:1.25rem;margin:0 0 12px">${escapeHtml(t('linkProblemTitle'))}</h1>
    <p role="alert" style="margin:0 0 14px;padding:10px 12px;border-radius:8px;background:#fdecea;border:1px solid #f2b8b5;color:#7a1c17;font-size:0.925rem">${escapeHtml(t(key))}</p>
    <p style="margin:0;color:#555;font-size:0.9rem">${escapeHtml(t('linkProblemNextStep'))}</p>
  </main>
</body>
</html>`);
}

/** The one-click unsubscribe confirm page (grade-code AUDIT-3): GET renders
 *  the `'prompt'` state (no mutation — scanner-safe); the Unsubscribe button
 *  POSTs to perform the opt-out, which renders `'done'` or — EM-2/EM-UX-1 —
 *  `'failed'` when a send-stopping write did not persist. `'failed'` keeps the
 *  POST form so the recipient has a retry: the done state renders no form, so
 *  under the old always-success page the only offered affordance was a link.
 *  Self-contained, same posture as the preference page. */
type UnsubscribePageState = 'prompt' | 'done' | 'failed';
function renderUnsubscribePage(token: string, state: UnsubscribePageState, t: PublicPageT, locale: string, prefsToken?: string, clientName?: string, retryScope: 'client' | 'all' = 'client'): string {
  // ADR 1256 P5 — `{{client}}` filled in before escaping, so the whole line is escaped once.
  const tc = (key: PublicPageKey): string => escapeHtml(t(key).split('{{client}}').join(clientName ?? ''));
  const action = `${VENDOR_ROOT}/public-email/u/${escapeHtml(encodeURIComponent(token))}`;
  // EM-UX-2: the link is built from the SIBLING preferences token, never from
  // the unsubscribe token this page was reached by — `/p/:token` rejects any
  // non-`preferences` kind, so the old self-referential link 404'd for every
  // recipient. When no sibling exists (a row minted before the pair was stored,
  // or a failed preferences mint) the link is OMITTED: an absent escape hatch is
  // honest, a dead one is not.
  const prefs = prefsToken
    ? `${VENDOR_ROOT}/public-email/p/${escapeHtml(encodeURIComponent(prefsToken))}`
    : '';
  const submit = (label: PublicPageKey, scope?: 'all', secondary = false): string =>
    `<form method="post" action="${action}"${secondary ? ' style="margin-top:12px"' : ''}>${scope ? `
      <input type="hidden" name="scope" value="${scope}">` : ''}
      <button type="submit" style="padding:11px 16px;border:${secondary ? '1px solid #1c1c1c' : '0'};border-radius:8px;background:${secondary ? '#ffffff' : '#1c1c1c'};color:${secondary ? '#1c1c1c' : '#ffffff'};font-size:0.95rem;cursor:pointer">${tc(label)}</button>
    </form>`;
  let body: string;
  if (state === 'done') {
    body = `<p role="status" style="margin:0 0 8px;padding:10px 12px;border-radius:8px;background:#eef6ee;border:1px solid #bcd9bc;color:#1e4620;font-size:0.925rem">${clientName ? tc('unsubscribedClientStatus') : escapeHtml(t('unsubscribedStatus'))}</p>`
      + (prefs ? `
    <p style="margin:0;color:#555;font-size:0.9rem">${escapeHtml(t('changedYourMind'))} <a href="${prefs}">${escapeHtml(t('managePreferences'))}</a>.</p>` : '');
  } else if (state === 'failed') {
    // role="alert" (not "status"): this is inserted on a fresh page load and
    // must be announced — the recipient believes they just left the list.
    body = `<p role="alert" style="margin:0 0 14px;padding:10px 12px;border-radius:8px;background:#fdecea;border:1px solid #f2b8b5;color:#7a1c17;font-size:0.925rem">${escapeHtml(t('unsubscribeFailedStatus'))}</p>
    ${submit('unsubscribeRetryButton', retryScope === 'all' ? 'all' : undefined)}`;
  } else if (clientName) {
    body = `<p style="margin:0 0 18px;color:#555;font-size:0.925rem">${tc('unsubscribeClientPrompt')}</p>
    ${submit('unsubscribeClientButton')}
    ${submit('unsubscribeAllButton', 'all', true)}${prefs ? `
    <p style="margin:16px 0 0;color:#555;font-size:0.9rem"><a href="${prefs}">${escapeHtml(t('managePreferences'))}</a></p>` : ''}`;
  } else {
    const lede = prefs
      ? `${escapeHtml(t('unsubscribePrompt'))} <a href="${prefs}">${escapeHtml(t('chooseMessages'))}</a> ${escapeHtml(t('insteadSuffix'))}`
      : escapeHtml(t('unsubscribePromptOnly'));
    body = `<p style="margin:0 0 18px;color:#555;font-size:0.925rem">${lede}</p>
    ${submit('unsubscribeButton')}`;
  }
  return `<!doctype html>
<html lang="${escapeHtml(locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="robots" content="noindex">
${PUBLIC_PAGE_STYLE}
<title>${escapeHtml(t('unsubscribeTitle'))}</title>
</head>
<body style="margin:0;padding:24px;background:#f4f4f2;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#1c1c1c">
  <main style="max-width:460px;margin:5vh auto;background:#ffffff;border:1px solid #e0e0de;border-radius:12px;padding:28px">
    <h1 style="font-size:1.25rem;margin:0 0 12px">${escapeHtml(t('unsubscribeTitle'))}</h1>
    ${body}
  </main>
</body>
</html>`;
}

/** ADR 0227: the self-contained public preference page (no external assets —
 *  it renders inside any mail-client-opened browser, online or captive). */
/** ADR 0655 D3 — days a preferences link may WIDEN consent (narrowing is forever). */
function preferenceWidenMs(): number { const n = Number(process.env.OPENWOP_EMAIL_PREFERENCE_WIDEN_DAYS ?? 30); return (Number.isFinite(n) && n > 0 ? n : 30) * 86_400_000; }

/** ADR 0905 D7 — the token's org topics + the recipient's opt-outs among them. */
interface TopicView { orgId: string | null; topics: { topicId: string; name: string; description?: string }[]; optedOut: Set<string> }
interface PreferenceTopicOwner { tenantId: string; campaignId: string; contactId: string; orgId?: string; email?: string }
/** The channels a suppression row can stop, and so the ones the page has to check. */
const ADDRESSED_CHANNELS = ['email', 'sms'] as const;

/**
 * What the page shows and what a submit is compared with. A channel is on when consent says so
 * (the channel's own answer, else the `marketing` umbrella, the `isAllowed` rule) and no copy of
 * an earlier no still stops this link's client: shown as off, ticking it is a real yes.
 * `elsewhere`: the contact is with another client than the org this link names, or with none
 * while that org is one. The page then says what THIS link's sender may still send: nothing by
 * push (no address to keep), and nothing it has any stop for.
 */
async function channelViewFor(row: { tenantId: string; contactId: string; orgId?: string; email?: string }): Promise<{
  effective: (ch: PreferenceChannel) => boolean;
  clientOrgId: string | undefined;
  elsewhere: boolean;
  addresses: Record<(typeof ADDRESSED_CHANNELS)[number], string[]>;
  standing: Record<PreferenceChannel, 'clear' | 'kept' | 'blocked'>;
}> {
  const stored = await getConsent(row.tenantId, row.contactId);
  const clientOrgId = row.orgId && (await campaignClientOf(row.tenantId, row.orgId)) ? row.orgId : undefined;
  const contact = await resolveContactSurvivor(row.tenantId, row.contactId);
  const addresses = { email: row.email ? [row.email] : [], sms: contact ? contactAddresses(contact, 'sms') : [] };
  const standing = {
    email: await standingRefusal(row.tenantId, clientOrgId, 'email', addresses.email),
    sms: await standingRefusal(row.tenantId, row.orgId, 'sms', addresses.sms), // a text's sender is always one org
    push: 'clear' as const,
  };
  const holder = contact?.orgId && (await campaignClientOf(row.tenantId, contact.orgId)) ? contact.orgId : undefined;
  // A link from before links named an org says nothing about who sent it: it stays the workspace's.
  const elsewhere = !!row.orgId && !!contact && holder !== clientOrgId;
  const stops = (ch: PreferenceChannel): boolean => (elsewhere ? ch === 'push' || standing[ch] !== 'clear' : standing[ch] === 'kept');
  const effective = (ch: PreferenceChannel): boolean =>
    (stored?.categories[`marketing.${ch}`] ?? stored?.categories.marketing ?? false) === true && !stops(ch);
  return { effective, clientOrgId, elsewhere, addresses, standing };
}

async function topicViewFor(row: PreferenceTopicOwner): Promise<TopicView> {
  // A legacy token has channel authority only. Never borrow topic authority from
  // a campaign id that can be deleted and recreated in a different workspace.
  if (!row.orgId || await isErasureTombstoned(row.tenantId, row.contactId)) return { orgId: null, topics: [], optedOut: new Set() };
  const recipient = await resolveContactSurvivor(row.tenantId, row.contactId);
  if (!recipient || await isErasureTombstoned(row.tenantId, recipient.contactId)) return { orgId: null, topics: [], optedOut: new Set() };
  const topics = (await listTopics(row.tenantId, row.orgId)).slice(0, MAX_TOPICS_PER_ORG)
    .map((x) => ({ topicId: x.topicId, name: x.name, ...(x.description ? { description: x.description } : {}) }));
  const optedOut = await listTopicOptOuts(row.tenantId, row.orgId, recipient.contactId, topics.map((x) => x.topicId));
  return { orgId: row.orgId, topics, optedOut };
}

async function setTokenTopicOptOut(row: PreferenceTopicOwner, orgId: string, topicId: string, optedOut: boolean): Promise<void> {
  if (!row.orgId || row.orgId !== orgId) throw new OpenwopError('conflict', 'This link has no topic authority.', 409);
  for (let attempt = 0; attempt < 4; attempt++) {
    await assertNotErased(row.tenantId, row.contactId);
    const recipient = await resolveContactSurvivor(row.tenantId, row.contactId);
    if (!recipient) throw new OpenwopError('not_found', 'This recipient is no longer available.', 404);
    await setTopicOptOut(row.tenantId, orgId, recipient.contactId, topicId, optedOut, 'preference-center');
    await assertNotErased(row.tenantId, row.contactId);
    // A merge may finish between resolution and the topic write, after its own
    // fold already ran. Follow the current owner again before reporting saved.
    const after = await resolveContactSurvivor(row.tenantId, row.contactId);
    if (after?.contactId === recipient.contactId) {
      // Opting back in also ends the refusal an earlier, deleted contact left under the address.
      if (!optedOut) await clearAddressTopicOptOut(row.tenantId, orgId, topicId, [...contactAddresses(recipient, 'email'), ...(row.email ? [row.email] : [])]);
      return;
    }
  }
  throw new OpenwopError('conflict', 'The recipient changed concurrently; retry the preference update.', 409);
}

function renderPreferencesPage(token: string, current: Record<PreferenceChannel, boolean>, state: 'form' | 'saved' | 'partial' | 'stopped' | 'refused-stale' | 'refused-suppressed' | 'refused-erased', t: PublicPageT, locale: string, topicView?: TopicView): string {
  const action = `${VENDOR_ROOT}/public-email/p/${escapeHtml(encodeURIComponent(token))}`;
  const topicRows = (topicView?.topics ?? []).map((tp) => `
      <label style="display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:1px solid #d5d5d5;border-radius:8px;cursor:pointer">
        <input type="checkbox" name="${escapeHtml(`topic:${tp.topicId}`)}" ${topicView!.optedOut.has(tp.topicId) ? '' : 'checked'} style="width:18px;height:18px;margin-top:2px">
        <span><span>${escapeHtml(tp.name)}</span>${tp.description ? `<br><span style="color:#555;font-size:0.85rem">${escapeHtml(tp.description)}</span>` : ''}</span>
      </label>`).join('\n');
  const topicsBlock = topicRows ? `
      <fieldset style="border:0;padding:0;margin:8px 0 0;display:flex;flex-direction:column;gap:10px">
        <legend style="font-weight:600;margin-bottom:4px">${escapeHtml(t('topicsLegend'))}</legend>
        <p style="margin:0;color:#555;font-size:0.85rem">${escapeHtml(t('topicsLede'))}</p>
${topicRows}
      </fieldset>` : '';
  const rows = PREFERENCE_CHANNELS.map((ch) => `
      <label style="display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid #d5d5d5;border-radius:8px;cursor:pointer">
        <input type="checkbox" name="${escapeHtml(ch)}" ${current[ch] ? 'checked' : ''} style="width:18px;height:18px">
        <span>${escapeHtml(t(`channel_${ch}` as PublicPageKey))}</span>
      </label>`).join('\n');
  return `<!doctype html>
<html lang="${escapeHtml(locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="robots" content="noindex">
${PUBLIC_PAGE_STYLE}
<title>${escapeHtml(t('preferencesTitle'))}</title>
</head>
<body style="margin:0;padding:24px;background:#f4f4f2;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#1c1c1c">
  <main style="max-width:460px;margin:5vh auto;background:#ffffff;border:1px solid #e0e0de;border-radius:12px;padding:28px">
    <h1 style="font-size:1.25rem;margin:0 0 6px">${escapeHtml(t('preferencesTitle'))}</h1>
    <p style="margin:0 0 18px;color:#555;font-size:0.925rem">${escapeHtml(t('preferencesLede'))}</p>
    ${state === 'saved' ? `<p role="status" style="margin:0 0 16px;padding:10px 12px;border-radius:8px;background:#eef6ee;border:1px solid #bcd9bc;color:#1e4620;font-size:0.925rem">${escapeHtml(t('preferencesSaved'))}</p>` : ''}
    ${state === 'refused-stale' || state === 'refused-suppressed' || state === 'refused-erased' ? `<p role="alert" style="margin:0 0 16px;padding:10px 12px;border-radius:8px;background:#fdecea;border:1px solid #f2b8b5;color:#7a1c17;font-size:0.925rem">${escapeHtml(t(state === 'refused-stale' ? 'preferencesRefusedStale' : state === 'refused-erased' ? 'preferencesRefusedErased' : 'preferencesRefusedSuppressed'))}${state === 'refused-erased' ? '' : ` ${escapeHtml(t('preferencesRefusedNextStep'))}`}</p>` : ''}
    ${state === 'stopped' ? `<p role="alert" style="margin:0 0 16px;padding:10px 12px;border-radius:8px;background:#fdecea;border:1px solid #f2b8b5;color:#7a1c17;font-size:0.925rem">${escapeHtml(t('preferencesStopped'))} ${escapeHtml(t('preferencesRefusedNextStep'))}</p>` : ''}
    ${state === 'partial' ? `<p role="alert" style="margin:0 0 16px;padding:10px 12px;border-radius:8px;background:#fdecea;border:1px solid #f2b8b5;color:#7a1c17;font-size:0.925rem">${escapeHtml(t('preferencesPartial'))}</p>` : ''}
    <form method="post" action="${action}" style="display:flex;flex-direction:column;gap:10px">
      <fieldset style="border:0;padding:0;margin:0;display:flex;flex-direction:column;gap:10px">
        <legend style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">${escapeHtml(t('marketingTypesLegend'))}</legend>
${rows}
      </fieldset>${topicsBlock}
      <button type="submit" style="margin-top:8px;padding:11px 16px;border:0;border-radius:8px;background:#1c1c1c;color:#ffffff;font-size:0.95rem;cursor:pointer">${escapeHtml(t('savePreferences'))}</button>
    </form>
  </main>
</body>
</html>`;
}
