/**
 * ADR 1246 D2 — the campaign results seam: how sibling campaign-* features
 * (campaign-connectors, campaign-intel) contribute sections to ONE per-campaign
 * results read WITHOUT `campaign-orchestration` importing them (they import it,
 * so the reverse would cycle). The sibling of `campaignLifecycle.ts`.
 *
 * Contract:
 * - Registrations are KEYED, so a repeated boot (feature `registerRoutes` runs per
 *   test `createApp`) overwrites the same slot instead of stacking.
 * - Each section's data shape is declared by its OWNING feature through module
 *   augmentation of `CampaignResultsSectionMap`; this module imports no feature.
 * - `readCampaignResults` reads every section in parallel. A section whose feature
 *   is off is `unavailable`; one that throws or runs past its bound is `failed`.
 *   Neither fails the read nor touches another section, and neither is ever shown
 *   as an empty result (the ADR 1154 read-back rule).
 * - Reads only. Nothing here writes, and nothing touches `run.metadata`.
 */
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.campaignResults');

/** Owning features augment this map with `key: DataShape`. */
export interface CampaignResultsSectionMap {}

export type CampaignResultsKey = keyof CampaignResultsSectionMap & string;

export interface CampaignResultsContext {
  tenantId: string;
  orgId: string;
  campaignId: string;
  /** ADR 0571 D5 — the campaign's brief, so a section can match dispatch rows
   *  written before the campaign back-link (ADR 0941 P2) without reading the campaign. */
  briefId?: string;
  /** ADR 1296 D5 — the person reading, for a section over rows with per-person
   *  visibility (CRM deals). Absent = nobody identified: such a section must refuse,
   *  never read as the system. */
  viewerSubject?: string;
}

export type CampaignResultsSection<T> =
  | { status: 'ok'; data: T }
  | { status: 'unavailable'; reason: 'feature_off' }
  | { status: 'failed'; error: 'read_failed' | 'timeout' };

export type CampaignResults = { [K in CampaignResultsKey]?: CampaignResultsSection<CampaignResultsSectionMap[K]> };

interface Registrant {
  /** The feature toggle whose OFF state makes this section `unavailable`. */
  featureId: string;
  /** ADR 1246 P7 — further toggles the section reads through; any one OFF is
   *  `unavailable` too (a section never reads a feature the caller has off). */
  alsoRequires?: readonly string[];
  read: (ctx: CampaignResultsContext) => Promise<unknown>;
}

const registrants = new Map<string, Registrant>();

/** Per-section bound. A slow section fails alone; the read still answers. */
export const SECTION_TIMEOUT_MS = 5_000;

/** A feature registers (idempotently, keyed) one results section at boot. */
export function registerCampaignResultsSection<K extends CampaignResultsKey>(
  key: K,
  registrant: { featureId: string; alsoRequires?: readonly string[]; read: (ctx: CampaignResultsContext) => Promise<CampaignResultsSectionMap[K]> },
): void {
  registrants.set(key, registrant);
}

/** The registered section keys (observability and tests). */
export function campaignResultsSectionKeys(): string[] {
  return [...registrants.keys()].sort();
}

const TIMED_OUT = Symbol('timeout');

async function readOne(key: string, r: Registrant, ctx: CampaignResultsContext, isEnabled: (featureId: string) => Promise<boolean>, timeoutMs: number): Promise<CampaignResultsSection<unknown>> {
  try {
    for (const featureId of [r.featureId, ...(r.alsoRequires ?? [])]) {
      if (!(await isEnabled(featureId))) return { status: 'unavailable', reason: 'feature_off' };
    }
  } catch {
    // The toggle could not be read: say so rather than guess either way.
    return { status: 'failed', error: 'read_failed' };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = await Promise.race([
      r.read(ctx),
      new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs); }),
    ]);
    if (out === TIMED_OUT) {
      log.warn('campaign_results_section_timeout', { key, tenantId: ctx.tenantId, campaignId: ctx.campaignId });
      return { status: 'failed', error: 'timeout' };
    }
    return { status: 'ok', data: out };
  } catch (err) {
    log.warn('campaign_results_section_failed', { key, tenantId: ctx.tenantId, campaignId: ctx.campaignId, error: err instanceof Error ? err.message : String(err) });
    return { status: 'failed', error: 'read_failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Read every registered section for one campaign. Never throws. The caller has
 *  already authorized the campaign (tenant + org scope). */
export async function readCampaignResults(
  ctx: CampaignResultsContext,
  isEnabled: (featureId: string) => Promise<boolean>,
  opts: { timeoutMs?: number } = {},
): Promise<CampaignResults> {
  const timeoutMs = opts.timeoutMs ?? SECTION_TIMEOUT_MS;
  const entries = await Promise.all(
    [...registrants.entries()].map(async ([key, r]) => [key, await readOne(key, r, ctx, isEnabled, timeoutMs)] as const),
  );
  return Object.fromEntries(entries) as CampaignResults;
}
