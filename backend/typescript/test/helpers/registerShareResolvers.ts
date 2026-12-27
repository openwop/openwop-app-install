/**
 * Core-shrink S2 — service-level tests (no `createApp`) that mint or resolve a
 * share link of a FEATURE-owned type must register that feature's resolver, the
 * way its `feature.ts` does at boot. Sharing's own `conversation` and
 * `collab_invite` need nothing: importing `sharingService` registers them.
 */
import { registerAppBuilderShareResolvers } from '../../src/features/app-builder/shareResolver.js';
import { registerCampaignOpsShareResolvers } from '../../src/features/campaign-ops/shareResolver.js';
import { registerCmsShareResolvers } from '../../src/features/cms/shareResolver.js';
import { registerReleaseShareResolver } from '../../src/features/cms/releasePreview.js';
import { registerCommerceShareResolvers } from '../../src/features/commerce/shareResolver.js';
import { registerCreativeBriefsShareResolvers } from '../../src/features/creative-briefs/shareResolver.js';
import { registerCrmShareResolvers } from '../../src/features/crm/shareResolver.js';
import { registerDocumentsShareResolvers } from '../../src/features/documents/shareResolver.js';
import { registerKbShareResolvers } from '../../src/features/kb/shareResolver.js';
import { registerPromptsShareResolvers } from '../../src/features/prompts/shareResolver.js';
import { registerSlidesShareResolvers } from '../../src/features/slides/shareResolver.js';
import { registerToggleDefault } from '../../src/host/featureToggles/registry.js';
import { promptsFeature } from '../../src/features/prompts/feature.js';

/** Every feature-owned share resolver of the default distribution. */
export function registerDefaultShareResolvers(): void {
  registerAppBuilderShareResolvers();
  registerCampaignOpsShareResolvers();
  registerCmsShareResolvers();
  registerReleaseShareResolver();
  registerCommerceShareResolvers();
  registerCreativeBriefsShareResolvers();
  registerCrmShareResolvers();
  registerDocumentsShareResolvers();
  registerKbShareResolvers();
  registerPromptsShareResolvers();
  // Core-shrink W2 (ADR 1241) — the `prompt` resolver gates on the `prompts` toggle, which
  // the feature registers with it at boot. The other gated types' features were already
  // toggled before S2, and their tests register (or override) their own toggles.
  registerToggleDefault(promptsFeature.toggleDefault!);
  registerSlidesShareResolvers();
}
