// Ambient types for the untyped feature node packs (plain `.mjs`, no `.d.ts`
// shipped) so the node-smoke tests can import them under `tsc --noEmit` with a
// literal specifier (which vitest resolves statically) and WITHOUT a suppression.
declare module '*feature.csm.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>
  >;
}
// PROBE-DOC-2 (WF-DOC-1) — the fork-idempotency witness imports the real handler.
declare module '*feature.documents.nodes/index.mjs' {
  export function generateFromTemplate(ctx: unknown): Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>;
}
// ADR 0411 P3 — the generate-reel node smoke test imports the real handler.
declare module '*feature.creative-briefs.nodes/index.mjs' {
  export function generateReel(ctx: unknown): Promise<{ status: string; outputs?: Record<string, unknown> }>;
}
declare module '*vendor.myndhyve.ads-image-generate/index.mjs' {
  export function adsImageGenerate(ctx: unknown): Promise<{ status: string; outputs?: Record<string, unknown> }>;
}
// UX_UPGRADE-cad R2 (CAD2-B1) — the render node's normalizer silently dropped
// three editable solid fields; this is the declaration its regression test uses.
// ADR 1251 — the twin3d render node (cases in artifact-created-emission.test.ts).
declare module '*feature.twin3d.nodes/index.mjs' {
  export function render(ctx: { inputs: Record<string, unknown> }): Promise<{
    status: string;
    outputs: { artifact: { artifactTypeId: string; title: string; payload: { view: unknown; scenario: unknown } } };
  }>;
}
// ADR 1251 — node facts derived from the vendored openflow3d twin schema.
declare module '*feature.twin3d.nodes/twinSchemaFacts.mjs' {
  export const OPENFLOW3D: { version: string; commit: string };
  export const NODE_KINDS: readonly string[];
  export const VIEW_KEYS: readonly string[];
  export const ARTIFACT_TYPES: readonly string[];
}
declare module '*feature.cad.nodes/index.mjs' {
  export function render(ctx: unknown): Promise<{
    status: string;
    outputs: { solidCount: number; artifact: { artifactTypeId: string; payload: { solids: unknown[] } } };
  }>;
}
declare module '*feature.forms.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>
  >;
}
declare module '*feature.consent.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>
  >;
}
declare module '*feature.analytics.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>
  >;
}
declare module '*feature.assistant.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>
  >;
}
declare module '*feature.email.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>
  >;
}
declare module '*feature.comments.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>
  >;
}
declare module '*feature.marketplace.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>
  >;
}
declare module '*feature.priority-matrix.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>
  >;
}
declare module '*feature.insights-suite.nodes/index.mjs' {
  type InsightsNodeResult = { status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } };
  export const nodes: Record<string, (ctx: unknown) => Promise<InsightsNodeResult>>;
  // ADR 1102 D2/D3 — the brief, the empty-draft check and the fence copy that
  // `insights-recognition-brief.test.ts` pins to `host/untrustedContent.ts`.
  export function recognitionBrief(ctx: unknown): Promise<InsightsNodeResult>;
  export function draftCheck(ctx: unknown): Promise<InsightsNodeResult>;
  export function defangWordFence(s: string): string;
  export function defangAngleFence(s: string): string;
  export function fenceBlock(content: string, sourceLabel: string): string;
  export const FENCE_PATTERNS: { ANGLE_FENCE: string; WORD_FENCE: string };
  export function rowSubject(row: Record<string, unknown>): string;
}
declare module '*feature.strategy.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>
  >;
}
declare module '*feature.interactive-artifacts.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>
  >;
}
declare module '*feature.brand.nodes/index.mjs' {
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>>;
  // ADR 0891 D5 — pinned to the host's wrapForLLMPrompt by the brand promptCatalogParity test.
  export function fenceContent(text: string): string;
}
declare module '*feature.campaign-brief.nodes/index.mjs' {
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>>;
  // XCH-CB-3 (round 2) — the bounded-repair regression executes the node directly.
  export function generateKernel(ctx: unknown): Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>;
  // CB-UNTRUSTED-1 (#6142) — the fence copy, byte-pinned to host/untrustedContent.
  export function defangWordFence(s: string): string;
  export function defangAngleFence(s: string): string;
  export function fenceBlock(content: string, sourceLabel: string): string;
  export const FENCE_PATTERNS: { ANGLE_FENCE: string; WORD_FENCE: string };
  // ADR 1270 (copy bank) — the table the host's hookBankService pins.
  export const COPY_BANK_FORMATS: string[];
  export const COPY_BANK_MAX_CHARS: Record<string, number>;
  export const COPY_BANK_DEFAULT_COUNTS: Record<string, number>;
  export const COPY_BANK_MAX_PER_FORMAT: number;
}
declare module '*feature.campaign-channels.nodes/index.mjs' {
  // GEN-03 strict grounding — the claim walkers the parity test compares.
  export function claimTextsOf(draft: unknown, channel: string, strict?: boolean): string[];
  export function strictClaimFields(draft: unknown, channel: string): Array<{ obj: Record<string | number, unknown>; key: string | number }>;
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>>;
  // CMP-05 — the offer-term check the generation QA test calls directly.
  export function offerTermIssues(texts: string[], offer: unknown): Array<{ code: string; found: string[] }>;
  // QA-CODE-5 — exported for the table↔schema parity test.
  export const CHANNEL_SPEC: Record<string, { system: string; schema: Record<string, unknown>; itemsKey: string | null }>;
  // BRD-04 — what the brand did not do for a draft (null when it did both, or no brand).
  export function brandNotApplied(
    brief: { brandId?: string } | null | undefined, voiceMissing: string | null | undefined, complianceReport: unknown,
  ): { flag: { voice?: string; checked: boolean }; issues: Array<{ dimension: string; severity: string; code: string; reason?: string; description: string }> } | null;
  // GEN-05 / GEN-02 — nodes the tests call directly with a stand-in ctx.
  export function contentQualityCheck(ctx: unknown): Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>;
  export function publishLandingPage(ctx: unknown): Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>;
}
// The channel pack's generated copy of the content rules (host/contentRules is the source).
declare module '*feature.campaign-channels.nodes/contentRules.generated.mjs' {
  export const SOCIAL_LINK_LENGTH: Record<string, number>;
}
// The channel pack's copy of the untrusted fence, byte-pinned to host/untrustedContent.
declare module '*feature.campaign-channels.nodes/untrustedFence.mjs' {
  export function defangWordFence(s: string): string;
  export function defangAngleFence(s: string): string;
  export function fenceBlock(content: string, sourceLabel: string): string;
  export const FENCE_PATTERNS: { ANGLE_FENCE: string; WORD_FENCE: string };
}
/** ADR 1154 D8: the launch run's nodes, called directly with a stand-in ctx. */
declare module '*feature.campaign-autopilot.nodes/index.mjs' {
  type NodeOut = { status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string; [k: string]: unknown } };
  export function launchCheck(ctx: unknown): Promise<NodeOut>;
  export function launchAds(ctx: unknown): Promise<NodeOut>;
  export function launchPages(ctx: unknown): Promise<NodeOut>;
  export function launchEmails(ctx: unknown): Promise<NodeOut>;
  export function markActive(ctx: unknown): Promise<NodeOut>;
  export const nodes: Record<string, (ctx: unknown) => Promise<NodeOut>>;
}
declare module '*feature.campaign-orchestration.nodes/index.mjs' {
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>>;
}
declare module '*feature.campaign-ops.nodes/index.mjs' {
  export function fenceContent(text: string): string;
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>>;
}
declare module '*feature.campaign-connectors.nodes/index.mjs' {
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>>;
}
declare module '*feature.webinars.nodes/index.mjs' {
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>>;
}
declare module '*feature.creative-video.nodes/index.mjs' {
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>>;
}
declare module '*feature.campaign-journeys.nodes/index.mjs' {
  type Ctx = Record<string, unknown>;
  type Out = { status: string; outputs?: Record<string, unknown>; error?: { code?: string; message?: string } };
  export function enroll(ctx: Ctx): Promise<Out>;
  export function eligibility(ctx: Ctx): Promise<Out>;
  // ADR 0955 P0 — the one per-channel check.
  export function channelEligibility(ctx: Ctx): Promise<Out>;
  // ADR 0955 P2 — the send window timer and the journey SMS send.
  export function nextSendWindow(ctx: Ctx): Promise<Out>;
  export function sendSms(ctx: Ctx): Promise<Out>;
  export function sendTime(ctx: Ctx): Promise<Out>;
  export function smsSegments(text: string):
    | { kind: 'counted'; segments: number }
    | { kind: 'unavailable'; reason: 'segmenter_unavailable' | 'grapheme_too_large' };
  export function engagement(ctx: Ctx): Promise<Out>;
  export function frequencyGate(ctx: Ctx): Promise<Out>;
  export function segmentMembers(ctx: Ctx): Promise<Out>;
  export function segmentWinbackPlan(ctx: Ctx): Promise<Out>;
  // w38 — the CDP-E holdout split node (cdp-journey-split-node.test.ts imports it unsuppressed).
  export function split(ctx: Ctx): Promise<Out>;
  // ADR 1254 D2 — the journey wait (up to 365 days).
  export function wait(ctx: Ctx): Promise<Out>;
  export const nodes: Record<string, (ctx: Ctx) => Promise<Out>>;
}
declare module '*feature.campaign-intel.nodes/index.mjs' {
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>>;
}
declare module '*feature.destination-sync.nodes/index.mjs' {
  type Ctx = Record<string, unknown>;
  type Out = { status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } };
  export function prepare(ctx: Ctx): Promise<Out>;
  export function prepareOnward(ctx: Ctx): Promise<Out>;
  export const nodes: Record<string, (ctx: Ctx) => Promise<Out>>;
}
declare module '*vendor.myndhyve.market-intel-shift-detect/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>
  >;
}
declare module '*feature.recommendations.nodes/index.mjs' {
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>>;
}
declare module '*feature.promotions.nodes/index.mjs' {
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>>;
}
declare module '*feature.discovery.nodes/index.mjs' {
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>>;
}
declare module '*feature.funnels.nodes/index.mjs' {
  export const nodes: Record<
    string,
    (ctx: unknown) => Promise<{ status: string; outputs: Record<string, unknown> }>
  >;
}
// ADR 0596 (`WFAWF-11`) — the AI Workflow Author's node pack was executed by NO
// test in the repo, which is how the success-with-empty `draft` (`WFAC-2`)
// shipped. `test/workflow-author-node-pack.test.ts` drives the real handlers.
declare module '*feature.workflow-author.nodes/index.mjs' {
  type WfaResult = {
    status: 'success' | 'failed';
    outputs?: Record<string, unknown>;
    error?: { code?: string; message?: string; details?: unknown };
  };
  export function draft(ctx: unknown): Promise<WfaResult>;
  export function validate(ctx: unknown): Promise<WfaResult>;
  export function persist(ctx: unknown): Promise<WfaResult>;
  export function get(ctx: unknown): Promise<WfaResult>;
  export const nodes: Record<string, (ctx: unknown) => Promise<WfaResult>>;
}
// ADR 0603 (`DEBT-POD-1`) — nothing in the repo imported the podcasts generation
// pipeline, which is how the DESTRUCTIVE `mix` write (`PODC-1`) and the six
// success-with-empty returns (`PODC-2`) shipped unseen.
// `test/podcasts-generation-pipeline.test.ts` drives the real handlers.
declare module '*feature.podcasts.nodes/index.mjs' {
  type PodResult<O> = {
    status: 'success' | 'failed';
    outputs?: O;
    error?: { code?: string; message?: string; details?: unknown };
  };
  export function selectContent(ctx: unknown): Promise<PodResult<{ context: string }>>;
  export function outline(ctx: unknown): Promise<PodResult<{ outline: string }>>;
  export function transcript(ctx: unknown): Promise<PodResult<{ turns: Array<{ speaker: string; text: string; segment?: number }> }>>;
  // ADR 0562 P2 — the outline segment parse (parity-pinned to the backend copy) and the turn schema.
  export function parseOutlineSegments(text: unknown): string[];
  export function transcriptTurnSchema(segmentCount: number): Record<string, unknown>;
  export function synthesize(ctx: unknown): Promise<PodResult<{ clips: Array<Record<string, unknown>> }>>;
  export function mix(ctx: unknown): Promise<PodResult<{ clipCount: number; audioMediaRef: string }>>;
  // ADR 0562 P3 — the ingest lane (uploaded audio) and its one draft schema.
  export const INGEST_LIMITS: Readonly<{ transcriptMax: number; titleMax: number; descriptionMax: number; chaptersMax: number; chapterTitleMax: number }>;
  export const INGEST_DRAFT_SCHEMA: Readonly<Record<string, unknown>>;
  export function validateIngestDraft(value: unknown): { draft: { title: string; description: string; chapters: string[] }; reason?: undefined } | { reason: string; draft?: undefined };
  export function ingestTranscribe(ctx: unknown): Promise<PodResult<{ transcript: string }>>;
  export function ingestDraft(ctx: unknown): Promise<PodResult<{ draft: { title: string; description: string; chapters: string[] } }>>;
  export function ingestApply(ctx: unknown): Promise<PodResult<{ title: string; chapterCount: number; transcriptDocRef: string; outlineDocRef: string }>>;
  export function ingestApprovalKey(draft: { title: string; description: string; chapters: string[] }, transcript: string): string;
  export const nodes: Record<string, (ctx: unknown) => Promise<PodResult<Record<string, unknown>>>>;
}
// TST-OAT-1 — the notebooks pack, under test in notebooks-nodes, notebooks-ingest-nodes
// and notebooks-node-typed-failures (they used an `@ts-expect-error` import).
declare module '*feature.notebooks.nodes/index.mjs' {
  // Each node's SUCCESS outputs, as `packs/feature.notebooks.nodes/index.mjs` returns them.
  // `outputs` is optional because a failed node returns none.
  type NbResult<O> = {
    status: 'success' | 'failed';
    outputs?: O;
    error?: { code?: string; message?: string; details?: unknown };
  };
  type Cited = { documentId: string };
  export function ask(ctx: unknown): Promise<NbResult<{ augmentedPrompt: string; citations: Cited[]; contexts: Array<Record<string, unknown>> }>>;
  export function search(ctx: unknown): Promise<NbResult<{ hits: Cited[] }>>;
  export function readSource(ctx: unknown): Promise<NbResult<{ empty: boolean; messages: Array<{ role: string; content: string }>; revision?: unknown }>>;
  export function storeSummary(ctx: unknown): Promise<NbResult<{ stored: boolean }>>;
  export function writeTransformation(ctx: unknown): Promise<NbResult<{ written: boolean; documentId: string; title: string }>>;
  export function transcribeSource(ctx: unknown): Promise<NbResult<{ empty: boolean; transcript: string }>>;
  export function fetchYoutubeSource(ctx: unknown): Promise<NbResult<{ empty: boolean; transcript: string; source: 'captions' | 'stt' }>>;
  export function ingestSource(ctx: unknown): Promise<NbResult<{ ingested: boolean; sourceId: string; title: string }>>;
  export function listNotebooks(ctx: unknown): Promise<NbResult<{ notebooks: unknown[] }>>;
  export function getNotebook(ctx: unknown): Promise<NbResult<{ notebook: unknown }>>;
  export function listSourcesNode(ctx: unknown): Promise<NbResult<{ sources: unknown[] }>>;
  export function listNotesNode(ctx: unknown): Promise<NbResult<{ notes: unknown[] }>>;
  export function mcpAddSource(ctx: unknown): Promise<NbResult<{ written: boolean; declined?: boolean; sourceId?: string }>>;
  export function mcpCreateNote(ctx: unknown): Promise<NbResult<{ created: boolean; declined?: boolean }>>;
  export const nodes: Record<string, (ctx: unknown) => Promise<NbResult<Record<string, unknown>>>>;
  const _default: typeof nodes;
  export default _default;
}
// ADR 0114 — the code-exec node's honest-off / HITL-gate tests import the real handler.
declare module '*feature.code-exec.nodes/index.mjs' {
  export function run(ctx: unknown): Promise<{ status: string; outputs: { exitCode: number; stdout: string; stderr: string; declined?: boolean; artifact: { artifactTypeId: string; contentTrust: string; payload: { stdout: string } } } }>;
}
// ADR 0269 / CDP-G — the zero-dep collection SDK (plain ESM) under test in cdp-collect-sdk.test.ts.
declare module '*sdk/cdpCollectSdk.mjs' { type R = { status: number; ok: boolean; body: unknown }; export function createCdpClient(opts?: { baseUrl?: string; token?: string; fetchImpl?: (url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; ok: boolean; json(): Promise<unknown> }> }): { collect(eventType: string, payload: Record<string, unknown>): Promise<R>; collectBatch(events: { eventType: string; payload: Record<string, unknown> }[]): Promise<R>; resolveIdentity(type: string, value: string): Promise<unknown>; registerSchema(eventType: string, schema: Record<string, unknown>): Promise<R> }; }
// ADR 0889 WF-EV-11 — the agent-eval run-suite node, under test in adr0889-evals-run-suite-node.test.ts.
declare module '*feature.evals.nodes/index.mjs' {
  type Out = { status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } };
  export function runSuite(ctx: unknown): Promise<Out>;
  export const nodes: Record<string, (ctx: unknown) => Promise<Out>>;
}
declare module '*feature.computer-use.nodes/index.mjs' {
  // ADR 0894 CU2CD-1 — the decide node is driven directly by the session-authority test.
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>>;
}

/** ADR 0954: pure deadline exports at the untyped CRM pack boundary. */
declare module '*feature.crm.nodes/index.mjs' {
  export function addBusinessMinutes(start: number, minutes: number, timezone?: string, weeklyHours?: Array<{ day: number; start: string; end: string }>): number;
  export function slaDeadline(context: { inputs: { sla: { firstTouchMinutes: number; assignedAt: string } | null } }): Promise<{ outputs: { hasSla: boolean; slaDeadline?: string; slaEscalateAt?: string; slaReportAt?: string } }>;
}
// EXP-09 — the experiments pack's nodes, checked for the split-watch node.
declare module '*feature.experiments.nodes/index.mjs' {
  export const nodes: Record<string, (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code: string; message: string } }>>;
}
