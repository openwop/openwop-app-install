/**
 * ADR 1347 D4 (GEN-04) — the labels a channel draft can be written for: one persona,
 * a buyer stage, a pain and a tone. Each is CLOSED:
 *
 * - `personaId`: one of the brief's personas that its client owns;
 * - `buyerStage`: one of `BUYER_STAGES`;
 * - `pain`: copied from a persona's pain points (from THAT persona when one is named);
 * - `tone`: the brief kernel's tone or one of its channel tones, or one of six fixed tones.
 *
 * One options read and one parser. The brief context hands the options to the generate
 * node, which refuses a value outside them before any model call; the start and retry
 * routes and the campaign chat tool parse through `parseChannelLabels` with the same
 * options (`campaign-orchestration/channelRetry.ts` `campaignLabelOptions`). Pains and
 * brief tones are text a person typed: the node fences them, never puts them in an
 * instruction line.
 */
import { BUYER_STAGES, type BuyerStage, type CampaignBrief, type Persona } from './types.js';
import { getPersona } from './personaService.js';

/** The six tones any brief may ask for, beside its own. */
export const CHANNEL_TONES = ['professional', 'friendly', 'confident', 'playful', 'urgent', 'empathetic'] as const;

/** The longest pain or tone carried as a label (a persona's pain point is longer only
 *  when it is not usable as a label anyway). */
export const LABEL_TEXT_MAX = 200;

export interface ChannelLabelPersona { id: string; name: string; role: string; pains: string[] }
export interface ChannelLabelOptions {
  personas: ChannelLabelPersona[];
  stages: readonly BuyerStage[];
  tones: string[];
}
export interface ChannelLabels { personaId?: string; buyerStage?: BuyerStage; pain?: string; tone?: string }
export type ChannelLabelRefusal = 'persona_not_in_brief' | 'stage_unknown' | 'pain_not_in_brief' | 'tone_unknown' | 'invalid';
export type ChannelLabelParse = { ok: true; labels: ChannelLabels } | { ok: false; field: keyof ChannelLabels; reason: ChannelLabelRefusal };

const clean = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
const usable = (v: string): boolean => v.length > 0 && v.length <= LABEL_TEXT_MAX;

function uniq(values: readonly string[]): string[] {
  const seen = new Set<string>();
  return values.filter((v) => (seen.has(v) ? false : (seen.add(v), true)));
}

/** The options of a brief whose personas are already read (the brief context has them). */
export function channelLabelOptionsFrom(brief: Pick<CampaignBrief, 'kernel'>, personas: readonly Persona[]): ChannelLabelOptions {
  const kernel = brief.kernel;
  const briefTones = kernel ? [clean(kernel.tone), ...Object.values(kernel.channelTones ?? {}).map(clean)] : [];
  return {
    personas: personas.map((p) => ({ id: p.id, name: p.name, role: p.role ?? '', pains: uniq((p.painPoints ?? []).map(clean).filter(usable)) })),
    stages: BUYER_STAGES,
    tones: uniq([...briefTones.filter(usable), ...CHANNEL_TONES]),
  };
}

/** The options of a brief: only the personas its own client owns, in the brief's order. */
export async function channelLabelOptions(tenantId: string, brief: Pick<CampaignBrief, 'orgId' | 'personaIds' | 'kernel'>): Promise<ChannelLabelOptions> {
  const rows = await Promise.all(brief.personaIds.map((id) => getPersona(tenantId, id)));
  return channelLabelOptionsFrom(brief, rows.filter((p): p is Persona => p !== null && p.orgId === brief.orgId));
}

/**
 * Parse labels from a request body or a tool call against a brief's options. An absent
 * or empty value is no label. Anything else must be one of the options, exactly, or the
 * whole set is refused with the field and the reason: nothing is guessed or trimmed into
 * a match.
 */
export function parseChannelLabels(raw: { personaId?: unknown; buyerStage?: unknown; pain?: unknown; tone?: unknown }, options: ChannelLabelOptions): ChannelLabelParse {
  const labels: ChannelLabels = {};
  const given = (v: unknown): boolean => v !== undefined && v !== null && v !== '';
  if (given(raw.personaId)) {
    if (typeof raw.personaId !== 'string' || !options.personas.some((p) => p.id === raw.personaId)) return { ok: false, field: 'personaId', reason: 'persona_not_in_brief' };
    labels.personaId = raw.personaId;
  }
  if (given(raw.buyerStage)) {
    const stage = options.stages.find((s) => s === raw.buyerStage);
    if (!stage) return { ok: false, field: 'buyerStage', reason: 'stage_unknown' };
    labels.buyerStage = stage;
  }
  if (given(raw.pain)) {
    if (typeof raw.pain !== 'string') return { ok: false, field: 'pain', reason: 'invalid' };
    const from = labels.personaId ? options.personas.filter((p) => p.id === labels.personaId) : options.personas;
    if (!from.some((p) => p.pains.includes(raw.pain as string))) return { ok: false, field: 'pain', reason: 'pain_not_in_brief' };
    labels.pain = raw.pain;
  }
  if (given(raw.tone)) {
    if (typeof raw.tone !== 'string' || !options.tones.includes(raw.tone)) return { ok: false, field: 'tone', reason: 'tone_unknown' };
    labels.tone = raw.tone;
  }
  return { ok: true, labels };
}

/** The shape check for labels that arrive with a stored line (a bank row carries what its
 *  draft was written for). The values were checked when the draft was written; here only
 *  their form is, so a row never holds an unknown stage or unbounded text. */
export function labelsShape(raw: unknown): ChannelLabels | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).some((k) => !['personaId', 'buyerStage', 'pain', 'tone'].includes(k))) return null;
  const out: ChannelLabels = {};
  if (r.personaId !== undefined) {
    if (typeof r.personaId !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(r.personaId)) return null;
    out.personaId = r.personaId;
  }
  if (r.buyerStage !== undefined) {
    const stage = BUYER_STAGES.find((s) => s === r.buyerStage);
    if (!stage) return null;
    out.buyerStage = stage;
  }
  for (const k of ['pain', 'tone'] as const) {
    if (r[k] === undefined) continue;
    const v = clean(r[k]);
    if (typeof r[k] !== 'string' || !usable(v)) return null;
    out[k] = v;
  }
  return out;
}
