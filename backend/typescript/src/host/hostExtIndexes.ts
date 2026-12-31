/**
 * ADR 1220 D3 (DOC-6), P7a — the declared-index reconciler.
 *
 * After `listen`, one index at a time, it makes `host_ext_kv`'s `hek_i_*`
 * indexes match the catalog's `indexes` declarations:
 *  - a declared index that is missing is built (CONCURRENTLY on Postgres);
 *  - one that exists but is INVALID (a failed concurrent build) is dropped and
 *    built again;
 *  - an index no declaration names is reported, and dropped only once a later
 *    release than the one that first saw it undeclared is running, so a
 *    rollback to the release that declared it still finds it;
 *  - a non-host-global declaration whose live collection keeps no tenant index
 *    is refused (its `tenant_id` column would be empty), not built.
 * Not a boot migration: a build on a large table must not block a boot
 * (ADR 0789). It honours the conversions pause switch. Nothing reads these
 * indexes yet (P8's `listByIndex` is the first caller), so a failure here is
 * reported and costs nothing else.
 *
 * `OPENWOP_HOSTEXT_INDEXES=auto|build-only|off` (default `auto`): `build-only`
 * never drops an undeclared index; `off` does nothing.
 */
import type { Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';
import { HOSTEXT_INDEX_STATE_KEY, hostExtIndexName, type HostExtIndexSpec } from '../storage/hostExtIndexDdl.js';
import { buildDataCatalog } from './dataCatalog.js';
import { hostExtNamespaceIndexed } from './hostExtPersistence.js';
import { isBackfillPaused } from './backfill/backfillRunner.js';
import { APP_VERSION } from '../version.js';
import type { CatalogEntryLike } from './orphanScan.js';

const log = createLogger('host.hostext-indexes');

export { HOSTEXT_INDEX_STATE_KEY };

export type HostExtIndexMode = 'auto' | 'build-only' | 'off';

export function hostExtIndexMode(env: NodeJS.ProcessEnv = process.env): HostExtIndexMode {
  const v = (env.OPENWOP_HOSTEXT_INDEXES ?? '').trim().toLowerCase();
  return v === 'off' || v === 'build-only' ? v : 'auto';
}

export type HostExtIndexStatus = 'ready' | 'failed' | 'refused' | 'unsupported';

export interface HostExtIndexStateEntry {
  ns: string;
  name: string;
  status: HostExtIndexStatus;
  reason?: string;
  at: string;
}

export interface HostExtIndexState {
  version: 1;
  mode: HostExtIndexMode;
  lastRunAt: string;
  /** Keyed by the index name (`hek_i_…`). */
  indexes: Record<string, HostExtIndexStateEntry>;
  /** Indexes on the table that no declaration names, keyed by name. */
  undeclared: Record<string, { firstSeenVersion: string; firstSeenAt: string }>;
  /** ADR 1220 P8c — the shared no-copy index (Postgres), once any declared index is
   *  ready. Absent where the backend has none to build. Speed only: the indexed read
   *  is correct without it. */
  noCopyIndex?: { status: 'ready' | 'failed'; reason?: string; at: string };
}

export interface DeclaredHostExtIndex extends HostExtIndexSpec { indexName: string }

/** Every declared index, as a spec, in namespace then name order. */
export function declaredHostExtIndexes(entries: readonly CatalogEntryLike[]): DeclaredHostExtIndex[] {
  const out: DeclaredHostExtIndex[] = [];
  for (const e of entries) {
    for (const i of e.declaration?.indexes ?? []) {
      const spec: HostExtIndexSpec = {
        ns: e.namespace, name: i.name, fields: [...i.fields],
        ...(i.order !== undefined ? { order: i.order } : {}),
        hostGlobal: e.declaration!.tenantKey === 'host-global',
      };
      out.push({ ...spec, indexName: hostExtIndexName(spec) });
    }
  }
  return out.sort((a, b) => a.ns.localeCompare(b.ns) || a.name.localeCompare(b.name));
}

export async function readHostExtIndexState(storage: Storage): Promise<HostExtIndexState | null> {
  const raw = await storage.kvGet(HOSTEXT_INDEX_STATE_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw) as HostExtIndexState; } catch { return null; }
}

export interface ReconcileOptions {
  env?: NodeJS.ProcessEnv;
  entries?: readonly CatalogEntryLike[];
  now?: () => Date;
  appVersion?: string;
  /** Whether a namespace's live collection keeps a tenant index (default: the registry). */
  tenantIndexed?: (ns: string) => boolean | undefined;
}

export interface ReconcileOutcome {
  ran: boolean;
  reason?: 'off' | 'paused';
  built: string[];
  rebuilt: string[];
  dropped: string[];
  state?: HostExtIndexState;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 200);

/** One reconcile pass. Never throws for a single index; records it instead. */
export async function reconcileHostExtIndexes(storage: Storage, opts: ReconcileOptions = {}): Promise<ReconcileOutcome> {
  const env = opts.env ?? process.env;
  const mode = hostExtIndexMode(env);
  const out: ReconcileOutcome = { ran: false, built: [], rebuilt: [], dropped: [] };
  if (mode === 'off') return { ...out, reason: 'off' };
  if (await isBackfillPaused(storage)) return { ...out, reason: 'paused' };
  const at = (opts.now ?? (() => new Date()))().toISOString();
  const version = opts.appVersion ?? APP_VERSION;
  const tenantIndexed = opts.tenantIndexed ?? hostExtNamespaceIndexed;
  const declared = declaredHostExtIndexes(opts.entries ?? buildDataCatalog().entries);
  const prior = await readHostExtIndexState(storage);
  const state: HostExtIndexState = { version: 1, mode, lastRunAt: at, indexes: {}, undeclared: { ...(prior?.undeclared ?? {}) } };
  const record = (d: DeclaredHostExtIndex, status: HostExtIndexStatus, reason?: string): void => {
    state.indexes[d.indexName] = { ns: d.ns, name: d.name, status, ...(reason ? { reason } : {}), at };
  };

  let existing: ReadonlyArray<{ name: string; valid: boolean }> | null = null;
  if (storage.listHostExtIndexes && storage.buildHostExtIndex && storage.dropHostExtIndex) {
    try { existing = await storage.listHostExtIndexes(); } catch (err) { log.info('hostext_indexes_unsupported', { error: errText(err) }); }
  }
  if (existing === null) {
    for (const d of declared) record(d, 'unsupported', 'this storage backend cannot list or build declared indexes');
    state.undeclared = {};
    await storage.kvSet(HOSTEXT_INDEX_STATE_KEY, JSON.stringify(state));
    return { ...out, ran: true, state };
  }
  const present = new Map(existing.map((e) => [e.name, e.valid]));

  for (const d of declared) {
    if (!d.hostGlobal && tenantIndexed(d.ns) !== true) {
      record(d, 'refused', 'the live collection keeps no tenant index, so its rows carry no tenant column to index');
      continue;
    }
    const valid = present.get(d.indexName);
    if (valid === true) { record(d, 'ready'); continue; }
    try {
      if (valid === false) {
        await storage.dropHostExtIndex!(d.indexName);
        await storage.buildHostExtIndex!(d);
        out.rebuilt.push(d.indexName);
      } else {
        await storage.buildHostExtIndex!(d);
        out.built.push(d.indexName);
      }
      // A concurrent build can end INVALID without throwing on some paths; read it back.
      const after = (await storage.listHostExtIndexes!()).find((e) => e.name === d.indexName);
      if (after?.valid === true) record(d, 'ready');
      else record(d, 'failed', after ? 'the index was built but is not valid' : 'the index was not found after the build');
    } catch (err) {
      record(d, 'failed', errText(err));
      log.warn('hostext_index_build_failed', { ns: d.ns, name: d.name, index: d.indexName, error: errText(err) });
    }
  }

  if (storage.ensureHostExtNoCopyIndex && Object.values(state.indexes).some((e) => e.status === 'ready')) {
    try {
      const r = await storage.ensureHostExtNoCopyIndex();
      state.noCopyIndex = r === 'failed' ? { status: 'failed', reason: 'the index was built but is not valid', at } : { status: 'ready', at };
    } catch (err) {
      state.noCopyIndex = { status: 'failed', reason: errText(err), at };
      log.warn('hostext_nocopy_index_build_failed', { error: errText(err) });
    }
  }

  const declaredNames = new Set(declared.map((d) => d.indexName));
  for (const name of Object.keys(state.undeclared)) if (declaredNames.has(name) || !present.has(name)) delete state.undeclared[name];
  for (const { name } of existing) {
    if (declaredNames.has(name)) continue;
    const seen = state.undeclared[name] ?? { firstSeenVersion: version, firstSeenAt: at };
    state.undeclared[name] = seen;
    if (mode === 'auto' && seen.firstSeenVersion !== version) {
      try {
        await storage.dropHostExtIndex!(name);
        out.dropped.push(name);
        delete state.undeclared[name];
      } catch (err) {
        log.warn('hostext_index_drop_failed', { index: name, error: errText(err) });
      }
    }
  }
  await storage.kvSet(HOSTEXT_INDEX_STATE_KEY, JSON.stringify(state));
  if (out.built.length + out.rebuilt.length + out.dropped.length > 0) log.info('hostext_indexes_reconciled', { built: out.built, rebuilt: out.rebuilt, dropped: out.dropped });
  return { ...out, ran: true, state };
}

let timer: ReturnType<typeof setInterval> | null = null;
let running: Promise<void> | null = null;

/** Run once now (after listen) and hourly after, `unref`'d. */
export function startHostExtIndexReconciler(storage: Storage, env: NodeJS.ProcessEnv = process.env): void {
  if (timer || hostExtIndexMode(env) === 'off') return;
  const tick = (): void => {
    if (running) return;
    running = runUnderWorkerContract(async () => { await reconcileHostExtIndexes(storage, { env }); }, { job: 'hostext-index-reconciler' })
      .catch((err: unknown) => { log.error('hostext_index_reconcile_failed', { error: errText(err) }); })
      .finally(() => { running = null; });
  };
  timer = setInterval(tick, 3_600_000);
  timer.unref?.();
  setImmediate(tick);
}
