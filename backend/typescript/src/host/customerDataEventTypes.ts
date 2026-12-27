/**
 * ADR 1282 (ANL-01) — a seam the CDP feature fills with its registered event types
 * (latest version of each), so the analytics event list can show them read-only
 * without importing the CDP feature. Unset (CDP not registered) lists nothing.
 */
export type CustomerDataTypesLister = (tenantId: string) => Promise<Array<{ eventType: string; version: number }>>;

let lister: CustomerDataTypesLister | null = null;

export function registerCustomerDataEventTypes(fn: CustomerDataTypesLister | null): void { lister = fn; }

/** `null` when the CDP registry could not be read (the caller says so); `[]` when unset. */
export async function customerDataEventTypes(tenantId: string): Promise<Array<{ eventType: string; version: number }> | null> {
  if (!lister) return [];
  try { return await lister(tenantId); } catch { return null; }
}
