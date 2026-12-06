/**
 * ADR 1211 D6 (P2) — fill in the owner of media byte rows written before ADR 1211.
 *
 * A bounded step, `backfillAssetOwnerScopeStep()`, driven by the ADR 1122
 * asset-grant reconcile tick on its own cursor, and only while
 * `OPENWOP_ASSET_SCOPE` is `report` or `enforce`.
 *
 * Walk: `media:bytes` rows by key, then the legacy byte rows under `media:asset`
 * (the library's own rows share that prefix and are skipped by shape), 200 rows a
 * step. A step stops at the first row of a FOURTH distinct tenant, so the
 * per-tenant reference maps below stay bounded (the ADR 1122 P1a rule).
 *
 * Per row, in order:
 *  - a personal tenant, an expired row, or a `system:` row: skipped;
 *  - a stamped row: rewritten ONLY to match its library row (`backfill:library`),
 *    the repair path for a library PATCH whose byte re-stamp failed;
 *  - an unscoped row: the first source that answers decides:
 *      1. `library` — the media feature's token index (`AssetOrgResolver.ownerOf`);
 *      2. `run`     — `aiOrigin.runId` through `knownOwnerOfRun`;
 *      3. `refs`    — every registered `registerAssetOwnerRefSource` that names the
 *         token. The org is stamped only when every reference names the same org,
 *         the project only when every reference also names the same project (else
 *         org only). A disagreement stamps nothing and counts `ambiguous`.
 *    No answer: `unresolved` (the row stays at the tenant floor).
 * Every stamp is a compare-and-swap that only lands on a row still unscoped
 * (`setMediaAssetOwner(…, 'unscoped')`), so a concurrent write always wins.
 *
 * Progress and evidence live in ONE host-global row, `asset:scope-backfill`. A
 * completed pass logs `asset_scope_backfill_complete` with its counts and the
 * next step starts a new pass (cheap: every stamped row is a point read of its
 * library row at most). Nothing is logged per stamped row; an ambiguous row logs
 * `asset_scope_backfill_ambiguous {tenantId, orgCount}`, never the token.
 *
 * A step that throws leaves the cursor where it was; the next tick retries. It
 * never fails a read or a write.
 *
 * Bounded WORK, not only rows (review F2 on #6604). A `refs` source may scan far more
 * than one tenant (Documents lists every document row), so a step:
 *  - stops at a wall-clock budget (`STEP_BUDGET_MS`, under the reconcile tick's 10 s
 *    timeout), checked between rows and inside the reference scan;
 *  - builds at most ONE tenant's reference map; a row that needs a second stops the
 *    step there (the next step resumes at that row);
 *  - caches each built map (or a source failure, a timeout, an over-cap scan) for
 *    `REF_CACHE_TTL_MS`, so a tenant whose rows span many steps is scanned once,
 *    and a scan that cannot finish does not stall the walk on every step;
 *  - caps one tenant's map at `MAX_REFS_PER_TENANT` references.
 * And it never overlaps itself: one step at a time per process (single-flight; the
 * tick's timeout does not cancel a step, so the next tick sees it still running and
 * returns `busy`), and the progress row is written by compare-and-swap, so a step
 * that raced another instance's drops its write instead of moving the cursor back
 * or counting twice (`asset_scope_backfill_raced`).
 */
import { DurableCollection, hostExtStorage } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { assetOrgResolver, assetScopeMode } from './assetAccess.js';
import { knownOwnerOfRun } from './assetOwnerOfRun.js';
import { assetOwnerRefSources, type AssetOwnerRef } from './assetOwnerRefSources.js';
import { setMediaAssetOwner, type MediaOwnerSubject, type MediaScopedBy } from './inMemorySurfaces.js';
import { isPersonalTenantId } from './requestSubject.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.assetOwnerBackfill');

// ── the adopter seam (the registry is a leaf module: see its header) ──────────

export { registerAssetOwnerRefSource, __unregisterAssetOwnerRefSource, type AssetOwnerRef, type AssetOwnerRefSource } from './assetOwnerRefSources.js';

// ── progress ─────────────────────────────────────────────────────────────────

export interface BackfillCounts {
  stamped: { library: number; run: number; refs: number };
  ambiguous: number;
  unresolved: number;
  skipped: number;
}
interface BackfillProgress {
  key: 'progress';
  /** `b:<kv key>` in the `media:bytes` walk, `l:<kv key>` in the legacy walk. */
  cursor?: string;
  passStartedAt: string;
  counts: BackfillCounts;
  /** The last COMPLETED pass, kept while the next one runs (Data Health reads it). */
  lastPass?: { startedAt: string; completedAt: string; counts: BackfillCounts };
}

const progress = new DurableCollection<BackfillProgress>('asset:scope-backfill', (p) => p.key);
declareCollection('asset:scope-backfill', { // ADR 1169 P2 / ADR 1211 D6
  owner: 'host', description: 'The ADR 1211 asset owner backfill: its cursor over media byte rows and the counts of the current and last completed pass', tenantKey: 'host-global', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'one row: a cursor and counts' },
  // ADR 1182 P5 — mirrors `BackfillProgress`.
  schema: {
    type: 'object',
    required: ['key', 'passStartedAt', 'counts'],
    additionalProperties: false,
    $defs: {
      n: { type: 'integer', minimum: 0 },
      counts: {
        type: 'object',
        required: ['stamped', 'ambiguous', 'unresolved', 'skipped'],
        additionalProperties: false,
        properties: {
          stamped: {
            type: 'object', required: ['library', 'run', 'refs'], additionalProperties: false,
            properties: { library: { $ref: '#/$defs/n' }, run: { $ref: '#/$defs/n' }, refs: { $ref: '#/$defs/n' } },
          },
          ambiguous: { $ref: '#/$defs/n' }, unresolved: { $ref: '#/$defs/n' }, skipped: { $ref: '#/$defs/n' },
        },
      },
    },
    properties: {
      key: { const: 'progress' },
      cursor: { type: 'string', pattern: '^[bl]:' },
      passStartedAt: { type: 'string', minLength: 1 },
      counts: { $ref: '#/$defs/counts' },
      lastPass: {
        type: 'object', required: ['startedAt', 'completedAt', 'counts'], additionalProperties: false,
        properties: { startedAt: { type: 'string', minLength: 1 }, completedAt: { type: 'string', minLength: 1 }, counts: { $ref: '#/$defs/counts' } },
      },
    },
  },
});

const zero = (): BackfillCounts => ({ stamped: { library: 0, run: 0, refs: 0 }, ambiguous: 0, unresolved: 0, skipped: 0 });

/** The backfill's progress, for Data Health. `null` before the first step. */
export async function readAssetScopeBackfillProgress(): Promise<Omit<BackfillProgress, 'key'> | null> {
  const p = await progress.get('progress');
  if (!p) return null;
  const { key: _k, ...rest } = p;
  void _k;
  return rest;
}

// ── the step ─────────────────────────────────────────────────────────────────

const BYTES_PREFIX = 'hostext:media:bytes:';
const LEGACY_PREFIX = 'hostext:media:asset:';
export const BACKFILL_ROWS_PER_STEP = 200;
const MAX_TENANTS_PER_STEP = 3;
/** Under the reconcile tick's 10 s `withTimeout`, so a step ends on its own. */
export const STEP_BUDGET_MS = 8_000;
/** Fresh reference-map builds per step (each may scan a whole store). */
const MAX_REF_BUILDS_PER_STEP = 1;
const MAX_REFS_PER_TENANT = 50_000;
const REF_CACHE_TTL_MS = 5 * 60_000;
const REF_CACHE_MAX = 8;

interface ByteRow {
  token: string;
  tenantId: string;
  contentType: string;
  expiresAtMs: number;
  orgId?: string;
  ownerSubject?: MediaOwnerSubject;
  scopedBy?: MediaScopedBy;
  aiOrigin?: { runId?: string };
}

function byteRowOf(value: string): ByteRow | null {
  let v: unknown;
  try { v = JSON.parse(value); } catch { return null; }
  const r = v as Partial<ByteRow> & { assetId?: unknown };
  // A library row (the legacy prefix's other tenant) carries an assetId; a byte row never does.
  if (!r || typeof r !== 'object' || r.assetId !== undefined) return null;
  if (typeof r.token !== 'string' || typeof r.tenantId !== 'string' || typeof r.contentType !== 'string' || typeof r.expiresAtMs !== 'number') return null;
  return r as ByteRow;
}

async function pageOf(prefix: string, after: string | undefined, limit: number): Promise<Array<{ key: string; value: string }>> {
  const storage = hostExtStorage();
  return storage.kvListPage
    ? [...(await storage.kvListPage(prefix, { ...(after ? { after } : {}), limit }))]
    : (await storage.kvList(prefix)).filter((r) => !after || r.key > after).sort((a, b) => byKey(a.key, b.key)).slice(0, limit);
}

/** Code-unit order, the order `kvListPage` pages in and the `>` cursor compares by.
 *  Not `localeCompare`: a locale order disagrees with `>` on `:`/`-`/`_`, so a cursor
 *  would skip or repeat rows. */
export function byKey(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

type Owner = { orgId: string; ownerSubject?: MediaOwnerSubject };
const projectOf = (s: { kind: string; id: string } | undefined): MediaOwnerSubject | undefined => (s?.kind === 'project' ? { kind: 'project', id: s.id } : undefined);

/** The `refs` verdict for one token: an owner, `ambiguous`, or nothing. */
function agree(refs: AssetOwnerRef[] | undefined): Owner | 'ambiguous' | undefined {
  if (!refs || refs.length === 0) return undefined;
  const orgs = new Set(refs.map((r) => r.orgId));
  if (orgs.size !== 1) return 'ambiguous';
  const orgId = refs[0]!.orgId;
  const projects = new Set(refs.map((r) => projectOf(r.ownerSubject)?.id ?? ''));
  if (projects.size === 1) {
    const only = [...projects][0]!;
    return only ? { orgId, ownerSubject: { kind: 'project', id: only } } : { orgId };
  }
  return { orgId }; // the references disagree on the project: org only
}

type RefMap = Map<string, AssetOwnerRef[]>;

/** Built reference maps, by tenant, across steps (a `null` map = "the refs source
 *  answers nothing for this tenant" until it expires). Bounded, oldest out. */
const refCache = new Map<string, { at: number; map: RefMap | null }>();
function cachedRefs(tenantId: string, now: number): { map: RefMap | null } | undefined {
  const hit = refCache.get(tenantId);
  if (!hit) return undefined;
  if (now - hit.at > REF_CACHE_TTL_MS) { refCache.delete(tenantId); return undefined; }
  return { map: hit.map };
}
function cacheRefs(tenantId: string, map: RefMap | null, now: number): void {
  refCache.delete(tenantId);
  refCache.set(tenantId, { at: now, map });
  while (refCache.size > REF_CACHE_MAX) refCache.delete(refCache.keys().next().value as string);
}

/** One tenant's reference map. `null` when a source failed, the scan passed the
 *  step's deadline, or it passed `MAX_REFS_PER_TENANT`: the refs source then
 *  answers nothing for that tenant (its rows count `unresolved`). */
async function refsFor(tenantId: string, deadline: number): Promise<RefMap | null> {
  const map: RefMap = new Map();
  let n = 0;
  for (const [name, source] of assetOwnerRefSources()) {
    try {
      for await (const ref of source(tenantId)) {
        if (++n > MAX_REFS_PER_TENANT) { log.warn('asset_scope_backfill_refs_capped', { source: name, tenantId, cap: MAX_REFS_PER_TENANT }); return null; }
        if ((n & 255) === 0 && Date.now() > deadline) { log.warn('asset_scope_backfill_refs_timeout', { source: name, tenantId }); return null; }
        if (!ref || typeof ref.token !== 'string' || typeof ref.orgId !== 'string' || !ref.orgId) continue;
        const list = map.get(ref.token) ?? [];
        list.push(ref);
        map.set(ref.token, list);
      }
    } catch (err) {
      log.warn('asset_scope_backfill_ref_source_failed', { source: name, tenantId, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
    if (Date.now() > deadline) { log.warn('asset_scope_backfill_refs_timeout', { source: name, tenantId }); return null; }
  }
  return map;
}

export interface BackfillStepReport { rows: number; done: boolean; counts: BackfillCounts; busy?: true; raced?: true }

let inFlight = false;

/**
 * One bounded step. Returns what it did; `done` when this step completed a pass.
 * Does nothing (and reports `rows: 0`) while `OPENWOP_ASSET_SCOPE` is `off`, and
 * reports `busy` (also `rows: 0`) while another step of this process is running.
 */
export interface BackfillStepOptions {
  /** Wall-clock budget for the step (default `STEP_BUDGET_MS`). */
  budgetMs?: number;
  /** Fresh reference-map builds allowed this step (default 1). */
  refBuildsPerStep?: number;
}
export async function backfillAssetOwnerScopeStep(limit = BACKFILL_ROWS_PER_STEP, opts: BackfillStepOptions = {}): Promise<BackfillStepReport> {
  if (assetScopeMode() === 'off') return { rows: 0, done: false, counts: zero() };
  if (inFlight) return { rows: 0, done: false, counts: zero(), busy: true };
  inFlight = true;
  try {
    return await step(limit, opts.budgetMs ?? STEP_BUDGET_MS, opts.refBuildsPerStep ?? MAX_REF_BUILDS_PER_STEP);
  } finally {
    inFlight = false;
  }
}

async function step(limit: number, budgetMs: number, maxRefBuilds: number): Promise<BackfillStepReport> {
  const stepCounts = zero();
  const now = Date.now();
  const deadline = now + budgetMs;
  const read = await progress.get('progress');
  const cur: BackfillProgress = read ?? { key: 'progress', passStartedAt: new Date(now).toISOString(), counts: zero() };
  const phase = cur.cursor?.startsWith('l:') ? 'l' : 'b';
  const after = cur.cursor ? cur.cursor.slice(2) : undefined;
  const prefix = phase === 'b' ? BYTES_PREFIX : LEGACY_PREFIX;
  const rows = await pageOf(prefix, after, limit);

  const tenants = new Set<string>();
  const refMaps = new Map<string, RefMap | null>();
  let refBuilds = 0;
  const resolver = assetOrgResolver();
  let lastKey: string | undefined;
  let stoppedEarly = false;
  let handled = 0;
  for (const { key, value } of rows) {
    if (handled > 0 && Date.now() > deadline) { stoppedEarly = true; break; } // the budget: resume here next step
    const row = byteRowOf(value);
    if (row && !tenants.has(row.tenantId)) {
      if (tenants.size >= MAX_TENANTS_PER_STEP) { stoppedEarly = true; break; }
      tenants.add(row.tenantId);
    }
    const keyBefore = lastKey;
    lastKey = key;
    handled += 1;
    if (!row) continue; // a library row under the legacy prefix, or garbage: not a byte row
    const { tenantId, token } = row;
    if (isPersonalTenantId(tenantId) || row.expiresAtMs <= now || row.scopedBy?.startsWith('system:')) { stepCounts.skipped += 1; continue; }

    const library = resolver?.ownerOf ? await resolver.ownerOf(tenantId, token) : undefined;
    if (row.scopedBy) {
      // Stamped: only ever brought into line with its library row.
      if (library && (library.orgId !== row.orgId || library.ownerSubject?.id !== row.ownerSubject?.id)) {
        if ((await setMediaAssetOwner(tenantId, token, library, 'any', 'backfill:library')) === 'set') stepCounts.stamped.library += 1;
      } else {
        stepCounts.skipped += 1;
      }
      continue;
    }
    if (library) {
      if ((await setMediaAssetOwner(tenantId, token, library, 'unscoped', 'backfill:library')) === 'set') stepCounts.stamped.library += 1;
      continue;
    }
    const fromRun = await knownOwnerOfRun(tenantId, row.aiOrigin?.runId);
    if (fromRun) {
      if ((await setMediaAssetOwner(tenantId, token, fromRun, 'unscoped', 'backfill:run')) === 'set') stepCounts.stamped.run += 1;
      continue;
    }
    if (!refMaps.has(tenantId)) {
      const hit = cachedRefs(tenantId, Date.now());
      if (hit) refMaps.set(tenantId, hit.map);
      else if (refBuilds >= maxRefBuilds) {
        // A second scan this step: stop BEFORE this row (it was not handled), so the
        // next step resumes here with the scan budget to itself.
        lastKey = keyBefore;
        handled -= 1;
        stoppedEarly = true;
        break;
      } else {
        refBuilds += 1;
        const built = await refsFor(tenantId, deadline);
        cacheRefs(tenantId, built, Date.now());
        refMaps.set(tenantId, built);
      }
    }
    const verdict = agree(refMaps.get(tenantId)?.get(token));
    if (verdict === 'ambiguous') {
      stepCounts.ambiguous += 1;
      log.info('asset_scope_backfill_ambiguous', { tenantId, orgCount: new Set((refMaps.get(tenantId)?.get(token) ?? []).map((r) => r.orgId)).size });
      continue;
    }
    if (verdict) {
      if ((await setMediaAssetOwner(tenantId, token, verdict, 'unscoped', 'backfill:refs')) === 'set') stepCounts.stamped.refs += 1;
      continue;
    }
    stepCounts.unresolved += 1;
  }

  // Where the walk goes next.
  let nextCursor: string | undefined;
  let done = false;
  if (stoppedEarly || rows.length >= limit) nextCursor = lastKey ? `${phase}:${lastKey}` : cur.cursor;
  else if (phase === 'b') nextCursor = 'l:'; // the bytes walk is exhausted: the legacy walk next
  else done = true;
  if (nextCursor === 'l:') nextCursor = `l:${LEGACY_PREFIX}`; // start the legacy walk at its prefix

  const counts = add(cur.counts, stepCounts);
  const completedAt = new Date().toISOString();
  const next: BackfillProgress = done
    ? { key: 'progress', passStartedAt: completedAt, counts: zero(), lastPass: { startedAt: cur.passStartedAt, completedAt, counts } }
    : { ...cur, ...(nextCursor ? { cursor: nextCursor } : {}), counts };
  // Compare-and-swap against the row this step read: a step on another instance
  // that wrote in between wins, and this one's cursor and counts are dropped (its
  // stamps were each a CAS on an unscoped row, so nothing is double-written).
  if (!(await progress.compareAndSwap(read, next))) {
    log.warn('asset_scope_backfill_raced', { rows: handled });
    return { rows: handled, done: false, counts: stepCounts, raced: true };
  }
  if (done) log.info('asset_scope_backfill_complete', { startedAt: cur.passStartedAt, completedAt, ...flat(counts) });
  return { rows: handled, done, counts: stepCounts };
}

function add(a: BackfillCounts, b: BackfillCounts): BackfillCounts {
  return {
    stamped: { library: a.stamped.library + b.stamped.library, run: a.stamped.run + b.stamped.run, refs: a.stamped.refs + b.stamped.refs },
    ambiguous: a.ambiguous + b.ambiguous,
    unresolved: a.unresolved + b.unresolved,
    skipped: a.skipped + b.skipped,
  };
}
const flat = (c: BackfillCounts): Record<string, number> => ({ stampedLibrary: c.stamped.library, stampedRun: c.stamped.run, stampedRefs: c.stamped.refs, ambiguous: c.ambiguous, unresolved: c.unresolved, skipped: c.skipped });

/** Test seam: forget the progress row and the cached reference maps, so the next
 *  step starts a fresh pass. */
export async function __resetAssetScopeBackfill(): Promise<void> { await progress.delete('progress'); refCache.clear(); }
