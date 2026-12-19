/**
 * ADR 1237 P2 — compile each agent pack's handoff schemas once per process,
 * keyed by their content.
 *
 * WHY. `createApp` re-reads every agent pack on every boot, and compiling the
 * handoff JSON Schemas was the largest piece of that (about 61 ms of a 157 ms
 * agent-pack load per boot, ADR 1237 E2 profile). A compiled validator is a
 * pure function of the schema bytes, so it can be reused across boots — but
 * only under the SAME conditions it was compiled under.
 *
 * THE ONE SUBTLETY. The loader compiles a pack's schemas into ONE Ajv instance
 * (fresh per pack-load), so a later schema in a pack may `$ref` an earlier one by
 * `$id`, and two packs may reuse a `$id` without colliding. A per-schema cache
 * would break both. So the key of a compile is the hash of EVERY schema text
 * compiled into this pack's instance so far, plus this one: a hit means the
 * exact same sequence of compiles ran before, so the cached function is the one
 * this load would have compiled.
 *
 * A chain never compiles into an Ajv it got from the cache (another chain may
 * continue from it). After a hit, the first miss rebuilds a private instance by
 * recompiling the chain's prefix: that costs only on a miss, and keeps every
 * instance owned by exactly one writer.
 *
 * Errors are not cached: a schema that fails to compile throws every time, as
 * before. The cache is bounded by the set of distinct schema sequences on disk.
 */
import { createHash } from 'node:crypto';
import type Ajv2020 from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import { SharedMetaAjv2020 } from './sharedMetaAjv.js';

interface Compiled { fn: ValidateFunction; ajv: Ajv2020 }

const cache = new Map<string, Compiled>();
let hits = 0;
let misses = 0;

const newAjv = (): Ajv2020 => new SharedMetaAjv2020({ allErrors: true, strict: false });

export class SchemaCompileChain {
  private key = '';
  private readonly texts: string[] = [];
  /** The instance this chain may write to; null until its first miss. */
  private owned: Ajv2020 | null = null;

  /** Compile `schemaText` (already parsed as `schema`) in this pack's chain. */
  compile(schemaText: string, schema: unknown): Compiled {
    const nextKey = createHash('sha256').update(this.key).update('\0').update(schemaText).digest('hex');
    const hit = cache.get(nextKey);
    if (hit) {
      hits++;
      // Our private instance (if any) lacks this schema now; rebuild on the next miss.
      this.owned = null;
      this.advance(nextKey, schemaText);
      return hit;
    }
    misses++;
    if (!this.owned) {
      this.owned = newAjv();
      // Rebuild the prefix this chain took from the cache, in order.
      for (const t of this.texts) this.owned.compile(JSON.parse(t) as object);
    }
    const fn = this.owned.compile(schema as object); // throws on an invalid schema; never cached
    const compiled = { fn, ajv: this.owned };
    cache.set(nextKey, compiled);
    this.advance(nextKey, schemaText);
    return compiled;
  }

  private advance(key: string, text: string): void {
    this.key = key;
    this.texts.push(text);
  }
}

/** Test and diagnostics view. */
export function agentSchemaCacheStats(): { entries: number; hits: number; misses: number } {
  return { entries: cache.size, hits, misses };
}

export function __clearAgentSchemaCache(): void {
  cache.clear();
  hits = 0;
  misses = 0;
}
