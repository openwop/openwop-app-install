/**
 * Where a content type's fields are shown (ADR 1367 D4).
 *
 * Changing a type can empty a page. `cms` owns the pages and `entities` owns the type;
 * neither imports the other. A feature that shows records registers how to find its uses,
 * and the type editor asks here before it saves. A finder that fails fails the save: "no
 * page uses this" must never be a guess.
 */
export interface EntityFieldUse {
  orgId: string;
  id: string;
  title: string;
  /** Field keys this page's own settings name. */
  fields: string[];
}
type UseFinder = (tenantId: string, typeName: string) => Promise<EntityFieldUse[]>;

const finders = new Map<string, UseFinder>();
export function registerEntityUseFinder(id: string, find: UseFinder): void {
  finders.set(id, find);
}
export async function entityFieldUses(tenantId: string, typeName: string): Promise<EntityFieldUse[]> {
  return (await Promise.all([...finders.values()].map((find) => find(tenantId, typeName)))).flat();
}
