/**
 * ADR 1246 D5 — the campaign preflight check seam: how sibling campaign-* features
 * (campaign-connectors, campaign-intel) add checks to a campaign's launch checklist
 * WITHOUT `campaign-orchestration` importing them (they import it, so the reverse
 * would cycle). The sibling of `campaignResults.ts` and `campaignLifecycle.ts`.
 *
 * Contract:
 * - Registrations are KEYED, so a repeated boot overwrites the same slot.
 * - A check whose feature is OFF for the caller is left out: the check does not
 *   exist for that workspace, so it is neither passed nor failed.
 * - A check that throws or runs past its bound becomes a non-blocking `warn` with
 *   `missing: ['read_failed']`: said, never shown as passed.
 * - Registered checks are NON-BLOCKING (advice with a fix link). The checklist's
 *   `ready`, which gates the launch run, is decided only by the built-in items, so
 *   adding a check here never changes whether a launch may start. Enforcement
 *   stays with each owner (spend caps already refuse a launch in the ads adapter).
 * - Reads only.
 */
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.campaignPreflight');

/** The guided-flow step an item belongs to (ADR 1154 `CAMPAIGN_STEPS`). */
export type PreflightSourceStep = 'brief' | 'plan' | 'create' | 'review' | 'launch' | 'measure';

export interface CampaignPreflightContext {
  tenantId: string;
  orgId: string;
  campaignId: string;
  /** The campaign's channels (`MarketingCampaign.channels`), so a check can apply
   *  only where it matters (no spend-cap advice for an email-only campaign). */
  channels: readonly string[];
}

/** What a registered check returns; `null` when it does not apply to this campaign. */
export interface RegisteredPreflightOutcome {
  status: 'ok' | 'warn';
  /** Machine codes naming what is missing. */
  missing?: string[];
}

export interface RegisteredPreflightItem extends RegisteredPreflightOutcome {
  id: string;
  blocking: false;
  source: PreflightSourceStep;
  /** An app route where the person fixes it (the owning feature's page). */
  fixPath?: string;
}

interface Registrant {
  featureId: string;
  source: PreflightSourceStep;
  fixPath?: string;
  run: (ctx: CampaignPreflightContext) => Promise<RegisteredPreflightOutcome | null>;
}

const registrants = new Map<string, Registrant>();

export const PREFLIGHT_CHECK_TIMEOUT_MS = 5_000;

/** A feature registers (idempotently, keyed by the item id) one check at boot. */
export function registerCampaignPreflightCheck(id: string, registrant: Registrant): void {
  registrants.set(id, registrant);
}

export function campaignPreflightCheckIds(): string[] {
  return [...registrants.keys()].sort();
}

const TIMED_OUT = Symbol('timeout');

/** Run every registered check for one campaign. Never throws. The caller has
 *  already authorized the campaign. */
export async function runRegisteredPreflightChecks(
  ctx: CampaignPreflightContext,
  isEnabled: (featureId: string) => Promise<boolean>,
  opts: { timeoutMs?: number } = {},
): Promise<RegisteredPreflightItem[]> {
  const timeoutMs = opts.timeoutMs ?? PREFLIGHT_CHECK_TIMEOUT_MS;
  const ids = [...registrants.keys()].sort();
  const items = await Promise.all(ids.map(async (id): Promise<RegisteredPreflightItem | null> => {
    const r = registrants.get(id)!;
    const base = { id, blocking: false as const, source: r.source, ...(r.fixPath ? { fixPath: r.fixPath } : {}) };
    let on: boolean;
    try { on = await isEnabled(r.featureId); } catch { return { ...base, status: 'warn', missing: ['read_failed'] }; }
    if (!on) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const out = await Promise.race([
        r.run(ctx),
        new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs); }),
      ]);
      if (out === TIMED_OUT) {
        log.warn('campaign_preflight_check_timeout', { id, tenantId: ctx.tenantId, campaignId: ctx.campaignId });
        return { ...base, status: 'warn', missing: ['read_failed'] };
      }
      if (out === null) return null;
      return { ...base, status: out.status, ...(out.missing?.length ? { missing: out.missing } : {}) };
    } catch (err) {
      log.warn('campaign_preflight_check_failed', { id, tenantId: ctx.tenantId, campaignId: ctx.campaignId, error: err instanceof Error ? err.message : String(err) });
      return { ...base, status: 'warn', missing: ['read_failed'] };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }));
  return items.filter((i): i is RegisteredPreflightItem => i !== null);
}
