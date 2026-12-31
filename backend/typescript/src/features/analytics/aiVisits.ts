/**
 * ADR 1377 item 19 — AI and a site, by page: the people an AI tool sent, and the AI crawlers
 * that read the pages. Two different things, never added together: the first are visits the
 * beacon recorded, with consent; the second are requests the server answered.
 */
import { aiCrawlerPages, OTHER_PAGES, type CrawlerPurpose } from '../../host/traffic/aiCrawlers.js';
import { answerEngineOf } from './answerEngines.js';
import { orgEventsSince, sinceIsoForDays } from './analyticsService.js';

/** Rows a list shows. Confirmed crawlers have this many of their own, listed first, so one
 *  that only claims a name cannot fill the report and hide a real one. */
const MAX_ROWS = 100;

export interface AiVisitRow { path: string; source: string; visits: number }
export interface AiCrawlerRow {
  /** Null: the pages past the ones a day can name. */
  path: string | null;
  crawler: string; operator: string; purpose: CrawlerPurpose;
  hits: number;
  /** Hits from an address the operator publishes. The rest only say who they are. */
  confirmed: number;
}
export interface AiVisitsReport {
  people: AiVisitRow[]; morePeople: number; peopleTotal: number;
  crawlers: AiCrawlerRow[]; moreCrawlers: number; crawlerTotal: number; crawlerConfirmed: number;
}

export async function aiVisits(tenantId: string, orgId: string, days: number | undefined): Promise<AiVisitsReport> {
  const since = sinceIsoForDays(days);
  const people = new Map<string, AiVisitRow>();
  for (const e of await orgEventsSince(tenantId, orgId, since)) {
    if (e.type !== 'pageview' || !e.path) continue;
    const engine = answerEngineOf({ referrer: e.referrer, utmSource: e.utm?.source });
    if (!engine) continue;
    const key = `${engine.id} ${e.path}`;
    (people.get(key) ?? people.set(key, { path: e.path, source: engine.name, visits: 0 }).get(key)!).visits += 1;
  }
  const visits = [...people.values()].sort((a, b) => b.visits - a.visits || a.path.localeCompare(b.path) || a.source.localeCompare(b.source));
  const crawlers = await aiCrawlerPages(tenantId, orgId, since);
  const shown = [crawlers.filter((c) => c.confirmed > 0), crawlers.filter((c) => c.confirmed === 0)].flatMap((rows) => rows.slice(0, MAX_ROWS));
  return {
    people: visits.slice(0, MAX_ROWS), morePeople: Math.max(0, visits.length - MAX_ROWS), peopleTotal: visits.reduce((n, r) => n + r.visits, 0),
    crawlers: shown.map((c) => ({ path: c.path === OTHER_PAGES ? null : c.path, crawler: c.name, operator: c.operator, purpose: c.purpose, hits: c.hits, confirmed: c.confirmed })),
    moreCrawlers: crawlers.length - shown.length,
    crawlerTotal: crawlers.reduce((n, c) => n + c.hits, 0), crawlerConfirmed: crawlers.reduce((n, c) => n + c.confirmed, 0),
  };
}
