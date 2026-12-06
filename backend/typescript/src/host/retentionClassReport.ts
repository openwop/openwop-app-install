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
 */
import type { Storage } from '../storage/storage.js';
import { buildDataCatalog, type RetentionClass } from './dataCatalog.js';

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
}

export interface RetentionClassReport {
  generatedAt: string;
  declared: number;
  permanent: number;
  rows: RetentionClassRow[];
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
  for (const e of catalog.entries) {
    if (!e.declaration) continue;
    declared += 1;
    const r = e.declaration.retention;
    if (r.kind === 'permanent') { permanent += 1; continue; }
    const prefix = `hostext:${e.namespace}:`;
    const cutoffIso = new Date(now - retentionWindowMs(r)).toISOString();
    const pastWindow = storage.kvCountOlderThan ? await storage.kvCountOlderThan(prefix, cutoffIso) : null;
    const total = storage.kvCount ? await storage.kvCount(prefix) : null;
    rows.push({ namespace: e.namespace, owner: e.declaration.owner, retention: r, cutoffIso, pastWindow, total });
  }
  return { generatedAt: new Date(now).toISOString(), declared, permanent, rows };
}
