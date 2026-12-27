/**
 * ADR 1278 (Campaign Studio PLT-01) — the client setup seam: the five things a client
 * needs before its campaigns can run well (domain, brand, tracking, sender,
 * integrations), each checked by the feature that OWNS it, read by Campaign Ops
 * without importing those features. The sibling of `campaignPreflight.ts`, keyed by
 * client (org) instead of by campaign.
 *
 * Contract:
 * - The AREA set is closed and ordered; a feature registers at most one check per
 *   area (keyed, so a repeated boot overwrites the same slot).
 * - A check whose feature is OFF for the caller reads `off`: shown, never counted as
 *   done or as missing (the person may not use that feature at all).
 * - An area no loaded feature registered reads `off` the same way.
 * - A check that throws or runs past its bound reads `warn` with
 *   `codes: ['read_failed']`: said, never shown as passed.
 * - `live: false` reads stored state only (no network). `live: true` lets a check
 *   ask the outside world (DNS, the provider) and record what it learns the way its
 *   own page's "check again" does; it never creates, deletes or publishes anything.
 */
import type { Request } from 'express';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.clientSetup');

export const CLIENT_SETUP_AREAS = ['domain', 'brand', 'tracking', 'sender', 'integrations'] as const;
export type ClientSetupArea = (typeof CLIENT_SETUP_AREAS)[number];

export interface ClientSetupContext {
  tenantId: string;
  orgId: string;
  /** True only for an explicit "check now" (the POST route), never for a page read. */
  live: boolean;
  /** The caller's request, present only when `live`. A live step that the owning
   *  feature gates more tightly than the setup route (a connection probe is an
   *  admin action) authorizes it with its OWN check against this, and skips the
   *  step when refused, so the setup route never widens what a caller may do. */
  request?: Request;
}

/** What a registered check returns. */
export interface ClientSetupOutcome {
  status: 'ok' | 'warn' | 'missing';
  /** Machine codes naming what is missing or wrong (the UI words them). */
  codes?: string[];
  /** Small facts the UI shows (a hostname, a sender address, a count). Never a secret. */
  facts?: Record<string, string | number>;
}

export interface ClientSetupItem {
  area: ClientSetupArea;
  status: 'ok' | 'warn' | 'missing' | 'off';
  codes?: string[];
  facts?: Record<string, string | number>;
  /** An app route where the person fixes it (the owning feature's page). */
  fixPath?: string;
}

export interface ClientSetupResult {
  orgId: string;
  items: ClientSetupItem[];
  /** Areas that are `ok`, of those that apply (not `off`). */
  done: number;
  total: number;
  /** The first area in order that applies and is not `ok`, or null when all are. */
  next: ClientSetupArea | null;
  checkedAt: string;
  live: boolean;
}

interface Registrant {
  featureId: string;
  fixPath?: string;
  run: (ctx: ClientSetupContext) => Promise<ClientSetupOutcome>;
}

const registrants = new Map<ClientSetupArea, Registrant>();

export const CLIENT_SETUP_CHECK_TIMEOUT_MS = 8_000;

export function registerClientSetupCheck(area: ClientSetupArea, registrant: Registrant): void {
  registrants.set(area, registrant);
}

export function clientSetupCheckAreas(): ClientSetupArea[] {
  return CLIENT_SETUP_AREAS.filter((a) => registrants.has(a));
}

const TIMED_OUT = Symbol('timeout');

/** Run every area's check for one client. Never throws. The caller has already
 *  authorized the client. */
export async function runClientSetup(
  ctx: ClientSetupContext,
  isEnabled: (featureId: string) => Promise<boolean>,
  opts: { timeoutMs?: number; now?: () => Date } = {},
): Promise<ClientSetupResult> {
  const timeoutMs = opts.timeoutMs ?? CLIENT_SETUP_CHECK_TIMEOUT_MS;
  const items = await Promise.all(CLIENT_SETUP_AREAS.map(async (area): Promise<ClientSetupItem> => {
    const r = registrants.get(area);
    if (!r) return { area, status: 'off' };
    const base = { area, ...(r.fixPath ? { fixPath: r.fixPath } : {}) };
    let on: boolean;
    try { on = await isEnabled(r.featureId); } catch { return { ...base, status: 'warn', codes: ['read_failed'] }; }
    if (!on) return { area, status: 'off' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const out = await Promise.race([
        r.run(ctx),
        new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs); }),
      ]);
      if (out === TIMED_OUT) {
        log.warn('client_setup_check_timeout', { area, tenantId: ctx.tenantId, orgId: ctx.orgId, live: ctx.live });
        return { ...base, status: 'warn', codes: ['read_failed'] };
      }
      return {
        ...base, status: out.status,
        ...(out.codes?.length ? { codes: out.codes } : {}),
        ...(out.facts && Object.keys(out.facts).length ? { facts: out.facts } : {}),
      };
    } catch (err) {
      log.warn('client_setup_check_failed', { area, tenantId: ctx.tenantId, orgId: ctx.orgId, error: err instanceof Error ? err.message : String(err) });
      return { ...base, status: 'warn', codes: ['read_failed'] };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }));
  const applies = items.filter((i) => i.status !== 'off');
  return {
    orgId: ctx.orgId,
    items,
    done: applies.filter((i) => i.status === 'ok').length,
    total: applies.length,
    next: applies.find((i) => i.status !== 'ok')?.area ?? null,
    checkedAt: (opts.now?.() ?? new Date()).toISOString(),
    live: ctx.live,
  };
}

