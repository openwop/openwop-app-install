/**
 * Feature ↔ demo-seed coverage projection (DG-SEED-5).
 *
 * "A feature shipped without demo data" was invisible: nothing tied the
 * `EXAMPLE_DATA_SEEDERS` registry to the feature registry, so a new toggled
 * feature could ship with an empty demo surface and no one would notice. This
 * projection makes it review-visible — `test/seed-coverage.test.ts` fails when a
 * toggled feature is neither seeded by the demo program NOR explicitly
 * acknowledged as intentionally demo-data-free below. Adding a feature then
 * forces a decision: give it a `demo-*` seeder (add its toggle to
 * `DEMO_FEATURE_TOGGLE_IDS`) or record WHY it needs none here.
 *
 * Scope: only features that declare a `toggleDefault` — the always-on substrate
 * (users/profiles/orgs/media/agents…) is seeded unconditionally by the base
 * seeders and has no toggle to gate on.
 */

import { BACKEND_FEATURES } from '../features/index.js';
import { DEMO_FEATURE_TOGGLE_IDS } from './demoProvision.js';

const SEEDED = new Set<string>(DEMO_FEATURE_TOGGLE_IDS);

/**
 * Toggle ids of features that legitimately ship NO demo data — plumbing,
 * operator/inspector surfaces, cross-cutting runtime behavior, or capabilities
 * whose "data" is produced by using the app rather than seeded. Keep the reason
 * terse; the point is that the exclusion was a decision, not an oversight.
 */
export const ACKNOWLEDGED_UNSEEDED: Readonly<Record<string, string>> = {
  'campaign-playbooks':
    'ADR 0959 stores an agency’s own published methods and approved client installations. A fabricated method or rollout would misrepresent client configuration and approval history; the library intentionally starts empty until an agency authors a real playbook.',
  'campaign-autopilot':
    'ADR 0961 has no entity store: its preflight reads the existing campaign, brief and workflow data, and launch starts a real drafting run. Those underlying campaign surfaces already have demo data; seeding a launch would manufacture active orchestration rather than a static example.',
  experiments:
    'Decide-mode experiments (ADR 0949 P2a) — a verdict is a statistical claim about REAL traffic. Seeding exposures and conversions would fabricate a winner (or an SRM halt) the product would then present as evidence, and a seeded locked plan would sit unlaunchable on a page with no visitors. The legacy CMS demo experiment (demoContentMarketingSeed) already shows the surface.',
  'claude-code':
    'Claude Code pairing (ADR 0785) — every row is a REAL credential ceremony: a paired device row points at a live developer key, and a pairing row is a ten-minute device-code exchange. Seeding either would mint working keys for a fabricated machine (a credential nobody holds) or leave expired codes that age out within a day. A demo pairs a real companion in under a minute.',
  'work-selection':
    'ranked work selection (ADR 0534) — the feature PERSISTS NOTHING. The ranking is recomputed per heartbeat pass from live card fields (priority, dueAt, age, blockerNote); there is no store, no table and no KV namespace to seed. What a demo needs is richer KANBAN cards, which the kanban seeders own — see DATA-ASSESSMENT-work-loop-0534-0535.md SEED-WL-1.',
  'agent-author':
    'describe-to-create authoring (ADR 0514) — the feature PRODUCES agents; its data is whatever a user authors by using it, and an authored agent lands DISABLED pending human review. Seeding fake authored agents would fabricate the artifact the feature exists to demonstrate, and they would sit disabled anyway. The demo roster is already populated by the base agent seeders.',
  'channel-ingress': 'channels into chat (ADR 1042) — every conversation is created by a VERIFIED message from a live Telegram/Slack/Discord/WhatsApp connection or a registered relay device, from a sender the owner approved; a demo seed would fabricate outsiders\' messages and approvals the tenant never had',
  whatsapp: 'official BSP messaging channel (ADR 0394) — sends require a live Twilio connection + a bound WhatsApp number + recipient opt-in; no tenant demo entity to seed',
  webinars: 'Zoom webinar connector (ADR 0404) — marketing-events + attendance activities are INGESTED from a live Zoom OAuth connection (registration/attend/no-show webhooks + report sync); a demo seed would fabricate webinar events + fake registrant attendance the tenant never ran',
  'creative-video': 'AI avatar video provider (ADR 0404) — generations require a live HeyGen-class connection + count against the metered (default-OFF) video budget; produced assets land in the (seeded) media library from real jobs, so there is no standalone demo entity to seed',
  'computer-use': 'agent browser sessions (ADR 0418) — sessions are live provider-driven trajectories with human approval gates; a seeded fake trajectory would fabricate an execution record that never ran',
  'app-builder.deploy': 'governed deployment (ADR 0424) — deployments are live provider actions against operator infrastructure; a seeded fake deployment record would fabricate an audit trail for a deploy that never ran',
  'service-desk.widget': 'public widget ticketing (ADR 0422 P5) — visitor threads are live anonymous sessions against a published intake key; nothing to seed',
  'service-desk': 'support tickets (ADR 0422) — tickets are live customer conversations attached to CRM contacts; a seeded fake thread would fabricate customer messages nobody sent (the seeded CRM contacts/activities cover the demo story)',
  bi: 'semantic metric catalog (ADR 0417) — system metrics ship as in-code definitions (never stored rows) and measure the ALREADY-seeded kernel entities (deals/products/companies), so a separate BI demo seed would duplicate the source-data seeds',
  'settings-shell': 'the consolidated personal-settings surface (ADR 0396) — per-user prefs, no tenant demo entity to seed',
  operations: 'operator admin console (ADR 0395) — read panels over live operational state (webhook queue, trigger deliveries, DLQ, readiness); no tenant demo entity to seed',
  // Runtime behavior — "data" is produced by using the app, nothing to seed.
  'chat-autotitle': 'runtime chat behavior — no persisted demo entity',
  'multi-tab-chat': 'runtime chat UI behavior — no data',
  'builder-pair': 'ADR 0773 — pairing context + suggestions are per-conversation, 24 h, created by a live Architect turn; seeding one would be a fake suggestion on a real canvas',
  accessibility: 'authored-content a11y (ADR 0363) — alt text/checks ride EXISTING media/cms/document content; no standalone demo entity to seed',
  'tool-output-compaction': 'runtime tool-output behavior — no data',
  'agent-clarification': 'runtime agent behavior (a paused turn asks a person) — its only rows are a live run\'s interrupts and checkpoints, which a seed cannot fabricate',
  'scene-composer': 'it stores nothing of its own: each picture is a media library image (ADR 1383), and a demo one would need a paid image call',
  'workspace-sso': "a workspace's own SAML provider (ADR-1345): a connection needs a real provider's address and certificate, and seeding one would open a sign-in nobody asked for",
  'twin-recall': 'runtime memory recall — no seeded corpus',
  // ADR 0820 §8 — these five regained a toggle (always-on → sellable). None owns seedable rows:
  'chat-widget': 'a widget config is a per-site embed (allowed origins + agent binding); seeded configs would point at origins nobody owns. A demo creates one in the chat-deployment console in seconds',
  'code-exec': 'a sandbox runner with no stored rows — each run is ephemeral output in the artifact workbench',
  'evals': 'online-eval judge settings ride workflows; eval sets are authored per workflow, and the showcase/demo workflows carry none to seed against',
  'model-router': 'routing rules are per-tenant config over the providers THAT tenant advertises; a seeded rule would name providers a demo tenant has not configured',
  // Core-shrink Wave 1 (ADR 1241) — regained a toggle to leave core for `governance`.
  'goals': 'a goal is a standing objective a person sets for their own agent, and it can arm a scheduled continuation that runs real agent turns; a seeded goal would invent intent and could fire turns nobody asked for, so the list starts empty',
  'agent-deployments': 'a deployment record is a promotion decision about a real installed agent version (with its eval run and approver); seeding one would fabricate a release history, and an agent with no records already shows its installed version active on `stable`',
  // Core-shrink W1c (ADR 1241) — regained a toggle to leave core for `agents`.
  'task-deck': 'a read-only projection over the workspace\'s own runs with no store of its own; it shows whatever runs the demo seeders already create, and seeding runs for it would fabricate run history',
  'interactive-artifacts': 'the Visualizer draws artifacts into a conversation from a person\'s own request; a seeded artifact would invent a chat turn nobody had, and the charts other features produce already show the renderers',
  // Core-shrink W2 (ADR 1241 P5) — regained a toggle to leave core for `chat-extras`.
  'chat-export': 'export and import act on a person\'s own conversations: a download is generated on request and an import is a file the person brings, so there is no stored row of its own to seed',
  'conversation-search': 'a read-only lexical search over the conversations already stored, with no index or store of its own; it finds whatever conversations the demo seeders create',
  // Core-shrink W3 (w3ch, ADR 1241 P5) — regained a toggle to leave core for `team-collaboration`.
  channels: 'a channel is a room people create and talk in; a seeded one would fabricate colleagues\' messages and memberships the workspace never had. No demo seeder creates channels today, so turning the toggle on shows the same empty rail with its New channel prompt',
  // Core-shrink W2 (w2a2, ADR 1241 P5) — regained a toggle to leave core for `chat-extras`.
  prompts: 'the org prompt library (ADR 0116) holds prompts a team authored and chose to share; a seeded entry would fabricate a colleague\'s authored prompt. The page\'s My prompts tab already shows the bundled sample templates on a demo host',
  'profile-memory': 'a person\'s own notes and documents about themselves (ADR 0041/0042), written by that person; a seeded note would put words in a real user\'s mouth. The demo agents\' memory is seeded by the agent seeders, which this feature does not own',
  'memory-auto-extract': 'per-user, opt-in learning from that person\'s own chats (ADR 0982): a seeded grant would opt someone in without their consent, and a seeded learned fact would claim they said something they never did',
  // Core-shrink W4 (w4b, ADR 1241 U13) — regained a toggle to leave core for `chat-extras`.
  'intent-ledger': 'a mission contract is a decision a conversation\'s owner approves, and an approved one narrows the tools the assistant may use there; a seeded mission would fabricate that approval and silently restrict a demo chat. Every conversation already offers the Mission button with a draft-from-this-conversation start',
  // Core-shrink Wave 1 (ADR 1241 P5, 2026-12-16) — regained a toggle to leave core.
  'structured-handoffs': 'an approval handoff is one person asking a named teammate to decide a live pending review, and a card is posted when real work reaches a person; a seeded handoff would invent a request and a note nobody wrote',
  'manual-tests': 'the steward\'s own QA runner: a run is one tester\'s pass/fail verdicts and notes, so a seeded run would report test results nobody produced',
  'scheduled-agent-chats': 'a schedule fires real managed-key agent turns on a cron; seeding one would burn platform tokens for a fabricated user (ADR 0821 cost class high)',
  // Core-shrink W1b (ADR 1241) — the operator consoles gained a toggle to leave core
  // for the non-sellable `operator-console` grouping. Each edits one host-global row:
  'heartbeat-admin': 'host-global operator setting for the autonomous loop (one row, no tenant); a seeded row would switch the loop on or off for the whole installation',
  'managed-tier-admin': 'host-global operator choice of the free-tier provider (one row, no tenant); a seeded row would move every keyless user onto a provider the operator never chose',
  'runtime-posture': 'a live read of Cloud Run; its only writes are audited change requests, which a seed would fabricate',
  // Core-shrink W2c (ADR 1241) — regained a toggle to leave core for `leadership`.
  'team-intent-ledger': 'a ledger records one project\'s accepted charter, decisions and owner; a seeded ledger would invent decisions nobody took and an owner nobody chose, and the Ledger tab already shows a start-the-ledger state on every demo project',
  voice: 'runtime voice chat — no seeded transcript',
  'chat-deployment': 'operator config (embed/deploy a chat) — not tenant demo data',
  'realtime-collab': 'runtime CRDT sync transport (ADR 0335/0359, all canvas types, OFF) — collaboration sessions are runtime state, no persisted demo entity',
  'workflow-collab': 'builder multiplayer over the same runtime transport (ADR 0481, OFF) — rooms are runtime state; the workflow head remains the seeded/authored entity',
  // Creative authoring tools — content is user-authored, not seeded.
  'canvas-packs': 'editors for pack-declared canvas types (ADR 0310 Phase D) — canvases are user-authored from chat artifacts; demo seeders do not install third-party packs',
  entities: 'headless content-modeling (ADR 0386) — content types + records are tenant-authored modelling artifacts; a demo seed would fabricate a domain the tenant never defined',
  environments: 'config promotion/rollback (ADR 0387) — snapshots + promotions are operator-authored config-version artifacts (like feature toggles themselves); no tenant business demo data to seed',
  'commerce-connect': 'two-sided Stripe Connect marketplace (ADR 0385) — seller onboarding requires live/sandbox Stripe Connect credentials (operator-gated); a demo seed cannot mint Connect accounts',
  docs: 'product-docs surface (ADR 0392) — docs are OPERATOR/product-authored CMS pages published to the public /docs tier + a managed KB collection; tenant demo data would fabricate product documentation (revisit if ADR 0392 grows its own doc seeder)',
  cad: 'creative tool — user-authored CAD',
  drawings: 'creative tool — user-authored drawings',
  notebooks: 'creative tool — user-authored notebooks',
  podcasts: 'creative tool — user-authored podcasts',
  slides: 'creative tool — user-authored slides',
  'document-editor': 'creative tool — user-authored rich-text documents (canvas.document, ADR 0334)',
  'campaign-studio': 'creative surface over the (seeded) campaign features',
  // Operator / infrastructure / registry surfaces.
  'custom-domains': 'operator infra config — no tenant demo data',
  'developer-tools': 'gated dev inspectors — no business data',
  marketplace: 'pack registry surface — not tenant demo data',
  'ui-plugins': 'plugin infra — operator surface',
  'knowledge-sync': 'BYOK connector sync — no credential minting / seed',
  // Derived / self-populating analytics.
  'campaign-intel': 'derived attribution/pacing — self-populates from campaign activity',
  // ADR 0953 P0 — posts are drafted by people or by campaign-channels runs (P3); a
  // seeded post would read as a real scheduled post to a real account.
  'social-publishing': 'user-authored posts to the org\'s own social accounts — no demo data',
  // ADR 0599 — this exemption used to read "derived insights — self-populates".
  // Nothing populated and nothing COULD: all three chains died `invalid_config`
  // at their first node from the ADR 0082 rebuild until ADR 0599. A coverage
  // exemption granted on a false premise is a hole with a note on it. The
  // exemption still stands — the feature genuinely has no seedable store, its
  // results ARE run outputs — but the reason is now the true one.
  'insights-suite': 'no store to seed — results are run outputs (runs/artifacts/notifications), never persisted rows',
  'usage-analytics': 'derived usage metrics — self-populates',
  // Collaboration primitives populated by use.
  comments: 'collaboration primitive — populated by use',
  // Billing = the tenant\'s OWN SaaS plan, not demo business data.
  billing: 'tenant SaaS billing — not demo business data',
  // Campaign plumbing whose user-facing siblings ARE seeded (brief/orchestration).
  'campaign-channels': 'campaign channel plumbing — siblings seeded (brief/orchestration)',
  campaigns: 'campaigns umbrella — seeded via campaign-brief/orchestration',
  // Always-on substrate seeded by a base (non-toggle-gated) seeder.
  orgs: 'org seeded by demo-people (always-on substrate, not toggle-gated)',
  // Owned by another program's demo-data effort.
  funnels: 'owned by the funnel-migration program (ADR 0293–0297); demo data is that program\'s job',
};

export interface SeedCoverageRow {
  featureId: string;
  toggleId: string;
  /** Seeded by a `demo-*` seeder (its toggle is in `DEMO_FEATURE_TOGGLE_IDS`). */
  seeded: boolean;
  /** Deliberately demo-data-free, with the recorded reason. */
  acknowledged: boolean;
  reason?: string;
}

/** One row per toggled feature, sorted by toggle id. */
export function buildSeedCoverage(): SeedCoverageRow[] {
  // ADR 1031 — a feature may declare its own coverage on `BackendFeature.demo`
  // (an adopter's feature cannot edit the two lists above). Declared-on-feature
  // counts exactly like listed-here.
  const seeded = new Set([...SEEDED, ...BACKEND_FEATURES.flatMap((f) => [...(f.demo?.enableToggles ?? [])])]);
  return BACKEND_FEATURES.filter((f) => f.toggleDefault)
    .map((f) => {
      const toggleId = f.toggleDefault!.id;
      const reason = Object.prototype.hasOwnProperty.call(ACKNOWLEDGED_UNSEEDED, toggleId)
        ? ACKNOWLEDGED_UNSEEDED[toggleId]
        : f.demo?.unseededReason;
      const acknowledged = reason !== undefined;
      return {
        featureId: f.id,
        toggleId,
        seeded: seeded.has(toggleId),
        acknowledged,
        ...(acknowledged ? { reason } : {}),
      };
    })
    .sort((a, b) => a.toggleId.localeCompare(b.toggleId));
}

/** Toggle ids that are neither seeded nor acknowledged — the review-visible gap. */
export function uncoveredFeatureToggles(): string[] {
  return buildSeedCoverage()
    .filter((r) => !r.seeded && !r.acknowledged)
    .map((r) => r.toggleId);
}
