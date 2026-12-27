/**
 * Campaign Studio GEN-05 — the checks a channel draft went through, by name.
 *
 * The generate step of a channel chain (`feature.campaign-channels.nodes.generate`)
 * records a quality report and a brand compliance report beside the draft. No
 * screen read them by name, so a reviewer could approve a draft without seeing
 * that a claim had no source or that the brand was never checked. This is the
 * ONE read that turns those recorded reports into five named checks, each with a
 * state, for the channel's newest recorded run.
 *
 * It reports what the run recorded and nothing else: it re-runs no check, calls
 * no model and writes nothing. A check that did not run is `not-checked`, and a
 * check that does not apply to the channel is `not-applicable`; neither is ever
 * drawn as a pass. Finding text is the run's own wording (English), kept as
 * recorded.
 *
 * States: `pass`, `warn` (a finding that does not stop the draft), `fail` (an
 * error-level finding), `not-checked`, `not-applicable`, `info`.
 */
import type { Storage } from '../../storage/storage.js';
import { knowledgeRefKey, readableKnowledgeTitles } from '../../host/knowledgePassages.js';
import type { SubjectCaller } from '../../host/subjectAccess.js';
import { readCampaignRunTag } from './campaignRunTag.js';
import type { CampaignChannel, MarketingCampaign } from './types.js';
import { reviewDraftItems, type DraftItem } from '../campaign-brief/draftVerdicts.js';
import { labelsShape, type ChannelLabels } from '../campaign-brief/channelLabels.js';

export const CHANNEL_CHECK_NAMES = ['claims', 'duplicates', 'reading-level', 'length', 'brand'] as const;
export type ChannelCheckName = (typeof CHANNEL_CHECK_NAMES)[number];
export type ChannelCheckState = 'pass' | 'warn' | 'fail' | 'not-checked' | 'not-applicable' | 'info';

export interface ChannelCheckFinding { severity: 'error' | 'warning' | 'info'; text: string; items?: string[]; suggestion?: string }
/** KNO-06 (ADR 1286) — one factual claim of the draft, by source number. `cited`: the
 *  sources its markers name. `matched`: the sources whose text states it. */
export interface ClaimEvidence { claim: string; verdict: 'supported' | 'miscited' | 'unsupported' | 'uncited'; cited: number[]; matched: number[] }
/** A source a claim names. A source the viewer may not open, or that the run did not
 *  identify, is `unavailable` and carries nothing but its number. */
export type ClaimSource =
  | { n: number; collectionId: string; documentId: string; chunkIndex: number; fingerprint: string; headingPath?: string[]; pageNumber?: number; title?: string }
  | { n: number; unavailable: true };
export interface ChannelCheck {
  name: ChannelCheckName; state: ChannelCheckState; findings: ChannelCheckFinding[]; detail?: Record<string, string | number>;
  /** KNO-06 — on the claims check only, when the run recorded them. */
  evidence?: ClaimEvidence[]; sources?: ClaimSource[];
}

export type ChannelChecksRead =
  | { status: 'ok'; channel: CampaignChannel; runId: string; checkedAt?: string; score?: number; passes?: boolean; contentMissing: boolean; checks: ChannelCheck[];
    /** ADR-1347 D2 — the draft's items, each with the verdict it has now. */
    items: DraftItem[];
    /** ADR 1347 D4 — what the draft was written for (absent: no labels). */
    labels?: ChannelLabels }
  /** `no-run`: no run recorded for the channel. `run-missing`: the recorded run is
   *  gone or is not this campaign's. `not-generated`: the run has no finished
   *  draft step yet (or it failed). `skipped`: the brief does not enable the channel. */
  | { status: 'none'; channel: CampaignChannel; reason: 'no-run' | 'run-missing' | 'not-generated' | 'skipped'; runId?: string };

/** Channels whose drafts hold variants the duplicate check compares. */
const VARIANT_CHANNELS: ReadonlySet<CampaignChannel> = new Set<CampaignChannel>(['ad_variants', 'social_posts', 'email_sequence', 'sms']);
/** Channels with per-field platform length limits on record. `sms` (ADR 1347 D9):
 *  every text passed the host's segment ceiling before it could reach review. */
const LIMIT_CHANNELS: ReadonlySet<CampaignChannel> = new Set<CampaignChannel>(['ad_variants', 'social_posts', 'sms']);
const FINDINGS_MAX = 20;
const EVIDENCE_MAX = 60;
const VERDICTS: ReadonlySet<string> = new Set(['supported', 'miscited', 'unsupported', 'uncited']);
const ID = /^[\w.:-]{1,128}$/;
const ITEMS_MAX = 5;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const sev = (v: unknown): ChannelCheckFinding['severity'] => (v === 'error' || v === 'warning' || v === 'info' ? v : 'warning');

interface Issue { dimension: string; code: string; finding: ChannelCheckFinding }

function issuesOf(report: unknown): Issue[] {
  const raw = isObj(report) && Array.isArray(report.issues) ? report.issues : [];
  const out: Issue[] = [];
  for (const i of raw) {
    if (!isObj(i) || !str(i.description)) continue;
    const list = Array.isArray(i.claims) ? i.claims : Array.isArray(i.pairs) ? i.pairs : [];
    const items = list.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).filter((x) => x.length > 0).slice(0, ITEMS_MAX);
    out.push({
      dimension: str(i.dimension) || str(i.category), code: str(i.code),
      finding: { severity: sev(i.severity), text: str(i.description), ...(items.length > 0 ? { items } : {}), ...(str(i.suggestion) ? { suggestion: str(i.suggestion) } : {}) },
    });
  }
  return out;
}

const sourceNumbers = (v: unknown): number[] => (Array.isArray(v) ? [...new Set(v.filter((n): n is number => Number.isSafeInteger(n) && n >= 1 && n <= 100))].sort((a, b) => a - b) : []);

/** KNO-06 — the claims the run recorded with their source numbers, and each source
 *  they name, as recorded. A malformed entry is dropped, never guessed. */
function claimEvidenceOf(quality: Record<string, unknown> | null, outputs: Record<string, unknown>): { evidence: ClaimEvidence[]; sources: ClaimSource[] } | null {
  const raw = quality && Array.isArray(quality.claimEvidence) ? quality.claimEvidence : null;
  if (!raw) return null;
  const evidence: ClaimEvidence[] = [];
  for (const e of raw) {
    if (!isObj(e) || !str(e.claim) || !VERDICTS.has(str(e.verdict))) continue;
    evidence.push({ claim: str(e.claim).slice(0, 200), verdict: str(e.verdict) as ClaimEvidence['verdict'], cited: sourceNumbers(e.cited), matched: sourceNumbers(e.matched) });
    if (evidence.length >= EVIDENCE_MAX) break;
  }
  const named = new Set(evidence.flatMap((e) => [...e.cited, ...e.matched]));
  const recorded = new Map<number, ClaimSource>();
  for (const s of Array.isArray(outputs.sources) ? outputs.sources : []) {
    if (!isObj(s) || !Number.isSafeInteger(s.n) || !named.has(s.n as number)) continue;
    const ok = ID.test(str(s.collectionId)) && ID.test(str(s.documentId)) && Number.isSafeInteger(s.chunkIndex) && (s.chunkIndex as number) >= 0 && /^[0-9a-f]{8}$/.test(str(s.fingerprint));
    if (!ok) continue;
    const headingPath = Array.isArray(s.headingPath) ? s.headingPath.filter((h): h is string => typeof h === 'string').map((h) => h.slice(0, 120)).slice(0, 6) : [];
    recorded.set(s.n as number, {
      n: s.n as number, collectionId: str(s.collectionId), documentId: str(s.documentId), chunkIndex: s.chunkIndex as number, fingerprint: str(s.fingerprint),
      ...(headingPath.length > 0 ? { headingPath } : {}), ...(Number.isSafeInteger(s.pageNumber) ? { pageNumber: s.pageNumber as number } : {}),
    });
  }
  const sources = [...named].sort((a, b) => a - b).map((n): ClaimSource => recorded.get(n) ?? { n, unavailable: true });
  return { evidence, sources };
}

/** The worst finding decides: an error fails, anything else warns, none passes. */
function stateOf(findings: readonly ChannelCheckFinding[]): 'pass' | 'warn' | 'fail' {
  if (findings.some((f) => f.severity === 'error')) return 'fail';
  return findings.length > 0 ? 'warn' : 'pass';
}

/** Pure: the five named checks from one generate step's recorded outputs. */
export function foldChannelChecks(channel: CampaignChannel, outputs: Record<string, unknown>): { checks: ChannelCheck[]; contentMissing: boolean; checkedAt?: string; score?: number; passes?: boolean } {
  const quality = isObj(outputs.qualityReport) ? outputs.qualityReport : null;
  const compliance = isObj(outputs.complianceReport) ? outputs.complianceReport : null;
  const draft = isObj(outputs.draft) ? outputs.draft : {};
  const q = issuesOf(quality);
  const of = (dimension: string): ChannelCheckFinding[] => q.filter((i) => i.dimension === dimension).map((i) => i.finding).slice(0, FINDINGS_MAX);

  // 1. Claims. With no quality report nothing was checked.
  const verdicts = quality && Array.isArray(quality.claimVerdicts) ? quality.claimVerdicts.filter(isObj) : null;
  const count = (v: string): number => (verdicts ?? []).filter((x) => x.verdict === v).length;
  const claims: ChannelCheck = !quality
    ? { name: 'claims', state: 'not-checked', findings: [] }
    : {
      name: 'claims', state: stateOf(of('factCheck')), findings: of('factCheck'),
      // `sources`: each claim was compared with the retrieved passages.
      // `citations-only`: no passages were kept, so only a missing citation is seen.
      detail: verdicts
        ? { basis: 'sources', supported: count('supported'), unsupported: count('unsupported'), uncited: count('uncited') }
        : { basis: 'citations-only' },
      ...(claimEvidenceOf(quality, outputs) ?? {}),
    };

  // 2. Duplicates: only channels that hold variants are compared.
  const duplicates: ChannelCheck = !quality
    ? { name: 'duplicates', state: 'not-checked', findings: [] }
    : !VARIANT_CHANNELS.has(channel) ? { name: 'duplicates', state: 'not-applicable', findings: [] }
      : { name: 'duplicates', state: stateOf(of('variety')), findings: of('variety') };

  // 3. Reading level is a measurement, never a pass or a fail.
  const r = quality && isObj(quality.readability) ? quality.readability : null;
  const reading: ChannelCheck = r && str(r.band) && typeof r.score === 'number'
    ? { name: 'reading-level', state: 'info', findings: [], detail: { band: str(r.band), score: r.score } }
    : { name: 'reading-level', state: 'not-checked', findings: [] };

  // 4. Length. A platform whose limits were not checked makes the whole check
  //    `not-checked` unless something already failed: "passed" would be untrue.
  const lengthFindings = [...of('charLimit'), ...of('length')].slice(0, FINDINGS_MAX);
  const unchecked = q.some((i) => i.dimension === 'charLimit' && i.code === 'limits_not_checked');
  const lengthState: ChannelCheckState = !quality ? 'not-checked'
    : stateOf(lengthFindings) === 'fail' ? 'fail'
      : unchecked ? 'not-checked'
        : lengthFindings.length > 0 ? 'warn'
          : LIMIT_CHANNELS.has(channel) ? 'pass' : 'not-applicable';
  const length: ChannelCheck = { name: 'length', state: lengthState, findings: quality ? lengthFindings : [] };

  // 5. Brand. No compliance report means the draft was not checked against the
  //    brand: `not-checked` when the brief names a brand (the step flags it on the
  //    draft), `not-applicable` when it names none.
  const brandFlag = isObj(draft.brandNotApplied) ? draft.brandNotApplied : null;
  const voiceFindings = of('brand');
  const complianceFindings = issuesOf(compliance).map((i) => i.finding).slice(0, FINDINGS_MAX);
  let brand: ChannelCheck;
  if (compliance) {
    const failed = compliance.passesThreshold === false || compliance.hasBannedPhrase === true;
    const findings = [...complianceFindings, ...voiceFindings].slice(0, FINDINGS_MAX);
    brand = {
      name: 'brand', state: failed ? 'fail' : stateOf(findings) === 'pass' ? 'pass' : 'warn', findings,
      ...(typeof compliance.deterministicScore === 'number' ? { detail: { score: compliance.deterministicScore } } : {}),
    };
  } else if (brandFlag || voiceFindings.length > 0) {
    brand = { name: 'brand', state: 'not-checked', findings: voiceFindings };
  } else {
    brand = { name: 'brand', state: quality ? 'not-applicable' : 'not-checked', findings: [] };
  }

  return {
    checks: [claims, duplicates, reading, length, brand],
    contentMissing: q.some((i) => i.dimension === 'completeness'),
    ...(quality && str(quality.checkedAt) ? { checkedAt: str(quality.checkedAt) } : {}),
    ...(quality && typeof quality.overallScore === 'number' ? { score: quality.overallScore } : {}),
    ...(quality && typeof quality.passesThreshold === 'boolean' ? { passes: quality.passesThreshold } : {}),
  };
}

/** The newest recorded draft step's outputs for a channel. The caller has authorized
 *  the campaign. Shared by the checks below and ADS-14's upload files. */
export type ChannelOutputsRead =
  | { status: 'ok'; runId: string; outputs: Record<string, unknown> }
  | { status: 'none'; reason: 'no-run' | 'run-missing' | 'not-generated' | 'skipped'; runId?: string };
export async function readChannelOutputs(storage: Storage, campaign: MarketingCampaign, channel: CampaignChannel): Promise<ChannelOutputsRead> {
  const entry = campaign.channelState?.[channel];
  if (!entry) return { status: 'none', reason: 'no-run' };
  const run = await storage.getRun(entry.runId);
  // The run must be this tenant's AND tagged with this campaign: a recorded id
  // is never enough to read another campaign's draft.
  let tagged = false;
  try { tagged = !!run && readCampaignRunTag(run.metadata)?.campaignId === campaign.id; } catch { tagged = false; }
  if (!run || run.tenantId !== campaign.tenantId || !tagged) return { status: 'none', reason: 'run-missing', runId: entry.runId };
  // The LATEST completion of the draft step (a retry within the run re-completes it).
  let outputs: Record<string, unknown> | null = null;
  for (const e of await storage.listEvents(run.runId)) {
    if (e.type !== 'node.completed' || !e.nodeId || !(e.nodeId === 'generate' || e.nodeId.endsWith('_generate'))) continue;
    const o = (e.payload as { outputs?: unknown } | undefined)?.outputs;
    if (isObj(o)) outputs = o;
  }
  if (!outputs) return { status: 'none', reason: 'not-generated', runId: run.runId };
  if (outputs.skipped === true) return { status: 'none', reason: 'skipped', runId: run.runId };
  return { status: 'ok', runId: run.runId, outputs };
}

/**
 * KNO-06 (ADR 1286) — a claim's sources as the VIEWER may see them: a document the
 * knowledge base lets this caller read keeps its reference and gains its current title;
 * any other becomes `unavailable`, with nothing but its number. A caller with no person
 * sees every source as unavailable. Asked of the knowledge base through the host seam.
 */
export async function sourcesForViewer(tenantId: string, orgId: string, caller: SubjectCaller, sources: readonly ClaimSource[]): Promise<ClaimSource[]> {
  const refs = sources.flatMap((s) => ('unavailable' in s ? [] : [{ collectionId: s.collectionId, documentId: s.documentId }]));
  const titles = caller.subject ? await readableKnowledgeTitles(tenantId, orgId, caller, refs) : new Map<string, string>();
  return sources.map((s) => {
    if ('unavailable' in s) return s;
    const title = titles.get(knowledgeRefKey(s));
    return title === undefined ? { n: s.n, unavailable: true as const } : { ...s, title };
  });
}

/** The checks of the channel's newest recorded run. The caller has authorized the
 *  campaign; `caller` decides which cited sources are named (KNO-06). */
export async function readChannelChecks(storage: Storage, campaign: MarketingCampaign, channel: CampaignChannel, caller: SubjectCaller = {}): Promise<ChannelChecksRead> {
  const read = await readChannelOutputs(storage, campaign, channel);
  if (read.status === 'none') return { status: 'none', channel, reason: read.reason, ...(read.runId ? { runId: read.runId } : {}) };
  const folded = foldChannelChecks(channel, read.outputs);
  const checks = await Promise.all(folded.checks.map(async (c) => (c.sources ? { ...c, sources: await sourcesForViewer(campaign.tenantId, campaign.orgId, caller, c.sources) } : c)));
  const items = await reviewDraftItems(campaign.tenantId, campaign.orgId, channel, read.outputs.draft);
  // ADR 1347 D4 — what the draft was written for, so a rejected item's bank line carries it.
  const draft = read.outputs.draft;
  const labels = labelsShape(isObj(draft) ? draft.labels : undefined);
  return { status: 'ok', channel, runId: read.runId, ...folded, checks, items, ...(labels && Object.keys(labels).length > 0 ? { labels } : {}) };
}
