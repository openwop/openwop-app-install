/**
 * Issue 7539 — what removing one tenant would delete, counted per store. Reads only:
 * nothing here writes, locks or schedules a deletion, and there is no removal route yet.
 *
 * SQL tables are counted by the teardown's own table list (`countTenantData`); feature
 * stores by the ADR 1191 teardown probe, run BEFORE a teardown instead of after it, so
 * "left over" means "would be deleted". Adopter collections that declare themselves are
 * in the same catalog.
 * What neither reads is named in `notCounted`; the preview never says it is complete
 * when a store was cut short.
 */
import type { Storage } from '../storage/storage.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';
import { OpenwopError } from '../types.js';
import { buildDataCatalog, declaredPurgeHooks } from './dataCatalog.js';
import { getRetentionHold } from './retentionHold.js';
import { isListedSuperadminTenant } from './superadmin.js';
import { compareTenantTeardown, planTenantTeardown, storeFullyRead, type CompareTeardownOptions, type TeardownCompareResult } from './tenantTeardownWalk.js';

export interface TenantRemovalStore {
  store: string;
  rows: number;
  /** The read was cut short or timed out, or some rows did not say whose they are: at
   *  least this many. */
  atLeast?: true;
}

export interface TenantRemovalPreview {
  tenantId: string;
  dryRun: true;
  /** False when nothing at all was found: an empty tenant, or a mistyped id. */
  found: boolean;
  /** Why a removal should not go ahead as things stand. `members_unread`: no member was
   *  found, but the member store could not be read in full. */
  blockers: Array<'operator_tenant' | 'legal_hold' | 'active_members' | 'members_unread'>;
  /** Memberships, across the tenant's orgs. */
  members: number;
  tables: TenantRemovalStore[];
  stores: TenantRemovalStore[];
  /** Stores this preview does not read, by catalog name. */
  notCounted: string[];
  totalRows: number;
  /** Every table and feature store was read in full. `notCounted` still applies. */
  complete: boolean;
}

/** Larger than the after-teardown compare: before a removal the rows are there. The two
 *  budgets together stay inside the 30 s request timeout. */
const LIMITS: CompareTeardownOptions = { rowsPerStore: 1000, maxReads: 20_000, budgetMs: 12_000, scanCap: 20_000 };
const SQL_BUDGET = { budgetMs: 10_000, perCountMs: 3_000 };
const MEMBERS = 'access-members';

let running = false;

/** One preview at a time per server: it reads every store, and a retry after a client
 *  timeout must not stack a second pass on the first. */
export async function previewTenantRemoval(storage: Storage, tenantId: string, limits: CompareTeardownOptions = LIMITS): Promise<TenantRemovalPreview> {
  if (running) throw new OpenwopError('conflict', 'A removal preview is already running on this server. Try again in a minute.', 409, { reason: 'preview_running' });
  running = true;
  try { return await preview(storage, tenantId, limits); } finally { running = false; }
}

async function preview(storage: Storage, tenantId: string, limits: CompareTeardownOptions): Promise<TenantRemovalPreview> {
  const sql = await storage.countTenantData(tenantId, SQL_BUDGET);
  // A host job, as the after-teardown compare is: it reads stores that row-level security scopes.
  const probe = await runUnderWorkerContract(() => compareTenantTeardown(storage, tenantId, limits), { job: 'tenant-removal-preview' });

  // Members are read from the probe, not through `listMembers`: an indexed list may repair
  // its index as it reads, and a preview must not write.
  const memberStore = probe.stores.find((s) => s.store === MEMBERS);
  const members = memberStore?.remaining ?? 0;
  const membersKnown = !memberStore || storeFullyRead(memberStore);

  const blockers: TenantRemovalPreview['blockers'] = [];
  if (isListedSuperadminTenant(tenantId)) blockers.push('operator_tenant');
  if (await getRetentionHold(tenantId)) blockers.push('legal_hold');
  if (members > 0) blockers.push('active_members');
  else if (!membersKnown) blockers.push('members_unread');

  const tables: TenantRemovalStore[] = [
    ...Object.entries(sql.rows).map(([t, rows]) => ({ store: `sql:${t}`, rows })),
    ...sql.unread.map((t) => ({ store: `sql:${t}`, rows: 0, atLeast: true as const })),
  ].sort((a, b) => a.store.localeCompare(b.store));
  const stores = probe.stores
    .map((s): TenantRemovalStore => ({ store: s.store, rows: s.remaining, ...(storeFullyRead(s) ? {} : { atLeast: true }) }))
    .sort((a, b) => a.store.localeCompare(b.store));
  const totalRows = [...tables, ...stores].reduce((n, s) => n + s.rows, 0);
  return {
    tenantId,
    dryRun: true,
    found: [...tables, ...stores].some((s) => s.rows > 0),
    blockers,
    members,
    tables,
    stores,
    notCounted: notCounted(probe),
    totalRows,
    complete: probe.complete && sql.unread.length === 0,
  };
}

/** What a removal deletes that neither read covers: the teardown steps' other stores,
 *  collections that declare nothing (their rows are deleted all the same), and what the
 *  purge hooks reach outside the tenant's own rows. */
function notCounted(probe: TeardownCompareResult): string[] {
  const { entries } = buildDataCatalog();
  const plan = planTenantTeardown(entries);
  const probed = new Set(plan.steps.filter((s) => s.kind === 'hostext').map((s) => s.store));
  const hooks = [...declaredPurgeHooks().values()].flatMap((h) => h.covers).filter((c) => !probed.has(c));
  const steps = (probe.unprobed ?? []).filter((s) => !s.startsWith('sql:') && s !== 'run');
  return [...new Set([...steps, ...plan.undeclared, ...hooks, 'run-keyed kv rows', 'sql:run_budget', 'stored files'])].sort();
}
