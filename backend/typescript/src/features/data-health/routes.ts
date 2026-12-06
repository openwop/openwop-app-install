/**
 * ADR 1167 — Data Health routes (superadmin only, host-extension).
 *
 *   GET  /host/openwop-app/data-health?deep=true   → the report (service.ts)
 *   POST /host/openwop-app/data-health/conversions → { paused: boolean } ONLY:
 *        pause or resume every background data conversion, on every instance.
 *        Audited.
 *   GET  /host/openwop-app/data-catalog       → the live data catalog (ADR 1169 P3)
 *
 * Non-normative host-extension namespace — no wire, no RFC. Gated by
 * `requireSuperadmin`, like runtime posture and governance.
 */
import { sendErrorBody } from '../../middleware/errorEnvelope.js';
import { requireSuperadmin } from '../../host/superadmin.js';
import { setBackfillPaused } from '../../host/backfill/backfillRunner.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { buildDataHealthReport } from './service.js';
import { buildDataCatalog } from '../../host/dataCatalog.js';

const BASE = '/host/openwop-app/data-health';

export function registerDataHealthRoutes(deps: RouteDeps): void {
  const { app, storage } = deps;

  app.get(BASE, async (req, res, next) => {
    try {
      requireSuperadmin(req, 'Data health');
      res.json(await buildDataHealthReport({ storage }, { deep: req.query.deep === 'true' }));
    } catch (err) {
      next(err);
    }
  });

  // ADR 1169 P3 (Data A+ plan MAN-8) — the live data catalog: every store this
  // install registered, joined with its declaration. Same content as the
  // committed docs/data-catalog.json, plus any store an operator added.
  app.get('/host/openwop-app/data-catalog', (req, res, next) => {
    try {
      requireSuperadmin(req, 'Data catalog');
      res.setHeader('Cache-Control', 'no-store');
      res.json(buildDataCatalog());
    } catch (err) {
      next(err);
    }
  });

  app.post(`${BASE}/conversions`, async (req, res, next) => {
    try {
      requireSuperadmin(req, 'Data health');
      const body = req.body as unknown;
      const keys = body !== null && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const paused = (body as { paused?: unknown } | null)?.paused;
      // Closed world: exactly `{ paused: boolean }`.
      if (keys.length !== 1 || keys[0] !== 'paused' || typeof paused !== 'boolean') {
        sendErrorBody(res, 400, { error: 'validation_error', message: 'the body must be exactly { "paused": true } or { "paused": false }' });
        return;
      }
      await setBackfillPaused(storage, paused);
      const principalId = req.userId ?? req.principal?.principalId ?? req.tenantId ?? 'unknown';
      await storage.appendAudit({
        timestamp: new Date().toISOString(),
        principalId: String(principalId),
        action: paused ? 'data_health.conversions_paused' : 'data_health.conversions_resumed',
        resource: 'data-conversions',
        outcome: 'success',
        payload: { paused, ...(req.tenantId ? { tenantId: req.tenantId } : {}) },
      });
      res.json({ paused });
    } catch (err) {
      next(err);
    }
  });
}
