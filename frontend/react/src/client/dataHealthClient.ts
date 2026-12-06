/**
 * Data Health client (ADR 1167, host-extension, superadmin only).
 *
 * GET  /host/openwop-app/data-health[?deep=true] → the report
 * POST /host/openwop-app/data-health/conversions → { paused } ONLY → audited
 *
 * The backend is the authority: it builds the one report that both this page
 * and `scripts/doctor.mjs` render.
 *
 * @see ../../../backend/typescript/src/features/data-health/service.ts
 */
import { authedHeaders, config, fetchOpts } from './config.js';
import { readErrorMessage } from './errorEnvelope.js';

export type DataHealthStatus = 'ok' | 'attention' | 'unknown' | 'info';

export interface DataHealthCheck {
  id: string;
  label: string;
  status: DataHealthStatus;
  /** Which outcome this is, per check id; the page localizes from id + code. */
  code: string;
  params?: Record<string, string | number>;
  /** The backend's English rendering (what `scripts/doctor.mjs` prints). */
  detail: string;
  action?: string;
}

export interface DataConversion {
  id: string;
  description: string;
  status: 'pending' | 'running' | 'done';
  processed: number;
  remaining: number | null;
  lastError: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  /** DH3-3 — a job's own counts for Data Health (ADR 1190's
   *  `legacySecrets` / `quarantined` / `duplicateCopies`). OPTIONAL: the backend
   *  report does not carry them yet on this branch (`BackfillReport` has no
   *  `details`; ADR 1190's runner `details()` hook lands with #6419), so the page
   *  renders them only when present. */
  details?: Record<string, number>;
}

/** One key-prefix group of the feature store (ADR 1180 P1). A prefix is a
 *  namespace name, never an id or a tenant. */
export interface StoreShapeGroup {
  keyPrefix: string;
  /** `registered`: a collection this process declares. `unregistered`: a
   *  `hostext:` namespace nothing declares. `other`: outside `hostext:`. */
  kind: 'registered' | 'unregistered' | 'other';
  rows: number;
  /** Sum of the UTF-8 byte length of the values. */
  bytes: number;
  /** The largest single value, in bytes. */
  maxBytes: number;
  /** The oldest write in the group (ISO), when the backend records one. */
  oldestUpdatedAt: string | null;
}

/** The feature store's shape, measured on the deep pass only. */
export type StoreShapeReport =
  | {
      status: 'measured';
      /** On-disk size incl. indexes (Postgres only; `null` elsewhere). */
      tableBytes: number | null;
      totalRows: number;
      totalBytes: number;
      groupCount: number;
      registeredCollections: number;
      /** The largest groups by value bytes, most first (at most 25). */
      top: StoreShapeGroup[];
    }
  | { status: 'unsupported' }
  | { status: 'failed'; message: string };

export interface DataHealthReport {
  generatedAt: string;
  appVersion: string;
  install: { stamp: string | null; predatesStamp: boolean; version: string | null };
  profile: 'production' | 'evaluation';
  conversions: { paused: boolean; jobs: DataConversion[] };
  checks: DataHealthCheck[];
  summary: Record<DataHealthStatus, number>;
  /** Present only when the report was read with `deep`. */
  storeShape?: StoreShapeReport;
  /** ADR 1201 — the declared recovery tier, what the app could observe, and the
   *  tier's targets. Absent from a backend older than ADR 1201. */
  recovery?: RecoveryReport;
}

export type RecoveryTier = 'evaluation' | 'small-team' | 'production';

export interface RecoveryTargets {
  rpoSeconds: number;
  rtoMinutes: number;
  /** Null today in every tier: ADR 1201 D2 states "minutes" and invents no
   *  figure. Whether there is a standby is `ha` (grade fix RT-4). */
  failoverMinutes: number | null;
  drillRestoreBudgetMinutes: number;
  newestBackupMaxAgeHours: number;
  backupRetentionDays: number;
  pitrLogRetentionDays: number | null;
  ha: boolean;
  pitr: boolean;
  deletionProtection: boolean;
}

export interface RecoveryReport {
  tier: RecoveryTier;
  /** False when the operator did not set OPENWOP_RECOVERY_TIER (the default applies). */
  declared: boolean;
  pitr: boolean;
  pitrDeclared: boolean;
  /** Null for the evaluation tier, which promises nothing. */
  targets: RecoveryTargets | null;
  observed: { database: 'postgres' | 'sqlite'; profile: 'production' | 'evaluation' };
  /** Stable codes for the tier's stated limits. */
  limits: string[];
}

/** Carries the HTTP status, so the page can tell "not signed in yet" or "not a
 *  superadmin" (401/403) from a failed read. Same shape as the runtime-posture
 *  client, for the same reason. */
export class DataHealthRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'DataHealthRequestError';
  }
}

const base = `${config.baseUrl}/host/openwop-app/data-health`;

async function readOrThrow<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => ({}));
    throw new DataHealthRequestError(readErrorMessage(body) ?? `Request failed (${res.status})`, res.status);
  }
  return (await res.json()) as T;
}

export async function getDataHealth(deep: boolean): Promise<DataHealthReport> {
  return readOrThrow<DataHealthReport>(await fetch(`${base}${deep ? '?deep=true' : ''}`, fetchOpts({ headers: authedHeaders() })));
}

export async function setConversionsPaused(paused: boolean): Promise<{ paused: boolean }> {
  return readOrThrow<{ paused: boolean }>(
    await fetch(`${base}/conversions`, fetchOpts({
      method: 'POST',
      headers: authedHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ paused }),
    })),
  );
}
