/**
 * ADR 1184 VEC-4 — the per-embedder HNSW index: the pure SQL builders, the env config,
 * the build's decision ladder over a recording client, and the query's short-page
 * backstop over a recording runner. The planner half (that the index is actually used,
 * and the recall it gives) needs real pgvector: `pgvector-hnsw-postgres-live.test.ts`.
 *
 * Red when: the opclass stops matching `nearestSql`'s `<=>`; the predicate stops being
 * the bare equality the ANN branch carries; an embedder id can break out of the literal;
 * the name can exceed 63 bytes; the build skips the advisory lock or the trigger; a
 * query without `annMinRows` can take the ANN branch; a short ANN page is returned.
 *
 * ADR 1184 review: red when the lock is taken AFTER the embedder choice or the trigger
 * scan; the trigger scan runs without its short `SET LOCAL statement_timeout`; a
 * timed-out build leaves its INVALID index or records no backoff; a live backoff does
 * not stop the next build; the build session does not raise `maintenance_work_mem`; the
 * ANN branch runs without the index, on an unknown namespace, or outside `runAnn`.
 * (The pool's missing `options` startup parameter: `pgvector-hnsw-pool.test.ts`.)
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  ADVISORY_TRY_LOCK_SQL, AnnNamespaceSizes, HNSW_BACKOFF_TABLE, HNSW_EXACT_ONLY, HNSW_EMBEDDER_FROM_STATS_SQL, createPgVectorVector, hnswIndexDefMatches,
  embedderTextLiteral, ensureHnswIndex, extVersionAtLeast, hnswConfigFromEnv, hnswEmbedderSampleSql, hnswIndexName,
  hnswIndexSql, hnswLockKey, hnswMaintenanceWorkMem, hnswSetLocalSql, hnswTriggerSql, type DdlClient, type HnswConfig,
  type SqlRunner,
  type AnnSqlRunner,
} from '../src/host/vector/pgVectorVector.js';

const A = 'openai:text-embedding-3-small@3';

describe('HNSW SQL builders', () => {
  it('a partial HNSW index per embedder, cosine opclass (nearestSql orders by <=>), built CONCURRENTLY', () => {
    const name = hnswIndexName('host_vectors', A);
    expect(name).toMatch(/^host_vectors_hnsw_[0-9a-f]{10}$/);
    expect(hnswIndexSql('host_vectors', A)).toBe(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON host_vectors `
      + `USING hnsw (embedding vector_cosine_ops) WHERE embedder_id = '${A}'`,
    );
  });
  it('one name per embedder, stable, and never past the 63-byte identifier limit', () => {
    expect(hnswIndexName('host_vectors', A)).toBe(hnswIndexName('host_vectors', A));
    expect(hnswIndexName('host_vectors', A)).not.toBe(hnswIndexName('host_vectors', 'local:local-hash-v1@3'));
    const longest = 'a'.repeat(47);
    expect(hnswIndexName(longest, A).length).toBe(63);
    expect(() => hnswIndexName('a'.repeat(48), A)).toThrow(/too long/);
    expect(() => hnswIndexName('x; DROP TABLE y', A)).toThrow(/unsafe/);
    // H-NEW-3 — the name Postgres stores (unquoted identifiers fold to lower case),
    // so the catalog's text comparisons find a mixed-case table's indexes.
    expect(hnswIndexName('My_Vectors', A)).toBe(hnswIndexName('my_vectors', A));
    expect(hnswIndexName('My_Vectors', A)).toMatch(/^my_vectors_hnsw_[0-9a-f]{10}$/);
    expect(hnswIndexSql('My_Vectors', A)).not.toContain('My_Vectors');
  });
  it('the embedder literal cannot break out: quotes doubled, backslashes and invalid ids refused', () => {
    expect(embedderTextLiteral("a'b")).toBe("'a''b'");
    expect(hnswIndexSql('t', "x');DROP/**/TABLE/**/t;--")).toMatch(/WHERE embedder_id = 'x''\);DROP\/\*\*\/TABLE\/\*\*\/t;--'$/);
    expect(() => embedderTextLiteral('a\\b')).toThrow(/index predicate/);
    expect(() => embedderTextLiteral('has space')).toThrow();
  });
  it('choosing the embedder and the trigger are bounded, tenant-free reads', () => {
    expect(HNSW_EMBEDDER_FROM_STATS_SQL).toContain("attname = 'embedder_id'");
    expect(hnswEmbedderSampleSql('host_vectors')).toBe(
      'SELECT embedder_id AS id FROM (SELECT embedder_id FROM host_vectors WHERE embedder_id IS NOT NULL LIMIT $1) s '
      + 'GROUP BY embedder_id ORDER BY count(*) DESC, embedder_id LIMIT 1');
    expect(hnswTriggerSql('host_vectors')).toBe(
      'SELECT 1 AS hit FROM host_vectors WHERE embedder_id = $1 GROUP BY tenant, namespace HAVING count(*) >= $2 LIMIT 1');
  });
  it('iterative scans need pgvector >= 0.8.0', () => {
    expect(extVersionAtLeast('0.8.0')).toBe(true);
    expect(extVersionAtLeast('0.8.7')).toBe(true);
    expect(extVersionAtLeast('0.10.1')).toBe(true);
    expect(extVersionAtLeast('1.0')).toBe(true);
    expect(extVersionAtLeast('0.7.4')).toBe(false);
    expect(extVersionAtLeast(null)).toBe(false);
    expect(extVersionAtLeast('0.8.0-dev')).toBe(false);
  });
});

describe('HNSW config', () => {
  const KEYS = ['OPENWOP_VECTOR_PG_HNSW', 'OPENWOP_VECTOR_PG_HNSW_EMBEDDER_ID', 'OPENWOP_VECTOR_PG_HNSW_MIN_ROWS', 'OPENWOP_VECTOR_PG_HNSW_EF_SEARCH'];
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  afterEach(() => { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it('defaults: auto, the most common embedder, 10000 rows, ef_search 100', () => {
    for (const k of KEYS) delete process.env[k];
    expect(hnswConfigFromEnv()).toEqual({ mode: 'auto', minRows: 10_000, efSearch: 100 });
  });
  it('overrides, and an invalid embedder id is ignored rather than trusted', () => {
    Object.assign(process.env, { OPENWOP_VECTOR_PG_HNSW: 'ON', OPENWOP_VECTOR_PG_HNSW_EMBEDDER_ID: A, OPENWOP_VECTOR_PG_HNSW_MIN_ROWS: '500', OPENWOP_VECTOR_PG_HNSW_EF_SEARCH: '5000' });
    expect(hnswConfigFromEnv()).toEqual({ mode: 'on', embedderId: A, minRows: 500, efSearch: 1000 });
    process.env.OPENWOP_VECTOR_PG_HNSW_EMBEDDER_ID = 'has space';
    process.env.OPENWOP_VECTOR_PG_HNSW = 'off';
    expect(hnswConfigFromEnv()).toEqual({ mode: 'off', minRows: 500, efSearch: 1000 });
  });
  it('HNSW settings are SET LOCALs (one transaction), never a startup `options` parameter', () => {
    expect(hnswSetLocalSql({ efSearch: 100 })).toBe('SET LOCAL hnsw.iterative_scan = relaxed_order; SET LOCAL hnsw.ef_search = 100');
    expect(hnswSetLocalSql({ efSearch: 250.7 })).toContain('hnsw.ef_search = 250');
    expect(hnswSetLocalSql({ efSearch: 100 })).not.toContain('-c ');
  });
  it('maintenance_work_mem: a Postgres size, else 256MB (never interpolated unchecked)', () => {
    expect(hnswMaintenanceWorkMem(undefined)).toBe('256MB');
    expect(hnswMaintenanceWorkMem('1GB')).toBe('1GB');
    expect(hnswMaintenanceWorkMem('512MB')).toBe('512MB');
    expect(hnswMaintenanceWorkMem("1GB'; DROP TABLE t; --")).toBe('256MB');
    expect(hnswMaintenanceWorkMem('lots')).toBe('256MB');
  });
});

/** A client that answers by SQL shape and records every statement. */
function fakeClient(answers: {
  stats?: string; sample?: string; valid?: boolean; trigger?: boolean; lock?: boolean;
  /** The CREATE INDEX is cancelled by its statement_timeout (57014). */
  buildTimesOut?: boolean;
  /** A backoff row exists and has not expired. */
  backoff?: boolean;
  /** HNSW-7: the backoff row's reason (default `build_timeout`). */
  backoffReason?: string;
  /** The trigger scan is cancelled by its short timeout. */
  triggerTimesOut?: boolean;
  /** HNSW-2: a CREATE INDEX of this index is running in another session. */
  building?: boolean;
  /** HNSW-5: what `pg_get_indexdef` prints (default: the index we build). */
  indexDef?: string;
  /** HNSW-1: the DROP INDEX fails. */
  dropFails?: boolean;
}) {
  const sql: string[] = [];
  const params: unknown[][] = [];
  let built = false;
  let dropped = false;
  const client: DdlClient = {
    async query(q: string, p?: unknown[]) {
      sql.push(q);
      params.push(p ?? []);
      if (q.includes('pg_stats')) return { rows: answers.stats ? [{ id: answers.stats }] : [] };
      if (q.includes('WHERE embedder_id IS NOT NULL LIMIT')) return { rows: answers.sample ? [{ id: answers.sample }] : [] };
      if (q.includes('pg_try_advisory_lock')) return { rows: [{ got: answers.lock ?? true }] };
      if (q.includes('pg_stat_progress_create_index')) return { rows: answers.building ? [{ building: 1 }] : [] };
      if (q.includes('pg_get_indexdef')) return { rows: [{ def: answers.indexDef ?? `CREATE INDEX x ON public.host_vectors USING hnsw (embedding vector_cosine_ops) WHERE (embedder_id = '${A}'::text)` }] };
      if (q.startsWith('DROP INDEX')) {
        if (answers.dropFails) throw Object.assign(new Error('lock timeout'), { code: '55P03' });
        dropped = true;
        return { rows: [] };
      }
      if (q.includes('indisvalid')) {
        if (built) return { rows: [{ valid: true }] };
        if (dropped) return { rows: [] };
        return { rows: answers.valid === undefined ? [] : [{ valid: answers.valid }] };
      }
      if (q.includes('to_regclass(\'openwop_vector_index_backoff\')')) return { rows: [{ present: answers.backoff === true }] };
      if (q.startsWith(`SELECT until FROM ${HNSW_BACKOFF_TABLE}`)) {
        const ignored = p?.[1];
        const reason = answers.backoffReason ?? 'build_timeout';
        return { rows: answers.backoff && (ignored === null || ignored === undefined || ignored !== reason) ? [{ until: '2099-01-01T00:00:00.000Z' }] : [] };
      }
      if (q.includes('HAVING count(*)')) {
        if (answers.triggerTimesOut) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        return { rows: answers.trigger ? [{ hit: 1 }] : [] };
      }
      if (q.startsWith('CREATE INDEX CONCURRENTLY')) {
        if (answers.buildTimesOut) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        built = true; return { rows: [] };
      }
      return { rows: [] };
    },
  };
  return { client, sql, params };
}
const cfg: HnswConfig = { mode: 'auto', minRows: 100, efSearch: 100 };
const opts = { lockTimeoutMs: 1000, buildTimeoutMs: 5000 };
// HNSW-6 (grade fix): the two-key form, class 1184 — out of pgSqlRuntime's one-bigint key space.
const LOCK = 'SELECT pg_try_advisory_lock(hashtext($1), 1184) AS got';
const at = (sql: string[], pred: (q: string) => boolean) => sql.findIndex(pred);

describe('ensureHnswIndex — the decision ladder', () => {
  it('no stamped rows: no-embedder, no DDL', async () => {
    const { client, sql } = fakeClient({});
    expect(await ensureHnswIndex(client, 'host_vectors', cfg, opts)).toBe('no-embedder');
    expect(sql.some((q) => q.startsWith('CREATE INDEX'))).toBe(false);
  });
  it('picks the planner statistics\' most common embedder first, the bounded sample second', async () => {
    const a = fakeClient({ stats: A, sample: 'other@3', trigger: true });
    expect(await ensureHnswIndex(a.client, 'host_vectors', cfg, opts)).toBe('built');
    expect(a.sql.find((q) => q.startsWith('CREATE INDEX'))).toBe(hnswIndexSql('host_vectors', A));
    const b = fakeClient({ sample: A, trigger: true });
    expect(await ensureHnswIndex(b.client, 'host_vectors', cfg, opts)).toBe('built');
    expect(b.sql.find((q) => q.startsWith('CREATE INDEX'))).toBe(hnswIndexSql('host_vectors', A));
  });
  it('the advisory lock (per table) is taken BEFORE the embedder choice and the trigger scan', async () => {
    const { client, sql, params } = fakeClient({ stats: A, trigger: true });
    expect(await ensureHnswIndex(client, 'host_vectors', cfg, opts)).toBe('built');
    const lock = sql.indexOf(LOCK);
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(params[lock]).toEqual([hnswLockKey('host_vectors')]);
    expect(lock).toBeLessThan(at(sql, (q) => q.includes('pg_stats')));
    expect(lock).toBeLessThan(at(sql, (q) => q.includes('HAVING count(*)')));
    // Taken once: the build reuses it rather than locking again.
    expect(sql.filter((q) => q === LOCK)).toHaveLength(1);
  });
  it('a second instance that cannot take the lock scans nothing at all', async () => {
    const busy = fakeClient({ stats: A, valid: false, trigger: true, lock: false });
    expect(await ensureHnswIndex(busy.client, 'host_vectors', cfg, opts)).toBe('busy');
    expect(busy.sql.some((q) => q.includes('pg_stats') || q.includes('HAVING') || q.includes('LIMIT $1'))).toBe(false);
    expect(busy.sql.some((q) => q.startsWith('DROP') || q.startsWith('CREATE'))).toBe(false);
  });
  // ADR 1189 TXC-N6 — the same message names the host job (`app.tenant_bypass`).
  it('the embedder choice and the trigger scan run under a short SET LOCAL statement_timeout', async () => {
    const { client, sql } = fakeClient({ stats: A, trigger: true });
    await ensureHnswIndex(client, 'host_vectors', cfg, { ...opts, triggerTimeoutMs: 1234 });
    const trig = at(sql, (q) => q.includes('HAVING count(*)'));
    expect(sql[trig - 1]).toBe(`BEGIN; SET LOCAL statement_timeout = 1234; SELECT set_config('app.tenant_bypass', 'on', true), set_config('app.tenant_job', 'pgvector-hnsw-maintenance', true)`);
    expect(sql[trig + 1]).toBe('COMMIT');
    const stats = at(sql, (q) => q.includes('pg_stats'));
    expect(sql[stats - 1]).toBe(`BEGIN; SET LOCAL statement_timeout = 1234; SELECT set_config('app.tenant_bypass', 'on', true), set_config('app.tenant_job', 'pgvector-hnsw-maintenance', true)`);
    // Default 30 s.
    const d = fakeClient({ stats: A, trigger: true });
    await ensureHnswIndex(d.client, 'host_vectors', cfg, opts);
    expect(d.sql).toContain(`BEGIN; SET LOCAL statement_timeout = 30000; SELECT set_config('app.tenant_bypass', 'on', true), set_config('app.tenant_job', 'pgvector-hnsw-maintenance', true)`);
  });
  it('a trigger scan that times out rolls back and defers; nothing is built', async () => {
    const { client, sql } = fakeClient({ stats: A, triggerTimesOut: true });
    expect(await ensureHnswIndex(client, 'host_vectors', cfg, opts)).toBe('deferred');
    expect(sql).toContain('ROLLBACK');
    expect(sql.some((q) => q.startsWith('CREATE INDEX'))).toBe(false);
  });
  it('auto: below the trigger builds nothing; on: builds regardless', async () => {
    const low = fakeClient({ stats: A, trigger: false });
    expect(await ensureHnswIndex(low.client, 'host_vectors', cfg, opts)).toBe('below-trigger');
    expect(low.sql.some((q) => q.startsWith('CREATE INDEX'))).toBe(false);
    const on = fakeClient({ stats: A, trigger: false });
    expect(await ensureHnswIndex(on.client, 'host_vectors', { ...cfg, mode: 'on' }, opts)).toBe('built');
    expect(on.sql.some((q) => q.includes('HAVING'))).toBe(false);
  });
  it('a valid index: present, no DDL', async () => {
    const { client, sql } = fakeClient({ stats: A, valid: true, trigger: true });
    expect(await ensureHnswIndex(client, 'host_vectors', cfg, opts)).toBe('present');
    expect(sql.some((q) => q.startsWith('CREATE') || q.startsWith('DROP') || q.includes('HAVING'))).toBe(false);
  });
  it('an INVALID index is dropped CONCURRENTLY and rebuilt, under the build session settings', async () => {
    const invalid = fakeClient({ stats: A, valid: false, trigger: true });
    expect(await ensureHnswIndex(invalid.client, 'host_vectors', cfg, opts)).toBe('built');
    const name = hnswIndexName('host_vectors', A);
    expect(invalid.sql).toContain(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    expect(invalid.sql).toContain('SET statement_timeout = 5000');
    expect(invalid.sql).toContain('SET lock_timeout = 1000');
    expect(invalid.sql.indexOf(LOCK)).toBeLessThan(invalid.sql.indexOf(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`));
  });
  it('the build session raises maintenance_work_mem before CREATE INDEX (256MB default, configurable)', async () => {
    const d = fakeClient({ stats: A, trigger: true });
    await ensureHnswIndex(d.client, 'host_vectors', cfg, opts);
    const set = d.sql.indexOf("SET maintenance_work_mem = '256MB'");
    expect(set).toBeGreaterThanOrEqual(0);
    expect(set).toBeLessThan(at(d.sql, (q) => q.startsWith('CREATE INDEX')));
    const c = fakeClient({ stats: A, trigger: true });
    await ensureHnswIndex(c.client, 'host_vectors', cfg, { ...opts, maintenanceWorkMem: '1GB' });
    expect(c.sql).toContain("SET maintenance_work_mem = '1GB'");
  });
  it('a build that times out: its INVALID index is dropped at once and a backoff is recorded', async () => {
    const { client, sql, params } = fakeClient({ stats: A, trigger: true, buildTimesOut: true });
    expect(await ensureHnswIndex(client, 'host_vectors', cfg, { ...opts, backoffHours: 6 })).toBe('deferred');
    const name = hnswIndexName('host_vectors', A);
    const create = at(sql, (q) => q.startsWith('CREATE INDEX'));
    const drop = sql.indexOf(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    expect(drop).toBeGreaterThan(create);
    const write = at(sql, (q) => q.startsWith(`INSERT INTO ${HNSW_BACKOFF_TABLE}`));
    expect(write).toBeGreaterThan(drop);
    expect(params[write]).toEqual([name, 6, 'build_timeout']);
    expect(sql.some((q) => q.startsWith(`CREATE TABLE IF NOT EXISTS ${HNSW_BACKOFF_TABLE}`))).toBe(true);
  });
  it('a live backoff stops the next build before the trigger scan; none is recorded for other failures', async () => {
    const { client, sql } = fakeClient({ stats: A, trigger: true, backoff: true });
    expect(await ensureHnswIndex(client, 'host_vectors', cfg, opts)).toBe('backoff');
    expect(sql.some((q) => q.includes('HAVING') || q.startsWith('CREATE INDEX'))).toBe(false);
    // A non-timeout failure in the build records nothing.
    const other: DdlClient = {
      async query(q: string) {
        if (q.includes('pg_try_advisory_lock')) return { rows: [{ got: true }] };
        if (q.includes('pg_stats')) return { rows: [{ id: A }] };
        if (q.includes('to_regclass(\'openwop_vector_index_backoff\')')) return { rows: [{ present: false }] };
        if (q.includes('HAVING')) return { rows: [{ hit: 1 }] };
        if (q.startsWith('CREATE INDEX')) throw Object.assign(new Error('disk full'), { code: '53100' });
        if (q.startsWith('INSERT') || q.startsWith('CREATE TABLE')) throw new Error('must not record a backoff');
        return { rows: [] };
      },
    };
    expect(await ensureHnswIndex(other, 'host_vectors', cfg, opts)).toBe('deferred');
  });
  it('any failure is deferred, never thrown — at every step of the ladder, not only the first SET (HNSW-6)', async () => {
    const client: DdlClient = { async query() { throw Object.assign(new Error('boom'), { code: '57014' }); } };
    expect(await ensureHnswIndex(client, 'host_vectors', cfg, opts)).toBe('deferred');
    // Fail the Nth statement for every N a full successful build runs.
    const full = fakeClient({ stats: A, valid: false, trigger: true });
    expect(await ensureHnswIndex(full.client, 'host_vectors', cfg, opts)).toBe('built');
    const steps = full.sql.length;
    expect(steps).toBeGreaterThan(8);
    for (let n = 1; n <= steps; n++) {
      const inner = fakeClient({ stats: A, valid: false, trigger: true });
      let i = 0;
      const failing: DdlClient = {
        async query(q: string, p?: unknown[]) {
          i += 1;
          if (i === n) throw Object.assign(new Error(`step ${n} failed`), { code: 'XX000' });
          return inner.client.query(q, p);
        },
      };
      // A failure in a best-effort step (maintenance_work_mem, a ROLLBACK, a drop
      // after a timeout) may still end in a build; nothing ever throws.
      const out = await ensureHnswIndex(failing, 'host_vectors', cfg, opts);
      expect(['deferred', 'built', 'busy'], `step ${n}`).toContain(out);
    }
  });

  it('HNSW-1: an INVALID index is dropped BEFORE a live backoff is honoured', async () => {
    const { client, sql } = fakeClient({ stats: A, valid: false, backoff: true, trigger: true });
    expect(await ensureHnswIndex(client, 'host_vectors', cfg, opts)).toBe('backoff');
    const name = hnswIndexName('host_vectors', A);
    const drop = sql.indexOf(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    expect(drop).toBeGreaterThan(0);
    expect(drop).toBeLessThan(at(sql, (q) => q.startsWith(`SELECT until FROM ${HNSW_BACKOFF_TABLE}`)));
    expect(sql.some((q) => q.startsWith('CREATE INDEX'))).toBe(false);
  });

  it('HNSW-1: a timed-out build whose drop FAILS records no backoff (the next boot drops and retries)', async () => {
    const { client, sql } = fakeClient({ stats: A, trigger: true, buildTimesOut: true, dropFails: true });
    expect(await ensureHnswIndex(client, 'host_vectors', cfg, opts)).toBe('deferred');
    expect(sql.some((q) => q.startsWith(`INSERT INTO ${HNSW_BACKOFF_TABLE}`))).toBe(false);
  });

  it('HNSW-2: an INVALID index another session is still building is left alone (busy)', async () => {
    const { client, sql, params } = fakeClient({ stats: A, valid: false, trigger: true, building: true });
    expect(await ensureHnswIndex(client, 'host_vectors', cfg, opts)).toBe('busy');
    expect(sql.some((q) => q.startsWith('DROP') || q.startsWith('CREATE INDEX'))).toBe(false);
    const probe = at(sql, (q) => q.includes('pg_stat_progress_create_index'));
    expect(params[probe]).toEqual([hnswIndexName('host_vectors', A)]);
  });

  it('HNSW-3: a trigger scan that times out logs the hint and records a trigger_timeout backoff', async () => {
    const { client, sql, params } = fakeClient({ stats: A, triggerTimesOut: true });
    expect(await ensureHnswIndex(client, 'host_vectors', cfg, { ...opts, backoffHours: 3 })).toBe('deferred');
    const write = at(sql, (q) => q.startsWith(`INSERT INTO ${HNSW_BACKOFF_TABLE}`));
    expect(write).toBeGreaterThan(0);
    expect(params[write]).toEqual([hnswIndexName('host_vectors', A), 3, 'trigger_timeout']);
    expect(sql.some((q) => q.startsWith('CREATE INDEX'))).toBe(false);
  });

  it('HNSW-7: with mode=on a trigger_timeout backoff does not apply (on skips the trigger scan); other backoffs still do', async () => {
    const onCfg: HnswConfig = { ...cfg, mode: 'on' };
    const on = fakeClient({ stats: A, backoff: true, backoffReason: 'trigger_timeout' });
    expect(await ensureHnswIndex(on.client, 'host_vectors', onCfg, opts)).toBe('built');
    // `auto` still honours it: it would pay the same trigger scan again.
    const auto = fakeClient({ stats: A, backoff: true, backoffReason: 'trigger_timeout', trigger: true });
    expect(await ensureHnswIndex(auto.client, 'host_vectors', cfg, opts)).toBe('backoff');
    // A build that timed out backs `on` off as before.
    const built = fakeClient({ stats: A, backoff: true, backoffReason: 'build_timeout' });
    expect(await ensureHnswIndex(built.client, 'host_vectors', onCfg, opts)).toBe('backoff');
  });

  it('HNSW-5: a valid index under our name that is not the one we build is a mismatch, not present', async () => {
    const wrong = fakeClient({ stats: A, valid: true, indexDef: `CREATE INDEX x ON public.host_vectors USING hnsw (embedding vector_l2_ops) WHERE (embedder_id = '${A}'::text)` });
    expect(await ensureHnswIndex(wrong.client, 'host_vectors', cfg, opts)).toBe('mismatch');
    expect(wrong.sql.some((q) => q.startsWith('DROP') || q.startsWith('CREATE'))).toBe(false);
    expect(hnswIndexDefMatches(`CREATE INDEX x ON t USING hnsw (embedding vector_cosine_ops) WHERE (embedder_id = '${A}'::text)`, A)).toBe(true);
    expect(hnswIndexDefMatches(`CREATE INDEX x ON t USING hnsw (embedding vector_cosine_ops) WHERE (embedder_id = 'other@3'::text)`, A)).toBe(false);
    expect(hnswIndexDefMatches(null, A)).toBe(false);
  });

  it('HNSW-5/6: the stats read folds the table name like Postgres does; the lock is the two-key form', () => {
    expect(HNSW_EMBEDDER_FROM_STATS_SQL).toContain('tablename = lower($1)');
    expect(ADVISORY_TRY_LOCK_SQL).toBe(LOCK);
  });
});

describe('query — the ANN branch and its short-page backstop', () => {
  const vec = [1, 0, 0];
  function recorder(pages: Array<Array<Record<string, unknown>>>) {
    const calls: unknown[][] = [];
    const via: Array<'run' | 'ann'> = [];
    const page = () => ({ rows: pages[Math.min(calls.length - 1, pages.length - 1)]! });
    const run: SqlRunner = async (_sql, params) => { calls.push(params); via.push('run'); return page(); };
    const annTenants: Array<string | undefined> = [];
    const runAnn: AnnSqlRunner = async (_sql, params, opts) => { calls.push(params); via.push('ann'); annTenants.push(opts?.tenantId); return page(); };
    return { run, runAnn, calls, via, annTenants };
  }
  const row = (id: string, mine: number) => ({ legacy: 0, stamped: mine, other: 0, mine, id, metadata: null, score: 0.9 });
  /** Sizes as an earlier query saw them. */
  const seen = (mine: number, tenant = 't', ns = 'n') => {
    const s = new AnnNamespaceSizes();
    s.set(AnnNamespaceSizes.key(tenant, ns, A), mine);
    return s;
  };

  it('without annMinRows every query is exact ($6 = HNSW_EXACT_ONLY)', async () => {
    const { run, calls } = recorder([[row('a', 1)]]);
    await createPgVectorVector({ tenantId: 't' }, { run, dim: 3 }).query({ namespace: 'n', vector: vec, topK: 5, embedderId: A });
    expect(calls).toHaveLength(1);
    expect(calls[0]![5]).toBe(HNSW_EXACT_ONLY);
  });
  it('a full ANN page is returned as is, and the ANN branch goes through runAnn (the SET LOCAL transaction)', async () => {
    const { run, runAnn, calls, via, annTenants } = recorder([[row('a', 500), row('b', 500)]]);
    const r = await createPgVectorVector({ tenantId: 't' }, { run, runAnn, dim: 3, annMinRows: 100, annSizes: seen(500) })
      .query({ namespace: 'n', vector: vec, topK: 2, embedderId: A }) as { matches: unknown[] };
    expect(calls).toHaveLength(1);
    expect(calls[0]![5]).toBe(100);
    expect(via).toEqual(['ann']);
    // Grade fix TXC-N7 — the ANN transaction is told the vector's tenant.
    expect(annTenants).toEqual(['t']);
    expect(r.matches).toHaveLength(2);
  });
  it('the first query of a namespace is exact and plain (no transaction); it learns the size for the next', async () => {
    const { run, runAnn, calls, via } = recorder([[row('a', 500), row('b', 500)]]);
    const annSizes = new AnnNamespaceSizes();
    const v = createPgVectorVector({ tenantId: 't' }, { run, runAnn, dim: 3, annMinRows: 100, annSizes });
    await v.query({ namespace: 'n', vector: vec, topK: 2, embedderId: A });
    expect(calls[0]![5]).toBe(HNSW_EXACT_ONLY);
    expect(via).toEqual(['run']);
    await v.query({ namespace: 'n', vector: vec, topK: 2, embedderId: A });
    expect(calls[1]![5]).toBe(100);
    expect(via).toEqual(['run', 'ann']);
  });
  it('while the index is not ready, a large namespace stays exact and never pays the transaction', async () => {
    const { run, runAnn, calls, via } = recorder([[row('a', 500), row('b', 500)]]);
    await createPgVectorVector({ tenantId: 't' }, { run, runAnn, dim: 3, annMinRows: 100, annSizes: seen(500), annReady: () => false })
      .query({ namespace: 'n', vector: vec, topK: 2, embedderId: A });
    expect(calls[0]![5]).toBe(HNSW_EXACT_ONLY);
    expect(via).toEqual(['run']);
  });
  it('HNSW-4/5: readiness is per embedder — a query by another embedder stays exact', async () => {
    const { run, runAnn, calls, via } = recorder([[row('a', 500), row('b', 500)]]);
    const seenOther = new AnnNamespaceSizes();
    seenOther.set(AnnNamespaceSizes.key('t', 'n', 'other@3'), 500);
    const asked: string[] = [];
    await createPgVectorVector({ tenantId: 't' }, {
      run, runAnn, dim: 3, annMinRows: 100, annSizes: seenOther, annReady: (eid) => { asked.push(eid); return eid === A; },
    }).query({ namespace: 'n', vector: vec, topK: 2, embedderId: 'other@3' });
    expect(asked).toEqual(['other@3']);
    expect(calls[0]![5]).toBe(HNSW_EXACT_ONLY);
    expect(via).toEqual(['run']);
  });

  it('a namespace known to be small stays exact and plain', async () => {
    const { run, runAnn, calls, via } = recorder([[row('a', 5)]]);
    await createPgVectorVector({ tenantId: 't' }, { run, runAnn, dim: 3, annMinRows: 100, annSizes: seen(5) })
      .query({ namespace: 'n', vector: vec, topK: 2, embedderId: A });
    expect(calls[0]![5]).toBe(HNSW_EXACT_ONLY);
    expect(via).toEqual(['run']);
  });
  it('a short ANN page (fewer than min(topK, mine)) is re-asked exactly, once, outside the transaction', async () => {
    const { run, runAnn, calls, via } = recorder([[row('a', 500)], [row('a', 500), row('b', 500), row('c', 500)]]);
    const r = await createPgVectorVector({ tenantId: 't' }, { run, runAnn, dim: 3, annMinRows: 100, annSizes: seen(500) })
      .query({ namespace: 'n', vector: vec, topK: 3, embedderId: A }) as { matches: Array<{ id: string }> };
    expect(calls).toHaveLength(2);
    expect(calls[1]![5]).toBe(HNSW_EXACT_ONLY);
    expect(via).toEqual(['ann', 'run']);
    expect(r.matches.map((m) => m.id)).toEqual(['a', 'b', 'c']);
  });
  it('below annMinRows (the exact branch ran) a short page is the whole namespace: no re-ask', async () => {
    const { run, calls } = recorder([[row('a', 1)]]);
    await createPgVectorVector({ tenantId: 't' }, { run, dim: 3, annMinRows: 100 }).query({ namespace: 'n', vector: vec, topK: 10, embedderId: A });
    expect(calls).toHaveLength(1);
  });
  it('the size memory is bounded: the oldest entry is evicted first', () => {
    const s = new AnnNamespaceSizes(2);
    s.set('a', 1); s.set('b', 2); s.set('a', 3); s.set('c', 4);
    expect(s.get('b')).toBeUndefined();
    expect(s.get('a')).toBe(3);
    expect(s.get('c')).toBe(4);
  });
});
