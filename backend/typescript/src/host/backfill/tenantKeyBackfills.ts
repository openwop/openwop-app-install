/**
 * ADR 1165 — the two conversions that fill the tenant keys added by Postgres
 * mig 53 / SQLite mig 55 on rows that existed before the upgrade, and the ADR
 * 1185 ISO-9 conversion for the keys added by Postgres mig 58 / SQLite mig 60.
 *
 * New rows are filled at write time by the adapters. These jobs reach the rest,
 * on every install, in the background (ADR 1164): batched, resumable, leased to
 * one instance. Both are idempotent — each `UPDATE` only touches rows whose
 * `tenant_id` is still NULL — so a duplicated batch is a no-op.
 *
 * Nothing READS these columns yet except the audit filter, which COALESCEs to
 * the payload stamp until the conversion is done. So an unfinished conversion
 * changes no behaviour; it is a precondition for database-enforced isolation
 * (Data A+ plan, Wave 3), which will gate on these ids via `assertBackfillsDone`.
 */
import { registerBackfill, type BackfillJob } from './backfillRunner.js';
import { PARENT_TENANT_TABLES, type ParentTenantTable } from '../../storage/auditTenant.js';

export const AUDIT_TENANT_BACKFILL_ID = 'audit-tenant-column';
export const RUN_CHILDREN_TENANT_BACKFILL_ID = 'run-children-tenant-column';
export const PARENT_TENANT_BACKFILL_ID = 'parent-tenant-columns';

export const auditTenantBackfill: BackfillJob = {
  id: AUDIT_TENANT_BACKFILL_ID,
  description: 'Fill the audit log tenant column from each row\'s recorded tenant',
  async runBatch(storage, cursor, { batchSize }) {
    const out = await storage.backfillAuditTenant(cursor, batchSize);
    return { cursor: out.cursor, processed: out.updated };
  },
  async remaining(storage) {
    return (await storage.countRowsMissingTenant()).audit_log ?? null;
  },
};

export const runChildrenTenantBackfill: BackfillJob = {
  id: RUN_CHILDREN_TENANT_BACKFILL_ID,
  description: 'Fill the tenant column on run events, interrupts and invocation records',
  async runBatch(storage, cursor, { batchSize }) {
    // The window is RUNS, and one run can own thousands of events, so a window
    // is a twentieth of the row batch size (at least one run).
    const out = await storage.backfillRunChildrenTenant(cursor, Math.max(1, Math.floor(batchSize / 20)));
    return { cursor: out.cursor, processed: out.updated };
  },
  async remaining(storage) {
    const counts = await storage.countRowsMissingTenant();
    return (counts.events ?? 0) + (counts.interrupts ?? 0) + (counts.invocation_log ?? 0) + (counts.invocation_claim ?? 0);
  },
};

/**
 * ADR 1185 ISO-9 — the cursor of the `parent-tenant-columns` conversion: which
 * table it is on, and the last parent key done in it. Encoded as
 * `<table>|<key>`; the table name has no '|', so the FIRST '|' splits it (a key
 * may contain '|'). `<table>|` with an empty key means "this table, from the
 * start". An unreadable cursor restarts from the first table, which is safe:
 * every batch is idempotent.
 */
export function parseParentTenantCursor(cursor: string | null): { table: ParentTenantTable; after: string | null } {
  const first = PARENT_TENANT_TABLES[0];
  if (cursor === null) return { table: first, after: null };
  const cut = cursor.indexOf('|');
  const name = cut < 0 ? '' : cursor.slice(0, cut);
  const table = PARENT_TENANT_TABLES.find((t) => t === name);
  if (table === undefined) return { table: first, after: null };
  const key = cursor.slice(cut + 1);
  return { table, after: key === '' ? null : key };
}

export const parentTenantBackfill: BackfillJob = {
  id: PARENT_TENANT_BACKFILL_ID,
  description: 'Fill the tenant column on chat messages, relay egress, effect escapes and run budgets',
  async runBatch(storage, cursor, { batchSize }) {
    const { table, after } = parseParentTenantCursor(cursor);
    // The window is PARENT rows (sessions, relay devices, runs), and one parent
    // can own many children, so a window is a twentieth of the row batch size,
    // as the run-children conversion does. `run_budget` has no parent: its
    // window is its own rows.
    const limit = table === 'run_budget' ? batchSize : Math.max(1, Math.floor(batchSize / 20));
    const out = await storage.backfillParentTenant(table, after, limit);
    if (out.cursor !== null) return { cursor: `${table}|${out.cursor}`, processed: out.updated };
    const next = PARENT_TENANT_TABLES[PARENT_TENANT_TABLES.indexOf(table) + 1];
    return { cursor: next === undefined ? null : `${next}|`, processed: out.updated };
  },
  async remaining(storage) {
    const counts = await storage.countRowsMissingTenant();
    return PARENT_TENANT_TABLES.reduce((n, t) => n + (counts[t] ?? 0), 0);
  },
};

/** Register all three. Idempotent: registering the same job object twice is allowed. */
export function registerTenantKeyBackfills(): void {
  registerBackfill(auditTenantBackfill);
  registerBackfill(runChildrenTenantBackfill);
  registerBackfill(parentTenantBackfill);
}
