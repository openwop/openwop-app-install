/**
 * ADR 1370 D4, ADR 1377 item 7 — how fast each page is for the people who visit it, one
 * kind of device at a time, against the Core Web Vitals limits. Real visits only, read
 * from the stored readings; a page with too few says how many it has, never a rating.
 *
 * Counted: visits measured by the site script that sends one message a visit (2026-12-26).
 * Older messages are left out whole, because theirs said "no movement at all" for every
 * iPhone and timed tabs opened in the background. One browser session counts a few times at
 * most on one page, so one visitor who keeps reloading does not decide its result. The beacon
 * is public, so somebody who invents sessions still can; its rate limit slows them.
 */
import { pagesAtAddresses } from '../../host/pageAddressPort.js';
import {
  isOldVital, isVitalEvent, orgEventsSince, p75, PAGE_VITAL_MIN, rateVital, sinceIsoForDays, vitalReadings, VITAL_THRESHOLDS,
  type AnalyticsEvent, type VitalRating,
} from './analyticsService.js';

export const SPEED_METRICS = ['LCP', 'INP', 'CLS'] as const;
export type SpeedMetric = (typeof SPEED_METRICS)[number];
export const SPEED_DEVICES = ['mobile', 'tablet', 'desktop'] as const;
export type SpeedDevice = (typeof SPEED_DEVICES)[number];
const MAX_PAGES = 100;
/** Visits of one browser session that count on one page, the newest first. */
const VISITS_EACH = 3;
/** Under this share of the measured visits, hardly any browser there can tell a part. */
const HARDLY_ANY = 0.1;

export interface SpeedReading {
  count: number; p75?: number; rating?: VitalRating;
  /** Enough visits were measured, and hardly any of them have this: Safari cannot tell
   *  movement, and nobody has to tap a page. */
  unmeasured?: true;
  /** Rated before there are enough visits: it is poor however the missing ones turn out. */
  early?: true;
}
export interface PageSpeedRow {
  path: string;
  /** The page to open in the editor. Only for a slow address that is a page of the site. */
  pageId?: string;
  /** Page views on this device in the window. */
  views: number;
  /** Visits that measured something. */
  measured: number;
  metrics: Record<SpeedMetric, SpeedReading>;
  /** The worst rating a metric earned. `too_few`: nothing bad was measured, and a part has
   *  readings but not enough to rate it, so the page is not called good. A part that hardly
   *  any visit could measure (`unmeasured`) does not hold a page back while the others are
   *  good; without loading and movement both, the page is `unmeasured`, whatever its visits. */
  verdict: VitalRating | 'too_few' | 'unmeasured';
}
export interface PageSpeedReport {
  device: SpeedDevice;
  /** Visits a metric needs before it gets a rating. */
  minVisits: number;
  /** "Good" is at or under this: milliseconds, and no unit for CLS. */
  limits: Record<SpeedMetric, number>;
  pages: PageSpeedRow[];
  /** Pages past the first hundred. */
  morePages: number;
}

/** Pure over the rows, so the rules are tested apart from the store. */
export function pageSpeedOf(rows: readonly Pick<AnalyticsEvent, 'type' | 'name' | 'path' | 'device' | 'props' | 'sessionKey' | 'ts'>[], device: SpeedDevice): PageSpeedReport {
  const pages = new Map<string, { views: number; measured: number; by: Map<string, number>; values: Record<SpeedMetric, number[]> }>();
  for (const e of [...rows].sort((a, b) => b.ts.localeCompare(a.ts))) {
    if (!e.path || e.device !== device) continue;
    const vital = isVitalEvent(e);
    if (vital ? isOldVital(e) : e.type !== 'pageview') continue;
    const page = pages.get(e.path) ?? pages.set(e.path, { views: 0, measured: 0, by: new Map(), values: { LCP: [], INP: [], CLS: [] } }).get(e.path)!;
    if (!vital) { page.views += 1; continue; }
    const readings = vitalReadings(e);
    const who = e.sessionKey ?? '';
    const before = page.by.get(who) ?? 0;
    if (readings.length === 0 || before >= VISITS_EACH) continue;
    page.by.set(who, before + 1);
    page.measured += 1;
    for (const [metric, value] of readings) if (metric in page.values) page.values[metric as SpeedMetric].push(value);
  }
  const reading = (metric: SpeedMetric, values: number[], measured: number): SpeedReading => {
    const rated = (v: number): SpeedReading => ({ count: values.length, p75: Math.round(v * 1000) / 1000, rating: rateVital(metric, v) });
    if (values.length >= PAGE_VITAL_MIN) return rated(p75(values));
    // As if every missing visit had been perfect. Still poor: it can be said now.
    const best = [...values, ...Array<number>(PAGE_VITAL_MIN - values.length).fill(0)];
    if (rateVital(metric, p75(best)) === 'poor') return { ...rated(p75(values)), early: true };
    return { count: values.length, ...(measured >= PAGE_VITAL_MIN && values.length < measured * HARDLY_ANY ? { unmeasured: true as const } : {}) };
  };
  const all = [...pages].map(([path, { views, measured, values }]): PageSpeedRow => {
    const metrics = { LCP: reading('LCP', values.LCP, measured), INP: reading('INP', values.INP, measured), CLS: reading('CLS', values.CLS, measured) };
    const has = (rating: VitalRating): boolean => SPEED_METRICS.some((m) => metrics[m].rating === rating);
    const settled = (m: SpeedMetric): boolean => metrics[m].rating !== undefined || metrics[m].unmeasured === true;
    const verdict = has('poor') ? 'poor' : has('needs-improvement') ? 'needs-improvement'
      : !SPEED_METRICS.every(settled) ? 'too_few' : metrics.LCP.rating || metrics.CLS.rating ? 'good' : 'unmeasured';
    return { path, views, measured, metrics, verdict };
  }).sort((a, b) => Math.max(b.views, b.measured) - Math.max(a.views, a.measured) || a.path.localeCompare(b.path));
  return {
    device, minVisits: PAGE_VITAL_MIN,
    limits: { LCP: VITAL_THRESHOLDS.LCP![0], INP: VITAL_THRESHOLDS.INP![0], CLS: VITAL_THRESHOLDS.CLS![0] },
    pages: all.slice(0, MAX_PAGES), morePages: Math.max(0, all.length - MAX_PAGES),
  };
}

export async function pageSpeed(tenantId: string, orgId: string, device: SpeedDevice, days: number | undefined): Promise<PageSpeedReport> {
  const report = pageSpeedOf(await orgEventsSince(tenantId, orgId, sinceIsoForDays(days)), device);
  const slow = report.pages.filter((r) => r.verdict === 'poor');
  const pageIds = await pagesAtAddresses(tenantId, orgId, slow.map((r) => r.path));
  for (const r of slow) { const pageId = pageIds.get(r.path); if (pageId) r.pageId = pageId; }
  return report;
}
