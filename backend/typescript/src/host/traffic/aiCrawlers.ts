/**
 * ADR 1377 item 19 — which AI crawlers fetched a customer's pages, by page.
 *
 * A crawler runs no script, so the visitor beacon never sees one: the count is taken where
 * the page is served. A MAINTAINED list, like `answerEngines.ts`: only a crawler named here
 * is counted, and a search engine's own crawler is not one of them.
 *
 * - **No write per request.** Hits are held in memory and written about once a minute, one
 *   row a day per organisation. An instance that dies hard loses at most that minute.
 * - **Claimed or confirmed.** Anyone can send a crawler's name. Where its operator publishes
 *   the addresses it uses, a hit from one of them is confirmed; every other hit is only
 *   claimed, and so is one whose list could not be read.
 * - **Nothing personal is stored.** The address is used for that check and dropped; a row
 *   holds a crawler, a page path without its query, and numbers.
 */
import { BlockList, isIP } from 'node:net';
import type { Request, Response } from 'express';
import { DurableCollection } from '../hostExtPersistence.js';
import { declareCollection } from '../dataCatalog.js';
import { declarePlainClassExpiry } from '../plainClassExpiry.js';
// Loads the organisations' store before this one, so erasing a workspace takes its organisations first: see `orgIsHere`.
import { getOrg } from '../accessControlService.js';
import { resolveOne } from '../featureToggles/service.js';
import { clientIp } from '../clientIp.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('host.ai-crawlers');

/** Why the crawler came: `training` collects text for a model, `search` fills an AI search
 *  index, `answer` fetches the page because a person just asked something. */
export type CrawlerPurpose = 'training' | 'search' | 'answer';
export interface AiCrawler {
  id: string;
  /** The word in the user agent, and what the report calls it. */
  name: string;
  operator: string;
  purpose: CrawlerPurpose;
  /** Where the operator publishes the addresses this crawler uses. */
  addresses?: string;
}
const CLAUDE = 'https://claude.com/crawling/bots.json';
export const AI_CRAWLERS: readonly AiCrawler[] = [
  { id: 'gptbot', name: 'GPTBot', operator: 'OpenAI', purpose: 'training', addresses: 'https://openai.com/gptbot.json' },
  { id: 'oai-searchbot', name: 'OAI-SearchBot', operator: 'OpenAI', purpose: 'search', addresses: 'https://openai.com/searchbot.json' },
  { id: 'chatgpt-user', name: 'ChatGPT-User', operator: 'OpenAI', purpose: 'answer', addresses: 'https://openai.com/chatgpt-user.json' },
  { id: 'claudebot', name: 'ClaudeBot', operator: 'Anthropic', purpose: 'training', addresses: CLAUDE },
  { id: 'claude-searchbot', name: 'Claude-SearchBot', operator: 'Anthropic', purpose: 'search', addresses: CLAUDE },
  { id: 'claude-user', name: 'Claude-User', operator: 'Anthropic', purpose: 'answer', addresses: CLAUDE },
  { id: 'perplexitybot', name: 'PerplexityBot', operator: 'Perplexity', purpose: 'search', addresses: 'https://www.perplexity.ai/perplexitybot.json' },
  { id: 'perplexity-user', name: 'Perplexity-User', operator: 'Perplexity', purpose: 'answer', addresses: 'https://www.perplexity.ai/perplexity-user.json' },
  { id: 'ccbot', name: 'CCBot', operator: 'Common Crawl', purpose: 'training', addresses: 'https://index.commoncrawl.org/ccbot.json' },
  { id: 'meta-externalagent', name: 'Meta-ExternalAgent', operator: 'Meta', purpose: 'training' },
  { id: 'meta-externalfetcher', name: 'Meta-ExternalFetcher', operator: 'Meta', purpose: 'answer' },
  { id: 'amazonbot', name: 'Amazonbot', operator: 'Amazon', purpose: 'training' },
  { id: 'bytespider', name: 'Bytespider', operator: 'ByteDance', purpose: 'training' },
  { id: 'duckassistbot', name: 'DuckAssistBot', operator: 'DuckDuckGo', purpose: 'answer', addresses: 'https://duckduckgo.com/duckassistbot.json' },
  { id: 'mistralai-user', name: 'MistralAI-User', operator: 'Mistral', purpose: 'answer', addresses: 'https://mistral.ai/mistralai-user-ips.json' },
];

export function aiCrawlerOf(userAgent: string | undefined): AiCrawler | null {
  if (!userAgent) return null;
  const ua = userAgent.toLowerCase();
  return AI_CRAWLERS.find((c) => ua.includes(c.id)) ?? null;
}

// ── the operators' published addresses ───────────────────────────────────────
const LIST_TTL_MS = 24 * 60 * 60_000;
/** A list that did not load is not asked for again on every flush. */
const LIST_RETRY_MS = 60 * 60_000;
const LIST_TIMEOUT_MS = 5_000;
const LIST_MAX_CHARS = 1_000_000;
const lists = new Map<string, { until: number; addresses: BlockList | null }>();

/** The published form all of them use: `{ prefixes: [{ ipv4Prefix } | { ipv6Prefix }] }`.
 *  Null when it holds no address, so a changed format confirms nobody. */
export function addressListOf(json: unknown): BlockList | null {
  const prefixes = (json as { prefixes?: unknown } | null)?.prefixes;
  if (!Array.isArray(prefixes)) return null;
  const list = new BlockList();
  let n = 0;
  for (const p of prefixes as Array<{ ipv4Prefix?: unknown; ipv6Prefix?: unknown } | null>) {
    const [net, bits] = String(p?.ipv4Prefix ?? p?.ipv6Prefix ?? '').split('/');
    const family = isIP(net ?? '');
    const length = Number(bits);
    // A range this wide names half the internet, not a crawler.
    if (!family || !Number.isInteger(length) || length < (family === 4 ? 8 : 16) || length > (family === 4 ? 32 : 128)) continue;
    list.addSubnet(net!, length, family === 4 ? 'ipv4' : 'ipv6');
    n += 1;
  }
  return n > 0 ? list : null;
}

export type ListReader = (url: string) => Promise<unknown>;
const readPublishedList: ListReader = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS), redirect: 'error', headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`answered ${res.status}`);
  const text = await res.text();
  if (text.length > LIST_MAX_CHARS) throw new Error('too large');
  return JSON.parse(text) as unknown;
};
let readList: ListReader = readPublishedList;

async function addressesOf(crawler: AiCrawler, now: number, load: boolean): Promise<BlockList | null> {
  if (!crawler.addresses) return null;
  const known = lists.get(crawler.addresses);
  if (known && (known.until > now || !load)) return known.addresses;
  if (!load) return null;
  let addresses: BlockList | null = null;
  try {
    addresses = addressListOf(await readList(crawler.addresses));
    if (!addresses) log.warn('ai_crawler_list_unreadable', { crawler: crawler.id });
  } catch (err) {
    log.warn('ai_crawler_list_failed', { crawler: crawler.id, error: err instanceof Error ? err.message : String(err) });
  }
  lists.set(crawler.addresses, addresses
    ? { until: now + LIST_TTL_MS, addresses }
    // Keep the last good list: an operator's outage does not turn its crawler into a stranger.
    : { until: now + LIST_RETRY_MS, addresses: known?.addresses ?? null });
  return lists.get(crawler.addresses)!.addresses;
}

const PRIVATE = new BlockList();
for (const [net, bits] of [['10.0.0.0', 8], ['127.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) PRIVATE.addSubnet(net, bits, 'ipv4');

// ── the counts ───────────────────────────────────────────────────────────────
const RETENTION_DAYS = 396;
const FLUSH_MS = 60_000;
/** Distinct (organisation, crawler, page, address) held before a flush is forced. */
const HELD_MAX = 5_000;
/** Pages one row names; the rest of the day's hits are under `OTHER_PAGES`. Pages with a
 *  confirmed read have this many places of their own, so a made-up crawler that reads
 *  everything cannot push a real one's pages out. */
const PAGES_PER_DAY = 500;
export const OTHER_PAGES = '*';

interface CrawlerCount { crawler: string; path: string; hits: number; confirmed: number }
interface CrawlerDay { id: string; tenantId: string; orgId: string; day: string; counts: CrawlerCount[]; updatedAt: string }

const rows = new DurableCollection<CrawlerDay>('traffic:ai-crawler-daily', (r) => r.id, undefined, (r) => r.tenantId);
declarePlainClassExpiry('traffic:ai-crawler-daily'); // a row points at nothing outside itself
declareCollection('traffic:ai-crawler-daily', { // ADR 1169 P2
  owner: 'analytics', description: 'How many times each named AI crawler fetched each public page of an org on one day: crawler, page path and counts, with no address or user agent', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: RETENTION_DAYS },
  references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  schema: {
    type: 'object',
    required: ['id', 'tenantId', 'orgId', 'day', 'counts', 'updatedAt'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      day: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
      counts: {
        type: 'array',
        items: {
          type: 'object', required: ['crawler', 'path', 'hits', 'confirmed'], additionalProperties: false,
          properties: { crawler: { type: 'string', minLength: 1 }, path: { type: 'string', minLength: 1 }, hits: { type: 'integer', minimum: 1 }, confirmed: { type: 'integer', minimum: 0 } },
        },
      },
      updatedAt: { type: 'string', minLength: 1 },
    },
  },
});

interface Held { tenantId: string; orgId: string; day: string; crawler: AiCrawler; path: string; ip: string; hits: number }
let held = new Map<string, Held>();
let timer: NodeJS.Timeout | null = null;
let running: Promise<void> = Promise.resolve();

/** Hold one hit. No I/O. */
export function noteAiCrawlerHit(hit: { tenantId: string; orgId: string; crawler: AiCrawler; path: string; ip: string }, now: Date = new Date()): void {
  const day = now.toISOString().slice(0, 10);
  const key = JSON.stringify([hit.tenantId, hit.orgId, day, hit.crawler.id, hit.path, hit.ip]);
  const at = held.get(key);
  if (at) at.hits += 1;
  else held.set(key, { ...hit, path: hit.path.slice(0, 512), day, hits: 1 });
  if (held.size >= HELD_MAX) void flushHeld();
  else timer ??= setTimeout(() => void flushAiCrawlerHits(), FLUSH_MS).unref();
}

type Site = { tenantId: string; orgId: string };
const COUNTED = Symbol.for('openwop.countedPagePath');
/** Lookups of a site that started after its page was sent. */
const pending = new Set<Promise<void>>();

/** One spelling for one address: `/p/%61bout/` is `/p/about`, `/p/home` is `/`. */
function plainPath(path: string): string {
  const one = path.replace(/(?<=.)\/+$/, '').split('/').map((s) => { try { return encodeURIComponent(decodeURIComponent(s)); } catch { return s; } }).join('/');
  return one === '/p/home' ? '/' : one === '/p/pricing' ? '/pricing' : one;
}

/** The page being sent names its own address: count its reads there, whichever address was
 *  asked for (`/p/launch` for a post is `/blog/launch`). `origin` is this site's own, with
 *  any workspace prefix; a canonical that names another site changes nothing. */
export function countAtCanonical(res: Response, html: string, origin: string): void {
  const locals = res.locals as Record<symbol, unknown>;
  if (locals[COUNTED] === undefined) return;
  const url = /<link rel="canonical" href="([^"]+)">/.exec(html.slice(0, 20_000))?.[1]?.replace(/&amp;/g, '&');
  if (url === origin || url?.startsWith(`${origin}/`)) locals[COUNTED] = plainPath(url.slice(origin.length).split(/[?#]/)[0] || '/');
}

/** Count this page if an AI crawler asked for it and got it. Called by the site host guard
 *  and by the app's own document doors for a request they are about to serve; a refused, moved
 *  or missing page counts nothing. It runs after the answer was sent and never throws, so
 *  counting cannot slow a page or break it: a `site` that must be looked up is looked up then. */
export function countAiCrawler(req: Request, res: Response, site: Site | (() => Promise<Site | null>), path: string): void {
  const crawler = aiCrawlerOf(req.headers['user-agent']);
  if (!crawler || req.method !== 'GET' || path.startsWith('/host/') || /\.(?:xml|txt)$/.test(path)) return;
  const ip = clientIp(req);
  const locals = res.locals as Record<symbol, unknown>;
  locals[COUNTED] = plainPath(path);
  res.once('finish', () => {
    if (res.statusCode !== 200 && res.statusCode !== 304) return;
    const note = (s: Site | null): void => { if (s) noteAiCrawlerHit({ tenantId: s.tenantId, orgId: s.orgId, crawler, path: String(locals[COUNTED]), ip }); };
    if (typeof site !== 'function') { note(site); return; }
    const looked: Promise<void> = Promise.resolve().then(site).then(note)
      .catch((err: unknown) => log.warn('ai_crawler_site_failed', { error: err instanceof Error ? err.message : String(err) }))
      .finally(() => { pending.delete(looked); });
    pending.add(looked);
  });
}

/** Write what is held. `load: false` (shutdown) checks only against lists already read.
 *  Never throws: a lost count is logged. Runs one at a time. */
export async function flushAiCrawlerHits(opts: { load?: boolean } = {}): Promise<void> {
  if (pending.size > 0) await Promise.allSettled([...pending]);
  await flushHeld(opts);
}

function flushHeld(opts: { load?: boolean } = {}): Promise<void> {
  if (timer) { clearTimeout(timer); timer = null; }
  const batch = held;
  held = new Map();
  if (batch.size === 0) return running;
  running = running.then(() => writeHits([...batch.values()], opts.load !== false));
  return running;
}

/** Hits wait up to a minute, and their organisation or workspace can be deleted meanwhile. Asked before the
 *  write and once more after it: both deletes take the organisation's row first and these rows after it, so a
 *  delete in between is either seen here or takes the row itself. */
const orgIsHere = async (of: Site): Promise<boolean> => (await getOrg(of.orgId))?.tenantId === of.tenantId;

async function writeHits(batch: Held[], load: boolean): Promise<void> {
  const days = new Map<string, { of: Held; counts: CrawlerCount[] }>();
  for (const h of batch) {
    const family = isIP(h.ip);
    const isPublic = family === 6 || (family === 4 && !PRIVATE.check(h.ip, 'ipv4'));
    const list = isPublic ? await addressesOf(h.crawler, Date.now(), load) : null;
    const confirmed = list?.check(h.ip, family === 6 ? 'ipv6' : 'ipv4') ? h.hits : 0;
    const id = `${h.tenantId}::${h.orgId}::${h.day}`;
    const day = days.get(id) ?? days.set(id, { of: h, counts: [] }).get(id)!;
    addCount(day.counts, { crawler: h.crawler.id, path: h.path, hits: h.hits, confirmed });
  }
  for (const [id, { of, counts }] of days) {
    try {
      // The report belongs to Analytics: a workspace that has it off collects nothing.
      if ((await resolveOne('analytics', { tenantId: of.tenantId }))?.enabled !== true) continue;
      if (!(await orgIsHere(of))) continue;
      let done = false;
      for (let attempt = 0; attempt < 8 && !done; attempt++) {
        const cur = await rows.get(id);
        const next: CrawlerDay = { id, tenantId: of.tenantId, orgId: of.orgId, day: of.day, counts: structuredClone(cur?.counts ?? []), updatedAt: new Date().toISOString() };
        for (const c of counts) addCount(next.counts, c);
        done = await rows.compareAndSwap(cur ?? null, next);
      }
      if (done && !(await orgIsHere(of))) await rows.delete(id);
      if (!done) log.warn('ai_crawler_count_contended', { tenantId: of.tenantId, orgId: of.orgId });
    } catch (err) {
      log.warn('ai_crawler_count_failed', { tenantId: of.tenantId, orgId: of.orgId, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

function addCount(counts: CrawlerCount[], c: CrawlerCount): void {
  const same = (path: string): CrawlerCount | undefined => counts.find((x) => x.crawler === c.crawler && x.path === path);
  let at = same(c.path);
  if (!at) {
    const named = counts.filter((x) => x.path !== OTHER_PAGES && x.confirmed > 0 === c.confirmed > 0).length;
    const path = named < PAGES_PER_DAY ? c.path : OTHER_PAGES;
    at = same(path);
    if (!at) { counts.push({ ...c, path }); return; }
  }
  at.hits += c.hits;
  at.confirmed += c.confirmed;
}

export interface CrawlerPage extends CrawlerCount { name: string; operator: string; purpose: CrawlerPurpose }

/** The org's crawler hits by page since the UTC day of `sinceIso` (all kept days without it).
 *  Day-grained: a rolling window's first, partial day is counted whole. */
export async function aiCrawlerPages(tenantId: string, orgId: string, sinceIso?: string): Promise<CrawlerPage[]> {
  const sinceDay = sinceIso?.slice(0, 10) ?? '';
  const total = new Map<string, CrawlerPage>();
  for (const r of await rows.listForTenantIndexed(tenantId)) {
    if (r.tenantId !== tenantId || r.orgId !== orgId || r.day < sinceDay) continue;
    for (const c of r.counts) {
      const known = AI_CRAWLERS.find((x) => x.id === c.crawler);
      const key = `${c.crawler} ${c.path}`;
      const at = total.get(key) ?? total.set(key, { crawler: c.crawler, path: c.path, hits: 0, confirmed: 0, name: known?.name ?? c.crawler, operator: known?.operator ?? '', purpose: known?.purpose ?? 'training' }).get(key)!;
      at.hits += c.hits;
      at.confirmed += c.confirmed;
    }
  }
  return [...total.values()].sort((a, b) => b.hits - a.hits || a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
}

/** An organisation is gone: so are its counts. Otherwise one read by a crawler would keep it for good. */
export async function deleteAiCrawlerDaysOf(tenantId: string, orgId: string): Promise<number> {
  let n = 0;
  for (const r of await rows.listForTenantIndexed(tenantId)) if (r.tenantId === tenantId && r.orgId === orgId && (await rows.delete(r.id))) n += 1;
  return n;
}

/** Test-only: read the operators' lists another way, and forget what is held and known. */
export function __resetAiCrawlersForTests(reader: ListReader = readPublishedList): void {
  readList = reader;
  held = new Map();
  lists.clear();
  if (timer) { clearTimeout(timer); timer = null; }
}
