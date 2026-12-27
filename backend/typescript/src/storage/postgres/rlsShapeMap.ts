/**
 * ADR 1185 (ISO-6, D3) — the table→shape map: for every table either schema
 * creates, which row-level-security shape it gets, which column a policy would
 * read, and in which rollout group it is shadowed.
 *
 * READ-ONLY TODAY. Nothing here issues DDL or changes a query. The map is the
 * census ADR 1185 D3 asked for (its own table lists were "a first reading"), and
 * the single place the later ISO-6b reconciler, the ISO-6a row shadow and the
 * ISO-9 tenant-column work key off. `test/adr1185-rls-shape-map.test.ts` fails
 * when either schema gains a table this map does not name, or when a table's
 * tenant column disagrees with what the migrations actually create, so a new
 * table cannot ship without a policy decision.
 *
 * Shapes (ADR 1185 D3 and its corrections):
 *  - `tenant-private` — a tenant session sees only its own rows; NULL-tenant
 *    rows are host scope only.
 *  - `tenant-or-shared-read` — tenant rows, plus NULL-tenant rows readable by
 *    every tenant for a per-namespace allowlist. Only `host_ext_kv`.
 *  - `host-only` — no tenant policy; host scope only.
 *  - `retired` — no writer outside the adapter; never gets a policy, dropped in
 *    a later contract step.
 *
 * Groups (ADR 1185 D5 correction, rollout order of the database shadow):
 *  - 1: `tenant_id NOT NULL` and written inside an ADR 1189 tenant-stamped
 *    transaction, so the shadow has a signal from day one.
 *  - 2: the ADR 1165 child tables and webhooks/audit; shadowed once the
 *    conversions read zero NULLs on the install.
 *  - 3: the remaining tenant-keyed tables; each once its port is behind the
 *    scoped executor (ISO-5c). The four ISO-9 tables (`chat_messages`,
 *    `relay_outbound`, `effect_escape_ledger`, `run_budget`) joined this group
 *    with Postgres mig 58 / SQLite mig 60: a nullable, parent-derived
 *    `tenant_id`, stamped at write, older rows filled by the
 *    `parent-tenant-columns` conversion. Each also waits for that conversion to
 *    read zero (`assertBackfillsDone`).
 *  - 4: `host_ext_kv`, after ADR 1180 P8 (`WHERE ns =`, a leakproof predicate).
 *  - `never`: no shadow policy, with the reason on the entry.
 *
 * (ADR 1185 ISO-9 correction, Data A+ Wave 3 P6: there was a fifth group,
 * `iso-9`, for the tables with no tenant column at all. It emptied when those
 * tables got their column, and was removed so a new table cannot be parked in
 * it. A table with no tenant column is now `never`, with a reason.)
 */

export type RlsShape = 'tenant-private' | 'tenant-or-shared-read' | 'host-only' | 'retired';
export type RlsGroup = 1 | 2 | 3 | 4 | 'never';
/** The tenant column as the migrations create it: `not-null`, `nullable`, or `none`. */
export type RlsTenantKey = 'not-null' | 'nullable' | 'none';
export type RlsBackend = 'postgres' | 'sqlite';

export interface RlsTableEntry {
  shape: RlsShape;
  /** On Postgres (or on SQLite, for a SQLite-only table). */
  tenantKey: RlsTenantKey;
  /** Where SQLite's column differs from Postgres's. Absent means the same. */
  sqliteTenantKey?: RlsTenantKey;
  group: RlsGroup;
  /** Which schemas create the table. */
  backends: readonly RlsBackend[];
  /** One line: why this shape and group. */
  reason: string;
}

const BOTH: readonly RlsBackend[] = ['postgres', 'sqlite'];

export const RLS_SHAPE_MAP: Readonly<Record<string, RlsTableEntry>> = Object.freeze({
  // ── group 1 ──
  runs: { shape: 'tenant-private', tenantKey: 'not-null', group: 1, backends: BOTH, reason: 'Run records; insertRun is an ADR 1189 tenant-stamped transaction.' },
  dispatch_outbox: { shape: 'tenant-private', tenantKey: 'not-null', group: 1, backends: BOTH, reason: 'Written with the run in insertRun; drained in host scope.' },
  idempotent_response: { shape: 'tenant-private', tenantKey: 'not-null', group: 1, backends: BOTH, reason: 'The HTTP idempotency ledger (ADR 0549), keyed by tenant; written in insertRun.' },
  workspace_files: { shape: 'tenant-private', tenantKey: 'not-null', group: 1, backends: BOTH, reason: 'Workspace files; putWorkspaceFile is a tenant-stamped transaction.' },
  chat_sessions: { shape: 'tenant-private', tenantKey: 'not-null', group: 1, backends: BOTH, reason: 'Chat sessions; appendChatMessage is a tenant-stamped transaction.' },

  // ── group 2 ──
  events: { shape: 'tenant-private', tenantKey: 'nullable', group: 2, backends: BOTH, reason: 'Run child (ADR 1165); NULL until the conversion fills it.' },
  interrupts: { shape: 'tenant-private', tenantKey: 'nullable', group: 2, backends: BOTH, reason: 'Run child (ADR 1165); NULL until the conversion fills it.' },
  invocation_log: { shape: 'tenant-private', tenantKey: 'nullable', group: 2, backends: BOTH, reason: 'Run child (ADR 1165); NULL until the conversion fills it.' },
  invocation_claim: { shape: 'tenant-private', tenantKey: 'nullable', group: 2, backends: BOTH, reason: 'Run child (ADR 1165); NULL until the conversion fills it.' },
  webhooks: { shape: 'tenant-private', tenantKey: 'nullable', group: 2, backends: BOTH, reason: 'Webhook registrations; pre-RFC rows were backfilled to the default tenant.' },
  webhook_deliveries: { shape: 'tenant-private', tenantKey: 'nullable', group: 2, backends: BOTH, reason: 'Delivery rows carry the owning tenant (ADR 0752 P2).' },
  audit_log: { shape: 'tenant-private', tenantKey: 'nullable', group: 2, backends: BOTH, reason: 'NULL tenant means a host-level audit row, by design (ADR 1165).' },

  // ── group 3 ──
  notifications: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Per-tenant inbox.' },
  user_agents: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Per-tenant agents (composite key, ADR 0379).' },
  annotations: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'RFC 0056 run annotations.' },
  agent_run_activity: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Per-tenant roster activity.' },
  analytics_event_outbox: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Analytics outbox (ADR 1192); drained in host scope.' },
  workflows: {
    shape: 'tenant-private', tenantKey: 'not-null', sqliteTenantKey: 'nullable', group: 3, backends: BOTH,
    reason: 'Tenant-owned workflow definitions. SQLite drift: its v1 table has a nullable tenant_id and a workflow_id-only key (Postgres: NOT NULL, (tenant_id, workflow_id)).',
  },
  managed_provider_usage: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Per-tenant metering.' },
  media_provider_usage: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Per-tenant metering.' },
  byok_chat_usage: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Per-tenant metering.' },
  push_subscriptions: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Per-tenant browser push endpoints.' },
  relay_devices: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Per-tenant relay devices; the token lookup is a request-time host read (ADR 1185 D2a).' },
  messaging_connectors: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Messaging, per tenant.' },
  messaging_sessions: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Messaging, per tenant.' },
  messaging_policies: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Messaging, per tenant.' },
  messaging_routing_rules: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Messaging, per tenant.' },
  messaging_identities: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Messaging, per tenant.' },
  messaging_delivery_log: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Messaging, per tenant.' },
  messaging_turns: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Messaging, per tenant.' },
  messaging_pairings: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Messaging, per tenant.' },
  messaging_allowlist: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Messaging, per tenant.' },
  media_bytes: { shape: 'tenant-private', tenantKey: 'not-null', group: 3, backends: BOTH, reason: 'Media bytes for installs with no object store (ADR 1219 D3); every read and write names the tenant.' },

  // ── group 4 ──
  host_ext_kv: { shape: 'tenant-or-shared-read', tenantKey: 'nullable', group: 4, backends: BOTH, reason: 'The feature store; shared-read per named namespace only; waits for ADR 1180 P8 (list by ns =, leakproof).' },

  // ISO-9 (PG mig 58 / SQLite mig 60): a nullable tenant_id copied from the parent at write.
  run_budget: { shape: 'tenant-private', tenantKey: 'nullable', group: 3, backends: BOTH, reason: 'Per-tenant run budget buckets (ISO-9); stamped from the caller\'s tenant; a pre-column deep bucket stays NULL and ages out with its window.' },
  chat_messages: { shape: 'tenant-private', tenantKey: 'nullable', group: 3, backends: BOTH, reason: 'Chat content (ISO-9); tenant copied from its chat_sessions row at write.' },
  relay_outbound: { shape: 'tenant-private', tenantKey: 'nullable', group: 3, backends: BOTH, reason: 'Relay egress (ISO-9); tenant copied from its relay_devices row at write.' },
  effect_escape_ledger: { shape: 'tenant-private', tenantKey: 'nullable', group: 3, backends: BOTH, reason: 'A run child (ISO-9); tenant copied from its run at write.' },

  // ── never ──
  byok_secrets: {
    shape: 'tenant-private', tenantKey: 'not-null', sqliteTenantKey: 'none', group: 'never', backends: BOTH,
    reason: "Secrets: read only through the BYOK resolver, '__global__' rows only in the byok-global-resolve host scope (ADR 1185 D3 correction). SQLite's is the flat legacy table.",
  },
  byok_tenant_secrets: { shape: 'tenant-private', tenantKey: 'not-null', group: 'never', backends: ['sqlite'], reason: "SQLite's per-tenant BYOK table; resolver-only, like byok_secrets. SQLite has no row-level security." },
  idempotency: { shape: 'host-only', tenantKey: 'none', group: 'never', backends: BOTH, reason: 'Daemon leases (claimOnce/putOnce); HTTP idempotency moved to idempotent_response (ADR 0549).' },
  __app_meta: { shape: 'host-only', tenantKey: 'none', group: 'never', backends: BOTH, reason: 'Install metadata.' },
  __schema_version: { shape: 'host-only', tenantKey: 'none', group: 'never', backends: BOTH, reason: 'The migration runner.' },
});

/** The mapped tables one backend's schema creates, sorted. */
export function rlsTablesFor(backend: RlsBackend): string[] {
  return Object.entries(RLS_SHAPE_MAP).filter(([, e]) => e.backends.includes(backend)).map(([t]) => t).sort();
}

/** The tenant column one backend's schema creates for a mapped table. */
export function rlsTenantKeyFor(table: string, backend: RlsBackend): RlsTenantKey | undefined {
  const e = RLS_SHAPE_MAP[table];
  if (!e || !e.backends.includes(backend)) return undefined;
  return backend === 'sqlite' && e.sqliteTenantKey !== undefined ? e.sqliteTenantKey : e.tenantKey;
}
