/**
 * ADR 1218 D4 — recovery observations: what an OPERATOR reports about this
 * install's backups and restore drills.
 *
 * The app cannot see the database service's backups (ADR 1167 D2). The
 * operator's own scripts can: `scripts/backup-age.sh --report-to` posts the
 * newest backup's time, and `scripts/restore-drill.sh --report-to` posts a
 * drill's verdict. This module validates those reports closed-world, stores
 * the last one of each kind in `__app_meta`, and reads them back for the
 * `backups` check.
 *
 * A report is the operator's STATEMENT, not an observation. The `backups` check
 * built from it reads `info` or `attention`, never `ok` (ADR 1218 D4).
 *
 * Three host-global `__app_meta` keys, no tenant data. An older binary ignores them.
 */
import type { Storage } from '../../storage/storage.js';
import { RECOVERY_TIERS, type RecoveryTier } from '../../host/recoveryTier.js';

/** The packs `scripts/backup-age.sh` knows (ADR 1218 D4's table). */
export const BACKUP_SOURCES = ['compose', 'gcp', 'aws', 'azure', 'fly', 'render'] as const;
export type BackupSource = (typeof BACKUP_SOURCES)[number];

export const RECOVERY_OBSERVATION_BACKUP_KEY = 'recovery_observation_backup';
export const RECOVERY_OBSERVATION_DRILL_KEY = 'recovery_observation_drill';
/** ADR 1242 D7 — the operator's report of receiving both test alerts. */
export const RECOVERY_OBSERVATION_ALERT_TEST_KEY = 'recovery_observation_alert_test';

/** A drill older than this is overdue: a quarter plus ten days of slack (ADR 1218 D4). */
export const DRILL_OVERDUE_DAYS = 100;
/** A reported time this far in the future is refused: a wrong clock, not a backup. */
export const FUTURE_SKEW_MS = 5 * 60 * 1000;

export interface BackupObservation {
  kind: 'backup';
  newestBackupAt: string;
  source: BackupSource;
  /** When the app received the report (server clock). */
  reportedAt: string;
}

export interface DrillObservation {
  kind: 'drill';
  at: string;
  tier: RecoveryTier;
  verdict: 'PASS' | 'FAIL';
  targetsMet: 'all' | 'partial' | null;
  reportedAt: string;
}

/**
 * ADR 1242 D7 — an operator's report that both test alerts arrived. `at` is
 * when `POST …/data-health/test-alert` emitted them; `receivedAt` is when each
 * reached a person. The gaps are the timed drill. A person's statement, never
 * the app's observation, so the `alerting` check built from it is never `ok`.
 */
export interface AlertTestObservation {
  kind: 'alert-test';
  at: string;
  receivedAt: { page: string; ticket: string };
  reportedAt: string;
}

export type RecoveryObservation = BackupObservation | DrillObservation | AlertTestObservation;

export interface RecoveryObservations {
  backup: BackupObservation | null;
  drill: DrillObservation | null;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

const BACKUP_KEYS = ['kind', 'newestBackupAt', 'source'] as const;
const DRILL_KEYS = ['kind', 'at', 'tier', 'verdict', 'targetsMet'] as const;
const ALERT_TEST_KEYS = ['kind', 'at', 'receivedAt'] as const;
const RECEIVED_KEYS = ['page', 'ticket'] as const;
/** A receipt more than this long after emission is refused: it is not the
 *  same test (an hour of platform delay is already far past an alert's use). */
export const ALERT_TEST_MAX_DELAY_MS = 24 * 60 * 60 * 1000;

// ISO-8601 with a date, a time and an explicit zone (Z or ±hh:mm). A bare date,
// or a time with no zone, is refused: its instant depends on the reader.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

function parseInstant(v: unknown, field: string, now: Date): Parsed<string> {
  if (typeof v !== 'string' || !ISO_INSTANT.test(v)) {
    return { ok: false, message: `${field} must be an ISO-8601 time with a zone, e.g. 2026-12-09T04:00:00Z` };
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) return { ok: false, message: `${field} is not a real time` };
  if (t > now.getTime() + FUTURE_SKEW_MS) return { ok: false, message: `${field} is in the future; check the reporting machine's clock` };
  return { ok: true, value: new Date(t).toISOString() };
}

function exactKeys(body: Record<string, unknown>, keys: readonly string[]): boolean {
  const have = Object.keys(body);
  return have.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(body, k));
}

/**
 * Closed-world validation of a report body. Exactly one of the three shapes
 * (ADR 1218 D4, plus ADR 1242 D7's `alert-test`); any extra, missing or
 * mistyped field is refused.
 */
export function parseRecoveryObservation(body: unknown, now: Date): Parsed<RecoveryObservation> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: 'the body must be a JSON object' };
  }
  const b = body as Record<string, unknown>;
  const reportedAt = now.toISOString();
  if (b.kind === 'backup') {
    if (!exactKeys(b, BACKUP_KEYS)) return { ok: false, message: 'a backup report has exactly the fields kind, newestBackupAt and source' };
    const at = parseInstant(b.newestBackupAt, 'newestBackupAt', now);
    if (!at.ok) return at;
    if (typeof b.source !== 'string' || !(BACKUP_SOURCES as readonly string[]).includes(b.source)) {
      return { ok: false, message: `source must be one of: ${BACKUP_SOURCES.join(', ')}` };
    }
    return { ok: true, value: { kind: 'backup', newestBackupAt: at.value, source: b.source as BackupSource, reportedAt } };
  }
  if (b.kind === 'drill') {
    if (!exactKeys(b, DRILL_KEYS)) return { ok: false, message: 'a drill report has exactly the fields kind, at, tier, verdict and targetsMet' };
    const at = parseInstant(b.at, 'at', now);
    if (!at.ok) return at;
    if (typeof b.tier !== 'string' || !(RECOVERY_TIERS as readonly string[]).includes(b.tier)) {
      return { ok: false, message: `tier must be one of: ${RECOVERY_TIERS.join(', ')}` };
    }
    if (b.verdict !== 'PASS' && b.verdict !== 'FAIL') return { ok: false, message: 'verdict must be PASS or FAIL' };
    if (b.targetsMet !== 'all' && b.targetsMet !== 'partial' && b.targetsMet !== null) {
      return { ok: false, message: 'targetsMet must be "all", "partial" or null' };
    }
    return { ok: true, value: { kind: 'drill', at: at.value, tier: b.tier as RecoveryTier, verdict: b.verdict, targetsMet: b.targetsMet, reportedAt } };
  }
  if (b.kind === 'alert-test') {
    if (!exactKeys(b, ALERT_TEST_KEYS)) return { ok: false, message: 'an alert-test report has exactly the fields kind, at and receivedAt' };
    const at = parseInstant(b.at, 'at', now);
    if (!at.ok) return at;
    const r = b.receivedAt;
    if (r === null || typeof r !== 'object' || Array.isArray(r) || !exactKeys(r as Record<string, unknown>, RECEIVED_KEYS)) {
      return { ok: false, message: 'receivedAt has exactly the fields page and ticket' };
    }
    const rr = r as Record<string, unknown>;
    const received: Record<'page' | 'ticket', string> = { page: '', ticket: '' };
    for (const k of RECEIVED_KEYS) {
      const v = parseInstant(rr[k], `receivedAt.${k}`, now);
      if (!v.ok) return v;
      const gap = Date.parse(v.value) - Date.parse(at.value);
      if (gap < 0) return { ok: false, message: `receivedAt.${k} is before at: an alert cannot arrive before it was sent` };
      if (gap > ALERT_TEST_MAX_DELAY_MS) return { ok: false, message: `receivedAt.${k} is more than 24 hours after at; send a new test alert` };
      received[k] = v.value;
    }
    return { ok: true, value: { kind: 'alert-test', at: at.value, receivedAt: received, reportedAt } };
  }
  return { ok: false, message: 'kind must be "backup", "drill" or "alert-test"' };
}

/** The `__app_meta` key each kind is stored under. */
function keyFor(kind: RecoveryObservation['kind']): string {
  if (kind === 'backup') return RECOVERY_OBSERVATION_BACKUP_KEY;
  if (kind === 'drill') return RECOVERY_OBSERVATION_DRILL_KEY;
  return RECOVERY_OBSERVATION_ALERT_TEST_KEY;
}

export async function writeRecoveryObservation(storage: Storage, obs: RecoveryObservation): Promise<void> {
  await storage.setAppMeta(keyFor(obs.kind), JSON.stringify(obs));
}

/** Re-validate a stored value, so a hand-edited or corrupt row reads as absent. */
function revive<T extends RecoveryObservation>(raw: string | null, kind: T['kind']): T | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (v.kind !== kind || typeof v.reportedAt !== 'string' || Number.isNaN(Date.parse(v.reportedAt))) return null;
    const { reportedAt, ...body } = v;
    // Validate against the report time, so a value stored in the past stays valid.
    const parsed = parseRecoveryObservation(body, new Date(reportedAt as string));
    return parsed.ok && parsed.value.kind === kind ? ({ ...parsed.value, reportedAt: new Date(reportedAt as string).toISOString() } as T) : null;
  } catch {
    return null;
  }
}

/** The last report of each kind, or null. A storage that cannot read reports none. */
export async function readRecoveryObservations(storage: Storage): Promise<RecoveryObservations> {
  const [backup, drill] = await Promise.all([
    storage.getAppMeta(RECOVERY_OBSERVATION_BACKUP_KEY).catch(() => null),
    storage.getAppMeta(RECOVERY_OBSERVATION_DRILL_KEY).catch(() => null),
  ]);
  return { backup: revive<BackupObservation>(backup, 'backup'), drill: revive<DrillObservation>(drill, 'drill') };
}

/** ADR 1242 D7 — the last alert-test report, or null. Unreadable reads as none. */
export async function readAlertTestObservation(storage: Storage): Promise<AlertTestObservation | null> {
  const raw = await storage.getAppMeta(RECOVERY_OBSERVATION_ALERT_TEST_KEY).catch(() => null);
  return revive<AlertTestObservation>(raw, 'alert-test');
}
