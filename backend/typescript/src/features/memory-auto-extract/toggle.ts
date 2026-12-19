/**
 * Core-shrink W2 (ADR 1241 P5, user decision U2) — the toggle memory auto-extraction
 * got back when it left core with Personal Memory for `chat-extras`.
 *
 * Extraction runs only while BOTH toggles are on for the person's workspace: this
 * feature's, and `profile-memory`'s, because Personal Memory's Memory tab is where the
 * consent switch lives and where a learned fact is reviewed and deleted. With that tab
 * hidden, extraction would write notes the person can neither see nor stop. This check
 * is the runtime guard: the dependency is declared for the BUILD only
 * (`buildRequires: ['profile-memory']`, merge chain T16), so Personal Memory can be
 * switched off while this is on, and extraction then skips (`feature-off`).
 */
import { resolveOne } from '../../host/featureToggles/service.js';
import { getToggleDefault } from '../../host/featureToggles/registry.js';

/** The toggle id (= the feature id), default ON. `feature.ts` spells it literally. */
export const MEMORY_AUTO_EXTRACT_TOGGLE = 'memory-auto-extract';
export const MEMORY_AUTO_EXTRACT_LABEL = 'Learn from my chats';
/** Personal Memory's toggle id (a string, so this feature imports nothing of it). */
const PROFILE_MEMORY_TOGGLE = 'profile-memory';

/** One toggle for this subject. A toggle with no registered default is not a switch that
 *  can be off (the `host/featureSurfaces.ts` rule): every boot registers both with their
 *  features, so this only happens for a caller that never booted the registry. */
async function toggleOn(id: string, subject: { tenantId: string; userId: string }): Promise<boolean> {
  if (!getToggleDefault(id)) return true;
  return (await resolveOne(id, subject))?.enabled === true;
}

/** Whether the extraction lane may run for this person in this workspace. */
export async function extractionFeatureOn(tenantId: string, userId: string): Promise<boolean> {
  const subject = { tenantId, userId };
  const [own, memory] = await Promise.all([toggleOn(MEMORY_AUTO_EXTRACT_TOGGLE, subject), toggleOn(PROFILE_MEMORY_TOGGLE, subject)]);
  return own && memory;
}
