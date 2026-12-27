/**
 * ADR 1177 — retention by declared class, REPORT ONLY.
 *
 * ADR 1169 lets a collection declare its retention class (`operational`/`event`
 * with days, `scratch` with hours, or `permanent` with a reason). This report
 * counts, for every declared non-permanent collection, the rows last written
 * before the class window — what one sweep by class would delete. It deletes
 * nothing. The retention dry run logs it (`retention_class_dry_run`), so an
 * operator sees the effect before any class sweep is switched on (Data A+ plan
 * RET-4: two weeks report-only first).
 *
 * The age test is the row's `updated_at`: the last write, which for most stores
 * is the last time the row mattered. A store whose rows carry their own expiry
 * (media) is counted the same way here; its own sweep stays in charge.
 *
 * ADR 1221 P2 — beside that age test, each row also carries `expired`: rows whose
 * `expires_at` (written per ADR 1220 D4) is past, counted with the class sweep's
 * own selection (`kvCountExpired`), so a legally held tenant's rows are never
 * counted as deletable. `heldKept` is how many expired rows a hold keeps.
 * While any hold exists, an expired row with no `tenant_id` (a collection with
 * no `tenantOf`) may belong to a held tenant, and D4 has the sweep resolve or
 * keep it. The report does not resolve, so those rows are `unresolved`, never
 * `expired`. The held set is read once; if that read fails, all three are null
 * and `holdsUnreadable` is set, because a count without the holds would
 * overstate what may be deleted. `pastWindow` stays until every class namespace is
 * stamped (ADR 1220 P4), since rows written before the stamp have no expiry.
 */
import type { Storage } from '../storage/storage.js';
import { buildDataCatalog, type RetentionClass } from './dataCatalog.js';
import { listHeldTenantsFrom } from './retentionHold.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface RetentionClassRow {
  namespace: string;
  owner: string;
  retention: Exclude<RetentionClass, { kind: 'permanent' }>;
  cutoffIso: string;
  /** Rows past the window, or null when the backend cannot count by age. */
  pastWindow: number | null;
  total: number | null;
  /** ADR 1221 P2 — rows whose `expires_at` is past and no hold keeps: what the
   *  class sweep would select. Null when the backend has no `kvCountExpired` or
   *  the holds could not be read. */
  expired: number | null;
  /** Expired rows a legal hold keeps. Null in the same cases as `expired`. */
  heldKept: number | null;
  /** While a hold exists: expired rows with no `tenant_id`, which the sweep
   *  must resolve before it may delete them (D4). 0 with no hold. Null in the
   *  same cases as `expired`. */
  unresolved: number | null;
}

export interface RetentionClassReport {
  generatedAt: string;
  declared: number;
  permanent: number;
  rows: RetentionClassRow[];
  /** ADR 1221 D4 — the legal-hold read failed, so no expired count was taken. */
  holdsUnreadable?: true;
}

/** The window a class keeps rows for, in ms. */
export function retentionWindowMs(r: Exclude<RetentionClass, { kind: 'permanent' }>): number {
  return r.kind === 'scratch' ? r.hours * HOUR_MS : r.days * DAY_MS;
}

export async function buildRetentionClassReport(storage: Storage, now: number = Date.now()): Promise<RetentionClassReport> {
  const catalog = buildDataCatalog();
  const rows: RetentionClassRow[] = [];
  let declared = 0;
  let permanent = 0;
  const nowIso = new Date(now).toISOString();
  // ADR 1221 D4 — the held set once per report. A failed read counts nothing as
  // expired rather than counting held rows as deletable.
  let held: string[] | null = null;
  if (storage.kvCountExpired) {
    try { held = [...(await listHeldTenantsFrom(storage))]; } catch { held = null; }
  }
  const holdsUnreadable = storage.kvCountExpired !== undefined && held === null;
  for (const e of catalog.entries) {
    if (!e.declaration) continue;
    declared += 1;
    const r = e.declaration.retention;
    if (r.kind === 'permanent') { permanent += 1; continue; }
    const prefix = `hostext:${e.namespace}:`;
    const cutoffIso = new Date(now - retentionWindowMs(r)).toISOString();
    const pastWindow = storage.kvCountOlderThan ? await storage.kvCountOlderThan(prefix, cutoffIso) : null;
    const total = storage.kvCount ? await storage.kvCount(prefix) : null;
    let expired: number | null = null;
    let heldKept: number | null = null;
    let unresolved: number | null = null;
    if (storage.kvCountExpired && held !== null) {
      const q = { ns: e.namespace, beforeIso: nowIso, excludeTenants: held };
      const selected = await storage.kvCountExpired(q);
      if (held.length === 0) {
        expired = selected; heldKept = 0; unresolved = 0;
      } else {
        unresolved = await storage.kvCountExpired({ ...q, untenanted: 'only' });
        expired = selected - unresolved;
        heldKept = (await storage.kvCountExpired({ ...q, excludeTenants: [] })) - selected;
      }
    }
    rows.push({ namespace: e.namespace, owner: e.declaration.owner, retention: r, cutoffIso, pastWindow, total, expired, heldKept, unresolved });
  }
  const report: RetentionClassReport = { generatedAt: nowIso, declared, permanent, rows };
  if (holdsUnreadable) report.holdsUnreadable = true;
  return report;
}

// ─── ADR 1221 P2b — always on, stored daily ──────────────────────────────────

/** The daily pass's lease: the last UTC day claimed (a CAS'd kv row, as the
 *  ADR 1221 P6 namespace snapshot's). */
export const CLASS_REPORT_DAY_LEASE_KEY = 'retention-class-report:day';
/** The latest report, one row, overwritten each day. Nothing else is kept: a
 *  history would be a growing store, and the counts are reproducible. */
/** ADR 1221 P4 — written once, by the first daily pass. */
export const CLASS_REPORT_FIRST_KEY = 'retention-class-report:first';
export const CLASS_REPORT_LATEST_KEY = 'retention-class-report:latest';

async function claimDay(storage: Storage, day: number): Promise<boolean> {
  const current = await storage.kvGet(CLASS_REPORT_DAY_LEASE_KEY);
  if (current !== null && Number(current) >= day) return false;
  return (await storage.kvCompareAndSwap(CLASS_REPORT_DAY_LEASE_KEY, current, String(day))).swapped;
}

/**
 * ADR 1221 P2b — build the class report once per UTC day, on the instance that
 * wins the day, whatever `OPENWOP_RETENTION_SWEEP_DRY_RUN` says, and store it.
 * It reads and counts; it never deletes. Returns the report it stored, or null
 * when another pass already holds the day.
 */
export async function runRetentionClassReportDailyOnce(storage: Storage, now: number = Date.now()): Promise<RetentionClassReport | null> {
  if (!(await claimDay(storage, Math.floor(now / DAY_MS)))) return null;
  const report = await buildRetentionClassReport(storage, now);
  await storage.kvSet(CLASS_REPORT_LATEST_KEY, JSON.stringify(report));
  // ADR 1221 P4 — the first report's time, kept once: D2's report-history rule reads it.
  if ((await storage.kvGet(CLASS_REPORT_FIRST_KEY)) === null) await storage.kvSet(CLASS_REPORT_FIRST_KEY, report.generatedAt);
  return report;
}

/** The latest stored report, or null before the first daily pass (or when the
 *  stored copy does not parse as one). */
export async function readLatestRetentionClassReport(storage: Storage): Promise<RetentionClassReport | null> {
  const raw = await storage.kvGet(CLASS_REPORT_LATEST_KEY);
  if (raw === null) return null;
  try {
    const r = JSON.parse(raw) as Partial<RetentionClassReport>;
    return typeof r.generatedAt === 'string' && Array.isArray(r.rows) ? r as RetentionClassReport : null;
  } catch {
    return null;
  }
}
