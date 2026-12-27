/**
 * ADR 1225 D4 (VEC-9) — the full-scan vector backend (`durable`) is labelled and
 * limited, not replaced.
 *
 * Every query on `durable` reads every row of its namespace. This module keeps the
 * size each query saw (a bounded, process-local map: each instance counts for itself),
 * logs `vector_scan_large` once per namespace per process at the warn size, and, under
 * `enforce`, refuses an upsert that would grow a namespace past the limit with the
 * typed `vector_namespace_scan_limit`. A query is never refused: stored data stays
 * readable.
 *
 * The limit is a bound, not an exact count: the first write to a namespace this
 * process has not scanned is not checked. Near the limit the decision is made on an
 * exact count (`kvCount`), and ids that already exist do not count as growth, so an
 * overwrite or a re-hydrate is never refused.
 *
 *   OPENWOP_VECTOR_SCAN_WARN_ROWS  (default 10000) — `vector_scan_large`, Data Health attention
 *   OPENWOP_VECTOR_SCAN_MAX_ROWS   (default 25000, measured) — the limit
 *   OPENWOP_VECTOR_SCAN_LIMIT      (warn|enforce) — overrides the install default: `enforce`
 *                                  on an install first booted on VECTOR_SCAN_LIMIT_DEFAULT_FROM
 *                                  or later, `warn` on every older one
 */
import { createLogger } from '../../observability/logger.js';

const log = createLogger('host.durable.vector-scan');

/** The first release whose NEW installs enforce the limit by default (ADR 1225 D4). */
export const VECTOR_SCAN_LIMIT_DEFAULT_FROM = '0.27.0';
export const VECTOR_SCAN_WARN_ROWS_DEFAULT = 10_000;
export const VECTOR_SCAN_MAX_ROWS_DEFAULT = 25_000; // measured, see ADR 1225 D4 (50,000 proposed; 3–5 s and ~400 MB per query)
const MAX_TRACKED = 10_000;

export type VectorScanLimitMode = 'warn' | 'enforce';

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
export const vectorScanWarnRows = (): number => positiveInt(process.env.OPENWOP_VECTOR_SCAN_WARN_ROWS, VECTOR_SCAN_WARN_ROWS_DEFAULT);
export const vectorScanMaxRows = (): number => positiveInt(process.env.OPENWOP_VECTOR_SCAN_MAX_ROWS, VECTOR_SCAN_MAX_ROWS_DEFAULT);

/** The install default, applied at boot from install provenance. `warn` until applied. */
let installDefault: VectorScanLimitMode = 'warn';
export function setVectorScanLimitDefault(mode: VectorScanLimitMode): void {
  installDefault = mode;
}

/** The effective mode: the env var when it is a known value, else the install default. */
export function vectorScanLimitMode(): VectorScanLimitMode {
  const raw = (process.env.OPENWOP_VECTOR_SCAN_LIMIT ?? '').trim().toLowerCase();
  if (raw === 'warn' || raw === 'enforce') return raw;
  return installDefault;
}

/** Last scanned size per (tenant, namespace), plus whether it was already warned. */
const sizes = new Map<string, number>();
const warned = new Set<string>();
const keyOf = (tenant: string, namespace: string): string => `${tenant}\u0000${namespace}`;

/** A query saw `rows` rows in the namespace. Logs once per namespace past the warn size.
 *  The log line carries sizes only, never the tenant or namespace. */
export function recordVectorScan(tenant: string, namespace: string, rows: number): void {
  const k = keyOf(tenant, namespace);
  sizes.delete(k);
  sizes.set(k, rows);
  if (sizes.size > MAX_TRACKED) sizes.delete(sizes.keys().next().value as string);
  const warnRows = vectorScanWarnRows();
  if (rows >= warnRows && !warned.has(k)) {
    if (warned.size >= MAX_TRACKED) warned.clear();
    warned.add(k);
    log.warn('vector_scan_large', { rows, warnRows, maxRows: vectorScanMaxRows(), limit: vectorScanLimitMode() });
  }
}

/** The largest namespace this process has scanned (for Data Health, ADR 1225 D5). */
export function largestScannedVectorNamespace(): number {
  let max = 0;
  for (const n of sizes.values()) if (n > max) max = n;
  return max;
}

/** A delete removed `n` rows; keeps the remembered size from overstating. */
export function recordVectorDelete(tenant: string, namespace: string, n: number): void {
  const k = keyOf(tenant, namespace);
  const seen = sizes.get(k);
  if (seen !== undefined) sizes.set(k, Math.max(0, seen - n));
}

export function vectorScanLimitError(rows: number, max: number): Error {
  return Object.assign(
    new Error(
      `This vector namespace would grow past ${max} rows (${rows} after this write) on the full-scan "durable" ` +
      `vector backend, where every search reads every row. Use pgvector (OPENWOP_SURFACE_VECTOR=pgvector) for ` +
      `collections this large, or raise OPENWOP_VECTOR_SCAN_MAX_ROWS / set OPENWOP_VECTOR_SCAN_LIMIT=warn.`,
    ),
    { code: 'vector_namespace_scan_limit' },
  );
}

/**
 * Before an upsert of `ids` under `enforce`: refuse when the namespace would end up
 * over the limit. Cheap unless the remembered size plus the batch reaches the limit;
 * then `exactCount` and `exists` decide, so only genuinely new ids count.
 */
export async function checkVectorUpsert(
  tenant: string, namespace: string, ids: readonly string[],
  exactCount: () => Promise<number>, exists: (id: string) => Promise<boolean>,
): Promise<void> {
  if (vectorScanLimitMode() !== 'enforce') return;
  const seen = sizes.get(keyOf(tenant, namespace));
  if (seen === undefined) return; // not scanned by this process yet: a bound, not a count
  const max = vectorScanMaxRows();
  const unique = [...new Set(ids)];
  if (seen + unique.length <= max) return;
  const count = await exactCount();
  if (count + unique.length <= max) return;
  let added = 0;
  for (const id of unique) if (!(await exists(id))) added++;
  if (count + added > max) throw vectorScanLimitError(count + added, max);
}

/** Test seam. */
export function _resetVectorScanForTesting(): void {
  sizes.clear();
  warned.clear();
  installDefault = 'warn';
}
