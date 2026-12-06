/**
 * ADR 0464 §9 (census wave E) — replace a person's id in one or more fields of a
 * tenant's rows, and keep the rows.
 *
 * Several feature stores keep a workspace member's id on a row that is the
 * workspace's own record (an audit event, a compliance attestation, a stage
 * move). On that member's erasure the decided outcome (user, 2026-11-26) is to
 * replace the id with `ERASED_USER_REF` and keep the row, as `crm:booking-link`
 * (follow-up B) and the brand-font attestation already do.
 *
 * Each row is rewritten by compare-and-swap. A write that lands between the
 * read and the swap is retried on a fresh read; if the row keeps changing, the
 * erasure fails with a 409 so the erasure job retries it. It never reports a
 * row as erased while the id is still on it (the follow-up C deal-claim rule).
 */
import type { DurableCollection } from './hostExtPersistence.js';
import { OpenwopError } from '../types.js';
import { ERASED_USER_REF } from './subjectErasureRedaction.js';

const MAX_ATTEMPTS = 5;

/**
 * For every row of `tenantId` in `store` whose `fields` hold one of `forms`,
 * set those fields to `ERASED_USER_REF`. Returns the number of rows rewritten.
 * `idOf` must be the collection's own key function.
 *
 * Rows are listed through the store's tenant index by default. A store built
 * without a `tenantOf` (so with no index) but whose keys all start with
 * `${tenantId}::` passes `{ list: 'key-prefix' }` (census wave F: the
 * campaign-brief stores and the campaign version snapshots). Either way each
 * listed row is re-checked on `tenantId` before it is rewritten.
 */
export async function tombstoneSubjectFields<T extends { tenantId: string }>(
  store: DurableCollection<T>,
  idOf: (row: T) => string,
  tenantId: string,
  forms: ReadonlySet<string>,
  fields: readonly (keyof T & string)[],
  opts: { list?: 'tenant-index' | 'key-prefix' } = {},
): Promise<number> {
  if (!tenantId || forms.size === 0) return 0; // fail-closed: never a tenant-wide sweep
  const rewrite = (row: T): T | null => {
    if (row.tenantId !== tenantId) return null;
    let next: T | null = null;
    for (const f of fields) {
      const v = row[f];
      if (typeof v === 'string' && forms.has(v)) next = { ...(next ?? row), [f]: ERASED_USER_REF };
    }
    return next;
  };
  let rewritten = 0;
  const rows = opts.list === 'key-prefix'
    ? await store.listByPrefix(`${tenantId}::`)
    : await store.listForTenantIndexed(tenantId);
  for (const listed of rows) {
    let row: T | null = listed;
    let done = false;
    for (let attempt = 0; attempt < MAX_ATTEMPTS && row; attempt += 1) {
      const next = rewrite(row);
      if (next === null) { done = true; break; } // no longer names the subject
      if (await store.compareAndSwap(row, next)) { rewritten += 1; done = true; break; }
      row = await store.get(idOf(listed));
    }
    if (!done && row) throw new OpenwopError('conflict', 'A row kept changing during erasure; retry the erasure.', 409, {});
  }
  return rewritten;
}
