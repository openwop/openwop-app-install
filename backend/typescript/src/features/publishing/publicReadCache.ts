/**
 * Small TTL'd, bounded LRU memo for the UNAUTHED public read surfaces (ADR 0384
 * SEO-2 + ADR 0391 BLOG-1). Two amplifiers ride these caches:
 *
 *   - `listPublishedWithSeo` (the sitemap / feed.rss / blog list / blog feed
 *     projection) does a `pages.list()` global scan + an SEO-store scan on EVERY
 *     anonymous hit — memoized per `(orgId, filter-kind)`;
 *   - the crawler prerender recomputes projection + render on every bot hit,
 *     fragmented per-UA by `Vary` so effectively uncached — memoized per
 *     `(orgId, slug, negotiated-locale)`.
 *
 * Posture: callers put the site's change number in the key (ADR 1370,
 * `host/siteState.ts`), so a publish is visible at the next request on every server
 * and the TTL is only how long an unchanged page is kept. *Corrected 2026-12-23:*
 * this said TTL-only invalidation, which left a page stale for up to an hour. Entry count is LRU-bounded so an unbounded filter/slug/
 * locale key space (a hostile client varying query params) can never grow the
 * map without bound. A TTL of 0 disables the cache (every get misses) — the
 * operator kill-switch.
 */

interface Slot<V> { value: V; expiresAt: number }

export class TtlLruCache<V> {
  private readonly map = new Map<string, Slot<V>>();

  /** @param ttlMs read fresh each set (env-driven; 0 disables). @param maxEntries LRU bound. */
  constructor(private readonly ttlMs: () => number, private readonly maxEntries = 500) {}

  get(key: string): V | undefined {
    const slot = this.map.get(key);
    if (!slot) return undefined;
    if (Date.now() >= slot.expiresAt) { this.map.delete(key); return undefined; }
    // LRU bump: re-insert so this key is the most-recently-used.
    this.map.delete(key);
    this.map.set(key, slot);
    return slot.value;
  }

  /** @param maxTtlMs keep this entry for less than the cache's own TTL. */
  set(key: string, value: V, maxTtlMs = Infinity): void {
    const ttl = Math.min(this.ttlMs(), maxTtlMs);
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: Date.now() + Math.max(0, ttl) });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  clear(): void { this.map.clear(); }
  get size(): number { return this.map.size; }
}

/** `OPENWOP_PUBLIC_LIST_TTL_S` (default 60s) → ms, for the list/projection memo. */
export function publicListTtlMs(): number {
  const raw = Number(process.env.OPENWOP_PUBLIC_LIST_TTL_S);
  return (Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 60) * 1000;
}
