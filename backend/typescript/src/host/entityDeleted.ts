/**
 * ADR 1188 — the ONE call every bespoke delete seam makes once its own cascade
 * has finished: `afterEntityDeleted(collection, tenantId, id)`.
 *
 * A leaf module on purpose (no imports): the seams that call it (the workflow
 * registry, access control, CRM, commerce, roster, connections, conversations,
 * campaigns) sit low in the import graph, and the delete engine behind it reads
 * the whole data catalog. Importing the engine from the registry directly would
 * close a cycle through the orphan scan's chain-backed workflow resolver
 * (`workflowRevisions` registers a deletion hook at module load). The engine
 * registers itself here when it loads (`host/deleteEngine.ts`).
 *
 * Never throws and never blocks the delete: with no listener it does nothing.
 */
export type EntityDeletedListener = (collection: string, tenantId: string | undefined, id: string) => void;

let listener: EntityDeletedListener | null = null;

/** The delete engine's registration (one listener; a re-registration replaces it). */
export function setEntityDeletedListener(fn: EntityDeletedListener | null): void {
  listener = fn;
}

/**
 * Report a completed delete. `collection` is the deleted row's catalog
 * namespace (`crm:contact`, `access-orgs`, `wfreg`, …); `tenantId` undefined
 * means a global delete (a registry workflow with no known owner).
 */
export function afterEntityDeleted(collection: string, tenantId: string | undefined, id: string): void {
  if (!listener) return;
  try { listener(collection, tenantId, id); } catch { /* compare mode must never affect a delete */ }
}
