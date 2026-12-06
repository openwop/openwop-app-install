/**
 * ADR 1180 P3 (D2, DOC-3/4) — stamp `ns` and `tenant_id` on the `host_ext_kv`
 * rows written before the columns existed (ADR 1164 runner).
 *
 * New rows are stamped by their writer (`DurableCollection`, ADR 1180 P2). This
 * job reaches the rest. It pages the rows whose `ns` is NULL in key order and,
 * for each one:
 *
 *  - `ns` is the LONGEST registered collection prefix the key starts with
 *    (`registeredHostExtPrefixes()`, the same rule the P1 measurement uses), so
 *    `hostext:workflow:ownership:x` is `workflow:ownership`, never `workflow`.
 *    It is never parsed from the key: names contain colons.
 *  - `tenant_id` is the collection's own `tenantOf` applied to the stored value,
 *    only for a collection that declares one and only when it yields a non-empty
 *    id. Never guessed from the JSON.
 *  - A `hostext:` key no registered collection matches, and any other key
 *    (markers, leases, raw kv), stays NULL and is COUNTED (`unmatched`,
 *    `nonCollection`): those are for `/grade-data` to classify, not for this job
 *    to guess.
 *
 * A stamp is NOT a write (ADR 1180 P3 decision): `v`, `updated_at` and `version`
 * are untouched. CAS still compares the text, and a backfill must not make a
 * concurrent writer's view stale. Only NULL columns are filled, so a stamp a
 * concurrent writer made is never overwritten; the tenant half also needs the
 * row unchanged since it was read (`kvStampBatch`).
 *
 * Termination: the cursor walks every NULL row once; a row that can never match
 * is passed, not retried, so the job ends when the cursor reaches the end.
 * `remaining()` counts only rows a batch WOULD stamp, so unmatched rows never
 * hold the conversion open.
 *
 * Registry caveat: a collection constructed lazily (e.g. `queue:<name>`) that is
 * not yet constructed when a batch runs is unmatched for that batch. Its rows
 * are stamped by their next write instead.
 *
 * Nested namespaces (review, ADR 1180): a stamp can never be cleared, so a row
 * must never take a PARENT's `ns` because its own, longer namespace was not yet
 * constructed (`approval:sla-row` under `approval`, `proposals:installed-packs`
 * under `proposals`). Before stamping, the key is also matched against every
 * DECLARED namespace (ADR 1169 data catalog, `declaredCollectionNamespaces()`).
 * When the longest declared-or-registered match is longer than the longest
 * registered one, the row is left NULL and counted `deferred`; `remaining()`
 * still counts it, so the runner's re-walk (or the row's next write) stamps it
 * once the child exists. Coverage is exactly the declarations: a lazily built
 * child must be declared at import (`declareCollection`) to be protected. An
 * undeclared child that is unconstructed when a batch runs is indistinguishable
 * from a parent id containing a colon, and no rule can tell them apart from the
 * key alone. At the time of writing every nested child is constructed at module
 * import, before the port binds and the runner starts.
 *
 * Stamped `ns`, missing tenant (KV-3, grade-data): a row of a collection that
 * declares `tenantOf` can carry `ns` but no `tenant_id` (a raw write that passed
 * `ns` only, or a stamp whose tenant half was refused because the row changed
 * under it). The page also lists those rows (`tenantNamespaces`); each one keeps
 * its stored `ns` and gets the tenant `tenantOf` yields, or is passed and
 * counted `noTenant` when it yields none. `remaining()` counts such a row only
 * when `tenantOf` WOULD yield a tenant, evaluated here in the job (one rule for
 * both adapters), so a row with no derivable tenant never holds the conversion
 * open.
 */
import { registerBackfill, type BackfillJob } from './backfillRunner.js';
import { hostExtTenantOfRaw, registeredHostExtPrefixes, registeredTenantNamespaces } from '../hostExtPersistence.js';
import { kvNamespaceOf, kvPrefixRegistry } from '../../storage/kvNamespaceStats.js';
import { declaredCollectionNamespaces } from '../dataCatalog.js';
import type { KvStamp, Storage } from '../../storage/storage.js';

export const KV_NAMESPACE_BACKFILL_ID = 'kv-namespace-stamp';

/** KV-NEW-1 — default for {@link kvStampMaxBytes}: 256 KiB, the KVJ-1 cap. */
export const KV_STAMP_DEFAULT_MAX_BYTES = 256 * 1024;

/** KV-NEW-1 — the largest value the stamp job reads to find a row's tenant
 *  (`OPENWOP_KV_STAMP_MAX_BYTES`). A larger value (inline media bytes are
 *  exempt from the value cap and reach several MB) is left in the database:
 *  its `ns` still comes from the key, and it is stamped with no tenant from
 *  content, counted `oversize`. A value that is not a positive integer falls
 *  back to the default. */
export function kvStampMaxBytes(): number {
  const raw = process.env.OPENWOP_KV_STAMP_MAX_BYTES;
  if (raw === undefined || raw.trim() === '') return KV_STAMP_DEFAULT_MAX_BYTES;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : KV_STAMP_DEFAULT_MAX_BYTES;
}

export const kvNamespaceBackfill: BackfillJob = {
  id: KV_NAMESPACE_BACKFILL_ID,
  description: 'Record which feature and tenant own each feature-store row',
  async runBatch(storage, cursor, { batchSize }) {
    if (!storage.kvListUnstamped || !storage.kvStampBatch) {
      throw new Error('this storage backend cannot list or stamp host_ext_kv rows');
    }
    const maxBytes = kvStampMaxBytes();
    const page = await storage.kvListUnstamped({ after: cursor ?? undefined, limit: batchSize, tenantNamespaces: registeredTenantNamespaces(), maxBytes });
    const registered = registeredHostExtPrefixes();
    const reg = kvPrefixRegistry(registered);
    const known = kvPrefixRegistry([...registered, ...declaredCollectionNamespaces().map((n) => `hostext:${n}:`)]);
    const stamps: KvStamp[] = [];
    let unmatched = 0;
    let deferred = 0;
    let nonCollection = 0;
    let withTenant = 0;
    let tenantOnly = 0;
    let noTenant = 0;
    let oversize = 0;
    for (const row of page) {
      if (row.oversize === true) oversize += 1;
      if (row.ns !== null) {
        // KV-3 — `ns` is already stamped (never re-derived: a stamp is final);
        // only the tenant is missing.
        const tenantId = row.oversize === true ? null : hostExtTenantOfRaw(`hostext:${row.ns}:`, row.value);
        if (tenantId === null) { noTenant += 1; continue; }
        tenantOnly += 1;
        withTenant += 1;
        stamps.push({ key: row.key, ns: row.ns, tenantId, expect: { version: row.version, updatedAt: row.updatedAt } });
        continue;
      }
      const ns = kvNamespaceOf(row.key, reg);
      const declaredNs = kvNamespaceOf(row.key, known);
      if (declaredNs !== null && declaredNs !== ns) {
        // A longer namespace is declared but not constructed yet: stamping the
        // registered (shorter) one would be permanent and wrong.
        deferred += 1;
        continue;
      }
      if (ns === null) {
        if (row.key.startsWith('hostext:')) unmatched += 1; else nonCollection += 1;
        continue;
      }
      // KV-NEW-1 — an oversize value was not read: no tenant from content.
      const tenantId = row.oversize === true ? undefined : hostExtTenantOfRaw(`hostext:${ns}:`, row.value) ?? undefined;
      if (tenantId !== undefined) withTenant += 1;
      stamps.push({ key: row.key, ns, tenantId, expect: { version: row.version, updatedAt: row.updatedAt } });
    }
    if (stamps.length > 0) await storage.kvStampBatch(stamps);
    const last = page[page.length - 1];
    return {
      cursor: page.length < batchSize || last === undefined ? null : last.key,
      processed: page.length,
      counters: { stamped: stamps.length, withTenant, tenantOnly, noTenant, unmatched, nonCollection, deferred, oversize },
    };
  },
  async remaining(storage) {
    if (!storage.kvCountUnstamped) return null;
    const nsLeft = await storage.kvCountUnstamped(registeredHostExtPrefixes());
    // KV-3 — plus the rows stamped with a tenantOf `ns` but no tenant, counted
    // only when `tenantOf` would yield one (so they are rows a batch WOULD stamp).
    let tenantLeft = 0;
    const tenantNamespaces = registeredTenantNamespaces();
    if (storage.kvListUnstamped && tenantNamespaces.length > 0) {
      let after: string | undefined;
      for (;;) {
        const page = await storage.kvListUnstamped({ after, limit: 500, tenantNamespaces, tenantOnly: true, maxBytes: kvStampMaxBytes() });
        for (const row of page) {
          if (row.ns !== null && row.oversize !== true && hostExtTenantOfRaw(`hostext:${row.ns}:`, row.value) !== null) tenantLeft += 1;
        }
        const last = page[page.length - 1];
        if (page.length < 500 || last === undefined) break;
        after = last.key;
      }
    }
    return nsLeft + tenantLeft;
  },
};

/** Register the conversion iff this backend can list and stamp rows. Returns
 *  whether it registered (both built-in adapters can). */
export function registerKvNamespaceBackfill(storage: Storage): boolean {
  if (!storage.kvListUnstamped || !storage.kvStampBatch) return false;
  registerBackfill(kvNamespaceBackfill);
  return true;
}
