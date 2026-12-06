/**
 * ADR 1169 — territory deletion hook. A territory is deleted only when its
 * archived model is purged; features that reference a `territoryId` (dealers)
 * register here so the reference is cleared, without territories importing them.
 */
type TerritoriesDeletedHandler = (e: { tenantId: string; orgId: string; territoryIds: readonly string[] }) => Promise<void>;
const handlers = new Map<string, TerritoriesDeletedHandler>();

export function onTerritoriesDeleted(key: string, fn: TerritoriesDeletedHandler): void {
  handlers.set(key, fn);
}

/** Runs every handler; a handler failure propagates, so the purge stays retryable. */
export async function fireTerritoriesDeleted(tenantId: string, orgId: string, territoryIds: readonly string[]): Promise<void> {
  if (territoryIds.length === 0) return;
  for (const h of handlers.values()) await h({ tenantId, orgId, territoryIds });
}
