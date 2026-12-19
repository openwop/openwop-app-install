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
import { readCampaignRunTag } from './campaignRunTag.js';
import type { CampaignChannel, MarketingCampaign } from './types.js';

export const CHANNEL_CHECK_NAMES = ['claims', 'duplicates', 'reading-level', 'length', 'brand'] as const;
export type ChannelCheckName = (typeof CHANNEL_CHECK_NAMES)[number];
export type ChannelCheckState = 'pass' | 'warn' | 'fail' | 'not-checked' | 'not-applicable' | 'info';

export interface ChannelCheckFinding { severity: 'error' | 'warning' | 'info'; text: string; items?: string[]; suggestion?: string }
export interface ChannelCheck { name: ChannelCheckName; state: ChannelCheckState; findings: ChannelCheckFinding[]; detail?: Record<string, string | number> }

export type ChannelChecksRead =
  | { status: 'ok'; channel: CampaignChannel; runId: string; checkedAt?: string; score?: number; passes?: boolean; contentMissing: boolean; checks: ChannelCheck[] }
  /** `no-run`: no run recorded for the channel. `run-missing`: the recorded run is
   *  gone or is not this campaign's. `not-generated`: the run has no finished
   *  draft step yet (or it failed). `skipped`: the brief does not enable the channel. */
  | { status: 'none'; channel: CampaignChannel; reason: 'no-run' | 'run-missing' | 'not-generated' | 'skipped'; runId?: string };

/** Channels whose drafts hold variants the duplicate check compares. */
const VARIANT_CHANNELS: ReadonlySet<CampaignChannel> = new Set<CampaignChannel>(['ad_variants', 'social_posts', 'email_sequence']);
/** Channels with per-field platform length limits on record. */
const LIMIT_CHANNELS: ReadonlySet<CampaignChannel> = new Set<CampaignChannel>(['ad_variants', 'social_posts']);
const FINDINGS_MAX = 20;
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

/** The checks of the channel's newest recorded run. The caller has authorized the campaign. */
export async function readChannelChecks(storage: Storage, campaign: MarketingCampaign, channel: CampaignChannel): Promise<ChannelChecksRead> {
  const read = await readChannelOutputs(storage, campaign, channel);
  if (read.status === 'none') return { status: 'none', channel, reason: read.reason, ...(read.runId ? { runId: read.runId } : {}) };
  return { status: 'ok', channel, runId: read.runId, ...foldChannelChecks(channel, read.outputs) };
}
