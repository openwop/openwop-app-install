/**
 * Content-kernel key grammar + namespace resolution (ADR 0386), used by both
 * entitiesService and taxonomyService (kept here so the two services never
 * import each other).
 *
 * Core-shrink W2c (ADR 1241 P5, user decision U4): moved from
 * `features/entities/common.ts` with the rest of the kernel. The kernel must not
 * import a feature package (ADR 1176), so the project lookup that used to be a
 * direct `projects` import is a seam: the projects feature registers it
 * (`registerContentProjectLookup`). Unregistered, a non-root namespace is refused
 * as not found (fail closed). The entity locale context stays with the entities
 * product (`features/entities/common.ts`).
 */
import { OpenwopError } from '../../types.js';

const NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;

/** Normalize + validate an immutable machine name (slug). */
export function normalizeTypeName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!NAME_RE.test(name)) {
    throw new OpenwopError(
      'validation_error',
      'Type `name` must be a slug: start with a letter, then letters/digits/`_`/`-`, max 64 chars.',
      400,
      { field: 'name' },
    );
  }
  return name;
}

/** Does project `projectId` exist in `tenantId`? Registered by the projects feature. */
export type ContentProjectLookup = (tenantId: string, projectId: string) => Promise<boolean>;
let projectLookup: ContentProjectLookup | null = null;

/** The ADR 0046 project owner registers its existence check here (one owner; a
 *  second registration replaces the first). */
export function registerContentProjectLookup(fn: ContentProjectLookup): void {
  projectLookup = fn;
}

export const projectKeyOf = (projectId: string | undefined): string => projectId ?? '';

/**
 * Resolve an optional project namespace against the SINGLE project owner
 * (ADR 0046). 404 on a missing/cross-tenant project — no existence leak.
 */
export async function requireProjectNamespace(tenantId: string, projectId: string | undefined): Promise<string> {
  if (projectId === undefined || projectId === '') return '';
  if (!projectLookup || !(await projectLookup(tenantId, projectId))) {
    throw new OpenwopError('not_found', 'Project not found.', 404, { projectId });
  }
  return projectId;
}
