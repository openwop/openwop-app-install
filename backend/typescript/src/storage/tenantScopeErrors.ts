/**
 * ADR 1185 D7 (correction 2026-12-03) — the two refusals of `storage/rlsEnforce.ts`.
 * In a module with no imports, so the HTTP error handler can name them without
 * importing the storage layer's state.
 */

/** A storage call on an enforced table with no tenant and no host scope (ADR 1185 D7). */
export class TenantScopeMissingError extends Error {
  readonly code = 'tenant_scope_missing';
  constructor(readonly method: string, readonly tables: readonly string[], readonly reason: ScopeMissingReason) {
    super(`storage.${method} was called with no tenant and no host scope (${reason}); row-level security is enforced on ${tables.join(', ')}`);
    this.name = 'TenantScopeMissingError';
  }
}

/** A storage call whose tenant argument is not the request's tenant, outside any declared host scope. */
export class TenantScopeMismatchError extends Error {
  readonly code = 'tenant_scope_mismatch';
  constructor(readonly method: string, readonly tables: readonly string[]) {
    // No tenant id in the message: it reaches logs and, through a 500, a client.
    super(`storage.${method} was called for a tenant other than the request's; row-level security is enforced on ${tables.join(', ')}`);
    this.name = 'TenantScopeMismatchError';
  }
}

/** `setting-refused`: the database refused `set_config` at boot (ADR 1189's latch), so no scope can be sent at all. */
export type ScopeMissingReason = 'none' | 'after-response' | 'unbindable-tenant-id' | 'setting-refused';
