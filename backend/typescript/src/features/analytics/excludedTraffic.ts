/**
 * Campaign Studio ANL-16 (part) — automated visits are left out of analytics, and
 * counted.
 *
 * Heat maps and session recording already refuse bots, crawlers, AI fetchers and
 * automation (`botTraffic.isAutomatedTraffic`, ADR 0951 D2). The main event intake did
 * not: a crawler that ran the page's script counted as a pageview, a visitor and an
 * experiment unit. The intake now drops such a post and adds one to that day's count
 * here, so the Analytics page can say how many were left out instead of the figures
 * silently changing.
 *
 * One row per (tenant, org, UTC day) holding a COUNT only. No user agent, address,
 * session key or visitor hash is kept, so the rows name no person and are exempt from
 * erasure, and they age out at 13 months like the heat rows.
 *
 * The count is taken AFTER the consent decision: a visitor who has not consented
 * leaves nothing here either. So it reads "visits that would have been counted, and
 * were automated", not "all bot hits".
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { registerKvAgeOut } from '../../host/kvAgeOut.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('feature.analytics.excluded');

const RETENTION_DAYS = 396;

interface ExcludedDay {
  id: string;
  tenantId: string;
  orgId: string;
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  /** Midnight UTC of `day`, for the age-out. */
  dayStart: string;
  automated: number;
  updatedAt: string;
}

const idOf = (tenantId: string, orgId: string, day: string): string => `${tenantId}::${orgId}::${day}`;
const rows = new DurableCollection<ExcludedDay>('analytics:excluded-daily', (r) => r.id, undefined, (r) => r.tenantId);
declareCollection('analytics:excluded-daily', { // ADR 1169 P2
  owner: 'analytics', description: 'How many analytics events of an org were left out on one day because the caller was automated: a count, with no visitor field', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: RETENTION_DAYS },
  // ADR 1182 P5 — the row shape, checked on every write. Mirrors `ExcludedDay`: a new
  // field needs a line here, and a field that could name a visitor must not be added.
  schema: {
    type: 'object',
    required: ['id', 'tenantId', 'orgId', 'day', 'dayStart', 'automated', 'updatedAt'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      day: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
      dayStart: { type: 'string', minLength: 1 },
      automated: { type: 'integer', minimum: 0 },
      updatedAt: { type: 'string', minLength: 1 },
    },
  },
});
registerKvAgeOut({ id: 'analytics:excluded-daily', prefix: 'hostext:analytics:excluded-daily:', ttlDays: RETENTION_DAYS, timestampField: 'dayStart', acceptIndexed: true });

/** Add one automated visit to today's count. Never throws: a lost count must not fail
 *  the beacon, and is logged. */
export async function countExcludedAutomated(tenantId: string, orgId: string, now: Date = new Date()): Promise<boolean> {
  const day = now.toISOString().slice(0, 10);
  const id = idOf(tenantId, orgId, day);
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      const cur = await rows.get(id);
      if (cur && (cur.tenantId !== tenantId || cur.orgId !== orgId)) return false;
      const next: ExcludedDay = { id, tenantId, orgId, day, dayStart: `${day}T00:00:00.000Z`, automated: (cur?.automated ?? 0) + 1, updatedAt: now.toISOString() };
      if (await rows.compareAndSwap(cur ?? null, next)) return true;
    }
    log.warn('excluded_count_contended', { tenantId, orgId });
  } catch (err) {
    log.warn('excluded_count_failed', { tenantId, orgId, error: err instanceof Error ? err.message : String(err) });
  }
  return false;
}

/** Automated visits left out for `orgId` on or after the UTC day of `sinceIso` (all
 *  time when omitted). Day-grained: a rolling window's first, partial day is counted whole. */
export async function excludedAutomatedSince(tenantId: string, orgId: string, sinceIso?: string): Promise<number> {
  const sinceDay = sinceIso ? sinceIso.slice(0, 10) : '';
  let total = 0;
  for (const r of await rows.listForTenantIndexed(tenantId)) {
    if (r.tenantId !== tenantId || r.orgId !== orgId || r.day < sinceDay) continue;
    total += r.automated;
  }
  return total;
}

/** ADR 1227 P5 (PRV-7) — one export page of the daily excluded-traffic counts, through the tenant index with
 *  the tenant re-checked on every row. Read only. */
export async function exportExcludedDaysPage(tenantId: string, after: string | undefined, limit: number): Promise<{ items: ExcludedDay[]; lastId?: string }> {
  const got = await rows.listForTenantIndexedPage(tenantId, { limit, ...(after !== undefined ? { afterId: after } : {}) });
  return { items: got.items.filter((r) => r.tenantId === tenantId), ...(got.lastId ? { lastId: got.lastId } : {}) };
}
