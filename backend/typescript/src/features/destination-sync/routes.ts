/**
 * Destination-sync routes (ADR 0266 / CDP-D) under /v1/host/openwop-app/destination-sync.
 * Toggle-gated (backend authority) via the SHARED `requireFeatureEnabled` choke.
 * Config catalog + a dry-run that previews the field-mapped payload without sending.
 *
 * § ADR 0419 §Correction (2026-07-19) — this package used to roll its OWN
 * `resolveOne`-based gate, bypassing the ADR 0419 central entitlement choke. Since
 * `destination-sync` is in the SELLABLE `customer-data-platform` bundle, that made
 * the bundle a dishonest paywall the moment an operator priced it. The local gate
 * duplicated the shared helper exactly (same subject shape, same 404 body), so it
 * is deleted rather than patched.
 */
import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { requireString, requireFeatureEnabled, requireTenantScope } from '../featureRoute.js';
import {
  applyFieldMap,
  createDestinationSync,
  deleteDestinationSync,
  getDestinationSync,
  listDestinationSyncs,
  prepareSyncBatch,
  advanceCursor,
  updateDestinationSync,
} from './destinationSyncService.js';
import { RUN_RECORDS_TOGGLE, isSyncDisabled, listSyncRuns, recordSyncRun, runRecordsEnabled } from './syncRunRecords.js';

const TOGGLE_ID = 'destination-sync';
const tenantOf = (req: Request): string => req.tenantId ?? 'default';
/** Shared toggle choke + the ADR 0419 entitlement gate. `'Destination Sync'` as
 *  the label keeps the 404 body byte-identical to the former local gate. */
async function requireEnabled(req: Request): Promise<void> {
  await requireFeatureEnabled(req, TOGGLE_ID, 'Destination Sync');
}

/** ADR 1024 D1 (`CDP2WF-5`) — the toggle was the ONLY check, so a workspace Viewer created,
 *  edited and deleted syncs, including where an `openwop-host` sync egresses. Reads need
 *  `workspace:read`; every state change, and `prepare` (its `dropped` count would tell a
 *  reader which subjects were erased), needs `workspace:write`. The chat tools run the same
 *  predicate (`agentTools.ts` `toolGate`). */
async function requireRead(req: Request): Promise<void> {
  await requireEnabled(req);
  await requireTenantScope(req, 'workspace:read');
}
async function requireWrite(req: Request): Promise<void> {
  await requireEnabled(req);
  await requireTenantScope(req, 'workspace:write');
}

/** ADR 1268 — the run-history sub-flag. Off ⇒ the same 404 shape as the parent toggle. */
async function requireRunRecords(req: Request): Promise<void> {
  if (!(await runRecordsEnabled(tenantOf(req)))) {
    throw new OpenwopError('not_found', 'Destination sync run history is not enabled for this tenant.', 404, { feature: RUN_RECORDS_TOGGLE });
  }
}

/** ADR 1268 — a paused sync refuses to prepare or advance (409), and stays editable. */
function syncDisabled(syncId: string): OpenwopError {
  return new OpenwopError('sync_disabled', 'This sync is paused. Turn it back on before running it.', 409, { syncId });
}

export function registerDestinationSyncRoutes({ app }: RouteDeps): void {
  const base = '/host/openwop-app/destination-sync/syncs';

  app.get(base, async (req, res, next) => {
    try { await requireRead(req); res.json({ syncs: await listDestinationSyncs(tenantOf(req)) }); } catch (err) { next(err); }
  });

  app.post(base, async (req, res, next) => {
    try {
      await requireWrite(req);
      const b = (req.body ?? {}) as Record<string, unknown>;
      const sync = await createDestinationSync({
        tenantId: tenantOf(req),
        name: requireString(b.name, 'name'),
        destinationKind: typeof b.destinationKind === 'string' ? b.destinationKind : 'webhook',
        sourceObject: typeof b.sourceObject === 'string' ? b.sourceObject : 'contact',
        fieldMap: b.fieldMap ?? [],
        syncMode: b.syncMode,
        ...(typeof b.cursorField === 'string' ? { cursorField: b.cursorField } : {}),
        // ADR 0289 openwop-host + ADR 0292 warehouse coordinates (validated in the service).
        ...(typeof b.connectionId === 'string' ? { connectionId: b.connectionId } : {}),
        ...(typeof b.peerIngestUrl === 'string' ? { peerIngestUrl: b.peerIngestUrl } : {}),
        ...(b.narrowTo !== undefined ? { narrowTo: b.narrowTo } : {}),
        ...(typeof b.project === 'string' ? { project: b.project } : {}),
        ...(typeof b.dataset === 'string' ? { dataset: b.dataset } : {}),
        ...(typeof b.table === 'string' ? { table: b.table } : {}),
        ...(typeof b.warehouseKeyField === 'string' ? { warehouseKeyField: b.warehouseKeyField } : {}),
      });
      res.status(201).json(sync);
    } catch (err) { next(err); }
  });

  app.get(`${base}/:id`, async (req, res, next) => {
    try {
      await requireRead(req);
      const sync = await getDestinationSync(tenantOf(req), req.params.id);
      if (!sync) throw new OpenwopError('not_found', 'Sync not found.', 404, { syncId: req.params.id });
      res.json(sync);
    } catch (err) { next(err); }
  });

  app.patch(`${base}/:id`, async (req, res, next) => {
    try {
      await requireWrite(req);
      const b = (req.body ?? {}) as Record<string, unknown>;
      const patch: { name?: string; fieldMap?: unknown; syncMode?: unknown; cursorField?: string; enabled?: boolean } = {};
      if (typeof b.name === 'string') patch.name = b.name;
      if (b.fieldMap !== undefined) patch.fieldMap = b.fieldMap;
      if (b.syncMode !== undefined) patch.syncMode = b.syncMode;
      if (typeof b.cursorField === 'string') patch.cursorField = b.cursorField;
      // ADR 1268 — the pause switch exists only while the sub-flag is on, so a stored `false`
      // can never be set before the tenant can see it.
      if (b.enabled !== undefined) {
        if (typeof b.enabled !== 'boolean') throw new OpenwopError('validation_error', '`enabled` must be a boolean.', 400, { field: 'enabled' });
        await requireRunRecords(req);
        patch.enabled = b.enabled;
      }
      const updated = await updateDestinationSync(tenantOf(req), req.params.id, patch);
      if (!updated) throw new OpenwopError('not_found', 'Sync not found.', 404, { syncId: req.params.id });
      res.json(updated);
    } catch (err) { next(err); }
  });

  app.delete(`${base}/:id`, async (req, res, next) => {
    try {
      await requireWrite(req);
      if (!(await deleteDestinationSync(tenantOf(req), req.params.id))) {
        throw new OpenwopError('not_found', 'Sync not found.', 404, { syncId: req.params.id });
      }
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // Dry-run: preview the field-mapped payload for a sample record (no send).
  app.post(`${base}/:id/dry-run`, async (req, res, next) => {
    try {
      await requireRead(req);
      const sync = await getDestinationSync(tenantOf(req), req.params.id);
      if (!sync) throw new OpenwopError('not_found', 'Sync not found.', 404, { syncId: req.params.id });
      const sample = ((req.body ?? {}) as { sample?: unknown }).sample;
      if (!sample || typeof sample !== 'object' || Array.isArray(sample)) {
        throw new OpenwopError('validation_error', '`sample` must be an object record.', 400, {});
      }
      res.json({ mapped: applyFieldMap(sample as Record<string, unknown>, sync.fieldMap) });
    } catch (err) { next(err); }
  });

  // Prepare a sync batch from supplied records (CDC-filtered + field-mapped, no send).
  // Does NOT advance the watermark — advancing before egress would DROP records on an
  // egress failure (code-review HIGH). The caller egresses `payloads`, then commits the
  // watermark via POST /advance with the returned `nextCursor` (at-least-once).
  app.post(`${base}/:id/prepare`, async (req, res, next) => {
    try {
      await requireWrite(req);
      const sync = await getDestinationSync(tenantOf(req), req.params.id);
      if (!sync) throw new OpenwopError('not_found', 'Sync not found.', 404, { syncId: req.params.id });
      if (await isSyncDisabled(sync)) throw syncDisabled(sync.syncId);
      const records = ((req.body ?? {}) as { records?: unknown }).records;
      if (!Array.isArray(records)) throw new OpenwopError('validation_error', '`records` must be an array of objects.', 400, {});
      res.json(await prepareSyncBatch(sync, records as Record<string, unknown>[]));
    } catch (err) { next(err); }
  });

  // Commit the CDC watermark AFTER a successful egress (forward-only). Separated from
  // prepare so a failed send never advances past un-delivered records.
  app.post(`${base}/:id/advance`, async (req, res, next) => {
    try {
      await requireWrite(req);
      const cursor = requireString((req.body as { cursor?: unknown })?.cursor, 'cursor');
      const sync = await getDestinationSync(tenantOf(req), req.params.id);
      if (!sync) throw new OpenwopError('not_found', 'Sync not found.', 404, { syncId: req.params.id });
      if (await isSyncDisabled(sync)) throw syncDisabled(sync.syncId);
      const updated = await advanceCursor(tenantOf(req), req.params.id, cursor);
      if (!updated) throw new OpenwopError('not_found', 'Sync not found.', 404, { syncId: req.params.id });
      // ADR 1268 Q6 — an operator's own webhook/CRM/ESP send is recorded here, at advance.
      await recordSyncRun(tenantOf(req), sync.syncId, { source: 'advance', status: 'advanced', finished: true, ...(updated.cursor !== undefined ? { cursor: updated.cursor } : {}) });
      res.json({ cursor: updated.cursor });
    } catch (err) { next(err); }
  });

  // ADR 1268 — a sync's run history, newest first. The same read predicate as every other
  // read here (toggle + ADR 0419 entitlement + workspace:read), then the sub-flag; a sync of
  // another tenant is the same 404 as a missing one.
  app.get(`${base}/:id/runs`, async (req, res, next) => {
    try {
      await requireRead(req);
      await requireRunRecords(req);
      const sync = await getDestinationSync(tenantOf(req), req.params.id);
      if (!sync) throw new OpenwopError('not_found', 'Sync not found.', 404, { syncId: req.params.id });
      const raw = Number((req.query as { limit?: unknown }).limit);
      res.json({ runs: await listSyncRuns(tenantOf(req), sync.syncId, Number.isFinite(raw) ? raw : 20) });
    } catch (err) { next(err); }
  });
}
