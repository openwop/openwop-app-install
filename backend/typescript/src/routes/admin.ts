/**
 * Admin routes (P0.5 of the app.openwop.dev deploy hardening).
 * Vendor-prefixed under /v1/host/openwop-app/admin/* — outside the OpenWOP
 * wire contract. Authed via a separate Bearer token from
 * OPENWOP_ADMIN_TOKEN (NOT the regular OPENWOP_API_KEYS) so admin
 * privileges don't leak through a regular API key.
 *
 * Endpoints:
 *
 *   POST /v1/host/openwop-app/admin/cleanup
 *     Daily cleanup: wipes anon-session ephemeral BYOK secrets that
 *     haven't been touched in the cleanup window (default 24h). The
 *     session cookie itself expires after 24h, so any secret keyed by
 *     a tenantId we haven't seen recently has no live cookie that
 *     could read it.
 *
 *     CURRENT SCOPE: only ephemeral BYOK secrets + the tenant-activity
 *     tracker are wiped. Run records, event logs, and registered
 *     workflows live in `Storage` (sqlite or `memory://`), which lacks
 *     a `deleteRunsByTenant` API. They become unreachable as soon as
 *     the session cookie expires (the auth layer scopes every read
 *     to `req.tenantId`), and they're definitively gone on cold-start
 *     (Cloud Run min=0 typically recycles in <1h idle). Extending
 *     the Storage interface with per-tenant delete is queued as a
 *     follow-up — see the Phase-3 plan note in
 *     SECURITY/external-audit-engagement.md §2.1.1.
 *
 *     Cloud Scheduler hits this daily at 03:00 UTC:
 *       gcloud scheduler jobs create http openwop-app-daily-cleanup \
 *         --schedule="0 3 * * *" --uri="https://app.openwop.dev/api/v1/host/openwop-app/admin/cleanup" \
 *         --http-method=POST --headers="Authorization=Bearer <ADMIN-TOKEN>"
 *
 *   GET /host/openwop-app/admin/tenants/:tenantId/removal-preview
 *     Issue 7539: what removing the tenant would delete, counted per store.
 *     Reads only.
 *
 *   POST /host/openwop-app/admin/tenants/:tenantId/removal
 *     Removes the tenant: { confirm: <the tenant id>, requestedBy, force? }.
 *     Answers 202 and goes on in the background; GET the same path for its state.
 *
 * Authn: requires `Authorization: Bearer <token>` where token matches
 * process.env.OPENWOP_ADMIN_TOKEN. Returns 401 otherwise (NOT 403 —
 * the route is unauthenticated by default).
 */

import { sendErrorBody } from '../middleware/errorEnvelope.js';
import type { Express, Request, Response } from 'express';
import type { Storage } from '../storage/storage.js';
import { OpenwopError } from '../types.js';
import { previewTenantRemoval } from '../host/tenantRemovalPreview.js';
import { startTenantRemoval, tenantRemovalStatus } from '../host/tenantRemoval.js';
import { readSecretEnv } from '../host/secretEnv.js';
import { lastRetentionSweep, listRetentionHolds, setRetentionHold, clearRetentionHold } from '../host/runRetentionSweeper.js';
import { lastProposalSweep } from '../host/workflowComposeTool.js';
import { defaultRetentionDays } from '../storage/runRetentionStamp.js';
import { timingSafeEqual } from 'node:crypto';
import { createLogger } from '../observability/logger.js';
import { clearExpiredEphemeralSecrets } from '../byok/secretResolver.js';

const log = createLogger('routes.admin');

/** Tracks the last time we observed a tenant — when the cleanup
 *  endpoint fires, any tenant not seen within the window gets wiped.
 *  Populated by sessionTouch() hooks from the auth middleware. */
const tenantLastSeen = new Map<string, number>();

/** Public seam: the auth middleware calls this on every authed
 *  request so we know which sessions are still live. */
export function noteTenantActivity(tenantId: string): void {
  tenantLastSeen.set(tenantId, Date.now());
}

function constantTimeBearerEq(received: string, expected: string): boolean {
  const a = Buffer.from(received, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function authAdmin(req: Request, res: Response): boolean {
  const expected = readSecretEnv('OPENWOP_ADMIN_TOKEN');
  if (!expected || expected.length < 16) {
    log.warn('admin route called but OPENWOP_ADMIN_TOKEN unset / too short');
    sendErrorBody(res, 503, {
      error: 'admin_disabled',
      message: 'OPENWOP_ADMIN_TOKEN must be set (>=16 chars) for admin routes to function.',
    });
    return false;
  }
  const header = req.header('authorization');
  if (!header || !header.toLowerCase().startsWith('bearer ')) {
    sendErrorBody(res, 401, {
      error: 'unauthenticated',
      message: 'Missing Bearer admin token.',
    });
    return false;
  }
  const token = header.slice('bearer '.length).trim();
  if (!constantTimeBearerEq(token, expected)) {
    sendErrorBody(res, 401, {
      error: 'unauthenticated',
      message: 'Admin token mismatch.',
    });
    return false;
  }
  return true;
}

export function registerAdminRoutes(app: Express, deps: { storage?: Storage } = {}): void {
  app.post('/host/openwop-app/admin/cleanup', (req, res) => {
    if (!authAdmin(req, res)) return;

    // Cleanup window: any tenant whose `lastSeen` is older than this
    // gets wiped. Default 24h matches the cookie TTL — sessions older
    // than this can't be re-authed without minting a new cookie, so
    // their ephemeral secrets are unreachable anyway.
    const windowMs = Number(process.env.OPENWOP_CLEANUP_WINDOW_MS) || 24 * 60 * 60 * 1000;
    const cutoff = Date.now() - windowMs;

    // Build the keep-set: tenants we've seen within the window.
    const keep = new Set<string>();
    for (const [tenantId, ts] of tenantLastSeen.entries()) {
      if (ts >= cutoff) keep.add(tenantId);
      else tenantLastSeen.delete(tenantId);
    }

    const wipedSecrets = clearExpiredEphemeralSecrets(keep);

    log.info('cleanup ran', {
      keepCount: keep.size,
      wipedSecrets,
      windowHours: Math.round(windowMs / 3_600_000),
    });

    res.json({
      ok: true,
      timestamp: new Date().toISOString(),
      activeTenants: keep.size,
      wipedSecrets,
      windowMs,
    });
  });

  // ADR 0371 Phase 3 — run-retention observability + legal holds. The
  // counters are per-instance (the sweep runs on whichever instance's tick
  // fires); holds are durable + global.
  app.get('/host/openwop-app/admin/run-retention', (req, res) => {
    if (!authAdmin(req, res)) return;
    void (async () => {
      res.json({
        defaultRetentionDays: defaultRetentionDays(),
        exportEnabled: process.env.OPENWOP_RUN_RETENTION_EXPORT === 'true',
        window: process.env.OPENWOP_RUN_RETENTION_WINDOW ?? null,
        lastSweep: lastRetentionSweep(),
        // ADR 0473 (grade-code C5) — "did the proposal sweep run?" is
        // distinguishable from "nothing expired" (the daemon-gating symptom).
        proposalSweep: lastProposalSweep(),
        holds: await listRetentionHolds(),
      });
    })();
  });
  app.post('/host/openwop-app/admin/run-retention/hold', (req, res) => {
    if (!authAdmin(req, res)) return;
    void (async () => {
      const body = (req.body ?? {}) as { tenantId?: unknown; reason?: unknown };
      if (typeof body.tenantId !== 'string' || !body.tenantId || typeof body.reason !== 'string' || !body.reason) {
        sendErrorBody(res, 400, { error: 'validation_error', message: 'tenantId and reason are required.' });
        return;
      }
      await setRetentionHold(body.tenantId, body.reason);
      res.json({ ok: true });
    })();
  });
  app.delete('/host/openwop-app/admin/run-retention/hold/:tenantId', (req, res) => {
    if (!authAdmin(req, res)) return;
    void (async () => {
      const removed = await clearRetentionHold(req.params.tenantId ?? '');
      res.json({ ok: true, removed });
    })();
  });

  // Issue 7539 — what removing a tenant would delete, per store. Counts only.
  app.get('/host/openwop-app/admin/tenants/:tenantId/removal-preview', async (req, res, next) => {
    if (!authAdmin(req, res)) return;
    try {
      if (!deps.storage) throw new OpenwopError('internal_error', 'Storage is not available.', 500, {});
      const preview = await previewTenantRemoval(deps.storage, req.params.tenantId ?? '');
      log.info('tenant removal preview', { totalRows: preview.totalRows, blockers: preview.blockers, complete: preview.complete });
      res.json(preview);
    } catch (err) { next(err); }
  });

  app.get('/host/openwop-app/admin/tenants/:tenantId/removal', async (req, res, next) => {
    if (!authAdmin(req, res)) return;
    try {
      if (!deps.storage) throw new OpenwopError('internal_error', 'Storage is not available.', 500, {});
      res.json(await tenantRemovalStatus(deps.storage, req.params.tenantId ?? ''));
    } catch (err) { next(err); }
  });

  // Issue 7539 — the removal. The id is typed twice, because nothing brings a tenant back.
  app.post('/host/openwop-app/admin/tenants/:tenantId/removal', async (req, res, next) => {
    if (!authAdmin(req, res)) return;
    try {
      if (!deps.storage) throw new OpenwopError('internal_error', 'Storage is not available.', 500, {});
      const tenantId = req.params.tenantId ?? '';
      const body = (req.body ?? {}) as { confirm?: unknown; requestedBy?: unknown; force?: unknown };
      const requestedBy = typeof body.requestedBy === 'string' ? body.requestedBy.trim() : '';
      if (body.confirm !== tenantId) throw new OpenwopError('validation_error', '`confirm` must repeat the tenant id.', 400, { field: 'confirm' });
      if (!requestedBy || requestedBy.length > 200) throw new OpenwopError('validation_error', '`requestedBy` must say who is removing the tenant (200 characters at most).', 400, { field: 'requestedBy' });
      if (body.force !== undefined && typeof body.force !== 'boolean') throw new OpenwopError('validation_error', '`force` must be true or false.', 400, { field: 'force' });
      const planned = await startTenantRemoval(deps.storage, { tenantId, requestedBy, force: body.force === true });
      res.status(202).json({ tenantId, state: 'running', rows: planned.totalRows, countedInFull: planned.complete, members: planned.members });
    } catch (err) { next(err); }
  });

  // GET variant for liveness / monitoring — returns current state
  // without performing any cleanup. Still admin-authed.
  app.get('/host/openwop-app/admin/cleanup/status', (req, res) => {
    if (!authAdmin(req, res)) return;
    const now = Date.now();
    res.json({
      ok: true,
      timestamp: new Date().toISOString(),
      trackedTenants: tenantLastSeen.size,
      oldestActivityMs: tenantLastSeen.size === 0
        ? null
        : now - Math.min(...tenantLastSeen.values()),
    });
  });
}

// Test affordances
export function _resetTenantActivity(): void {
  tenantLastSeen.clear();
}
