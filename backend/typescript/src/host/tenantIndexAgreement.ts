/**
 * ADR 1220 D5 / P10 — the tenant-index agreement gauge (CON-4).
 *
 * An indexed collection keeps a `hostextidx:<name>:<tenant>:<id>` marker per
 * row, written BEFORE the row (marker-then-row), so a crash can leave a stale
 * marker and a missed write can leave a row with no marker. ADR 1180 D3 retires
 * the markers once tenant reads use the row's own `(ns, tenant_id)` columns.
 * Its removal gate needs evidence that the two agree: this gauge counts, per
 * indexed collection and tenant, the rows by their `tenant_id` stamp
 * (`kvTenantCounts`, from the `(ns, tenant_id)` index) against the markers
 * under that tenant's key range (`kvCount`).
 *
 * Counted, per pass:
 *  - `tenantsDiffering`: tenants whose row count and marker count differ;
 *  - `missingMarkers` / `extraMarkers`: the summed differences, each way;
 *  - `strayMarkers`: markers of tenants that hold no stamped row at all
 *    (total markers minus those counted per tenant);
 *  - `unstampedRows`: rows with no `tenant_id` stamp, which no marker can match
 *    (reported, not counted as a disagreement: the stamp conversion owns them).
 *
 * Aggregates only: no tenant id, key or value leaves this module. The latest
 * result is stored under {@link TENANT_INDEX_AGREEMENT_KEY}, with `zeroSince`,
 * the start of the current run of passes that found no disagreement. Thirty
 * days of it is the Wave 4 removal gate's evidence (D5). Runs daily as the
 * `tenant-index-agreement` integrity gauge (`OPENWOP_INTEGRITY_GAUGES=false`
 * turns it off).
 *
 * Bound: at most {@link TENANT_INDEX_AGREEMENT_TENANT_CAP} tenants per
 * collection get a marker count; a collection over it is reported in
 * `truncatedCollections`, and its counts are a floor. A tenant id that is a
 * `:`-prefix of another tenant's id would share its key range; no tenant id
 * scheme here nests that way (`user:`, `ws:`, `anon:` + an opaque id).
 */
import type { Storage } from '../storage/storage.js';
import { hostExtNamespaceIndexed, registeredHostExtNamespaces } from './hostExtPersistence.js';

export const TENANT_INDEX_AGREEMENT_KEY = 'tenant-index-agreement:latest';
export const TENANT_INDEX_AGREEMENT_TENANT_CAP = 5_000;

export interface TenantIndexAgreementState {
  at: string;
  /** False when the storage adapter cannot count rows per tenant. */
  supported: boolean;
  collections: number;
  tenantsDiffering: number;
  missingMarkers: number;
  extraMarkers: number;
  strayMarkers: number;
  unstampedRows: number;
  truncatedCollections: number;
  failedCollections: number;
  /** Start of the current run of clean passes; null while the last pass disagreed. */
  zeroSince: string | null;
}

type AgreementStorage = Pick<Storage, 'kvGet' | 'kvSet' | 'kvCount' | 'kvList' | 'kvTenantCounts'>;

async function countKeys(storage: AgreementStorage, prefix: string): Promise<number> {
  return storage.kvCount ? storage.kvCount(prefix) : (await storage.kvList(prefix)).length;
}

const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 0);

export async function readTenantIndexAgreement(storage: Pick<Storage, 'kvGet'>): Promise<TenantIndexAgreementState | null> {
  const raw = await storage.kvGet(TENANT_INDEX_AGREEMENT_KEY);
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (typeof o.at !== 'string') return null;
    return {
      at: o.at,
      supported: o.supported !== false,
      collections: num(o.collections),
      tenantsDiffering: num(o.tenantsDiffering),
      missingMarkers: num(o.missingMarkers),
      extraMarkers: num(o.extraMarkers),
      strayMarkers: num(o.strayMarkers),
      unstampedRows: num(o.unstampedRows),
      truncatedCollections: num(o.truncatedCollections),
      failedCollections: num(o.failedCollections),
      zeroSince: typeof o.zeroSince === 'string' ? o.zeroSince : null,
    };
  } catch {
    return null;
  }
}

/** True when a pass found nothing to disagree about and read everything. */
export function tenantIndexAgrees(s: TenantIndexAgreementState): boolean {
  return s.supported && s.tenantsDiffering === 0 && s.strayMarkers === 0 && s.failedCollections === 0 && s.truncatedCollections === 0;
}

/** One pass over every registered indexed collection. Stores and returns the counts. */
export async function runTenantIndexAgreement(
  storage: AgreementStorage,
  opts: { now?: () => Date; namespaces?: readonly string[]; tenantCap?: number } = {},
): Promise<Record<string, number>> {
  const at = (opts.now ?? (() => new Date()))().toISOString();
  const cap = Math.max(1, Math.floor(opts.tenantCap ?? TENANT_INDEX_AGREEMENT_TENANT_CAP));
  const namespaces = (opts.namespaces ?? registeredHostExtNamespaces()).filter((ns) => hostExtNamespaceIndexed(ns) === true);
  const s: TenantIndexAgreementState = {
    at, supported: typeof storage.kvTenantCounts === 'function', collections: namespaces.length,
    tenantsDiffering: 0, missingMarkers: 0, extraMarkers: 0, strayMarkers: 0, unstampedRows: 0,
    truncatedCollections: 0, failedCollections: 0, zeroSince: null,
  };
  if (s.supported) {
    for (const ns of namespaces) {
      try {
        const groups = await storage.kvTenantCounts!(ns);
        const tenants = groups.filter((g) => g.tenantId !== null && g.tenantId !== '');
        s.unstampedRows += groups.filter((g) => g.tenantId === null || g.tenantId === '').reduce((a, g) => a + g.n, 0);
        if (tenants.length > cap) s.truncatedCollections += 1;
        let countedMarkers = 0;
        for (const g of tenants.slice(0, cap)) {
          const markers = await countKeys(storage, `hostextidx:${ns}:${g.tenantId}:`);
          countedMarkers += markers;
          if (markers !== g.n) {
            s.tenantsDiffering += 1;
            if (markers < g.n) s.missingMarkers += g.n - markers;
            else s.extraMarkers += markers - g.n;
          }
        }
        if (tenants.length <= cap) s.strayMarkers += Math.max(0, (await countKeys(storage, `hostextidx:${ns}:`)) - countedMarkers);
      } catch {
        s.failedCollections += 1;
      }
    }
  }
  const prior = await readTenantIndexAgreement(storage);
  s.zeroSince = tenantIndexAgrees(s) ? (prior?.zeroSince ?? at) : null;
  await storage.kvSet(TENANT_INDEX_AGREEMENT_KEY, JSON.stringify(s));
  return {
    supported: s.supported ? 1 : 0, collections: s.collections, tenantsDiffering: s.tenantsDiffering,
    missingMarkers: s.missingMarkers, extraMarkers: s.extraMarkers, strayMarkers: s.strayMarkers,
    unstampedRows: s.unstampedRows, truncatedCollections: s.truncatedCollections, failedCollections: s.failedCollections,
  };
}
