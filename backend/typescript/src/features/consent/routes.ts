/**
 * Consent feature routes (host-extension, ADR 0020).
 *   Public (unauthed):  /v1/host/openwop-app/public-consent/:orgId[/:subjectToken]
 *   Authed (org-scoped, RBAC):  /v1/host/openwop-app/consent/orgs/:orgId/*
 * The public prefix is on PUBLIC_PATH_PREFIXES (auth.ts). Consent is TENANT-scoped
 * (a visitor's choices apply across the tenant's orgs); the public path resolves
 * org→tenant and gates on the org-tenant's `consent` toggle (uniform 404).
 */

import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { authorizeOrgScope, requireOrgScope, callerHoldsTenantScope, optionalString } from '../featureRoute.js';
import { resolveToggle } from '../../host/featureToggles/service.js';
import { getOrg } from '../../host/accessControlService.js';
import { getRetentionHold, HELD_CHARGE_TEXT, RetentionHoldError } from '../../host/retentionHold.js';
import {
  mergeConsentCategories, getConsent, listConsent, getPolicy, setPolicy, deleteSubject, stopSubjectCharges, readmitSubject, getErasureStatus, visitorDefaultRegime,
  type DefaultMode,
  offeredVisitorChoices, hashSubjectKey,
} from './consentService.js';
import { exportSubject } from '../../host/subjectExport.js';
import { resolveAdminSubjectExportLink, storeAdminSubjectExport, subjectExportDelivery } from '../../host/subjectExportLink.js';
import { createLogger } from '../../observability/logger.js';
import { completeDsarRequest, listDsarRequests, openDsarRequest, type DsarKind } from '../../host/dsarRequestLog.js';
import { recordGovernanceDecision } from '../../host/governanceDecisionLog.js';
import { callerSubject } from '../../host/requestSubject.js';
import { mintPublicSubjectToken, verifyPublicSubjectToken } from './publicSubjectToken.js';
import { requireCategories } from './surface.js';
import { regionLookupConfigured, visitorRegionOf } from './visitorRegion.js';

// ADR 0657 D4 (CNWF-5) — a per-org fixed-window budget on the public capture (the it.9
// analytics-beacon shape): the per-IP limiter alone lets one visitor mint an unbounded
// number of `visitor:` rows into a store with no age-out. Read per call; `0` disables.
function orgCapturePerMin(): number { const n = Number(process.env.OPENWOP_CONSENT_CAPTURE_ORG_REQS_PER_MIN ?? 600); return Number.isFinite(n) && n >= 0 ? n : 600; }
const orgCaptureWindows = new Map<string, { windowStart: number; count: number }>();
function takeOrgCaptureBudget(orgId: string, now = Date.now()): boolean {
  const limit = orgCapturePerMin();
  if (limit === 0) return true;
  const w = orgCaptureWindows.get(orgId);
  if (!w || now - w.windowStart >= 60_000) { orgCaptureWindows.set(orgId, { windowStart: now, count: 1 }); return true; }
  if (w.count >= limit) return false;
  w.count += 1; return true;
}
/** Test affordance — never routed. */
export function __resetOrgCaptureBudgetForTests(): void { orgCaptureWindows.clear(); }
import {
  listPurposeVocab, addPurposeCode, removePurposeCode, isStrictPurposes, setStrictPurposes, validatePurposes,
} from '../cdp/purposeVocabService.js';

const FEATURE = { toggleId: 'consent', label: 'Consent' };
const ORG = '/host/openwop-app/consent/orgs/:orgId';
const log = createLogger('consent.routes');
const PUB = '/host/openwop-app/public-consent';

type Scope = 'workspace:read' | 'workspace:write';

export function registerConsentRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const authz = (req: Request, scope: Scope) => authorizeOrgScope(req, FEATURE, scope);
  /**
   * CONS-5 — the DATA-SUBJECT lane, RBAC-gated but NOT toggle-gated.
   *
   * `authz` composes `requireFeatureEnabled('consent')` with `requireOrgScope`,
   * and `consentFeature.toggleDefault.status` is `'off'`. So in the DEFAULT
   * posture the ONLY DSAR erasure route the product ships answered 404 — while
   * every other feature kept writing subject PII regardless. Erasure is not a
   * product feature a tenant buys; it is an obligation over data that exists
   * whether or not they configured a consent regime.
   *
   * DELIBERATELY NOT the alternative fix. Flipping the toggle default to `on`
   * would ALSO flip `isAllowed` from the documented permissive posture
   * ("toggle off ⇒ permissive, honest opt-in", `feature.ts`) to fail-closed
   * under the `opt-in` default — i.e. every existing tenant would start DENYING
   * analytics and marketing for every subject with no record, silently breaking
   * live sends. That is exactly the "do not silently flip a default that changes
   * who can erase" trap, one layer over. Enforcement semantics are untouched;
   * only reachability of the obligation changes.
   *
   * The READ is on the same lane as the DELETE on purpose: the console's flow is
   * look-up-then-erase, and an erase that works beside a lookup that 404s is a
   * worse surface than either. Both keep the identical RBAC scope they had.
   */
  const dsarAuthz = (req: Request, scope: Scope) => requireOrgScope(req, scope);

  /**
   * ADR 0849 D1 — the consent REGIME is tenant-wide (one policy, one vocabulary, one
   * ledger across every org), so the org check alone let an editor of any org flip the
   * whole tenant to `opt-out` and a viewer of any org read every subject's raw key. The
   * regime writes, the ledger and the per-subject lookup are the admin tier — the SAME
   * authority the DSAR erase door already requires (ADR 0657 D6), so the console has one
   * gate, not two. Asked AFTER the org check (membership + toggle where it applies), so
   * the uniform 404 for a non-member / OFF toggle is unchanged.
   */
  //
  // grade-code CN2CD-5 — judged by `callerHoldsTenantScope` (ADR 0775 D1): BOTH identity
  // spellings of a person (an unbound OIDC bearer and the canonical `user:` id), and an
  // `owk_` key only within its own declared scopes. The erase + re-admit doors use the
  // same predicate, so the console has ONE authority test, not two that disagree.
  const REGIME_SCOPE = 'host:members:manage' as const;
  const holdsRegimeAdmin = (req: Request, tenantId: string): Promise<boolean> => callerHoldsTenantScope(req, tenantId, REGIME_SCOPE);
  const requireRegimeAdmin = async (req: Request, tenantId: string): Promise<void> => {
    if (await holdsRegimeAdmin(req, tenantId)) return;
    throw new OpenwopError('forbidden_scope', `Missing required scope: ${REGIME_SCOPE}`, 403, { requiredScope: REGIME_SCOPE });
  };

  // org → tenant, gated on the org-tenant's `consent` toggle (uniform 404).
  const resolvePublicTenant = async (orgId: string): Promise<string> => {
    const notFound = (): never => { throw new OpenwopError('not_found', 'Not found.', 404, {}); };
    const org = await getOrg(orgId);
    if (!org) return notFound();
    // ADR 0819 §1 opt-out — a PUBLIC lane (tenant from the resource): ADR 0419 never paywalls a shopper/visitor on the operator's plan.
    const a = await resolveToggle(FEATURE.toggleId, { tenantId: org.tenantId });
    if (!a || !a.enabled) return notFound();
    return org.tenantId;
  };

  // ───────────────────────── public record + read ─────────────────────────────
  //
  // CONS-2 — this lane has its OWN identity space (`visitor:<uuid>`), addressed
  // only by a host-minted, HMAC-signed token. It used to take `subjectKey`
  // straight from an unauthenticated body into the keyspace shared with CRM
  // contactIds, userIds, emails and E.164 numbers, and `recordConsent` REPLACES
  // wholesale — so anyone who knew a subject key could forge or wipe that
  // person's consent, and the GET was the matching anonymous oracle. Full
  // reasoning (including why this does not fail closed on the only capture path
  // the host ships) in `publicSubjectToken.ts`.
  app.post(`${PUB}/:orgId`, async (req, res, next) => {
    try {
      const tenantId = await resolvePublicTenant(req.params.orgId);
      if (!takeOrgCaptureBudget(req.params.orgId)) { // D4 — after the org resolved (the uniform 404 stays for unknown/off)
        res.setHeader('Retry-After', '60');
        throw new OpenwopError('rate_limited', 'Too many consent captures for this organization; retry shortly.', 429, { scope: 'org' });
      }
      const categories = requireCategories(((req.body ?? {}) as Record<string, unknown>).categories); // D4 — never mint on an empty body
      const body = (req.body ?? {}) as Record<string, unknown>;
      const region = optionalString(body.region);
      // A caller-supplied `subjectKey` is REFUSED rather than ignored: silently
      // dropping it would let a caller believe they recorded consent for a
      // person they did not. The refusal names the replacement — the exit.
      if (body.subjectKey !== undefined) {
        throw new OpenwopError(
          'validation_error',
          'Public consent capture no longer accepts `subjectKey`. Omit it to mint a `subjectToken`, then send that token back on later writes and reads.',
          400,
          { field: 'subjectKey' },
        );
      }
      // Review F1 — PRESENCE, not truthiness. This read `optionalString(body
      // .subjectToken)`, which returns `undefined` for `""`, `"   "`, `null`,
      // `0` and `{}` alike — so every one of those fell through to the MINT
      // branch and answered `201 {ok:true}` with a brand-new identity, which is
      // precisely the "silent fresh mint" the comment below forbids and ADR
      // 0586 D3 states as an invariant. The live shape is not exotic: a banner
      // sending `localStorage.getItem('owp') ?? ''` after a storage clear, or a
      // serializer emitting `null`, re-mints on every load, and each abandoned
      // identity takes its recorded opt-OUT with it — `isAllowed` then finds
      // neither record nor tombstone for the new key and returns the fail-open
      // `opt-out` default. A recorded refusal became a permission, exactly the
      // CONS-1 shape. `subjectKey` one branch above already had the strict
      // `!== undefined` test; the asymmetry was the bug.
      let token: string;
      let subjectKey: string;
      if (body.subjectToken !== undefined) {
        if (typeof body.subjectToken !== 'string' || body.subjectToken.trim().length === 0) {
          throw new OpenwopError(
            'validation_error',
            'Field `subjectToken` must be a non-empty string. Omit the field entirely to mint a new one.',
            400,
            { field: 'subjectToken' },
          );
        }
        const supplied = body.subjectToken.trim();
        const resolved = verifyPublicSubjectToken(tenantId, supplied);
        // An INVALID token is a 400, never a silent fresh mint — that would
        // write a brand-new record while the caller believes they updated
        // theirs (a fabrication with a green status code).
        //
        // Review F3 — the refusal NAMES ITS EXIT. A session-secret rotation
        // (or, with `OPENWOP_SESSION_SECRET` unset, any restart) invalidates
        // every minted token at once; without a stated way forward the visitor
        // could no longer read, update or WITHDRAW consent, and Art. 7(3)
        // requires withdrawal to be as easy as giving. A gate with no exit is a
        // defect — see `publicSubjectToken.ts`.
        if (!resolved) {
          throw new OpenwopError(
            'validation_error',
            'Invalid `subjectToken`. Discard it and omit the field to mint a new one — the previous record will no longer be reachable.',
            400,
            { field: 'subjectToken' },
          );
        }
        token = supplied;
        subjectKey = resolved;
      } else {
        ({ token, subjectKey } = mintPublicSubjectToken(tenantId));
      }
      // ADR 0302 — OPTIONAL opaque permitted-purpose codes. `recordConsent` runs the
      // capture hook (rejects with 400 only under strict-purpose mode). In non-strict
      // mode we ALSO surface any unknown codes as a non-fatal warning (fail-open).
      const purposes = Array.isArray(body.purposes)
        ? body.purposes.filter((p): p is string => typeof p === 'string')
        : undefined;
      // CONS-3 — MERGE, never replace. A public write that mentions only the
      // categories the visitor touched must not drop the ones they set
      // elsewhere (an email opt-in silently granting sms + push).
      const rec = await mergeConsentCategories({
        tenantId,
        subjectKey,
        categories, // D4 — validated BEFORE any token is minted
        source: `public:${req.params.orgId}`, // ADR 0849 (CN2CD-9) — the capture point, for the history's "from where"
        ...(region ? { region } : {}),
        ...(purposes ? { purposes } : {}),
      });
      const warn = purposes ? (await validatePurposes(tenantId, purposes)).unknown : [];
      res.status(201).json({ ok: true, subjectToken: token, categories: rec.categories, ...(warn.length ? { unknownPurposes: warn } : {}) });
    } catch (err) { next(err); }
  });

  // ADR 0860 D4 — the visitor's regime for THIS request: the region-aware default
  // a visitor with no record falls to. Only the regime is returned (no country, no
  // header echo). `no-store`, because it depends on request headers a shared cache
  // would not key on. Registered BEFORE the token read so `posture` is never parsed
  // as a token.
  //
  // An unknown org and the `consent` toggle OFF answer the SAME `{ regime: null }`
  // (no consent posture here), never the lane's 404: every public page reads this
  // on load, so the 404 put a console error on each visit to a site without the
  // banner. Still uniform, so it reveals no more than the 404 did; the client
  // already reads `null` as "unknown" (no banner, nothing written). Every OTHER
  // route on this lane keeps the uniform 404.
  app.get(`${PUB}/:orgId/posture`, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const tenantId = await resolvePublicTenant(req.params.orgId).catch((err: unknown) => {
        if (err instanceof OpenwopError && err.code === 'not_found') return null;
        throw err;
      });
      if (tenantId === null) { res.json({ regime: null }); return; }
      const { mode } = visitorDefaultRegime(await getPolicy(tenantId), visitorRegionOf(req));
      // ADR 0951 D1 — the optional choices this site asks about (session recording
      // only when the org has replay ON and storage configured). The banner shows
      // nothing it was not told is offered, so the recorder can never be consented
      // to on a site that cannot record.
      // Omitted when nothing optional is offered, so a site without replay keeps the
      // ADR 0860 regime-only response exactly.
      const choices = await offeredVisitorChoices(tenantId, req.params.orgId);
      res.json({ regime: mode, ...(choices.length > 0 ? { choices } : {}) });
    } catch (err) { next(err); }
  });

  app.get(`${PUB}/:orgId/:subjectToken`, async (req, res, next) => {
    try {
      const tenantId = await resolvePublicTenant(req.params.orgId);
      const subjectKey = verifyPublicSubjectToken(tenantId, req.params.subjectToken);
      // Uniform 404 — matching `resolvePublicTenant`'s posture. A distinct 400
      // here would turn the route back into an oracle (it would confirm which
      // tokens are well-formed for this tenant).
      if (!subjectKey) throw new OpenwopError('not_found', 'Not found.', 404, {});
      const rec = await getConsent(tenantId, subjectKey);
      if (rec) { res.json({ recorded: true, categories: rec.categories, ...(rec.region ? { region: rec.region } : {}) }); return; }
      // ADR 0860 (architect M4) — the same regime the posture route and the beacon
      // apply to this request, never the bare policy mode.
      const { mode } = visitorDefaultRegime(await getPolicy(tenantId), visitorRegionOf(req));
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ recorded: false, defaultMode: mode, categories: { necessary: true, analytics: mode === 'opt-out', marketing: false, 'analytics.replay': false, advertising: false } });
    } catch (err) { next(err); }
  });

  // ───────────────────────── authed policy + records + data-subject ───────────
  app.get(`${ORG}/policy`, async (req, res, next) => {
    try {
      const { tenantId } = await authz(req, 'workspace:read');
      // CONS-4 / CONS-UX-2 — the hold is READ-ONLY here on purpose. Placing and
      // lifting a hold stays on the superadmin ops surface (`routes/admin.ts`);
      // what the compliance console needs, and had no way to get, is simply
      // whether erasure is currently forbidden — so the confirm can say so
      // BEFORE the operator commits to an irreversible action rather than
      // returning a 409 they could not have anticipated.
      const hold = await getRetentionHold(tenantId);
      res.json({
        policy: (await getPolicy(tenantId)) ?? { tenantId, regulatedRegions: [], defaultMode: 'opt-in' as DefaultMode },
        ...(hold ? { legalHold: { reason: hold.reason, since: hold.createdAt } } : {}),
        // PLT-10 — 'off' = no country is known, so every visitor is asked.
        regionLookup: regionLookupConfigured() ? 'on' : 'off',
      });
    } catch (err) { next(err); }
  });

  // ADR 0849 D1 (architect B1) — what the console may offer this caller. On the
  // un-toggle-gated DSAR lane: the policy GET 404s while the toggle is OFF (the default),
  // and the erase/lookup panel must still know whether to render for an admin.
  app.get(`${ORG}/access`, async (req, res, next) => {
    try {
      const { tenantId } = await dsarAuthz(req, 'workspace:read');
      res.json({ canManage: await holdsRegimeAdmin(req, tenantId) });
    } catch (err) { next(err); }
  });

  app.put(`${ORG}/policy`, async (req, res, next) => {
    try {
      const { tenantId } = await authz(req, 'workspace:write');
      await requireRegimeAdmin(req, tenantId); // ADR 0849 D1
      const body = (req.body ?? {}) as Record<string, unknown>;
      const input: { regulatedRegions?: string[]; defaultMode?: DefaultMode } = {};
      if (Array.isArray(body.regulatedRegions)) input.regulatedRegions = body.regulatedRegions.filter((r): r is string => typeof r === 'string');
      if (body.defaultMode === 'opt-in' || body.defaultMode === 'opt-out') input.defaultMode = body.defaultMode;
      res.json({ policy: await setPolicy(tenantId, input) });
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/records`, async (req, res, next) => {
    try {
      const { tenantId } = await authz(req, 'workspace:read');
      await requireRegimeAdmin(req, tenantId); // ADR 0849 D1 — raw subject keys, tenant-wide
      res.json({ records: await listConsent(tenantId) });
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/subjects/:subjectKey`, async (req, res, next) => {
    try {
      const { tenantId } = await dsarAuthz(req, 'workspace:read');
      await requireRegimeAdmin(req, tenantId); // ADR 0849 D1 — a per-person read sits with the erase door
      // ADR 0849 D3 — the record carries its history (the Art. 7(1) proof), and the lookup
      // reports ERASURE: `record: null` alone read the same as "never recorded". Erased
      // wins (architect M6): a pre-barrier row beside a tombstone is reported erased.
      const erased = await getErasureStatus(tenantId, req.params.subjectKey);
      const record = await getConsent(tenantId, req.params.subjectKey);
      res.json({ record: erased ? null : record, erased: erased !== null, ...(erased ? { erasedAt: erased.erasedAt } : {}) });
    } catch (err) { next(err); }
  });

  // ADR 1170 — the ACCESS half of the DSAR console (GDPR Art. 15): everything the
  // registered subject exporters hold about this key in this tenant, as one JSON
  // download. Same lane and authority as the erase door beside it (look up,
  // export, then erase), and like erasure it does not cross the tenant axis.
  // Every export is recorded as a governance `access` decision.
  // ADR 1178 — the data-subject request log: list (with urgency) and log a
  // request that arrived outside the app (email, post). Same lane and authority
  // as the export and erase doors; the answering export or erasure completes it.
  app.get(`${ORG}/dsar-requests`, async (req, res, next) => {
    try {
      const { tenantId } = await dsarAuthz(req, 'workspace:read');
      await requireRegimeAdmin(req, tenantId);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ requests: await listDsarRequests(tenantId) });
    } catch (err) { next(err); }
  });

  app.post(`${ORG}/dsar-requests`, async (req, res, next) => {
    try {
      const { tenantId } = await dsarAuthz(req, 'workspace:write');
      await requireRegimeAdmin(req, tenantId);
      const body = (req.body ?? {}) as { kind?: unknown; subjectKey?: unknown; receivedAt?: unknown };
      const kind = body.kind === 'access' || body.kind === 'erasure' ? (body.kind as DsarKind) : null;
      const subjectKey = typeof body.subjectKey === 'string' && body.subjectKey.trim() ? body.subjectKey.trim() : null;
      const receivedAt = body.receivedAt === undefined ? undefined : typeof body.receivedAt === 'string' && Number.isFinite(Date.parse(body.receivedAt)) ? body.receivedAt : null;
      if (!kind || !subjectKey || receivedAt === null) {
        throw new OpenwopError('validation_error', 'Send { kind: "access" | "erasure", subjectKey, receivedAt? (ISO date) }.', 400, {});
      }
      if (receivedAt !== undefined && Date.parse(receivedAt) > Date.now() + 60_000) {
        throw new OpenwopError('validation_error', 'receivedAt cannot be in the future.', 400, {});
      }
      const row = await openDsarRequest({ tenantId, kind, subjectKey, channel: 'email', ...(receivedAt ? { receivedAt } : {}) });
      res.status(201).json({ request: row });
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/subjects/:subjectKey/export`, async (req, res, next) => {
    try {
      const { tenantId } = await dsarAuthz(req, 'workspace:read');
      await requireRegimeAdmin(req, tenantId);
      const subjectKey = req.params.subjectKey;
      const admin = callerSubject(req);
      // ADR 1170 P3b — `?link=<id>`: a short-lived signed URL for a copy THIS admin
      // stored a moment ago. The object's prefix is the session's admin subject in
      // this tenant plus the subject in the path, so another admin's id is a 404.
      // Same authority as the export itself (asked above); runs no export.
      if (req.query.link !== undefined) {
        const linkId = typeof req.query.link === 'string' ? req.query.link : '';
        res.setHeader('Cache-Control', 'no-store');
        const found = admin ? await resolveAdminSubjectExportLink({ tenantId, adminSubject: admin, subjectKey, linkId }) : { status: 'not_found' as const };
        if (found.status === 'expired') throw new OpenwopError('not_found', 'This download link has expired. Export the data again.', 410, { reason: 'link_expired' });
        if (found.status !== 'ok') throw new OpenwopError('not_found', 'No such data export.', 404, {});
        res.status(200).json({ url: found.url, expiresAt: found.expiresAt });
        return;
      }
      const result = await exportSubject(tenantId, subjectKey);
      void recordGovernanceDecision({
        tenantId, kind: 'access', outcome: 'allow', reason: 'subject_export_admin',
        subject: hashSubjectKey(tenantId, subjectKey),
        ...(callerSubject(req) ? { principalId: callerSubject(req) } : {}),
        detail: { rowCount: result.rowCount, failed: result.failed, failedExporters: result.failedExporters, total: result.total },
      });
      await completeDsarRequest({ tenantId, kind: 'access', subjectKey, channel: 'admin', ok: result.failed === 0, rows: result.rowCount, failed: result.failed });
      const filename = `subject-export-${hashSubjectKey(tenantId, subjectKey)}.json`;
      const document = { ok: result.failed === 0, ...result };
      res.setHeader('Cache-Control', 'no-store');
      // ADR 1170 P3b — behind a link only when the operator turned it on (the same
      // `OPENWOP_SUBJECT_EXPORT_DELIVERY` as the self-serve door, default `stream`).
      // The zip holds this same document. A caller with no subject, or a store that
      // fails, gets the document streamed as before.
      if (admin && subjectExportDelivery() === 'link') {
        try {
          const stored = await storeAdminSubjectExport({ tenantId, adminSubject: admin, subjectKey, document, filename });
          res.status(200).json({
            ok: document.ok, delivery: 'link', rowCount: result.rowCount, failed: result.failed,
            linkId: stored.linkId, expiresAt: stored.expiresAt,
            download: `/host/openwop-app/consent/orgs/${encodeURIComponent(req.params.orgId ?? '')}/subjects/${encodeURIComponent(subjectKey)}/export?link=${encodeURIComponent(stored.linkId)}`,
          });
          return;
        } catch (err) {
          log.warn('subject_export_store_failed', { error: err instanceof Error ? err.message : String(err) });
        }
      }
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.status(200).json(document);
    } catch (err) { next(err); }
  });

  app.delete(`${ORG}/subjects/:subjectKey`, async (req, res, next) => {
    try {
      // ADR 0657 D6 — the SCOPE the users erase door also requires (`host:members:manage`;
      // `workspace:write` used to suffice, so any editor could erase anyone). ADR 0849
      // (CN2CD-5) judges it with `callerHoldsTenantScope` — both identity spellings, `owk_`
      // narrowing — while `users/routes.ts` still uses `requireTenantScope`: same scope, a
      // different predicate there (residue CN2WF-9, a users-feature change).
      const { tenantId } = await dsarAuthz(req, 'workspace:write');
      await requireRegimeAdmin(req, tenantId);
      // GDPR erasure: idempotent — purges the consent record + fans out to every
      // registered feature eraser (Analytics events, …). No 404; erasing a subject
      // with no consent record still purges downstream data.
      let result: Awaited<ReturnType<typeof deleteSubject>>;
      try {
        result = await deleteSubject(tenantId, req.params.subjectKey, { actor: callerSubject(req) ?? 'unknown' });
      } catch (err) {
        // CONS-4 / WF-CONS-1 — a tenant under LEGAL HOLD refuses erasure with a
        // 409 the operator can act on, not a 200 that reads as "erased" and not
        // a bare 500. Art. 17(3)(b)/(e): a hold overrides the right to erasure.
        if (err instanceof RetentionHoldError) {
          throw new OpenwopError(
            'legal_hold',
            `This workspace is under legal hold (${err.reason}), so data cannot be erased. Lift the hold, then retry.${err.charges ? ` ${HELD_CHARGE_TEXT[err.charges]}` : ''}`,
            409,
            { held: true, reason: err.reason, since: err.createdAt, ...(err.charges ? { charges: err.charges } : {}) },
          );
        }
        throw err;
      }
      // CONS-G1 — `ok` reports whether the ERASURE completed, not merely whether
      // the request was handled. It was hard-coded `true`, so a fan-out in which
      // N feature erasers threw (leaving the subject's data in place) came back
      // indistinguishable from a clean one. The HTTP status stays 200: the
      // request was accepted and is idempotently retryable, and a partial
      // erasure is a reportable outcome, not a transport error.
      // ADR 1178 — the erasure answers (or records) a data-subject request.
      await completeDsarRequest({ tenantId, kind: 'erasure', subjectKey: req.params.subjectKey, channel: 'admin', ok: result.erasure.failed === 0, rows: result.erasure.rowsTouched, failed: result.erasure.failed });
      res.status(200).json({ ok: result.erasure.failed === 0, ...result });
    } catch (err) { next(err); }
  });

  // ADR 1328 D7 — "Stop their charges". A route of its own, not an option on the DELETE
  // above: a request that promises to delete nothing must not turn into an erasure because
  // the hold was lifted meanwhile or an option was lost. Same authority as the erasure.
  app.post(`${ORG}/subjects/:subjectKey/stop-charges`, async (req, res, next) => {
    try {
      const { tenantId } = await dsarAuthz(req, 'workspace:write');
      await requireRegimeAdmin(req, tenantId);
      const charges = await stopSubjectCharges(tenantId, req.params.subjectKey, { actor: callerSubject(req) ?? 'unknown' });
      res.status(200).json({ ok: charges === 'stopped' || charges === 'none', held: true, charges, message: `Nothing was deleted. ${HELD_CHARGE_TEXT[charges]}` });
    } catch (err) { next(err); }
  });

  // ADR 0657 D7 — the operator's attested door back. Clears the DSAR's tombstone GROUP
  // (requested key + every resolved key) and grants nothing: the subject's next
  // affirmative opt-in re-grants. Un-toggle-gated like the DSAR itself (a refusal
  // erasure wrote is not a feature a tenant buys). `not_erased` is informational.
  app.post(`${ORG}/subjects/:subjectKey/readmit`, async (req, res, next) => {
    try {
      const { tenantId } = await dsarAuthz(req, 'workspace:write');
      await requireRegimeAdmin(req, tenantId);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await readmitSubject(tenantId, req.params.subjectKey, typeof body.attestation === 'string' ? body.attestation : '');
      res.status(200).json({ ok: true, subjectKey: req.params.subjectKey, ...result, ...(result.readmitted ? {} : { reason: 'not_erased' }) });
    } catch (err) { next(err); }
  });

  // ───────────────────────── purpose-vocabulary registry (ADR 0302) ───────────
  // ADVISORY, host-local. Manages the tenant's known purpose codes + the
  // `strictPurposes` capture flag. Does NOT touch the RFC 0128 opaque-string wire.
  app.get(`${ORG}/purpose-vocab`, async (req, res, next) => {
    try {
      const { tenantId } = await authz(req, 'workspace:read');
      res.json({ purposes: await listPurposeVocab(tenantId), strict: await isStrictPurposes(tenantId) });
    } catch (err) { next(err); }
  });

  app.post(`${ORG}/purpose-vocab`, async (req, res, next) => {
    try {
      const { tenantId } = await authz(req, 'workspace:write');
      await requireRegimeAdmin(req, tenantId); // ADR 0849 D1
      const body = (req.body ?? {}) as Record<string, unknown>;
      res.status(201).json({ purposes: await addPurposeCode(tenantId, body.code) });
    } catch (err) { next(err); }
  });

  app.delete(`${ORG}/purpose-vocab/:code`, async (req, res, next) => {
    try {
      const { tenantId } = await authz(req, 'workspace:write');
      await requireRegimeAdmin(req, tenantId); // ADR 0849 D1
      res.json({ purposes: await removePurposeCode(tenantId, req.params.code) });
    } catch (err) { next(err); }
  });

  app.put(`${ORG}/purpose-vocab/strict`, async (req, res, next) => {
    try {
      const { tenantId } = await authz(req, 'workspace:write');
      await requireRegimeAdmin(req, tenantId); // ADR 0849 D1
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.strict !== 'boolean') {
        throw new OpenwopError('validation_error', 'Field `strict` is required and MUST be a boolean.', 400, { field: 'strict' });
      }
      res.json({ strict: await setStrictPurposes(tenantId, body.strict) });
    } catch (err) { next(err); }
  });
}
