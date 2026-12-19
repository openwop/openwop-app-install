/**
 * ADR 1223 D5 correction (2026-12-10) — tenant teardown removes a tenant's
 * operation-lock rows.
 *
 * D5 assumed `deleteAllTenantData` would reach the lock and generation rows once
 * they carried `tenant_id`. It does not: `host_ext_kv` is in
 * `TENANT_BULK_EXEMPT_TABLES` (`storage/auditTenant.ts`), so the SQL half of
 * teardown never touches it, and the host-extension half (`purgeTenantHostExt`)
 * walks `hostext:` collections, which these raw rows are not. Measured by the
 * teardown case (`test/support/lockFenceTeardownCase.ts`), which went red on
 * the first run.
 *
 * So this registers a tenant purge hook that `purgeTenantHostExt` runs FIRST on
 * every teardown lane (account delete, the anonymous-tenant sweep): it deletes
 * `<family>:<tenant>` and `<family>:<tenant>:generation` for every lock family.
 * Deleting by KEY also reaches rows written before the D5 stamp.
 *
 * Every per-tenant lock key is built here (`tenantOpLockKey`), so a new family
 * cannot be added without the purge knowing it.
 */
import { hostExtStorage, isHostExtPersistenceInitialized, registerTenantPurgeHook } from './hostExtPersistence.js';
import { declarePurgeHook } from './dataCatalog.js';
import { tenantOpGenerationKey } from './tenantOpLock.js';

/** Every per-tenant tenant-operation-lock family (ADR 1223 CON-1). */
export const TENANT_OP_LOCK_FAMILIES = ['crm-merge', 'demo-seed-lock'] as const;
export type TenantOpLockFamily = (typeof TENANT_OP_LOCK_FAMILIES)[number];

/** The lock key of `family` for `tenantId`. */
export function tenantOpLockKey(family: TenantOpLockFamily, tenantId: string): string {
  return `${family}:${tenantId}`;
}

/** Delete `tenantId`'s lock and generation rows of every family. */
export async function purgeTenantOpLocks(tenantId: string): Promise<number> {
  if (!tenantId || !isHostExtPersistenceInitialized()) return 0;
  const storage = hostExtStorage();
  let n = 0;
  for (const family of TENANT_OP_LOCK_FAMILIES) {
    const key = tenantOpLockKey(family, tenantId);
    for (const k of [key, tenantOpGenerationKey(key)]) if (await storage.kvDelete(k)) n += 1;
  }
  return n;
}

registerTenantPurgeHook('tenant-op-lock', purgeTenantOpLocks);
declarePurgeHook({ id: 'tenant-op-lock', owner: 'host', covers: ['external:tenant-op-lock-rows'],
  description: 'The tenant operation lock and generation rows (ADR 1223), raw kv rows <family>:<tenant> and <family>:<tenant>:generation' });
