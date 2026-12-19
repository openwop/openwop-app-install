/**
 * ADR 1167 — Data Health routes (superadmin only, host-extension).
 *
 *   GET  /host/openwop-app/data-health?deep=true   → the report (service.ts)
 *   POST /host/openwop-app/data-health/conversions → { paused: boolean } ONLY:
 *        pause or resume every background data conversion, on every instance.
 *        Audited.
 *   POST /host/openwop-app/data-health/recovery-observations → an operator's
 *        report of the newest backup, of a restore drill (ADR 1218 D4), or of
 *        receiving both test alerts (ADR 1242 D7). Exactly one of the three
 *        closed-world shapes. Stored in `__app_meta`, audited. The checks built
 *        from them read info/attention, never ok.
 *   POST /host/openwop-app/data-health/test-alert → write the two test alerts
 *        (ADR 1242 D7). Superadmin, CSRF-checked, audited, one per 5 minutes.
 *   GET  /host/openwop-app/data-catalog       → the live data catalog (ADR 1169 P3)
 *
 * ADR 1242 D8 — the alerts token routes. The `/data-health/alerts` subtree is
 * declared public (feature.ts, ADR 0915), so no session is consulted and the
 * alerts token is the only credential. Anything else is the app's own 404:
 *   GET  /host/openwop-app/data-health/alerts           → the stored alert state
 *   POST /host/openwop-app/data-health/alerts/evaluate  → one install-scoped
 *        alert pass, if this request wins the slot (ADR 1242 D3).
 *
 * Non-normative host-extension namespace — no wire, no RFC. Everything outside
 * the alerts subtree is gated by `requireSuperadmin`, like runtime posture.
 */
import { sendErrorBody } from '../../middleware/errorEnvelope.js';
import { requireSuperadmin } from '../../host/superadmin.js';
import { setBackfillPaused } from '../../host/backfill/backfillRunner.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { buildDataHealthReport, parseAlertDelivery } from './service.js';
import { buildDataCatalog } from '../../host/dataCatalog.js';
import { parseRecoveryObservation, writeRecoveryObservation } from './recoveryObservations.js';
import { parseAlertOverrides } from './alertCatalog.js';
import { alertCensusMs, alertIntervalMs } from './alertState.js';
import { readAlertsBody, runInstallAlertPass } from './alertPass.js';
import { alertsTokenMatches, loadAlertsToken, sendAlertsNotFound } from './alertsToken.js';
import { sendTestAlerts } from './alertTest.js';
import { OpenwopError } from '../../types.js';
import { instanceAlertTick } from './instanceAlerts.js';
import { registerRequestTick } from '../../observability/requestTicks.js';

const BASE = '/host/openwop-app/data-health';

export function registerDataHealthRoutes(deps: RouteDeps): void {
  const { app, storage } = deps;

  // ADR 1242 D5/D3 — the boot check. An unknown or sourced
  // `OPENWOP_DATA_ALERT_*` override, or an interval under 5 minutes, stops the
  // boot here, the way an unknown recovery tier does, rather than alerting on a
  // threshold nobody chose.
  parseAlertOverrides(process.env);
  alertIntervalMs(process.env);
  alertCensusMs(process.env);
  parseAlertDelivery(process.env);
  // ADR 1242 D8 — hash the alerts token once. Unset: the alerts routes 404.
  loadAlertsToken();

  // ADR 1242 D2 (P1c) — every process evaluates its own instance-scoped
  // signals on the first request after each interval, inside that request.
  registerRequestTick('data-health.instance-alerts', (now) => { instanceAlertTick(now); });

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

  // ADR 1218 D4 — the operator's scripts report what the app cannot see.
  app.post(`${BASE}/recovery-observations`, async (req, res, next) => {
    try {
      requireSuperadmin(req, 'Data health');
      const parsed = parseRecoveryObservation(req.body as unknown, new Date());
      if (!parsed.ok) {
        sendErrorBody(res, 400, { error: 'validation_error', message: parsed.message });
        return;
      }
      const obs = parsed.value;
      await writeRecoveryObservation(storage, obs);
      const principalId = req.userId ?? req.principal?.principalId ?? req.tenantId ?? 'unknown';
      await storage.appendAudit({
        timestamp: obs.reportedAt,
        principalId: String(principalId),
        action: obs.kind === 'backup' ? 'data_health.backup_reported' : obs.kind === 'drill' ? 'data_health.drill_reported' : 'data_health.alert_test_reported',
        resource: 'recovery-observations',
        outcome: 'success',
        payload: obs.kind === 'backup'
          ? { kind: obs.kind, newestBackupAt: obs.newestBackupAt, source: obs.source }
          : obs.kind === 'drill'
            ? { kind: obs.kind, at: obs.at, tier: obs.tier, verdict: obs.verdict, targetsMet: obs.targetsMet }
            : { kind: obs.kind, at: obs.at, receivedAt: obs.receivedAt },
      });
      res.json(obs);
    } catch (err) {
      next(err);
    }
  });

  // ADR 1242 D7 — the two test alerts. Session-authenticated and outside the
  // public `alerts` subtree on purpose, so the alerts token can never send one.
  // The global CSRF origin guard applies (this path is not public).
  app.post(`${BASE}/test-alert`, async (req, res, next) => {
    try {
      requireSuperadmin(req, 'Data health');
      res.setHeader('Cache-Control', 'no-store');
      const r = await sendTestAlerts({ storage });
      if (!r.emitted) {
        if (r.reason === 'too-soon') {
          res.setHeader('Retry-After', String(r.retryAfterSeconds));
          throw new OpenwopError('rate_limited', 'A test alert was sent less than 5 minutes ago.', 429, { retryAfterS: r.retryAfterSeconds });
        }
        throw new OpenwopError('conflict', r.reason === 'off'
          ? 'Data alerts are switched off (OPENWOP_DATA_ALERTS=off), so no test alert is written.'
          : 'This process runs under a gate marker (OPENWOP_IN_GATE), so no test alert is written.', 409, { reason: r.reason });
      }
      const principalId = req.userId ?? req.principal?.principalId ?? req.tenantId ?? 'unknown';
      await storage.appendAudit({
        timestamp: r.at,
        principalId: String(principalId),
        action: 'data_health.alert_test',
        resource: 'alerts',
        outcome: 'success',
        payload: { at: r.at, signals: r.signals },
      });
      res.json(r);
    } catch (err) {
      next(err);
    }
  });

  // ADR 1242 D8 — the stored alert state, for the alerts token only.
  app.get(`${BASE}/alerts`, async (req, res, next) => {
    try {
      if (!alertsTokenMatches(req.header('authorization'))) { sendAlertsNotFound(res); return; }
      res.setHeader('Cache-Control', 'no-store');
      res.json(await readAlertsBody(storage));
    } catch (err) {
      next(err);
    }
  });

  // ADR 1242 D3 — one install pass, inside the request. A request inside an
  // already-claimed slot returns `ran: false`, so a duplicate call is harmless.
  // The alerts token only (D8); a session never reaches it.
  app.post(`${BASE}/alerts/evaluate`, async (req, res, next) => {
    try {
      if (!alertsTokenMatches(req.header('authorization'))) { sendAlertsNotFound(res); return; }
      res.setHeader('Cache-Control', 'no-store');
      const r = await runInstallAlertPass({ storage });
      res.json(r.ran
        ? { ran: true, slotStartMs: r.slotStartMs, firing: r.firing }
        : { ran: false, reason: r.reason, ...(r.slotStartMs !== undefined ? { slotStartMs: r.slotStartMs } : {}), ...(r.firing !== undefined ? { firing: r.firing } : {}) });
    } catch (err) {
      next(err);
    }
  });
}
