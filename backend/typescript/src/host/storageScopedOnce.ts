/**
 * ADR 1237 P2 — "run once" memo for boot-time seeders, scoped to the storage the
 * process is bound to, not to the process.
 *
 * WHY. Eight system-site seeders (systemSite, systemSiteDocs, systemSiteSeo,
 * systemSiteBlog, marketingContentPages, comparisonPage, featuresPage,
 * systemBrand) memoised `let ensuring: Promise | null` once per PROCESS. That is
 * right for a deployed instance, which binds one storage for its whole life, and
 * wrong for anything that boots `createApp` twice in one process: the second
 * boot got a fresh storage and NO seed, because the memo said "done" about a
 * different database. ADR 1237 E2 measured it as four test files that pass alone
 * and fail in a warm vitest worker (cms-nodes, adr1049-site-nav,
 * docs-backfill-route-system-site, system-site-operator-byline).
 *
 * Keyed by the bound host-ext storage (a WeakMap, so a retired storage's memo
 * is collectable). With one storage per process — production — the behaviour is
 * exactly the old one: the first call runs, concurrent and later calls share it,
 * a rejection clears the memo so the next call retries.
 */
import { hostExtStorageIdentity } from './hostExtPersistence.js';

const UNBOUND = {};

export class StorageScopedOnce<T> {
  private memo = new WeakMap<object, Promise<T>>();

  run(fn: () => Promise<T>): Promise<T> {
    const key = hostExtStorageIdentity() ?? UNBOUND;
    const existing = this.memo.get(key);
    if (existing) return existing;
    const p = fn().catch((err: unknown) => {
      if (this.memo.get(key) === p) this.memo.delete(key);
      throw err;
    });
    this.memo.set(key, p);
    return p;
  }

  /** Forget every memo (tests, and the seeders' explicit re-seed paths). */
  reset(): void {
    this.memo = new WeakMap();
  }
}
