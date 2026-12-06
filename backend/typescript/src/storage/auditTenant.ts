/**
 * ADR 1165 — which tenant an audit row belongs to.
 *
 * An explicit `tenantId` wins. Otherwise the long-standing convention is read:
 * callers stamp `payload.tenantId` (the governance view filtered on exactly that
 * before the column existed). A row with neither is a HOST-LEVEL event and
 * stores NULL — never a guessed tenant, and never a placeholder a real tenant id
 * could collide with.
 */
export function auditTenantOf(input: { tenantId?: string; payload?: unknown }): string | null {
  if (typeof input.tenantId === 'string' && input.tenantId.length > 0) return input.tenantId;
  const p = input.payload;
  if (p !== null && typeof p === 'object' && !Array.isArray(p)) {
    const t = (p as Record<string, unknown>).tenantId;
    if (typeof t === 'string' && t.length > 0) return t;
  }
  return null;
}

/** Tables with a `tenant_id` column that the tenant-wide bulk operations
 *  (teardown, the anon→user fold) must NOT touch. See the Postgres adapter's
 *  note where it is used; both adapters read this one set.
 *   - `audit_log` (ADR 1165): security events persist past deletion by design.
 *   - `host_ext_kv` (ADR 1180 P2): its `tenant_id` is a DESCRIPTIVE stamp. Teardown
 *     purges it through its own lane (`purgeTenantHostExt`, which fires the
 *     per-collection cascades), and the fold rewrites it in its own layer that skips
 *     the access-control scaffolding; a blind column update would re-stamp exactly
 *     the rows that layer leaves alone. Until the column is the source of truth
 *     (ADR 1180 D3), those lanes own it. */
export const TENANT_BULK_EXEMPT_TABLES: ReadonlySet<string> = new Set(['audit_log', 'host_ext_kv']);

/** The run's child tables that carry a denormalised `tenant_id` (ADR 1165),
 *  in the order the `run-children-tenant-column` conversion fills them. */
export const RUN_CHILD_TENANT_TABLES = ['events', 'interrupts', 'invocation_log', 'invocation_claim'] as const;

const RUN_CHILD_TENANT_TABLE_SET: ReadonlySet<string> = new Set(RUN_CHILD_TENANT_TABLES);

/**
 * ADR 1185 ISO-9 — the tables that gained a nullable, DENORMALISED `tenant_id`
 * in Postgres mig 58 / SQLite mig 60, each copied from a parent at write time:
 *  - `chat_messages` from its `chat_sessions` row (session_id);
 *  - `relay_outbound` from its `relay_devices` row (relay_id);
 *  - `effect_escape_ledger` from its `runs` row (run_id);
 *  - `run_budget` from the caller's tenant (the bucket key encodes it).
 * The `parent-tenant-columns` conversion fills rows that predate the column.
 *
 * Like the run's children (STO-1), the column has NO index, so the tenant-wide
 * bulk operations never address these tables BY `tenant_id`: teardown reaches
 * them through their parent key, and the fold re-stamps them from the parent
 * after the parents move (`restampParentTenantTables` in each adapter).
 */
export const PARENT_TENANT_TABLES = ['chat_messages', 'relay_outbound', 'effect_escape_ledger', 'run_budget'] as const;
export type ParentTenantTable = (typeof PARENT_TENANT_TABLES)[number];

const PARENT_TENANT_TABLE_SET: ReadonlySet<string> = new Set(PARENT_TENANT_TABLES);

/** Where each parent-keyed ISO-9 table reads its tenant from: the parent table
 *  and the key the child shares with it (the child's leading index column).
 *  `run_budget` has no parent row (`runBudgetBucketTenant`). */
export const PARENT_TENANT_SOURCE: Readonly<Record<Exclude<ParentTenantTable, 'run_budget'>, { table: string; key: string }>> = {
  chat_messages: { table: 'chat_sessions', key: 'session_id' },
  relay_outbound: { table: 'relay_devices', key: 'relay_id' },
  effect_escape_ledger: { table: 'runs', key: 'run_id' },
};

/**
 * ADR 1165 (grade-code STO-1) — is `table` (a catalog row with a `tenant_id`
 * column) one the tenant-wide bulk operations address BY `tenant_id`?
 *
 * Excluded: the exempt set above, the run's child tables, and the ISO-9
 * {@link PARENT_TENANT_TABLES} (same reasoning, their own parent keys). Their
 * `tenant_id` is a denormalised copy of the run's, with NO index (migration 53
 * skipped it on purpose), so a `WHERE tenant_id = $1` on `events` is a full
 * scan of the largest table inside the teardown / fold transaction. Teardown
 * removes them through the run cascade (run_id-keyed deletes), and the fold
 * re-stamps them by run_id AFTER the runs move (`restampRunChildren` in each
 * adapter), both on the run_id indexes.
 */
export function isTenantBulkTable(table: string): boolean {
  return !TENANT_BULK_EXEMPT_TABLES.has(table) && !RUN_CHILD_TENANT_TABLE_SET.has(table) && !PARENT_TENANT_TABLE_SET.has(table);
}
