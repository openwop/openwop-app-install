/**
 * Prompt library (ADR 0116, backlog B6) — a curated, RBAC-gated, shareable,
 * versioned catalog of prompts, insertable into the chat composer via `/prompt`.
 * COMPOSES the existing prompt store (the catalog REFERENCES templates, never
 * copies them), ADR 0013 sharing, ADR 0053/RFC 0027 templates.
 *
 * ALWAYS-ON (ADR 0820 §8.6 / core-audit M8 correction): the `prompts` toggle this header
 * used to describe was removed when the feature graduated (ADR 0134 / 2026-06-24).
 *
 * Core-shrink W2 (ADR 1241 P5, ADR 0820 §8.2): prompts left core for the non-sellable
 * `chat-extras` grouping, and has its toggle back (`prompts`, default ON, so no
 * workspace changes). The id came OFF `RETIRED_TOGGLE_IDS`: leaving it there would
 * delete every stored override of the restored toggle at each boot. Every lane that
 * reaches the library resolves it (ADR 1106 D3.5): the routes through
 * `authorizeOrgScope` (404 when off), the `ctx.features.prompts` surface at the seam,
 * the `prompt` share links through the resolver's `toggleId`, and the RFC 0098
 * `prompt-template` kind through its portability provider. The DSAR eraser and
 * exporter stay registered whatever the toggle says (data outlives the switch).
 *
 * @see docs/adr/0116-prompt-library.md
 */
import type { BackendFeature } from '../types.js';
import { registerPromptLibraryRoutes } from './routes.js';
import { buildPromptSurface } from './promptSurface.js';
import { eraseSubjectPromptEntries, exportSubjectPromptEntries } from './promptLibraryService.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter } from '../../host/subjectExport.js';
import { registerPromptsShareResolvers } from './shareResolver.js';
import { registerPromptsPortabilityProvider } from './portabilityProvider.js';
import { PROMPTS_LABEL } from './routes.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportPromptsData } from './promptLibraryService.js';

export const promptsFeature: BackendFeature = {
  id: 'prompts',
  requiredPacks: ['feature.prompts.nodes'], // NP-HOLE-PROMPTS-1
  registerRoutes: (deps) => {
    registerFeatureDataExporter('prompts', exportPromptsData); // ADR 1227 P5 — read-only workspace export
    registerPromptsShareResolvers(); // core-shrink S2 — this feature owns its share-link resolver(s)
    registerPromptLibraryRoutes(deps);
    registerPromptsPortabilityProvider(); // core-shrink W2 — the RFC 0098 `prompt-template` kind
    // ADR 0993 D6 — DSAR. Registered here (runs for every feature at boot) so a
    // tenant's library is erasable whatever else is configured.
    registerSubjectEraser(eraseSubjectPromptEntries);
    registerSubjectExporter(exportSubjectPromptEntries, { mirrors: ['eraseSubjectPromptEntries'] });
  },
  // ADR 0116 Phase 4 — the ctx.features.prompts workflow surface (toggle-gated at the seam).
  surface: { id: 'prompts', build: buildPromptSurface },
  // Core-shrink W2 (ADR 1241) — the toggle that lets the library leave core and be
  // switched off live. Default ON (ADR 1106 D3.4). The id is spelled literally
  // (= PROMPTS_TOGGLE) so gen-distribution's toggle catalog, which reads string
  // literals only, sees it.
  toggleDefault: {
    id: 'prompts',
    label: PROMPTS_LABEL,
    description:
      'A shared library of prompts for your organizations: save a prompt once, share it with your team or by link, and insert it in chat with its /p- command. Turn OFF to hide the library page and the chat commands, refuse its routes, share links and workflow reads, and leave prompts out of exports; saved prompts are kept.',
    category: 'Chat',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'prompts',
  },
};
