/**
 * ADR 1180 P1 (DOC-1) — measure the generic feature store, `host_ext_kv`, per
 * namespace. This is the evidence for plan decision D5: which domains have grown
 * enough to earn a typed table.
 *
 * READ-ONLY. One aggregate query over the table (`Storage.kvNamespaceStats`); no
 * value leaves the database, only per-prefix counts and sizes. It reads every
 * row, so it is an on-demand measurement (the Data Health report's deep pass),
 * never a periodic gauge.
 *
 * The section shape is what the ADR 1167 Data Health report carries as
 * `storeShape`. Prefixes are namespace names (`hostext:workflow:ownership:`),
 * never ids or tenants: a registered collection's prefix ends before its ids,
 * and the fallbacks keep at most one segment after `hostext:`.
 */
import type { KvPrefixStats, Storage } from '../storage/storage.js';
import { registeredHostExtPrefixes } from './hostExtPersistence.js';

export interface StoreShapeSection {
  /** False when this backend cannot measure (no `kvNamespaceStats`). */
  measured: boolean;
  /** On-disk size of the table incl. indexes and TOAST (Postgres only). */
  tableBytes: number | null;
  totalRows: number;
  /** Sum of value bytes over every group. */
  totalBytes: number;
  /** How many key-prefix groups exist; `top` holds the largest of them. */
  groupCount: number;
  /** How many collections this process has registered. */
  registeredCollections: number;
  /** The largest groups by value bytes, most first. */
  top: KvPrefixStats[];
}

export const STORE_SHAPE_TOP = 25;

export async function measureStoreShape(storage: Storage, opts: { top?: number; prefixes?: readonly string[] } = {}): Promise<StoreShapeSection> {
  const prefixes = opts.prefixes ?? registeredHostExtPrefixes();
  const top = Math.max(0, Math.floor(opts.top ?? STORE_SHAPE_TOP));
  if (!storage.kvNamespaceStats) {
    return { measured: false, tableBytes: null, totalRows: 0, totalBytes: 0, groupCount: 0, registeredCollections: prefixes.length, top: [] };
  }
  const stats = await storage.kvNamespaceStats(prefixes);
  let totalRows = 0;
  let totalBytes = 0;
  for (const g of stats.groups) { totalRows += g.rows; totalBytes += g.bytes; }
  return {
    measured: true,
    tableBytes: stats.tableBytes,
    totalRows,
    totalBytes,
    groupCount: stats.groups.length,
    registeredCollections: new Set(prefixes).size,
    top: stats.groups.slice(0, top),
  };
}
