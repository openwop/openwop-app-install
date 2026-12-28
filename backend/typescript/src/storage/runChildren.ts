/**
 * ADR 1222 D1 (ENG-4) — the ONE list of a run's children, on both backends.
 *
 * Before this module the eight run-keyed tables were named by hand at three
 * sites per adapter (`deleteRun`, `pruneTerminalRuns`, `deleteAllTenantData`)
 * plus `auditTenant.ts`, and the lists drifted: retention once skipped
 * `invocation_claim`, and tenant teardown skipped `annotations`,
 * `agent_run_activity` and every run-keyed kv row but three. Every site now
 * reads this module.
 *
 * Every table with a `run_id` column is classified here, and a ratchet test
 * (`adr1222-run-children.test.ts`) introspects both migrated schemas and fails
 * on a table that is not:
 *  - `cascade`: the row is part of the run and dies with it, in the same
 *    transaction, at every run-destroying site;
 *  - `soft`: a nullable pointer that outlives the run on purpose (a
 *    notification, a messaging turn, an idempotent HTTP response).
 *
 * Leaf module: storage-only imports, so both adapters and host code can read it.
 */
import { clarificationCheckpointKeyPattern, toolBoundaryKeyPatterns } from './runKvKeys.js';

/** The tables whose rows die with their run, in delete order (children first). */
export const RUN_CHILD_TABLES = [
  'events',
  'interrupts',
  'invocation_log',
  'invocation_claim',
  'effect_escape_ledger',
  // `envelope_correlations` left this list with ADR 1008: nothing had written
  // it since ADR 1007. SQLite mig 62 and Postgres mig 61 dropped it.
  'annotations',
  'agent_run_activity',
  // ADR 1222 correction 2026-12-10 (the open question on `dispatch_outbox`): a
  // `pending` row for a missing run is discharged when the sweeper claims it,
  // but a `dead` row is never claimed, so it outlived its run forever. It is a
  // cascade child. It gets no foreign key here (`RUN_CHILD_FK_TIER`).
  'dispatch_outbox',
] as const;

/** Issue 7539 — child tables counted for a tenant through their parent, the way the
 *  teardown deletes them: `[table, key, parent]`. */
export const TENANT_COUNT_CHILDREN: ReadonlyArray<readonly [table: string, key: string, parent: string]> = [
  ...RUN_CHILD_TABLES.map((t) => [t, 'run_id', 'runs'] as const),
  ['chat_messages', 'session_id', 'chat_sessions'],
  ['webhook_deliveries', 'subscription_id', 'webhooks'],
  ['relay_outbound', 'relay_id', 'relay_devices'],
];

export type RunChildTable = (typeof RUN_CHILD_TABLES)[number];

/** Tables with a `run_id` that deliberately outlives the run (a nullable pointer). */
export const RUN_SOFT_POINTER_TABLES = ['notifications', 'messaging_turns', 'idempotent_response'] as const;

export type RunIdClass = 'cascade' | 'soft';

/** Every `run_id` table in either schema and its class. `runs` itself is the parent. */
export const RUN_ID_TABLE_CLASS: Readonly<Record<string, RunIdClass>> = Object.freeze({
  ...Object.fromEntries(RUN_CHILD_TABLES.map((t) => [t, 'cascade' as const])),
  ...Object.fromEntries(RUN_SOFT_POINTER_TABLES.map((t) => [t, 'soft' as const])),
});

/**
 * ADR 1222 D3 — which Postgres foreign key a cascade table gets.
 *  - `cold`: the five low-write tables, keyed from the release that ships P3.
 *  - `hot`: keyed only once the P4 bench shows the write-path cost is inside
 *    the bound (`OPENWOP_PG_RUN_CHILD_FK=all`).
 *  - `null`: no key. `dispatch_outbox` is written in the run's own insert
 *    transaction and its ordering was not part of the D3 analysis; it stays
 *    covered by this list and the D2 gauge (correction 2026-12-10).
 */
export const RUN_CHILD_FK_TIER: Readonly<Record<RunChildTable, 'cold' | 'hot' | null>> = Object.freeze({
  events: 'hot',
  interrupts: 'cold',
  invocation_log: 'hot',
  invocation_claim: 'hot',
  effect_escape_ledger: 'cold',
  annotations: 'cold',
  agent_run_activity: 'cold',
  dispatch_outbox: null,
});

/** The run's child tables that carry a denormalised `tenant_id` (ADR 1165),
 *  in the order the `run-children-tenant-column` conversion fills them. */
export const RUN_CHILD_TENANT_TABLES = ['events', 'interrupts', 'invocation_log', 'invocation_claim'] as const satisfies readonly RunChildTable[];

/** ADR 1222 D5 (P7c) — the most run ids one orphan-cleanup statement takes. */
export const RUN_CHILD_CLEAN_MAX_IDS = 100;

/** Is `table` one of the cascade children (a trusted constant for SQL text)? */
export function isRunChildTable(table: string): table is RunChildTable {
  return (RUN_CHILD_TABLES as readonly string[]).includes(table);
}

// ── the run-keyed kv children (host_ext_kv: string keys, no foreign key) ─────

/** Exact `host_ext_kv` keys of a run's write-throughs (variable bag, channel
 *  state, agent stamp). Grade-data G3. */
export function runChildKvKeys(runId: string): string[] {
  return [`runvars:${runId}`, `runchans:${runId}`, `runagent:${runId}`];
}

const esc = (s: string): string => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/**
 * LIKE patterns (`\` escape) for a run's kv children that need no tenant: its
 * artifacts (ADR 0287 correction, no tenant index) and its clarification
 * checkpoints (ADR 1001 D3.1).
 */
export function runChildKvPatterns(runId: string): string[] {
  return [`hostext:runartifact:${esc(runId)}:%`, clarificationCheckpointKeyPattern(runId)];
}

/** LIKE patterns for a run's tenant-keyed kv children: the tool-boundary
 *  capture (ADR 0889 EVD-2). Empty when the run's tenant is unknown. */
export function runChildTenantKvPatterns(tenantId: string | null | undefined, runId: string): string[] {
  return tenantId ? toolBoundaryKeyPatterns(tenantId, runId) : [];
}

/**
 * Tenant teardown only: the tool-boundary capture of EVERY run of `tenantId`,
 * as two prefix patterns instead of four per run. Every row under them belongs
 * to that tenant, which is being erased whole.
 */
export function tenantRunKvPatterns(tenantId: string): string[] {
  const t = esc(tenantId);
  return [`hostext:agent:tool-boundary:${t}:%`, `hostext:agent:tool-boundary-run:${t}:%`];
}

// ── ADR 1222 D3/D4 — a child write for a run that does not exist ─────────────

/**
 * A child row was written for a run that does not exist (deleted, pruned, or
 * never created). Postgres raises it from SQLSTATE 23503 on a run-child foreign
 * key; SQLite from the same-transaction run check (D4). Before ADR 1222 the
 * write silently created an orphan.
 */
export class RunChildRunMissingError extends Error {
  readonly code = 'run_not_found' as const;
  constructor(public readonly table: RunChildTable, public readonly runId: string) {
    super(`run ${runId} not found: refused a ${table} row for it`);
    this.name = 'RunChildRunMissingError';
  }
}

/** The constraint name the Postgres reconciler gives each table's key. */
export function runChildFkName(table: RunChildTable): string {
  return `openwop_run_child_fk_${table}`;
}

/** The table a run-child constraint name belongs to, or null. */
export function runChildTableOfFk(constraint: unknown): RunChildTable | null {
  if (typeof constraint !== 'string' || !constraint.startsWith('openwop_run_child_fk_')) return null;
  const t = constraint.slice('openwop_run_child_fk_'.length);
  return isRunChildTable(t) ? t : null;
}

/**
 * `OPENWOP_PG_RUN_CHILD_FK` (ADR 1222 D3): `off` | `cold` | `all`, default
 * `cold`. SQLite's D4 append check follows the same value, so one switch turns
 * the refusal off on both backends.
 */
export type RunChildFkMode = 'off' | 'cold' | 'all';

export class RunChildFkModeRefusedError extends Error {
  readonly code = 'run_child_fk_mode_refused' as const;
  constructor(readonly value: string) {
    super(`OPENWOP_PG_RUN_CHILD_FK=${JSON.stringify(value.slice(0, 40))} is not a known value. Use off, cold or all.`);
    this.name = 'RunChildFkModeRefusedError';
  }
}

export function readRunChildFkMode(env: NodeJS.ProcessEnv = process.env): RunChildFkMode {
  const v = (env.OPENWOP_PG_RUN_CHILD_FK ?? '').trim().toLowerCase();
  if (v === '' || v === 'cold') return 'cold';
  if (v === 'off' || v === 'all') return v;
  throw new RunChildFkModeRefusedError(v);
}

/** The cascade tables that carry a key (Postgres) or an append check (SQLite) under `mode`. */
export function runChildKeyedTables(mode: RunChildFkMode): RunChildTable[] {
  if (mode === 'off') return [];
  return RUN_CHILD_TABLES.filter((t) => {
    const tier = RUN_CHILD_FK_TIER[t];
    return tier === 'cold' || (mode === 'all' && tier === 'hot');
  });
}
