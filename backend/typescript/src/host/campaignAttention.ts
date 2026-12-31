/**
 * ADR 1154 P6 (user decision 2026-12-19) — the campaign attention seam: how a
 * sibling campaign-* feature adds items that wait on a person to the Campaign
 * Studio home's "Needs you" and to a campaign's Review step, WITHOUT
 * `campaign-orchestration` importing that feature. The sibling of
 * `campaignResults.ts` (ADR 1246 D2), with the same contract:
 *
 * - Registrations are KEYED, so a repeated boot overwrites the same slot.
 * - Each key's item shape is declared by its OWNING feature through module
 *   augmentation of `CampaignAttentionMap`; this module imports no feature.
 * - Every registrant is read in parallel. One whose feature is off is
 *   `unavailable`; one that throws or runs past its bound is `failed`. Neither
 *   fails the read nor touches another key, and neither is ever shown as "nothing
 *   waiting" (the ADR 1154 read-back rule).
 * - The registrant owns ACCESS: it gets the request and decides, with its own
 *   predicate, which items this caller may see. The seam never widens that.
 * - Reads only. Nothing here writes.
 */
import type { Request } from 'express';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.campaignAttention');

/** Owning features augment this map with `key: ItemShape`. */
export interface CampaignAttentionMap {}

export type CampaignAttentionKey = keyof CampaignAttentionMap & string;

export interface CampaignAttentionContext {
  req: Request;
  tenantId: string;
  /** The home's client filter, or the campaign's own client. */
  orgId?: string;
  /** Set for one campaign's Review step; absent for the home. */
  campaignId?: string;
}

export type CampaignAttentionSection<T> =
  /** `truncated` — more wait than `items` holds; absent when this is all of them. */
  | { status: 'ok'; items: T[]; truncated?: true }
  | { status: 'unavailable'; reason: 'feature_off' }
  | { status: 'failed'; error: 'read_failed' | 'timeout' };

export type CampaignAttention = { [K in CampaignAttentionKey]?: CampaignAttentionSection<CampaignAttentionMap[K]> };

/** What a source returns: all its items, or a capped list that says whether it was cut. */
export type CampaignAttentionRead<T> = T[] | { items: T[]; truncated: boolean };

interface Registrant {
  featureId: string;
  read: (ctx: CampaignAttentionContext) => Promise<CampaignAttentionRead<unknown>>;
}

const registrants = new Map<string, Registrant>();

/** Per-key bound: a slow source fails alone and the home still answers. */
export const ATTENTION_TIMEOUT_MS = 5_000;

export function registerCampaignAttention<K extends CampaignAttentionKey>(
  key: K,
  registrant: { featureId: string; read: (ctx: CampaignAttentionContext) => Promise<CampaignAttentionRead<CampaignAttentionMap[K]>> },
): void {
  registrants.set(key, registrant);
}

export function campaignAttentionKeys(): string[] {
  return [...registrants.keys()].sort();
}

const TIMED_OUT = Symbol('timeout');

async function readOne(key: string, r: Registrant, ctx: CampaignAttentionContext, isEnabled: (featureId: string) => Promise<boolean>, timeoutMs: number): Promise<CampaignAttentionSection<unknown>> {
  try {
    if (!(await isEnabled(r.featureId))) return { status: 'unavailable', reason: 'feature_off' };
  } catch {
    return { status: 'failed', error: 'read_failed' };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = await Promise.race([
      r.read(ctx),
      new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs); }),
    ]);
    if (out === TIMED_OUT) {
      log.warn('campaign_attention_timeout', { key, tenantId: ctx.tenantId, ...(ctx.campaignId ? { campaignId: ctx.campaignId } : {}) });
      return { status: 'failed', error: 'timeout' };
    }
    const { items, truncated } = Array.isArray(out) ? { items: out, truncated: false } : out;
    return { status: 'ok', items, ...(truncated ? { truncated: true as const } : {}) };
  } catch (err) {
    log.warn('campaign_attention_failed', { key, tenantId: ctx.tenantId, error: err instanceof Error ? err.message : String(err) });
    return { status: 'failed', error: 'read_failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Read every registered source, or only the one named by `opts.source`. Never throws.
 *  The caller has already checked the Campaign Studio toggle and, for one campaign, its
 *  scope. */
export async function readCampaignAttention(
  ctx: CampaignAttentionContext,
  isEnabled: (featureId: string) => Promise<boolean>,
  opts: { timeoutMs?: number; source?: string } = {},
): Promise<CampaignAttention> {
  const timeoutMs = opts.timeoutMs ?? ATTENTION_TIMEOUT_MS;
  const entries = await Promise.all(
    [...registrants.entries()].filter(([key]) => opts.source === undefined || key === opts.source)
      .map(async ([key, r]) => [key, await readOne(key, r, ctx, isEnabled, timeoutMs)] as const),
  );
  return Object.fromEntries(entries) as CampaignAttention;
}
