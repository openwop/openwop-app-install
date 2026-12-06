/**
 * ADR 1180 P1 — how `host_ext_kv` keys are grouped when the feature store is
 * measured per namespace. Shared by both adapters so they cannot disagree:
 * SQLite runs `kvGroupOf` inside the query as a function, and Postgres runs the
 * same rule as SQL (`pgKvNamespaceStatsSql`). The sqlite and Postgres-live tests
 * pin the two to each other.
 *
 * The rule, for a key split on ':':
 *  1. the LONGEST registered prefix (`hostext:<name>:`) the key starts with, as
 *     long as the key has something after it → `registered`. Names may contain
 *     colons, so this needs the registry, not a fixed segment count.
 *  2. else a `hostext:` key → `hostext:<seg2>:` (`hostext:` when it has fewer
 *     than three segments) → `unregistered`.
 *  3. else `<seg1>:` (`''` for a key with no colon) → `other`.
 *
 * A candidate prefix of depth `d` (d colons) exists only when the key has MORE
 * than `d` segments, so a key equal to `hostext:a:b` is never attributed to a
 * registered `hostext:a:b:` namespace.
 */
import type { KvPrefixStats } from './storage.js';

export interface KvPrefixRegistry {
  prefixes: ReadonlySet<string>;
  /** Distinct prefix depths (colon counts), deepest first. */
  depths: readonly number[];
}

/** Keep only well-formed prefixes (`hostext:<name>:` — at least two colons and a
 *  trailing one), deduped, with their depths. */
export function kvPrefixRegistry(collectionPrefixes: readonly string[]): KvPrefixRegistry {
  const prefixes = new Set<string>();
  for (const p of collectionPrefixes) {
    if (typeof p === 'string' && p.startsWith('hostext:') && p.endsWith(':') && p.length > 'hostext::'.length) {
      prefixes.add(p);
    }
  }
  const depths = [...new Set([...prefixes].map((p) => p.split(':').length - 1))].sort((a, b) => b - a);
  return { prefixes, depths };
}

export function kvGroupOf(key: string, reg: KvPrefixRegistry): { keyPrefix: string; kind: KvPrefixStats['kind'] } {
  const parts = key === '' ? [] : key.split(':');
  for (const d of reg.depths) {
    if (parts.length <= d) continue;
    const candidate = `${parts.slice(0, d).join(':')}:`;
    if (reg.prefixes.has(candidate)) return { keyPrefix: candidate, kind: 'registered' };
  }
  if (parts[0] === 'hostext') return { keyPrefix: parts.length >= 3 ? `hostext:${parts[1]}:` : 'hostext:', kind: 'unregistered' };
  return { keyPrefix: parts.length >= 2 ? `${parts[0]}:` : '', kind: 'other' };
}

/** ADR 1180 P3 — the collection NAME that owns `key` (`workflow:ownership` for
 *  `hostext:workflow:ownership:x`), by the same longest-prefix rule, or `null`
 *  when no registered prefix matches (an unregistered `hostext:` key, or any
 *  other key). The stamp backfill writes this into `ns`; it is never parsed. */
export function kvNamespaceOf(key: string, reg: KvPrefixRegistry): string | null {
  const g = kvGroupOf(key, reg);
  return g.kind === 'registered' ? g.keyPrefix.slice('hostext:'.length, -1) : null;
}

/** The Postgres aggregate for `reg`. Takes one parameter, `$1 text[]`, the
 *  registered prefixes. One LEFT JOIN per distinct depth, each an equality on a
 *  computed candidate, so the planner hash-joins the small prefix set instead of
 *  testing every prefix against every key. */
export function pgKvNamespaceStatsSql(reg: KvPrefixRegistry): string {
  const joins = reg.depths.map((d) =>
    `LEFT JOIN reg r${d} ON cardinality(kv.parts) > ${d} AND r${d}.p = array_to_string(kv.parts[1:${d}], ':') || ':'`,
  );
  const hit = reg.depths.length === 0 ? 'NULL::text' : `COALESCE(${reg.depths.map((d) => `r${d}.p`).join(', ')})`;
  return `WITH reg AS (SELECT DISTINCT p FROM unnest($1::text[]) AS p),
     kv AS (SELECT octet_length(v) AS b, updated_at, string_to_array(k, ':') AS parts FROM host_ext_kv),
     c AS (SELECT kv.b, kv.updated_at, kv.parts, ${hit} AS hit FROM kv ${joins.join(' ')})
SELECT CASE WHEN hit IS NOT NULL THEN hit
            WHEN parts[1] = 'hostext' THEN CASE WHEN cardinality(parts) >= 3 THEN 'hostext:' || parts[2] || ':' ELSE 'hostext:' END
            WHEN cardinality(parts) >= 2 THEN parts[1] || ':'
            ELSE '' END AS key_prefix,
       CASE WHEN hit IS NOT NULL THEN 'registered' WHEN parts[1] = 'hostext' THEN 'unregistered' ELSE 'other' END AS kind,
       count(*)::bigint AS rows, coalesce(sum(b), 0)::bigint AS bytes, coalesce(max(b), 0)::bigint AS max_bytes,
       min(updated_at) AS oldest
  FROM c GROUP BY 1, 2`;
}

/** Order groups the way both adapters return them: most bytes first, then by prefix. */
export function sortKvPrefixStats(groups: KvPrefixStats[]): KvPrefixStats[] {
  return groups.sort((a, b) => b.bytes - a.bytes || (a.keyPrefix < b.keyPrefix ? -1 : a.keyPrefix > b.keyPrefix ? 1 : 0));
}
