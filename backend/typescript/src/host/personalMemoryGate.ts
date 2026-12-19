/**
 * Core-shrink W2 (ADR 1241 P5; user decision 2026-12-17, "Personal Memory OFF means
 * OFF") — whether a person's own memory (`user:<id>`, ADR 0041/0042) may be recalled
 * from or written to by an agent in this workspace.
 *
 * The `profile-memory` toggle decides. It fails CLOSED: OFF for the tenant, a toggle
 * read that throws, and a build without the feature (no registered toggle default)
 * all answer false. Nothing is deleted while it is off: the notes stay stored, and the
 * person can still list and erase them (`features/profile-memory/routes.ts`).
 *
 * The id is a string, so the host imports nothing of the feature package.
 */
import { resolveOne } from './featureToggles/service.js';
import { getToggleDefault } from './featureToggles/registry.js';

/** Personal Memory's toggle id (= the feature id). */
export const PERSONAL_MEMORY_TOGGLE = 'profile-memory';

/** True only when Personal Memory is composed in this build and ON for this person here. */
export async function personalMemoryEnabled(tenantId: string, userId: string): Promise<boolean> {
  if (!getToggleDefault(PERSONAL_MEMORY_TOGGLE)) return false;
  try {
    return (await resolveOne(PERSONAL_MEMORY_TOGGLE, { tenantId, userId }))?.enabled === true;
  } catch {
    return false;
  }
}
