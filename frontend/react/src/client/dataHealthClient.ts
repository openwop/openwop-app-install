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
  params?: Record<string, string | number | boolean>;
  /** `delete-engine` only (ADR 1188 P2 / REF-2b): every delete path and where
   *  it stands. Absent from a backend older than the evidence bar's review. */
  seams?: DataHealthSeam[];
  /** `storage-growth` only (ADR 1221 D8): up to five namespaces over their
   *  class budget, most bytes first. Namespace names, never tenant ids. */
  overBudget?: Array<{ namespace: string; class: string; rows: number; bytes: number; rule: string }>;
  /** The backend's English rendering (what `scripts/doctor.mjs` prints). */
  detail: string;
  action?: string;
}

/** One delete path against the REF-2b evidence bar. Names and codes come from
 *  the code and are never translated; the page localizes each code. */
export interface DataHealthSeam {
  collection: string;
  /** A state this page predates is shown as waiting. */
  state: 'ready' | 'ready-vacuous' | 'blocked' | 'needs-action' | 'waiting' | (string & {});
  reasons: Array<{ code: string; kind: string; references: string[] }>;
  /** ADR 1235 A3 — a path already moved to the engine that no longer meets the bar. */
  regressed?: true;
}

export interface DataConversion {
  id: string;
  description: string;
  /** ADR 1235 E1 — `not-applicable`: the conversion does not apply to this
   *  install (re-checked every pass); neither open nor done. */
  status: 'pending' | 'running' | 'done' | 'not-applicable';
  /** ADR 1235 E1 — started under an earlier setup, does not apply now; blocks the next required stop. */
  stalledHere?: { reason: string | null };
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
  /** ADR 1242 D2 — the last install alert pass, read from its stored state.
   *  Absent from a backend older than ADR 1242 P1b. */
  alerts?: AlertsReport;
  /** ADR 1217 D6 — false when the operator set OPENWOP_DATA_HEALTH_BANNER=off.
   *  Absent from an older backend, which reads as allowed. */
  banner?: boolean;
}

export interface AlertsReport {
  lastPassAt: string | null;
  intervalMinutes: number;
  firing: AlertFiring[];
  /** ADR 1242 P1c — the serving instance's own instance-scoped alerts. Absent from older backends. */
  instance?: { evaluatedAt: string | null; firing: AlertFiring[] };
}

export interface AlertFiring { signal: string; alertSeverity: 'ticket' | 'page'; checkId: string; code: string; since: string | null }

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

/* ── ADR 1221 D6 / P5 — the Data retention page ─────────────────────────────── */

export type RetentionClassKind = 'operational' | 'event' | 'scratch';

export interface RetentionNamespaceRow {
  namespace: string;
  class: RetentionClassKind;
  windowMs: number;
  /** Null when the report could not count this store's expired rows. */
  expired: number | null;
  heldKept: number;
  total: number;
  confirmed: boolean;
  newSinceConfirmed: boolean;
  /** A system cover's reason (first seen empty, …), or null. */
  auto: string | null;
  keep: boolean;
}

export interface RetentionClassConfirmation {
  class: RetentionClassKind;
  covered: Array<{ ns: string; windowMs: number }>;
  confirmedBy: string;
  confirmedAt: string;
  reportAt: string;
  wouldDelete: number;
}

export interface RetentionView {
  paused: boolean;
  report: { generatedAt: string; holdsUnreadable: boolean } | null;
  firstReportAt: string | null;
  minReportDays: number;
  wouldDelete: Partial<Record<RetentionClassKind, number>>;
  confirmations: Partial<Record<RetentionClassKind, RetentionClassConfirmation | null>>;
  namespaces: RetentionNamespaceRow[];
}

const postJson = async <T>(path: string, body: unknown): Promise<T> => readOrThrow<T>(
  await fetch(`${base}${path}`, fetchOpts({
    method: 'POST',
    headers: authedHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  })),
);

export async function getRetention(): Promise<RetentionView> {
  return readOrThrow<RetentionView>(await fetch(`${base}/retention`, fetchOpts({ headers: authedHeaders() })));
}

/** D2 — confirm a class: the body names the count the operator read, and a changed report is a 409. */
export async function confirmRetentionClass(kind: RetentionClassKind, wouldDelete: number): Promise<RetentionClassConfirmation> {
  return postJson(`/retention/classes/${encodeURIComponent(kind)}/confirm`, { wouldDelete });
}

export async function revokeRetentionClass(kind: RetentionClassKind): Promise<{ class: RetentionClassKind; revoked: boolean }> {
  return postJson(`/retention/classes/${encodeURIComponent(kind)}/revoke`, {});
}

export async function setRetentionKeep(namespace: string, keep: boolean): Promise<{ namespace: string; keep: boolean }> {
  return postJson(`/retention/namespaces/${encodeURIComponent(namespace)}/keep`, { keep });
}

export async function setRetentionPaused(paused: boolean): Promise<{ paused: boolean }> {
  return postJson('/retention/pause', { paused });
}
