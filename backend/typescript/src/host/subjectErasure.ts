/**
 * Subject-erasure registry (GDPR data-subject erasure, cross-feature).
 *
 * A neutral host-level seam so a data-subject "delete" reaches ALL of a subject's
 * data, not just the feature that fielded the request. Consent (ADR 0020) owns the
 * request and calls `eraseSubject`; feature packages that store subject-keyed data
 * (Analytics events, future Email send-logs) register a `purgeSubject` handler.
 * Decoupled — Consent stays the foundation and does NOT depend on its consumers;
 * it just fans out to whoever registered.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createLogger } from '../observability/logger.js';
import { assertNoRetentionHold, HELD_CHARGE_OUTCOMES, RetentionHoldError, type HeldChargeOutcome, type RetentionHoldRecord } from './retentionHold.js';
import { dsarSubjectHash } from './dsarSubjectHash.js';
import { classifySubjectErasersForBuild } from './subjectEraserManifest.js';
import { recordEntry } from './tracegateEntry.js';

import { subjectHashingLogger } from './subjectErasureLog.js';
import { noteTestWipe, restoreArrayUnion } from './testWipes.js';
// Every subject identifier this file logs is hashed (subjectErasureLog.ts).
const log = subjectHashingLogger(createLogger('host.subjectErasure'));

/**
 * ADR 0657 D7 — the DSAR an eraser is running under.
 *
 * Erasers are invoked once per RESOLVED key, so an eraser handed `crm:c1` has
 * no way to know the request was for `u1` — yet a tombstone it writes must be
 * reversible as a GROUP (readmit clears every tombstone one DSAR wrote,
 * including the resolved keys the resolvers can no longer recover once the
 * ident rows are gone). The whole of `eraseSubject` (resolution + fan-out)
 * runs inside this store, so `currentErasureRequest()` answers with the
 * REQUESTED key from inside any eraser, for any resolved key, and `undefined`
 * outside a fan-out (an eraser called directly by a test or a route is not
 * under a DSAR and must not stamp one).
 */
export interface ErasureRequestContext {
  tenantId: string;
  /** The key the DSAR was requested for — NOT the resolved key the eraser was handed. */
  requestedKey: string;
}
const erasureRequest = new AsyncLocalStorage<ErasureRequestContext>();

/** The DSAR the current async context is executing under, or `undefined` when
 *  not inside `eraseSubject` at all. */
export function currentErasureRequest(): ErasureRequestContext | undefined {
  return erasureRequest.getStore();
}

/** ADR 1245 D5 — the access export's twin of the erasure request context, so
 *  `currentSubjectRequest` is defined under both. */
const exportRequest = new AsyncLocalStorage<{ tenantId: string; requestedKey: string; stopsCharges?: true }>();

/** Run `fn` as the access export requested for `requestedKey` (`subjectExport.ts`). */
export function runUnderExportRequest<T>(tenantId: string, requestedKey: string, fn: () => Promise<T>): Promise<T> {
  return exportRequest.run({ tenantId, requestedKey }, fn);
}

/** ADR 1328 D7 — true while `refuseErasureUnderHold` resolves whose charges to stop. A
 *  resolver must then throw rather than pick one of several people a key could name. */
export function isChargeStopRequest(): boolean { return exportRequest.getStore()?.stopsCharges === true; }

/**
 * ADR 1245 D5 — the current DSAR (erasure or access export) as an identity object,
 * or `undefined` outside both. One object per request, stable for its whole fan-out,
 * so a feature can key per-request state on it (a `WeakMap`), e.g. which keys it
 * derived ITSELF from a subject it already resolved.
 */
export function currentSubjectRequest(): object | undefined {
  return erasureRequest.getStore() ?? exportRequest.getStore();
}

/**
 * CONS-30 (ADR 0657 D12) — per-eraser timeout. A single eraser awaiting a
 * store that never answers used to pin the WHOLE fan-out (and the DSAR route
 * behind it) forever: no failure, no receipt, no retry. A timeout is counted
 * exactly like a throw — into `failed`, with the eraser NAMED in
 * `failedFeatures` — and the fan-out continues to the next eraser/key.
 * `OPENWOP_ERASER_TIMEOUT_MS`: default 10 000, read per call, `0` disables.
 */
const ERASER_TIMEOUT_DEFAULT_MS = 10_000;
function eraserTimeoutMs(): number {
  const raw = process.env.OPENWOP_ERASER_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return ERASER_TIMEOUT_DEFAULT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : ERASER_TIMEOUT_DEFAULT_MS;
}

class SubjectEraserTimeoutError extends Error {
  constructor(eraser: string, ms: number) {
    super(`subject eraser ${eraser} did not settle within ${ms} ms`);
    this.name = 'SubjectEraserTimeoutError';
  }
}

/**
 * ADR 1237 P5 — the per-row guard for subject erasers. A store-walking eraser
 * used to throw on the first malformed row (a string where it expected an array,
 * a field that fails a validator), which ended its WHOLE feature's erasure for
 * that subject: every later row, and every later store in the feature, kept the
 * person's data. The generated subject probe found 14 erasers doing this.
 *
 * Wrap each row's work in `guard.row(...)`: a row that throws is logged and
 * counted, and the loop goes on to the next row. `guard.done()` then throws
 * `SubjectEraserRowError` if any row failed, so the fan-out still records the
 * eraser as FAILED, by name: the erasure reports incomplete, never success with
 * gaps. Call `done()` once, after every loop the eraser runs.
 */
export class SubjectEraserRowError extends Error {
  /** The first failure's own `code` (e.g. `conflict` for a lost write race), else `subject_eraser_row_failed`. */
  readonly code: string;
  constructor(readonly eraser: string, readonly failedRows: number, readonly firstError: string, firstCode?: string) {
    super(`subject eraser ${eraser}: ${failedRows} row(s) could not be erased (first: ${firstError})`);
    this.name = 'SubjectEraserRowError';
    this.code = firstCode ?? 'subject_eraser_row_failed';
  }
}

/** An eraser failed on something only the host's operator can settle, at a provider the
 *  workspace cannot look into. The result says so: a retry alone will not help. */
export class SubjectEraserNeedsOperatorError extends Error {
  constructor(readonly provider: 'stripe', cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'SubjectEraserNeedsOperatorError';
  }
}

export interface SubjectEraserRowGuard {
  /** Run one row's erasure. A throw is recorded, not propagated; resolves `undefined` then. */
  row<R>(work: () => Promise<R> | R, rowId?: string): Promise<R | undefined>;
  /** Record a row that could not be erased without a throw (e.g. a lost write race). */
  fail(rowId: string, error: string, code?: string): void;
  /** How many rows have failed so far. */
  readonly failedRows: number;
  /** Throw `SubjectEraserRowError` if any row failed. */
  done(): void;
}

export function subjectEraserRowGuard(eraser: string): SubjectEraserRowGuard {
  let failedRows = 0;
  let firstError = '';
  let firstCode: string | undefined;
  return {
    async row<R>(work: () => Promise<R> | R, rowId?: string): Promise<R | undefined> {
      try {
        return await work();
      } catch (err) {
        const code: unknown = err !== null && typeof err === 'object' ? Reflect.get(err, 'code') : undefined;
        this.fail(rowId ?? '?', err instanceof Error ? err.message : String(err), typeof code === 'string' ? code : undefined);
        return undefined;
      }
    },
    fail(rowId: string, error: string, code?: string): void {
      failedRows += 1;
      if (failedRows === 1) { firstError = error; firstCode = code; }
      // The row id only: never the row, which holds the subject's data.
      log.error('subject_eraser_row_failed', { eraser, rowId, error });
    },
    get failedRows() { return failedRows; },
    done(): void {
      if (failedRows > 0) throw new SubjectEraserRowError(eraser, failedRows, firstError, firstCode);
    },
  };
}

async function withEraserTimeout<T>(work: Promise<T>, ms: number, eraser: string): Promise<T> {
  if (ms <= 0) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SubjectEraserTimeoutError(eraser, ms)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A per-feature subject-purge handler. Invoked ONCE PER linked subject-key (see
 * `SubjectKeyResolver`) — so it MUST be idempotent / side-effect-free beyond deletion
 * (never per-call counters, notifications, etc., which would fire K times). It deletes or
 * anonymizes this tenant's rows keyed by `subjectKey`; a key from a different identity space
 * simply matches nothing (a harmless no-op).
 */
export type SubjectEraser = (tenantId: string, subjectKey: string) => Promise<void | SubjectEraseReport | SubjectKeptOutside>;

/** An erased person's data that stays with a provider we cannot erase from. Counts nothing:
 *  it only makes the erasure result say so, for the operator to finish there. */
export interface SubjectKeptOutside { keptOutside: 'stripe' }

/**
 * WF-TWIN-3 / GEN-TWIN-4 — what an eraser ACTUALLY touched.
 *
 * `failed === 0` used to be the whole success test, and it is satisfied by a
 * fan-out that matched nothing anywhere: every eraser is individually correct and
 * tenant-scoped, so handing them the WRONG tenant makes each one a silent, honest
 * no-op and the composition reports a clean erasure over data that was never
 * reached. The three-layer manifest proves an eraser was registered and RAN; it
 * cannot prove it was handed the tenant its data lives in.
 *
 * Returning this is OPTIONAL and additive — an eraser that returns `void` is
 * simply not counted in `reportingErasers`, so a partial roll-out never turns
 * "nobody reports" into a false zero.
 */
export interface SubjectEraseReport {
  /** Rows deleted or scrubbed by this eraser, for this (tenant, key) pair. */
  rowsTouched: number;
}



/**
 * Expands a subject to the FULL set of its linked identity keys (ADR 0381). A person's data
 * spans identity spaces — a CDP `sessionKey` and a CRM `contactId` for the same person are
 * joined by `analytics:identity-link`; without expansion an erasure keyed by one never reaches
 * data keyed by the other. The owning feature registers a resolver (host never imports the
 * feature); `eraseSubject` runs every resolver UPFRONT (before any eraser) so no eraser races
 * another eraser's deletion of the link. MUST return ONLY authoritative, store-backed
 * same-subject keys (never a heuristic match) — that is what prevents over-erasure. Best-effort:
 * a throwing resolver is caught, degrading to the keys resolved so far (the bare subjectKey is
 * always retained).
 */
export type SubjectKeyResolver = (tenantId: string, subjectKey: string) => Promise<readonly string[]>;

const erasers: SubjectEraser[] = [];
const resolvers: SubjectKeyResolver[] = [];

/**
 * The eraser's stable id. `fn.name` is what `eraseSubject` already reports as
 * `failedFeatures`, so it is the id the manifest keys on too — one name, not
 * two that can disagree.
 */
export function subjectEraserId(fn: SubjectEraser): string {
  return fn.name;
}

/** Register a per-feature subject-purge handler (idempotent by reference, and
 *  by name plus source for an inline eraser re-created by a second boot).
 *
 *  WF-CONS-2 — the handler MUST be a NAMED function. An anonymous one has
 *  `fn.name === ''`, which makes it unreportable in `failedFeatures` and
 *  invisible to the `EXPECTED_SUBJECT_ERASERS` manifest, i.e. exactly the
 *  "never-registered is indistinguishable from clean" state the manifest
 *  exists to end. Throwing at REGISTRATION (boot) rather than at DSAR time is
 *  deliberate: a compliance path must not discover its own gap mid-request. */
export function registerSubjectEraser(fn: SubjectEraser): void {
  if (!fn.name) {
    throw new Error('registerSubjectEraser requires a NAMED function — an anonymous eraser cannot be reported or manifest-checked (WF-CONS-2).');
  }
  if (erasers.includes(fn)) return;
  // ADR 1237 P2 — a feature that registers an INLINE eraser (commerce's
  // `eraseCommerce` and a dozen others are closures built inside `register()`)
  // makes a new function object on every boot. Production boots once, so this
  // never fires there. A process that boots twice (a warm test worker) kept
  // every boot's copy, ran the same eraser N times and reported it N times in
  // `failedFeatures`. The same name AND the same source is the same eraser
  // registered again: the newer copy replaces it in place, keeping its order.
  const src = fn.toString();
  const same = erasers.findIndex((e) => e.name === fn.name && e.toString() === src);
  if (same >= 0) erasers[same] = fn; else erasers.push(fn);
}

/** The ids currently registered. */
export function registeredSubjectEraserIds(): string[] {
  recordEntry('manifest:dsar', '*');
  return erasers.map(subjectEraserId);
}

/**
 * WF-CONS-2 — expected-but-UNREGISTERED erasers.
 *
 * `eraseSubject` reported `total: erasers.length` against no expected set, and
 * every caller's success test is `failed === 0`. An eraser whose module was
 * never imported contributes to NEITHER number, so a never-registered feature
 * was indistinguishable from a cleanly-erased one — a silent, unrecoverable
 * under-erasure reported as success. `host/applyGrant.ts` was a LIVE instance:
 * it registered at module scope, outside the one explicit host boot list that
 * exists to prevent precisely this.
 */
export function missingSubjectErasers(): string[] {
  // A suite that called `__resetSubjectErasers()` has DELIBERATELY replaced the
  // registry with a synthetic one to assert the counting arithmetic; reporting
  // all 76 as missing there would be noise, not a finding. This is the same
  // structural blindness WF-CONS-10 names in the erasure witness, and the
  // answer to it is the BOOT layer of `test/subject-eraser-manifest.test.ts`,
  // which asserts a real `createApp()` against the manifest with no synthetic
  // registry anywhere near it. Stated here so the trade is visible at the code
  // that makes it, rather than inferred from a green suite.
  return classifyUnregisteredErasers().missing;
}

/**
 * ADR 0586 D6 correction (ADR 0366) — unregistered manifest erasers whose feature
 * directory has NO module in this build's bundle, measured from the esbuild
 * metafile at build time (`subjectEraserExclusions.ts`). No store of theirs can
 * be written, so there is nothing to erase. Reported apart from `missing` so the
 * operator can see them, and never counted as failed. Composition and toggles
 * never put an eraser here: if any module of its feature is bundled, it is
 * `missing`. Always empty on the default build.
 */
export function excludedSubjectErasers(): string[] {
  return classifyUnregisteredErasers().excluded;
}

function classifyUnregisteredErasers(): { missing: string[]; excluded: string[] } {
  if (syntheticRegistry) return { missing: [], excluded: [] };
  return classifySubjectErasersForBuild(new Set(registeredSubjectEraserIds()), buildExcludedOverride);
}

/** Test-only: stand in for a distribution build's compiled exclusion list (the
 *  real one is frozen, and vitest always reads the default build's empty list). */
let buildExcludedOverride: ReadonlySet<string> | undefined;
export function __setBuildExcludedSubjectErasersForTest(ids: Iterable<string> | undefined): void {
  buildExcludedOverride = ids === undefined ? undefined : new Set(ids);
}

/** True once a test seam has emptied the registry — see `missingSubjectErasers`. */
let syntheticRegistry = false;

/** Test-only: is the registry the real, boot-populated one? */
export function __isSyntheticEraserRegistry(): boolean { return syntheticRegistry; }

/** Register a subject-key resolver (idempotent by reference) — see `SubjectKeyResolver`. */
export function registerSubjectKeyResolver(fn: SubjectKeyResolver): void {
  if (!resolvers.includes(fn)) resolvers.push(fn);
}

/** The registered resolvers, by function name — the ADR 0857 tripwire reads it:
 *  analytics' session-key grammar is safe only while no OTHER resolver's
 *  identity space mints grammar-legal keys, so a new resolver must re-check it. */
export function registeredSubjectKeyResolverNames(): string[] {
  return resolvers.map((r) => r.name || '<anonymous>');
}


/** Expand a subject to the set of its linked keys via every registered resolver, best-effort.
 *  The bare `subjectKey` is always included, even if every resolver fails.
 *
 *  CONS-11 (ADR 0657 D12) — TWO-HOP closure. Resolvers answer for ONE key
 *  shape each (`usersEmailKeyResolver`: userId → email; `resolveCrmSubjectKeys`:
 *  email → contactId), so a single pass from `userId` reached the email and
 *  stopped: the CRM contact keyed by that email was never enumerated and never
 *  erased. Every key DERIVED in hop 1 is fed through the resolvers exactly once
 *  more (hop 2); keys derived in hop 2 are NOT re-fed — the bound is two hops,
 *  not a fixpoint, so a pathological link graph cannot turn a DSAR into an
 *  unbounded walk. Deduped through one set: a resolver that maps a derived key
 *  BACK to the original (or to a sibling already seen) adds nothing and is not
 *  re-fed. `resolverFailures` counts DISTINCT resolvers that threw (in either
 *  hop), the same arithmetic `failed` uses for erasers — one broken store is one
 *  failure however many keys it was tried with. */
async function resolveSubjectKeys(tenantId: string, subjectKey: string): Promise<{ keys: Set<string>; resolverFailures: number }> {
  const keys = new Set<string>([subjectKey]);
  const failedResolvers = new Set<number>();
  const hop = async (input: string): Promise<string[]> => {
    const derived: string[] = [];
    for (let i = 0; i < resolvers.length; i += 1) {
      try {
        for (const k of await resolvers[i]!(tenantId, input)) {
          if (!k || keys.has(k)) continue;
          keys.add(k);
          derived.push(k);
        }
      } catch (err) {
        // R2 CN-SP-1 — a throwing resolver means LINKED-KEY data (a CRM contact
        // reached via an identity link, a CDP session) was never enumerated and
        // therefore never erased. Swallow-and-log made the fan-out report
        // ok:true over an incomplete erasure — CONS-G1's exact class, one layer
        // down. The failure now COUNTS.
        failedResolvers.add(i);
        log.error('subject_key_resolver_failed', {
          tenantId, subjectKey, input, resolverIndex: i, error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return derived;
  };
  const firstHop = await hop(subjectKey);
  for (const derivedKey of firstHop) await hop(derivedKey);
  return { keys, resolverFailures: failedResolvers.size };
}

/** ADR 1170 — the same two-hop key expansion, for the subject ACCESS export, so
 *  an export reaches exactly the keys an erasure would. Read-only: resolvers
 *  only read link stores. */
export function resolveLinkedSubjectKeys(tenantId: string, subjectKey: string): Promise<{ keys: Set<string>; resolverFailures: number }> {
  return resolveSubjectKeys(tenantId, subjectKey);
}

/** ADR 1237 P5 — the generated probes' hook: told the name of each eraser just
 *  before the fan-out calls it (the fan-out is sequential), so the probe can
 *  attribute storage reads and writes to an eraser. Probes only; unset otherwise. */
let eraserProbe: ((eraser: string) => void) | undefined;
export function __setSubjectEraserProbe(fn: ((eraser: string) => void) | undefined): void { eraserProbe = fn; }

/** ADR 1328 D7 — who asked for the erasure a hold refused, and since when it is held. */
export interface HeldErasureRequest {
  actor: string;
  holdSince: string;
  /** Call once everything owed is saved for a retry. A timeout after it is `retrying`; before it, `failed`. */
  recorded(): void;
}

/** Stops what a person is still being charged, when a legal hold refuses their erasure.
 *  `keys` are all their linked keys. It must erase nothing, keep every link to the person,
 *  and record what it owes before it calls a provider. */
export type HeldErasureChargeStop = (tenantId: string, keys: ReadonlySet<string>, request: HeldErasureRequest) => Promise<HeldChargeOutcome>;

const chargeStops = new Map<string, HeldErasureChargeStop>();

/** Register (or, by `id`, replace) a feature's charge stop. */
export function registerHeldErasureChargeStop(id: string, fn: HeldErasureChargeStop): void { chargeStops.set(id, fn); }

/**
 * ADR 1328 D7 — a legal hold refuses the erasure and keeps every record, but it does not
 * keep charging the person. Every door that refuses an erasure for a hold throws what this
 * returns, AFTER its own permission checks: this has none of its own.
 *
 * The keys are resolved as for the access export, never as for an erasure: under an erasure
 * CRM un-merges contacts while it resolves, which would change records under the hold. If any
 * resolver fails (an address two people have, or had, is one), whose subscriptions these are is not
 * certain, so nothing is cancelled. Never throws: the refusal stands whatever happens here.
 */
export async function refuseErasureUnderHold(
  tenantId: string, subjectKey: string, hold: Pick<RetentionHoldRecord, 'tenantId' | 'reason' | 'createdAt'>, by: { actor: string },
): Promise<RetentionHoldError> {
  const refusal = (charges: HeldChargeOutcome): RetentionHoldError =>
    new RetentionHoldError({ tenantId: hold.tenantId, reason: hold.reason, createdAt: hold.createdAt }, charges);
  if (chargeStops.size === 0) return refusal('none');
  try {
    const { keys, resolverFailures } = await exportRequest.run({ tenantId, requestedKey: subjectKey, stopsCharges: true }, () => resolveLinkedSubjectKeys(tenantId, subjectKey));
    if (resolverFailures > 0) return refusal('unclear');
    const outcomes: HeldChargeOutcome[] = [];
    for (const [id, stop] of chargeStops) {
      let recorded = false;
      const request: HeldErasureRequest = { actor: by.actor, holdSince: hold.createdAt, recorded: () => { recorded = true; } };
      outcomes.push(await withEraserTimeout(stop(tenantId, keys, request), eraserTimeoutMs(), id).catch((err: unknown): HeldChargeOutcome => {
        log.error('held_erasure_charge_stop_failed', { tenantId, feature: id, error: err instanceof Error ? err.message : String(err) });
        return recorded ? 'retrying' : 'failed';
      }));
    }
    return refusal(HELD_CHARGE_OUTCOMES.find((o) => outcomes.includes(o)) ?? 'none');
  } catch (err) {
    log.error('held_erasure_charge_stop_failed', { tenantId, error: err instanceof Error ? err.message : String(err) });
    return refusal('failed');
  }
}

/** Fan out a data-subject erasure to every registered feature (best-effort — one feature's
 *  failure must not block the others). The subject is first expanded to the full set of its
 *  linked identity keys (ADR 0381) UPFRONT, then each eraser is invoked once per key so a
 *  session-keyed erasure reaches the same person's contact-keyed data (and vice-versa) without
 *  racing the link's own deletion. `failed` counts DISTINCT erasers that threw for ≥1 key so
 *  the caller's `failed > 0` reaction is unchanged; each failure is logged so an incomplete
 *  GDPR erasure leaves an audit trail (SEC-4). `keysResolved` reports the expansion for
 *  observability on the compliance path.
 *
 *  CONS-4 / WF-CONS-1 — REFUSES on a tenant under LEGAL HOLD, before any eraser runs.
 *  GDPR Art. 17(3)(b)/(e) makes a hold override erasure, and the failure ran in the
 *  unrecoverable direction (spoliation). The refusal is a TYPED throw
 *  (`RetentionHoldError`), never a silent skip or a `failed: 0` no-op: a caller
 *  must not be able to mistake "a hold forbade this" for "there was nothing to
 *  erase". The exit exists and is named in the error — lift the hold, retry.
 *
 *  ADR 1328 D7 — the refusal still stops the person's charges (`refuseErasureUnderHold`).
 *  `by` is who asked, for that audit entry. */
export async function eraseSubject(
  tenantId: string,
  subjectKey: string,
  by: { actor: string } = { actor: 'unknown' },
): Promise<SubjectErasureResult> {
  // The hold is asserted HERE, in the exported lane, before any context is
  // entered — `test/destructive-lane-census.test.ts` proves it by scanning
  // this function's own text, so it must not move into a helper.
  await assertNoRetentionHold(tenantId).catch(async (err: unknown) => {
    throw err instanceof RetentionHoldError ? await refuseErasureUnderHold(tenantId, subjectKey, err, by) : err;
  });
  // ADR 0657 D7 — resolution AND fan-out run under the request context, so
  // every eraser (for every resolved key) can read `currentErasureRequest()`.
  return erasureRequest.run({ tenantId, requestedKey: subjectKey }, () => eraseSubjectUnderRequest(tenantId, subjectKey));
}

async function eraseSubjectUnderRequest(
  tenantId: string,
  subjectKey: string,
): Promise<SubjectErasureResult> {
  const { keys, resolverFailures } = await resolveSubjectKeys(tenantId, subjectKey);
  // WF-TWIN-3, CORRECTED — the fan-out deliberately does NOT expand the TENANT
  // axis. A candidate fix that resolved the subject's HOME tenant and erased
  // there too was built, and the existing `pii-erasure-retention` guard caught it
  // as a CROSS-TENANT DESTRUCTIVE ESCALATION: `subjectKey` is caller-supplied, so
  // any workspace admin could have named any user id and wiped that person's
  // personal-tenant data across every OTHER workspace they belong to. Tenant
  // isolation wins; what is fixed instead is the LIE — see `foundNothing`.
  const failedErasers = new Set<number>();
  let rowsTouched = 0;
  const reporting = new Set<number>();
  const rowsByEraser = new Map<number, number>();
  const keptOutside = new Map<number, 'stripe'>();
  const needsOperator = new Map<number, 'stripe'>();
  const timedOut = new Set<number>();
  // R2 CN-SP-6 — a failed eraser must be NAMEABLE to the operator (the market
  // bar is per-system outcomes; an anonymous index gives nothing to escalate
  // with). Registered erasers are named functions, so fn.name is free.
  const eraserName = (i: number): string => erasers[i]?.name || `eraser#${i}`;
  const timeoutMs = eraserTimeoutMs(); // CONS-30 — read once per fan-out, so a test can set it per call
  for (const key of keys) {
    for (let i = 0; i < erasers.length; i++) {
      // ADR 1237 P5 (#6710 review): the probe is measurement and must never change an
      // erasure. A probe that throws is swallowed here, OUTSIDE the eraser's own try,
      // so it neither aborts the fan-out nor is booked as this eraser failing.
      try { eraserProbe?.(eraserName(i)); } catch { /* measurement only */ }
      try {
        const report = await withEraserTimeout(Promise.resolve(erasers[i]!(tenantId, key)), timeoutMs, eraserName(i));
        if (report && 'keptOutside' in report) keptOutside.set(i, report.keptOutside);
        if (report && 'rowsTouched' in report && typeof report.rowsTouched === 'number') {
          reporting.add(i);
          rowsTouched += report.rowsTouched;
          rowsByEraser.set(i, (rowsByEraser.get(i) ?? 0) + report.rowsTouched);
        }
      } catch (err) {
        // CONS-30 — a timeout is a failure with the same shape as a throw (it
        // is in `failed` and NAMED in `failedFeatures`), logged under its own
        // event so an operator can tell "errored" from "never answered".
        failedErasers.add(i);
        if (err instanceof SubjectEraserTimeoutError) timedOut.add(i);
        if (err instanceof SubjectEraserNeedsOperatorError) needsOperator.set(i, err.provider);
        const event = err instanceof SubjectEraserTimeoutError ? 'subject_eraser_timeout' : 'subject_eraser_failed';
        log.error(event, {
          tenantId,
          subjectKey,
          resolvedKey: key,
          eraserIndex: i,
          eraser: eraserName(i),
          ...(err instanceof SubjectEraserTimeoutError ? { timeoutMs } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  // R2 CN-SP-1 — resolver failures make the erasure INCOMPLETE exactly like
  // eraser failures do (unenumerated keys are unerased data): they count.
  // WF-CONS-2 — an eraser that was never REGISTERED is data that was never
  // erased. It contributed to neither `total` nor `failed`, so a missing
  // feature read as a clean fan-out. It now counts as a failure, is named
  // alongside the ones that threw, and is reported separately so the operator
  // can tell "this system errored" from "this system never ran".
  // ADR 0586 D6 correction — `excluded` (no module of the eraser's feature is in
  // this build's bundle, ADR 0366) is NOT a failure and not in `total`: no store
  // of it exists. Any other unregistered eraser is still `missing`.
  const { missing, excluded } = classifyUnregisteredErasers();
  // Logged on EVERY DSAR, not only an incomplete one, so an auditor can see what
  // this build skipped and why without reconstructing the build.
  // The subject is HASHED here (the same reference the DSAR log and the consent
  // decision carry): this line runs on every DSAR, so it must not spread the raw key.
  log.info('subject_erasure_scope', {
    tenantId, subjectHash: dsarSubjectHash(tenantId, subjectKey), registered: erasers.length, excludedCount: excluded.length, excluded,
  });
  const failed = failedErasers.size + resolverFailures + missing.length;
  const failedFeatures = [...failedErasers].map(eraserName);
  for (let i = 0; i < resolverFailures; i += 1) failedFeatures.push('identity-link-resolution'); // one entry per failure — counts stay aligned
  for (const id of missing) failedFeatures.push(`${id} (never registered)`);
  // `total` is registered PLUS missing, not the registration-order artifact it
  // used to be — otherwise a never-imported eraser would shrink the very
  // denominator it is supposed to be measured against, and "1 of 1 succeeded"
  // would be printed over a fan-out that skipped a feature entirely.
  // Deliberately `erasers.length + missing.length` rather than the manifest's
  // size: a synthetic test registry has no missing entries, so the counting
  // suites keep measuring exactly what they registered, and production gets the
  // expected population because `missing` supplies the difference.
  const total = erasers.length + missing.length;
  if (failed > 0) {
    log.warn('subject_erasure_incomplete', { tenantId, subjectKey, failed, total, resolverFailures, missing, excluded, failedFeatures });
  }
  // WF-TWIN-3 / GEN-TWIN-4 — a fan-out where every REPORTING eraser touched
  // nothing is not a clean erasure, it is an unanswered question: either the
  // subject genuinely had no data, or the fan-out was handed the wrong tenant.
  // Both are true statements; `erasure_complete` is not. Callers must not
  // collapse them (see `consentService.recordGovernanceDecision`).
  const foundNothing = reporting.size > 0 && rowsTouched === 0;
  if (foundNothing) {
    log.warn('subject_erasure_zero_rows', {
      tenantId, subjectKey, keysResolved: keys.size, reportingErasers: reporting.size,
    });
  }
  // Campaign Studio PLT-12 — one line per store, so the receipt can answer "what
  // happened to my data in each system" and not only "how many failed". A failure
  // on ANY of the subject's keys is the store's outcome, whatever its other keys did.
  const stores: SubjectErasureStoreLine[] = erasers.map((_, i) => {
    const outside = keptOutside.get(i);
    const operator = needsOperator.get(i);
    const line = { store: eraserName(i), ...(outside ? { keptOutside: outside } : {}), ...(operator ? { needsOperator: operator } : {}) };
    if (failedErasers.has(i)) return { ...line, outcome: timedOut.has(i) ? 'timed-out' : 'failed' };
    if (!reporting.has(i)) return { ...line, outcome: 'ran' };
    const rows = rowsByEraser.get(i) ?? 0;
    return { ...line, outcome: rows > 0 ? 'erased' : 'nothing-found', rowsTouched: rows };
  });
  for (const id of missing) stores.push({ store: id, outcome: 'never-registered' });
  for (const id of excluded) stores.push({ store: id, outcome: 'not-in-build' });
  return {
    total, failed, keysResolved: keys.size, resolverFailures, failedFeatures, missing, excluded,
    rowsTouched, reportingErasers: reporting.size, foundNothing, stores,
  };
}

/**
 * PLT-12 — what one store's eraser did for this request.
 *   - `erased`           it reported rows deleted or scrubbed (`rowsTouched` > 0);
 *   - `nothing-found`    it reported, and found none of the subject's data;
 *   - `ran`              it finished without reporting a count, so what it touched
 *                        is not known. Never shown as "erased";
 *   - `failed`           it threw on at least one of the subject's keys;
 *   - `timed-out`        it did not answer in time on at least one key;
 *   - `never-registered` the host expected it and it never ran;
 *   - `not-in-build`     its feature is not in this build, so it holds no store.
 */
export interface SubjectErasureStoreLine {
  store: string;
  outcome: 'erased' | 'nothing-found' | 'ran' | 'failed' | 'timed-out' | 'never-registered' | 'not-in-build';
  /** Present only when the eraser reported a count. */
  rowsTouched?: number;
  /** The provider that still holds this person's data, for an operator to delete there. */
  keptOutside?: 'stripe';
  /** Failed on something only the host's operator can settle, at this provider. */
  needsOperator?: 'stripe';
}

/** The outcome of a DSAR fan-out. `failed === 0` alone is NOT a success test —
 *  see `foundNothing`. */
export interface SubjectErasureResult {
  total: number;
  failed: number;
  keysResolved: number;
  resolverFailures: number;
  failedFeatures: string[];
  missing: string[];
  /** Manifest erasers whose feature has no module in this build's bundle
   *  (ADR 0366, measured at build time). Not failed, not in `total`; listed so
   *  the operator and the consent audit record see what was skipped. */
  excluded: string[];
  /** Rows deleted/scrubbed, summed over erasers that REPORT (opt-in). */
  rowsTouched: number;
  /** How many erasers reported — `0` means `rowsTouched` measures nothing. */
  reportingErasers: number;
  /** `true` when erasers reported and the TOTAL was zero — an erasure that
   *  reached nothing must not be recorded as `erasure_complete`. */
  foundNothing: boolean;
  /** PLT-12 — one line per store: every registered eraser, then the missing and
   *  the excluded ones. Identity-link resolver failures are not stores and are
   *  not in it (they stay in `resolverFailures` / `failedFeatures`). */
  stores: SubjectErasureStoreLine[];
}

/** Test-only: clear registered erasers. Marks the registry SYNTHETIC, which
 *  suppresses the expected-set check (see `missingSubjectErasers`). */
export function __resetSubjectErasers(): void {
  const saved = [...erasers];
  const wasSynthetic = syntheticRegistry;
  noteTestWipe('subjectErasers', () => { restoreArrayUnion(erasers, saved); syntheticRegistry = wasSynthetic; });
  erasers.length = 0;
  syntheticRegistry = true;
}

/** Test-only: clear registered subject-key resolvers (mirrors `__resetSubjectErasers`). */
export function __resetSubjectKeyResolvers(): void {
  const saved = [...resolvers];
  noteTestWipe('subjectKeyResolvers', () => restoreArrayUnion(resolvers, saved));
  resolvers.length = 0;
}
