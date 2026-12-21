/**
 * Destination-sync client (ADR 0266 / CDP-D) — the admin surface's reads and the
 * config writes the backend routes already offer, under
 * `/host/openwop-app/destination-sync/syncs` (`backend/.../destination-sync/routes.ts`).
 *
 * The server is the authority: every call is gated there on the `destination-sync`
 * toggle plus the ADR 0419 entitlement, reads on `workspace:read`, and every change on
 * `workspace:write` (ADR 1024 D1). The page only hides controls a caller cannot use.
 *
 * Deliberately NOT here: `prepare` and `advance` (the egress plumbing a workflow calls;
 * an admin page that advanced a watermark by hand could skip undelivered records).
 *
 * ADR 1268 (2026-12-20): run history (`GET …/syncs/:id/runs`) and the per-sync pause
 * (`PATCH … { enabled }`) exist behind the `destination-sync.run-records` sub-toggle. With
 * it off the route is 404 and the PATCH refuses `enabled`, so the page reads the sub-toggle
 * before offering either.
 */
import { requestJson } from '../../client/requestJson.js';

export type SyncMode = 'batch' | 'event' | 'cdc';
export const SYNC_MODES: readonly SyncMode[] = ['batch', 'event', 'cdc'];

export interface FieldMapping { from: string; to: string }

/** The wire shape of `GET …/syncs` rows (`DestinationSync` in the service). */
export interface DestinationSync {
  syncId: string;
  name: string;
  /** A free string on the server; see `destinationKinds.ts` for the fixed list the UI names. */
  destinationKind: string;
  sourceObject: string;
  fieldMap: FieldMapping[];
  syncMode: SyncMode;
  cursorField: string;
  /** The CDC high-watermark. Absent until the first successful run advances it. */
  cursor?: string;
  connectionId?: string;
  peerIngestUrl?: string;
  narrowTo?: string[];
  project?: string;
  dataset?: string;
  table?: string;
  warehouseKeyField?: string;
  /** ADR 1268 — `false` = paused. Absent = running. Honoured only while the sub-toggle is on. */
  enabled?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** ADR 1268 — the sub-toggle that turns on run history and the pause switch. */
export const RUN_RECORDS_TOGGLE = 'destination-sync.run-records';

export type SyncRunSource = 'chat' | 'warehouse-load' | 'onward-workflow' | 'advance';

/** The wire shape of one `GET …/syncs/:id/runs` row (`SyncRunRecord` in the service):
 *  counts, status and codes only — never a record body. */
export interface SyncRun {
  runRecordId: string;
  syncId: string;
  source: SyncRunSource;
  /** A closed set on the server; an unknown value still displays, raw. */
  status: string;
  startedAt: string;
  finishedAt?: string;
  counts?: { prepared?: number; loaded?: number; failed?: number };
  workflowRunId?: string;
  approvalId?: string;
  cursor?: string;
  errorCode?: string;
}

/** Exactly the fields `PATCH …/syncs/:id` accepts. */
export interface DestinationSyncPatch {
  name?: string;
  fieldMap?: FieldMapping[];
  syncMode?: SyncMode;
  cursorField?: string;
  /** ADR 1268 — only while the run-records sub-toggle is on (the route refuses it otherwise). */
  enabled?: boolean;
}

const BASE = '/host/openwop-app/destination-sync/syncs';
const one = (syncId: string): string => `${BASE}/${encodeURIComponent(syncId)}`;

export async function listDestinationSyncs(): Promise<DestinationSync[]> {
  const body = await requestJson<{ syncs?: DestinationSync[] }>(BASE);
  return Array.isArray(body?.syncs) ? body.syncs : [];
}

export async function updateDestinationSync(syncId: string, patch: DestinationSyncPatch): Promise<DestinationSync> {
  return requestJson<DestinationSync>(one(syncId), { method: 'PATCH', json: patch });
}

export async function deleteDestinationSync(syncId: string): Promise<void> {
  await requestJson<unknown>(one(syncId), { method: 'DELETE' });
}

/** Preview the field-mapped payload for one sample record. Sends nothing anywhere. */
export async function dryRunDestinationSync(syncId: string, sample: Record<string, unknown>): Promise<Record<string, unknown>> {
  const body = await requestJson<{ mapped?: Record<string, unknown> }>(`${one(syncId)}/dry-run`, { method: 'POST', json: { sample } });
  return body?.mapped ?? {};
}

/** ADR 1268 — a sync's recorded runs, newest first (at most 100). */
export async function listSyncRuns(syncId: string, limit = 20): Promise<SyncRun[]> {
  const body = await requestJson<{ runs?: SyncRun[] }>(`${one(syncId)}/runs?limit=${limit}`);
  return Array.isArray(body?.runs) ? body.runs : [];
}
