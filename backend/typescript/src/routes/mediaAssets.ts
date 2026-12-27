/**
 * RFC 0055 §C reference-host media-asset serving.
 *
 *   GET  /v1/host/openwop-app/assets/:token   → serves the asset bytes (public,
 *                                          token-authed — like /v1/interrupts/{token}).
 *   POST /v1/host/openwop-app/media/upload     → first-class chat-attachment upload
 *                                           (always-on, per-tenant daily quota).
 *   POST /v1/host/openwop-app/media/put        → low-level asset put (test-seam gated).
 *
 * The serve route is token-authed: the capability token (32 random bytes,
 * base64url — the interrupt recipe) IS the credential, so the URL is
 * non-guessable and intrinsically tenant-scoped (the stored entry carries
 * its own tenantId). This satisfies the `media-asset-url-tenant-scoped`
 * SECURITY invariant — a token minted for tenant A never resolves to
 * tenant B's bytes, and B cannot guess A's token.
 *
 * `media/put` is the demo's low-level way to populate an asset (a real host
 * stores when an LLM node emits media); it stays gated behind the test-seam
 * env flag. The first-class `media/upload` route below replaces it for the
 * chat-attachment use case: it is ALWAYS ON (so the public demo can attach
 * files) but bounded by a per-tenant daily byte + count quota, so it cannot
 * be abused as unmetered object storage the way an ungated `put` could.
 */

import { sendErrorBody } from '../middleware/errorEnvelope.js';
import type { Express, Request, Response } from 'express';
import { mediaCopyOf, resolveMediaAsset, storeMediaAsset } from '../host/inMemorySurfaces.js';
import { ALLOWED_UPLOAD_MIME, storableContentType } from '../host/allowedUploadMime.js';
import { DurableCollection } from '../host/hostExtPersistence.js';
import { declareCollection } from '../host/dataCatalog.js';
import { createLogger } from '../observability/logger.js';
import { ASSET_SERVE_PATH } from '../host/assetServePath.js';
import { assetServeHeaders } from '../host/assetServeHeaders.js';
import { assetAccessMode, assetCacheControl, assetReadConsumer, assetScopeMode, decideAssetRead } from '../host/assetAccess.js';
import { assertOrgScope } from '../host/accessControlService.js';
import { callerSubject, personalTenantOf } from '../host/requestSubject.js';
import { resolveSubjectOrg } from '../host/subjectOrgScope.js';
import { subjectWriteAllowed } from '../host/subjectAccess.js';
import type { MediaOwner } from '../host/inMemorySurfaces.js';

/**
 * ADR 1211 D5.2 — the owner a scratch upload names, authorized BEFORE anything is
 * stored or charged. Returns the owner, or null for the uniform 404 (an org the
 * caller cannot write, a project not in that org, or one the caller cannot write,
 * all read as "not found", as an unknown org does).
 *  - neither given: the workspace root `{ orgId: tenantId }` (today's behaviour);
 *  - `orgId` given: `workspace:write` in it (`assertOrgScope`); the root itself
 *    needs no extra check (the caller is already in this tenant);
 *  - `ownerSubject` given: `{kind:'project', id}` (else 400), its org must equal
 *    `orgId`, or IS the org when `orgId` is omitted; `subjectWriteAllowed` on it.
 * The same checks as the library's `resolveAssetOwnerSubject` (D5.1); host code
 * cannot import the media feature, so they are composed here from the same seams.
 */
async function uploadOwner(req: Request, tenantId: string, body: { orgId?: unknown; ownerSubject?: unknown }): Promise<MediaOwner | 'invalid' | null> {
  const subject = callerSubject(req);
  let orgId: string | undefined;
  if (body.orgId !== undefined && body.orgId !== null) {
    if (typeof body.orgId !== 'string' || body.orgId.trim().length === 0) return 'invalid';
    orgId = body.orgId;
  }
  let project: { kind: 'project'; id: string } | undefined;
  if (body.ownerSubject !== undefined && body.ownerSubject !== null) {
    const raw = body.ownerSubject as Record<string, unknown>;
    if (typeof body.ownerSubject !== 'object' || Array.isArray(body.ownerSubject) || raw.kind !== 'project' || typeof raw.id !== 'string' || raw.id.trim().length === 0) return 'invalid';
    project = { kind: 'project', id: raw.id };
    const projectOrg = await resolveSubjectOrg(tenantId, project);
    if (!projectOrg || (orgId !== undefined && projectOrg !== orgId)) return null;
    orgId = projectOrg;
    if (!(await subjectWriteAllowed(tenantId, project, { ...(subject ? { subject } : {}) }))) return null;
  }
  if (orgId === undefined || orgId === tenantId) return { orgId: tenantId, ...(project ? { ownerSubject: project } : {}) };
  if (!subject) return null;
  try {
    const personal = personalTenantOf(req);
    await assertOrgScope(tenantId, subject, orgId, 'workspace:write', personal ? { personalTenant: personal } : {});
  } catch {
    return null;
  }
  return { orgId, ...(project ? { ownerSubject: project } : {}) };
}

const log = createLogger('routes.mediaAssets');


// Cap a stored asset at 8 MiB of base64 (~6 MiB binary) so the demo's store
// can't be flooded by a single request. Kept in lockstep with the scoped
// body-parser limit mounted in index.ts (`/v1/host/openwop-app/media` → 12mb).
const MAX_STORE_BASE64_LEN = 8 * 1024 * 1024;

// Per-tenant daily upload quota for the first-class `media/upload` route. The
// public demo mints a throwaway `anon:<sid>` tenant per session, so this caps
// each session; signed-in users (`user:<hash>`) get the same budget per day.
// Self-healing rolling window — no need to decrement on TTL expiry.
const UPLOAD_TENANT_DAILY_BYTES = process.env.OPENWOP_MEDIA_UPLOAD_DAILY_BYTES
  ? Math.max(0, Number(process.env.OPENWOP_MEDIA_UPLOAD_DAILY_BYTES) || 0)
  : 50 * 1024 * 1024; // 50 MiB/day/tenant
const UPLOAD_TENANT_DAILY_COUNT = process.env.OPENWOP_MEDIA_UPLOAD_DAILY_COUNT
  ? Math.max(0, Number(process.env.OPENWOP_MEDIA_UPLOAD_DAILY_COUNT) || 0)
  : 50; // 50 files/day/tenant
const QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;

// Uploaded chat attachments outlive a single chat turn so a fork/replay of the
// run that referenced them by URL can still re-resolve (retention ≥ run
// lifetime). LLM-emitted media keeps the shorter inMemorySurfaces default.
const UPLOADED_ASSET_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

// Allow-list of MIME types a chat attachment may carry. Mirrors the FE
// `accept` attribute. Anything else is rejected fail-closed.
interface TenantUploadUsage {
  tenantId: string;
  windowStartMs: number;
  bytes: number;
  count: number;
}

/** Per-tenant rolling-window upload accounting (durable, read-through). One
 *  small row per tenant — never holds asset bytes. */
const _uploadUsage = new DurableCollection<TenantUploadUsage>('media:upload-usage', (u) => u.tenantId);
declareCollection('media:upload-usage', { // ADR 1169 P2
  owner: 'media', description: 'The rolling daily upload budget of a tenant: window start, bytes and file count', tenantKey: 'id-prefix', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'one row per tenant, reset each window' },
});

/** Charge `bytes` against the tenant's daily budget. Returns null when the
 *  charge fits (and persists the new total) or a reason string when it would
 *  exceed a cap (and persists nothing).
 *
 *  Concurrency: this is a read-modify-write over a last-writer-wins durable
 *  row, so two simultaneous uploads from the SAME tenant can read the same
 *  baseline and under-count (the budget can be modestly overshot under a
 *  burst). Acceptable at demo scale — the per-IP request limiter
 *  (rateLimit.ts, 60/min) already throttles a single client, and the cap is an
 *  abuse backstop, not a billing meter. A production host would use an atomic
 *  counter or an If-Match/version guard. We deliberately charge BEFORE storing
 *  (rather than after): failing closed on quota is the safer skew for the
 *  abuse-prevention goal — a lost charge on a rare store error merely costs the
 *  user a sliver of their daily budget, whereas charging after store would let
 *  a racing pair store unbounded bytes. */
async function chargeUploadQuota(tenantId: string, bytes: number): Promise<string | null> {
  // CORRECTED 2026-12-19 (ADR 0695 sweep): the "acceptable at demo scale" note
  // above understated this the same way ADR 0695's filed row did. The interleave
  // is the Node event loop, so ONE instance loses every concurrent charge but one,
  // and the per-IP limiter does not help when the burst comes from several
  // clients of one tenant. The charge is now a bounded CAS loop, re-read and
  // rebuilt each attempt. Exhaustion FAILS CLOSED (a refusal, nothing stored).
  for (let attempt = 0; attempt < UPLOAD_QUOTA_CAS_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await new Promise((res) => setTimeout(res, Math.random() * 25));
    const now = Date.now();
    const prev = (await _uploadUsage.get(tenantId)) ?? null;
    const fresh = !prev || now - prev.windowStartMs >= QUOTA_WINDOW_MS;
    const windowStartMs = fresh ? now : prev!.windowStartMs;
    const usedBytes = fresh ? 0 : prev!.bytes;
    const usedCount = fresh ? 0 : prev!.count;
    if (usedCount + 1 > UPLOAD_TENANT_DAILY_COUNT) {
      return `daily upload count limit reached (${UPLOAD_TENANT_DAILY_COUNT} files/day)`;
    }
    if (usedBytes + bytes > UPLOAD_TENANT_DAILY_BYTES) {
      return `daily upload byte limit reached (${Math.floor(UPLOAD_TENANT_DAILY_BYTES / (1024 * 1024))} MiB/day)`;
    }
    if (await _uploadUsage.compareAndSwap(prev, { tenantId, windowStartMs, bytes: usedBytes + bytes, count: usedCount + 1 })) return null;
  }
  log.warn('upload_quota_contention', { tenantId, attempts: UPLOAD_QUOTA_CAS_ATTEMPTS });
  return 'the upload budget is busy right now, try again in a moment';
}

/** ADR 0695 sweep — the bound `usageRollup.ts` / `workflowBudgets.ts` use. */
const UPLOAD_QUOTA_CAS_ATTEMPTS = 8;

/** Test seams (ADR 0695 sweep witness) — the charge without the HTTP route, and the stored row. */
export const __chargeUploadQuotaForTest = chargeUploadQuota;
export async function __uploadUsageForTest(tenantId: string): Promise<{ bytes: number; count: number } | null> {
  const row = await _uploadUsage.get(tenantId);
  return row ? { bytes: row.bytes, count: row.count } : null;
}

export function registerMediaAssetRoutes(app: Express): void {
  // Serve — always on. The token is the capability.
  // ADR 1122 — the token identifies the asset; `decideAssetRead` decides who may
  // read it. A refusal under `enforce` is the SAME 404 an unknown token gets (same
  // status, body and no-store), and a miss runs the decision too, so the two take
  // the same kind of work (D3).
  app.get('/host/openwop-app/assets/:token', async (req, res) => {
    const token = req.params.token ?? '';
    const mode = assetAccessMode();
    const found = await resolveMediaAsset(token);
    // ADR 1370 D2 — a smaller copy is reached through its original only (`?w=`), so the
    // decision below is the original's and withdrawing the image withdraws every size.
    const entry = found?.copyOf ? null : found;
    // ADR 1211 — the resolved row goes in, so the owner scope reads its stamp
    // without a second read.
    const decision = mode === 'off' ? null : await decideAssetRead(req, token, entry?.tenantId ?? '', entry);
    const refused = decision !== null && !decision.allowed;
    if (entry && refused && mode === 'report') {
      log.info('asset_access_would_deny', { tenantId: entry.tenantId, ...assetReadConsumer(req) });
    }
    // ADR 1211 D3 — `OPENWOP_ASSET_SCOPE=report`: the owner scope failed and nothing
    // else would have admitted the read. Never the token, the path or a query.
    if (entry && decision?.scopeWouldDeny) {
      log.info('asset_access_scope_would_deny', { tenantId: entry.tenantId, scopeFailedOn: decision.scopeWouldDeny.reason, /* not `reason`: a declared PII field name, so the logger pseudonymizes it */ ...(decision.scopeWouldDeny.scopedBy ? { scopedBy: decision.scopeWouldDeny.scopedBy } : {}), ...assetReadConsumer(req) });
    }
    if (!entry || (refused && mode === 'enforce')) {
      res.setHeader('Cache-Control', 'no-store');
      sendErrorBody(res, 404, { error: 'not_found', message: 'asset not found or expired' });
      return;
    }
    const width = typeof req.query.w === 'string' && /^\d{1,5}$/.test(req.query.w) ? Number(req.query.w) : 0;
    const served = (width > 0 ? await mediaCopyOf(entry, width) : null) ?? entry;
    res.status(200);
    for (const [k, v] of Object.entries(assetServeHeaders(served.contentType))) res.setHeader(k, v);
    // D4 — a shared cache must never hold bytes a revocation should stop: only a
    // public-grant read is shareable, and briefly. The rest is per-browser, by cookie.
    res.setHeader('Cache-Control', decision ? assetCacheControl(decision, entry.contentType) : 'private, max-age=300');
    res.vary('Cookie');
    res.send(Buffer.from(served.contentBase64, 'base64'));
  });

  // First-class chat-attachment upload — ALWAYS ON, quota-bounded. Tenant from
  // req.tenantId (never the body), per CTI-1. Accepts a base64 body so it rides
  // the same JSON pipeline as the rest of the demo (the scoped 12mb parser in
  // index.ts admits an 8mb-base64 payload).
  app.post('/host/openwop-app/media/upload', async (req: Request, res: Response) => {
    const tenantId = req.tenantId ?? 'default';
    const body = (req.body ?? {}) as { contentBase64?: unknown; contentType?: unknown; name?: unknown; orgId?: unknown; ownerSubject?: unknown };
    if (typeof body.contentBase64 !== 'string' || body.contentBase64.length === 0) {
      sendErrorBody(res, 400, { error: 'invalid_argument', message: 'contentBase64 (non-empty string) required' });
      return;
    }
    if (body.contentBase64.length > MAX_STORE_BASE64_LEN) {
      sendErrorBody(res, 413, { error: 'payload_too_large', message: `attachment exceeds ${Math.floor(MAX_STORE_BASE64_LEN / (1024 * 1024))} MiB` });
      return;
    }
    const declaredType = typeof body.contentType === 'string' ? body.contentType : '';
    if (!ALLOWED_UPLOAD_MIME.has(declaredType)) {
      sendErrorBody(res, 415, { error: 'unsupported_media_type', message: `contentType must be one of: ${[...ALLOWED_UPLOAD_MIME].join(', ')}` });
      return;
    }
    // ADR 0818 §2 — the same byte check as the library: a mislabelled image is
    // stored as what it is, and bytes that are not the claimed type are refused.
    const contentType = storableContentType(declaredType, Buffer.from(body.contentBase64, 'base64'));
    if (!contentType) {
      log.warn('media_upload_type_mismatch', { declaredType });
      sendErrorBody(res, 415, { error: 'unsupported_media_type', message: `The file's contents are not a valid ${declaredType}.` });
      return;
    }
    // ADR 1211 D5.2 — authorize the named owner BEFORE the quota is charged, so a
    // refused upload stores nothing and costs nothing.
    // At `OPENWOP_ASSET_SCOPE=off` (the default) the upload behaves as it did before
    // ADR 1211: a named owner the caller may not write (a chat poster without write
    // on the conversation's project or client org) is NOT refused — the attachment
    // is stored at the workspace root, as every upload was. Refusal starts at
    // `report`, the same switch that starts reading the stamp (review F1).
    let owner = await uploadOwner(req, tenantId, body);
    if ((owner === 'invalid' || owner === null) && assetScopeMode() === 'off') {
      log.info('media_upload_owner_ignored', { tenantId, why: owner === 'invalid' ? 'invalid' : 'not_writable' });
      owner = { orgId: tenantId };
    }
    if (owner === 'invalid') {
      sendErrorBody(res, 400, { error: 'validation_error', message: '`orgId` must be a non-empty string and `ownerSubject` must be `{kind: "project", id}`.' });
      return;
    }
    if (owner === null) {
      sendErrorBody(res, 404, { error: 'not_found', message: 'Organization not found.' });
      return;
    }
    const bytes = Buffer.byteLength(body.contentBase64, 'base64');
    const quotaReason = await chargeUploadQuota(tenantId, bytes);
    if (quotaReason) {
      sendErrorBody(res, 429, { error: 'quota_exceeded', message: quotaReason });
      return;
    }
    const stored = await storeMediaAsset(tenantId, {
      contentBase64: body.contentBase64,
      contentType,
      ttlSeconds: UPLOADED_ASSET_TTL_SECONDS,
      // ADR 1211 D5.2 — the authorized owner; with none named, the workspace root
      // (read at the tenant floor, today's behaviour, now recorded).
      owner,
    });
    const name = typeof body.name === 'string' && body.name ? body.name : undefined;
    res.status(201).json({ ...stored, contentType, ...(name ? { name } : {}), orgId: owner.orgId, ...(owner.orgId !== null && owner.ownerSubject ? { ownerSubject: owner.ownerSubject } : {}) });
  });

  // Low-level store — test/demo affordance, env-gated like the test seam. The
  // first-class `media/upload` route above is the chat path; this stays for
  // tooling/tests that need to seed an asset without quota accounting.
  const storeEnabled = process.env.OPENWOP_TEST_SEAM_ENABLED === 'true';
  if (storeEnabled) {
    app.post('/host/openwop-app/media/put', async (req, res) => {
      const tenantId = req.tenantId ?? 'default';
      const body = (req.body ?? {}) as { contentBase64?: unknown; contentType?: unknown; ttlSeconds?: unknown };
      if (typeof body.contentBase64 !== 'string' || body.contentBase64.length === 0) {
        sendErrorBody(res, 400, { error: 'invalid_argument', message: 'contentBase64 (non-empty string) required' });
        return;
      }
      if (body.contentBase64.length > MAX_STORE_BASE64_LEN) {
        sendErrorBody(res, 413, { error: 'payload_too_large', message: `contentBase64 exceeds ${MAX_STORE_BASE64_LEN} chars` });
        return;
      }
      const contentType = typeof body.contentType === 'string' && body.contentType ? body.contentType : 'application/octet-stream';
      const ttlSeconds = typeof body.ttlSeconds === 'number' && body.ttlSeconds > 0 ? body.ttlSeconds : undefined;
      const stored = await storeMediaAsset(tenantId, {
        contentBase64: body.contentBase64,
        contentType,
        ...(ttlSeconds ? { ttlSeconds } : {}),
        owner: { orgId: null, why: 'system:test-seam' }, // ADR 1211 D4
      });
      res.status(201).json(stored);
    });
    log.warn('media-asset low-level store ENABLED (POST /host/openwop-app/media/put) — test/demo only.');
  }

  // ── Sample media generation endpoints (gap D-2) ──────────────────────
  // CLI-friendly demo wrappers that exercise the `core.openwop.ai`
  // image-generate / audio-transcribe / audio-synthesize node family
  // end-to-end WITHOUT a real BYOK provider. The demo backend honestly
  // advertises `aiProviders.imageGeneration: { supported: false }` (see
  // routes/discovery.ts) — no live provider is wired — so these endpoints
  // produce a DETERMINISTIC STUB asset derived purely from the request and
  // store it via the existing tenant-scoped media-asset store. The result
  // is a real, downloadable asset URL (the same surface a production host's
  // LLM-emitted media would use), but the bytes are a fixture so replays and
  // demos stay deterministic. Each response is tagged `stub: true`.
  //
  // Namespace: host-extension under `/v1/host/openwop-app/*` — NOT part of the
  // normative OpenWOP wire contract. Tenant always from req.tenantId (never
  // the body), per CTI-1.
  // LEAK-5: this returns a hardcoded 1×1 PNG for every tenant. It is a demo/CLI
  // affordance only — gate it behind the same OPENWOP_TEST_SEAM_ENABLED flag as
  // `media/put` so a production tenant never receives canned fixture bytes. The
  // honest advertisement (`aiProviders.imageGeneration.supported:false`) stands;
  // when off the route simply isn't mounted (uniform 404).
  if (storeEnabled) {
    app.post('/host/openwop-app/media/generate-image', async (req, res) => {
      const tenantId = req.tenantId ?? 'default';
      const body = (req.body ?? {}) as { prompt?: unknown };
      const prompt = typeof body.prompt === 'string' ? body.prompt : '';
      if (prompt.length === 0) {
        sendErrorBody(res, 400, { error: 'invalid_argument', message: 'prompt (non-empty string) required' });
        return;
      }
      const stored = await storeMediaAsset(tenantId, { contentBase64: STUB_PNG_1x1_BASE64, contentType: 'image/png', owner: { orgId: null, why: 'system:test-seam' } }); // ADR 1211 D4
      res.status(201).json({ ...stored, contentType: 'image/png', prompt, stub: true });
    });
    log.warn('media generate-image STUB route ENABLED (POST /host/openwop-app/media/generate-image) — returns a fixture PNG, test/demo only.');
  }

  // MEDIA-6 (ADR 0085 OQ-5): the legacy `media/transcribe` + `media/synthesize`
  // demo routes were RETIRED — superseded by the canonical surfaces (audio/video
  // transcription rides the notebooks `transcribe-source` node via `ctx.callAI`;
  // text-to-speech rides the RFC 0105 `ai/call-speech-synthesizer` seam +
  // `ctx.callSpeechSynthesizer`). They were host-extension only (never advertised,
  // no FE consumer), so removing them touches no wire and no UI.

  log.info('media-asset serve + upload routes registered', { serve: `${ASSET_SERVE_PATH}/:token` });
}

// A 1×1 transparent PNG — the deterministic stub the generate-image demo
// returns when no live image provider is wired.
const STUB_PNG_1x1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

