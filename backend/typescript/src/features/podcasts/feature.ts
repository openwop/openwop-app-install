/**
 * Multi-speaker AI podcasts (ADR 0086) — a NotebookLM-style audio-overview studio
 * built entirely by COMPOSING existing seams (notebooks + Documents + Media +
 * Connections + the executor run model + scheduler + chat), never forking them
 * (MEMORY.md no-parallel-architecture law). The feature owns only two reusable
 * config entities (EpisodeProfile + SpeakerProfile) and a thin PodcastEpisode
 * tracking record; the executor RUN of the `podcasts.generate` workflow is the real
 * state machine.
 *
 * Differentiator vs NotebookLM's fixed two-host format: 1–4 configurable speakers,
 * each with its own voice + persona.
 *
 * All three FeatureModule faces ship (ADR 0014): the REST routes, the
 * `ctx.features.podcasts` workflow surface, and the `feature.podcasts.{nodes,agents}`
 * packs. The synthesize node rides RFC 0105 (`ctx.callSpeechSynthesizer`) — Accepted
 * and wired on this host (`aiProviders.speechSynthesis: supported`).
 *
 * Tenant-bucketed, OFF by default (a shared B2B audio-generation surface). Wired by
 * appending to BACKEND_FEATURES (features/index.ts) — zero core edits.
 *
 * @see docs/adr/0086-multi-speaker-podcasts.md
 */

import type { BackendFeature } from '../types.js';
import { podcastsBuiltinWorkflows, podcastsIngestRoleMap, PODCASTS_INGEST_ID } from './generateWorkflow.js';
import { registerWorkflowsFeature } from '../../host/workflowFeatureGate.js';
import { registerPodcastsRoutes } from './routes.js';
import { registerPodcastsAgentTools } from './agentTools.js';
import { buildPodcastsSurface } from './surface.js';
import { PODCASTS_AI_INGEST_TOGGLE } from './podcastsAccess.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportPodcastsData } from './podcastsService.js';

export const podcastsFeature: BackendFeature = {
  id: 'podcasts',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('podcasts', exportPodcastsData); // ADR 1227 P5 — read-only workspace export
    // ADR 0820 §7 / G6 — this feature OWNS its chain-backed workflows (registered
    // in `features/index.ts`): every launch resolves 'podcasts' (toggle + plan).
    registerWorkflowsFeature([...podcastsBuiltinWorkflows.map((w) => w.workflowId), PODCASTS_INGEST_ID], 'podcasts');
    // CFP-1 (blocker B1) — the Podcast Producer's real chat tools (list / produce),
    // the ADR 0308 D2 feature-registered-builtin seam: process-wide + inert until
    // the producer pack allowlists the ids; per-tenant toggle + org-access honesty
    // lives inside each tool's run(). `produce` shares the POST /episodes predicate.
    registerPodcastsAgentTools({ storage: deps.storage, hostSuite: deps.hostSuite });
    registerPodcastsRoutes(deps);
  },
  // ctx.features.podcasts (ADR 0014) — read the cast/show-format profiles + the
  // episode being generated, and the one write-back the pipeline's nodes make to
  // record outline/transcript Document refs + the ordered synthesized clips.
  surface: { id: 'podcasts', build: buildPodcastsSurface },
  toggleDefault: {
    id: 'podcasts',
    label: 'Podcasts',
    description:
      'Turn a research notebook into a multi-speaker narrated audio episode. Define reusable show-format and cast profiles (1–4 speakers, each with a voice + persona), then generate an episode: an executor run drafts an outline + a multi-speaker transcript (Documents), voices each turn via the speech-synthesis adapter, and assembles the ordered audio clips.',
    category: 'Studio',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'podcasts',
  },
  // ADR 0562 P3 — the AI ingest lane (uploaded audio → transcript → drafted title,
  // description and chapters → a person approves → the episode). A sub-capability,
  // OFF until the user turns it on; the parent `podcasts` toggle is checked as well.
  extraToggleDefaults: [{
    id: PODCASTS_AI_INGEST_TOGGLE,
    label: 'Podcasts: bring in recorded audio',
    description:
      'Bring an episode you recorded elsewhere into Podcasts by uploading its audio. A run transcribes it with your workspace\'s AI provider and drafts a title, a description and chapters; nothing is saved to the episode until a person approves the draft, and publishing stays a separate step. Uploads only: no audio is fetched from outside links. A sub-capability of Podcasts.',
    category: 'Studio',
    status: 'off',
    bucketUnit: 'tenant',
    salt: PODCASTS_AI_INGEST_TOGGLE,
  }],
  // ADR 0562 P3b — the ingest chain, resolved by its stable id from the chain pack
  // (the pack is the whole definition; this restores output roles only, ADR 1020 D7).
  chainBackedWorkflows: [podcastsIngestRoleMap],
  requiredPacks: [
    // The generation pipeline (outline / transcript / synthesize (RFC 0105) / mix /
    // select-content over ctx.features.{podcasts,notebooks,documents}).
    'feature.podcasts.nodes',
    // The optional Podcast Producer agent (chat-drivability = agent + nodes, ADR 0058).
    'vendor.openwop-app.podcasts.agents',
  ],
};
