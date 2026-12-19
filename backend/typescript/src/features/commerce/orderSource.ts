/**
 * Which visit produced an order: the shopper's analytics visitor key and the
 * campaign tags and referrer that visit arrived with, captured at checkout.
 *
 * The payment lands later, often on a webhook with no browser behind it, so the order
 * is the only place this can wait. `markAsPaid` copies it onto the
 * `commerce.order.paid` conversion; without it that event had no session and no
 * campaign, and attribution could not find a path to a single sale.
 *
 * CONSENT: kept only when the ONE visitor decision (ADR 0860 D3) allows analytics for
 * this shopper at checkout. Otherwise the order carries nothing and the sale is still
 * recorded. It never affects the price, the charge or whether a checkout succeeds: a
 * refused token or an unreadable consent store just means no source.
 */
import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import { createLogger } from '../../observability/logger.js';
import { resolveToggle } from '../../host/featureToggles/service.js';
// Core-shrink W2d1 (ADR 1241 P5): asks the host consent seam, never analytics' gate.
// The gate re-exports the consent feature's own decision, which reads an unregistered
// toggle as permissive; the seam denies when the feature is not composed (Q15).
import { visitorAnalyticsAllowed, visitorConsentContextOf } from '../../host/consentSeam.js';

const log = createLogger('features.commerce.orderSource');

const UTM = ['source', 'medium', 'campaign', 'term', 'content', 'id'] as const;
const MAX_KEY = 128;
const MAX_TAG = 256;
const MAX_REFERRER = 1024;

export interface OrderSource {
  /** The visitor's analytics session key (pseudonymous). */
  visitorKey: string;
  utm?: Partial<Record<(typeof UTM)[number], string>>;
  /** Where the visit came from, without query or fragment. */
  referrer?: string;
}

/** The source a public checkout body carries (`visitorKey`, `consentToken`, `utm`,
 *  `referrer`), bounded, or undefined when consent does not allow keeping it. */
export async function checkoutSourceOf(req: Request, tenantId: string, body: { visitorKey?: unknown; consentToken?: unknown; utm?: unknown; referrer?: unknown }): Promise<OrderSource | undefined> {
  const visitorKey = typeof body.visitorKey === 'string' ? body.visitorKey.trim() : '';
  if (!visitorKey || visitorKey.length > MAX_KEY) return undefined;
  try {
    // ADR 0819 §1 opt-out — a PUBLIC lane. With analytics off nothing reads the source, so none is kept.
    const analytics = await resolveToggle('analytics', { tenantId });
    if (!analytics?.enabled) return undefined;
    if (!(await visitorAnalyticsAllowed(tenantId, visitorKey, visitorConsentContextOf(req, tenantId, body.consentToken)))) return undefined;
  } catch (err) {
    log.info('checkout_source_skipped', { tenantId, reason: err instanceof OpenwopError ? err.code : 'error' });
    return undefined;
  }
  const utm: NonNullable<OrderSource['utm']> = {};
  if (body.utm && typeof body.utm === 'object') {
    for (const k of UTM) { const v = (body.utm as Record<string, unknown>)[k]; if (typeof v === 'string' && v.trim()) utm[k] = v.trim().slice(0, MAX_TAG); }
  }
  const referrer = typeof body.referrer === 'string' ? (body.referrer.split(/[?#]/)[0] ?? '').slice(0, MAX_REFERRER) : '';
  return { visitorKey, ...(Object.keys(utm).length > 0 ? { utm } : {}), ...(referrer ? { referrer } : {}) };
}

/** The source as the analytics event fields `recordEvent` reads. */
export function eventFieldsOf(source: OrderSource | undefined): Record<string, unknown> {
  if (!source) return {};
  return { sessionKey: source.visitorKey, ...(source.utm ? { utm: source.utm } : {}), ...(source.referrer ? { referrer: source.referrer } : {}) };
}
