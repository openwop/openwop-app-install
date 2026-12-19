/**
 * THE SEAT — `spec/v2/core/persistence.md` §"The seat":
 *
 *   "The adapter MUST sit at the storage boundary every reader passes through —
 *    the storage interface's event-list method, not a wrapper some call sites
 *    bypass."
 *
 * This host's storage interface (`storage/storage.ts`) has exactly one event-list
 * method, `listEvents`, and exactly two event writers, `appendEvent` and
 * `appendEventsBatch`. Every read of the `events` table in the whole backend goes
 * through `listEvents` — poll, SSE (buffered replay and gap fetch), fork, replay
 * divergence, the debug bundle, the summary/analytics folds: 35 call sites across
 * 23 modules, and the only other statements that touch the table are
 * `SELECT MAX(sequence)` and the retention `DELETE`, neither of which reads a
 * `type`. So the adapter is installed ON those three methods.
 *
 * It is installed by DECORATING the Storage object inside `openStorage()`
 * (storage/index.ts), which is the sole constructor of a Storage in the running
 * host. Not by editing the two backends: sqlite and Postgres would then carry two
 * copies of the era rules and could drift, and the decorator makes bypass
 * structurally impossible rather than merely unlikely — there is no unwrapped
 * Storage for a call site to reach.
 *
 * It also stamps the era. `insertRun` is the single storage-interface method
 * every run-creation path funnels into (24 of them; 21 through
 * `host/runInsert.ts` and 3 deliberate direct callers), so stamping HERE is what
 * makes persistence.md's "a host with more than one creation path MUST begin
 * stamping 3 on ALL of them in the same change" true by construction instead of
 * by inspection. A creation path added tomorrow inherits the stamp.
 *
 * WHAT IT DOES NOT DO: it never rewrites a stored row. An era-2 log stays era-2
 * bytes forever; the translation is a read projection, and the era column of an
 * existing run is never restamped by an append.
 */

import { payloadAuditEnabled, recordPayloadSample } from './eventPayloadAudit.js';
import { projectV2Payload, stampV2SchemaVersion } from './v2PayloadProjection.js';
// ADR 0722 E — the audit sample is the FULL wire: storage projection, then the
// transport's bound-id projection (ADR 0723). Recording the copy before binding
// made every bound id a `must match pattern` error (188 of the 797 wire errors).
import { projectV2RunIds } from '../host/v2Ids.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Storage } from './storage.js';
import type { EventRecord } from '../types.js';
import {
  ERA_V1,
  EVENT_LOG_SCHEMA_VERSION,
  eraOf,
  toContractVocabulary,
  toStorageVocabulary,
  type ContractMajor,
} from './eventEra.js';

/**
 * The protocol contract the CURRENT request is being served under, parked for
 * the whole request by `protocolVersionMiddleware`. A read taken inside a
 * request inherits it with no call-site change, which is the property §"The
 * seat" is really asking for: a v2 route cannot forget to ask for translation.
 *
 * `listEvents(runId, { contract })` overrides it for the one read that escapes
 * the request's async context — the SSE gap fetch, whose continuation is
 * scheduled from the APPENDER's context, not the reader's.
 */
/**
 * ADR 1189 (ISO-5) — the same async context also carries the DATABASE scope of
 * the work: the tenant a request or run acts for, or the host job a worker runs
 * as. One context, not a second `AsyncLocalStorage`: every entry point that
 * parks a contract (the negotiator, `runUnderWorkerContract`, the executor) is
 * exactly an entry point that knows whose work this is. The Postgres adapter
 * reads it through `storage/tenantTxContext.ts` and sets `app.tenant_id` /
 * `app.tenant_bypass` at the start of each transaction. Nothing reads those
 * settings yet (no RLS policy exists until ISO-6), so this changes no result.
 */
interface SeatContext {
  readonly contract: ContractMajor;
  /** Read LAZILY at statement time: the auth middleware resolves `req.tenantId`
   *  after the negotiator has entered this context. */
  readonly tenantOf?: () => string | undefined;
  /** ADR 1189 review — true once the request's response has finished. Work
   *  still running then (a fire-and-forget continuation, an event subscriber)
   *  no longer acts for that request, so it gets no tenant. */
  readonly ended?: () => boolean;
  /** ADR 1189 TXC-3 — true once the client went away before the response
   *  finished; the tenant is kept (the handler may still be writing). */
  readonly aborted?: () => boolean;
  /** Set for a background worker that acts across tenants (ADR 1185 D2). */
  readonly hostJob?: string;
}

/**
 * ADR 1189 — a request's database scope. `tenantOf` is read LAZILY (auth sets
 * `req.tenantId` after the negotiator); `ended` reports that the response has
 * finished, after which the scope carries no tenant (see `currentSeatDbScope`).
 * Built by `requestDbScope` in `tenantTxContext.ts`.
 */
export interface RequestDbScope {
  readonly tenantOf: () => string | undefined;
  readonly ended?: () => boolean;
  /** TXC-3 — the client disconnected before the response finished. */
  readonly aborted?: () => boolean;
}

const contractContext = new AsyncLocalStorage<SeatContext>();

export function runUnderContract<T>(contract: ContractMajor, fn: () => T, scope?: RequestDbScope | (() => string | undefined)): T {
  if (!scope) return contractContext.run({ contract }, fn);
  const ctx: SeatContext = typeof scope === 'function'
    ? { contract, tenantOf: scope }
    : { contract, tenantOf: scope.tenantOf, ...(scope.ended ? { ended: scope.ended } : {}), ...(scope.aborted ? { aborted: scope.aborted } : {}) };
  return contractContext.run(ctx, fn);
}

/**
 * ADR 0650 — the contract a BACKGROUND WORKER reads the event seat under.
 *
 * A request's contract is set by the negotiator (`protocolVersion.ts`,
 * `runUnderContract(major, next)`). Every other reader — daemons, sweepers, the
 * webhook worker, the executor when it resumes a run from a timer — used to get
 * here by falling through `currentContract()`'s `?? 1`: an ambient default that
 * no worker chose and no test could tell apart from a request that forgot to
 * negotiate. It is now a NAMED value every worker enters explicitly
 * (`runUnderWorkerContract(tick)`), and the set of readers is enumerated by
 * `test/worker-contract-explicit`.
 *
 * CORRECTED 2026-10-04 (ADR 0812 decision 1): this used to say "December's flip
 * is one constant". It is NOT a wire contract and does not flip with v1
 * retirement. app.openwop.dev retired v1 with it at `1`. `1` is the storage
 * vocabulary every worker was written against. Under 2, the executor would read
 * PROJECTED events and persist them into child logs (see `executeRun`, RFC 0041
 * §C). Outbound bodies are shaped per destination (a webhook by its
 * subscription's `protocolMajor`), never by this constant.
 */
export const WORKER_CONTRACT: ContractMajor = 1;

/**
 * ADR 1189 (ISO-5) — what a worker is, to the database. A worker that acts for
 * ONE tenant (the executor driving a run) names it; every other worker is a host
 * job, named by `job`, or by the file that entered it when no name is given.
 */
export type WorkerDbScope = { readonly tenantId: string } | { readonly job: string };

/** Enter the event seat as a background worker — the ONLY intended non-request caller. */
export function runUnderWorkerContract<T>(fn: () => T, scope?: WorkerDbScope): T {
  if (scope && 'tenantId' in scope) {
    const tenantId = scope.tenantId;
    return contractContext.run({ contract: WORKER_CONTRACT, tenantOf: () => tenantId }, fn);
  }
  const hostJob = scope?.job ?? workerJobFromCaller(runUnderWorkerContract);
  return contractContext.run({ contract: WORKER_CONTRACT, hostJob }, fn);
}

/**
 * ADR 1185 D2 / D2a (correction 2026-12-03) — leave the request's tenant scope
 * for the database, with a NAMED reason, without leaving its contract. For a
 * request path that must read across tenants (a superadmin route, a lookup by
 * token that finds the tenant). `runUnderWorkerContract` is for work that is
 * not a request; this is for the part of a request that is not one tenant's.
 * `test/adr1185-storage-scope-map.test.ts` pins every call site and its reason.
 */
export function withHostScope<T>(reason: string, fn: () => T): T {
  return contractContext.run({ contract: currentContract(), hostJob: reason }, fn);
}

/**
 * The second half of ADR 1185 D2a's resolve-then-rescope: run `fn` as `tenantId`
 * (the owner a host-scope lookup found), keeping the request's contract.
 */
export function withTenantScope<T>(tenantId: string, fn: () => T): T {
  return contractContext.run({ contract: currentContract(), tenantOf: () => tenantId }, fn);
}

/**
 * FALLBACK ONLY. Every call site in `src/` passes `{ job }` (or `{ tenantId }`),
 * and `test/adr1189-worker-job-names.test.ts` lists any that does not. This
 * names a missed one `worker:<file basename>`, which is only useful unbundled:
 * in the production bundle every frame is `index.js`, so it reads
 * `worker:index` (ADR 1189 review). One short stack capture per worker TICK.
 */
function workerJobFromCaller(below: (...args: never[]) => unknown): string {
  const limit = Error.stackTraceLimit;
  const holder: { stack?: string } = {};
  try {
    Error.stackTraceLimit = 2;
    Error.captureStackTrace(holder, below);
  } finally {
    Error.stackTraceLimit = limit;
  }
  const frame = (holder.stack ?? '').split('\n')[1] ?? '';
  const file = /([A-Za-z0-9_.-]+)\.(?:[cm]?[jt]s)(?::\d+){0,2}\)?\s*$/.exec(frame)?.[1];
  return file ? `worker:${file}` : 'worker';
}

/**
 * ADR 1189 (ISO-5) — the database scope of the current async context, for
 * `storage/tenantTxContext.ts` only. `undefined` outside any entered context.
 */
export function currentSeatDbScope(): { tenantId?: string; hostJob?: string; afterResponse?: true; aborted?: true } | undefined {
  const ctx = contractContext.getStore();
  if (!ctx) return undefined;
  if (ctx.hostJob !== undefined) return { hostJob: ctx.hostJob };
  // ADR 1189 review — work that outlives its response no longer acts for it.
  if (ctx.ended?.()) return { afterResponse: true };
  const tenantId = ctx.tenantOf?.();
  if (!tenantId) return {};
  // TXC-3 — a disconnected client: the tenant stays, flagged for its own bucket.
  return ctx.aborted?.() ? { tenantId, aborted: true } : { tenantId };
}

/** The ambient contract. `?? 1` is the fallback for a caller that entered
 *  NEITHER a negotiated request nor `runUnderWorkerContract` — it should be
 *  unreachable; the test/worker-contract-explicit ratchet keeps the worker
 *  side of that true, and the negotiator the request side. */
export function currentContract(): ContractMajor {
  return contractContext.getStore()?.contract ?? 1;
}

/**
 * Per-run era cache. The era is fixed at creation and never changes, so a hit is
 * always correct; the cap keeps a long-lived process bounded and a miss is only
 * one indexed `getRun`.
 */
const ERA_CACHE_MAX = 4096;
const eraCache = new Map<string, number>();
/**
 * The run's tenant, remembered by the SAME `getRun` that `eraFor` already makes.
 *
 * `projectV2OwnerEcho` needs a tenant to stamp the legacy subject on a
 * `run.started` whose payload carries no owner at all (identity.md §1.2), and the
 * payload cannot supply one. Reading the run a second time for it would double a
 * per-read lookup; this rides the existing one. Bounded and cleared with the era
 * cache, since the two are populated and invalidated together.
 */
const tenantCache = new Map<string, string>();

function rememberEra(runId: string, era: number): number {
  if (eraCache.size >= ERA_CACHE_MAX) {
    const oldest = eraCache.keys().next();
    if (!oldest.done) eraCache.delete(oldest.value);
  }
  eraCache.set(runId, era);
  return era;
}

/** Test seam — the era cache is keyed on run id, which fixtures reuse. */
export function resetEraCache(): void {
  eraCache.clear();
  tenantCache.clear();
}

async function eraFor(inner: Storage, runId: string): Promise<number> {
  const hit = eraCache.get(runId);
  // BOTH caches must be warm before taking the fast path. Checking only the era
  // meant a run whose era was already cached skipped the `getRun` below, so the
  // tenant was never remembered and the legacy-subject stamp silently did
  // nothing on exactly the reads that had been served once already — which is
  // every read after the first.
  if (hit !== undefined && tenantCache.has(runId)) return hit;
  const run = await inner.getRun(runId);
  if (run !== null && typeof run.tenantId === 'string') tenantCache.set(runId, run.tenantId);
  // A run that is gone has no log to read either; ERA_V1 is the conservative
  // reading (translate rather than pass through) and is unreachable in practice.
  return rememberEra(runId, run === null ? ERA_V1 : eraOf(run));
}

/**
 * Wrap `inner` so the era rules hold on every call.
 *
 * The wrapper is a PLAIN OBJECT carrying its own copy of every backend method
 * plus the four era-aware ones — deliberately not a `Proxy`. A Proxy with only a
 * `get` trap forwards reads but sends WRITES straight to the target, so a test
 * that swaps a method on the storage it was handed (`storage.insertRun = …`,
 * which several do to emulate a crash mid-transaction) installs its stub on the
 * INNER object while reads still resolve to the wrapper's override — and the
 * override's own call to `inner.insertRun` then re-enters the stub forever.
 * Measured, not theorised: it stack-overflowed five legs of
 * `idempotent-run-admission.test.ts`. An own-property object behaves like the
 * object every caller thinks it has.
 */
export function withEventEra(inner: Storage): Storage {
  const overrides: Partial<Storage> = {
    async insertRun(run, opts) {
      // §"The era key": a v2 host MUST stamp 3 on EVERY run it creates. A caller
      // may not choose the era — the value is this host's one constant, and the
      // only reason `??` appears is so a re-insert of an already-stamped record
      // (the tenant-migration path) keeps its own era rather than being
      // restamped.
      const stamped = { ...run, eventLogSchemaVersion: run.eventLogSchemaVersion ?? EVENT_LOG_SCHEMA_VERSION };
      await inner.insertRun(stamped, opts);
      rememberEra(stamped.runId, eraOf(stamped));
    },

    async appendEvent(input, opts) {
      // §"The writer rule": the run's era fixes the log's vocabulary for the
      // run's lifetime, so the STORED spelling is the run's era spelling. The
      // RETURNED record keeps the caller's spelling: the in-process fan-out
      // (SSE fast path, webhooks, the cost emitter) is v1-vocabulary machinery
      // and this method is not the place to change what it sees.
      if (payloadAuditEnabled()) {
        recordPayloadSample(input.type, input.payload, projectV2RunIds(projectV2Payload(input.type, input.payload, { runId: input.runId, ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}) }, tenantCache.get(input.runId)), tenantCache.get(input.runId) ?? 'default'), tenantCache.get(input.runId));
      }
      const era = await eraFor(inner, input.runId);
      const stored = await inner.appendEvent({ ...input, type: toStorageVocabulary(input.type, era) }, opts);
      return { ...stored, type: input.type };
    },

    async appendEventsBatch(inputs, opts) {
      if (inputs.length === 0) return [];
      const eras = new Map<string, number>();
      if (payloadAuditEnabled()) {
        for (const e of inputs) recordPayloadSample(e.type, e.payload, projectV2RunIds(projectV2Payload(e.type, e.payload, { runId: e.runId, ...(e.nodeId !== undefined ? { nodeId: e.nodeId } : {}) }, tenantCache.get(e.runId)), tenantCache.get(e.runId) ?? 'default'), tenantCache.get(e.runId));
      }
      for (const e of inputs) {
        if (!eras.has(e.runId)) eras.set(e.runId, await eraFor(inner, e.runId));
      }
      const stored = await inner.appendEventsBatch(
        inputs.map((e) => ({ ...e, type: toStorageVocabulary(e.type, eras.get(e.runId) ?? ERA_V1) })),
        opts,
      );
      return stored.map((r, i) => ({ ...r, type: inputs[i]?.type ?? r.type }));
    },

    // ADR 0754 — the caller names the v1 type; the row is stored in its run's era
    // vocabulary (the same translation `appendEvent` applies), and is returned
    // under the caller's name — `getArtifact` reads it as a v1 payload.
    async findFirstEventByPayload(runId, type, payloadKey, payloadValue, opts) {
      const era = await eraFor(inner, runId);
      const row = await inner.findFirstEventByPayload(runId, toStorageVocabulary(type, era), payloadKey, payloadValue, opts);
      return row ? { ...row, type } : null;
    },

    async listEvents(runId, opts) {
      const rows = await inner.listEvents(runId, opts);
      const contract = opts?.contract ?? currentContract();
      const era = await eraFor(inner, runId);
      // `events.md` §"The envelope" — `schemaVersion` is REQUIRED on a major-2
      // `RunEventDoc` and OPTIONAL in the v1 schema, so it is supplied on the
      // major-2 read and ONLY there. Supplying it on the v1 read would be an
      // additive but real change to a wire `versioning.md` §1.2 says stays
      // unchanged through the overlap. A producer that already set the field
      // keeps its value.
      if (contract === 2) {
        return rows.map((row: EventRecord) => {
          const type = toContractVocabulary(row.type, era, contract);
          return {
            ...row,
            type,
            schemaVersion: stampV2SchemaVersion({ schemaVersion: row.schemaVersion }).schemaVersion,
            // RFC 0170 §A.1 / `events.md` §Payloads — `run.started` echoes the
            // SAME closed owner block the snapshot carries, so the two are
            // projected by one function (`host/runOwner.ts`). The persisted
            // payload is the v1 block and is never rewritten; this is the read
            // projection, which is also what keeps a fork's translated prefix
            // byte-equivalent to its parent's (both sides project identically).
            // ADR 0722 — ONE composed projection for every major-2 egress
            // channel (`storage/v2PayloadProjection.ts`). It used to be composed
            // inline here while the webhook fan-out projected nothing but the
            // type; see that module's header for what that cost.
            payload: projectV2Payload(type, row.payload, { runId: row.runId, ...(row.nodeId !== undefined ? { nodeId: row.nodeId } : {}) }, tenantCache.get(runId)),
          };
        });
      }
      // Nothing to do when the stored vocabulary already IS the contract's.
      // Short-circuited rather than mapped-to-itself so the v1 read of a
      // pre-cut run is the same array object shape it has always been.
      if (era < 3) return rows;
      return rows.map((row: EventRecord) => {
        const type = toContractVocabulary(row.type, era, contract);
        // `sequence` verbatim (including 0), `eventId`, `timestamp`,
        // `causationId`, `nodeId`, `payload` untouched — §"The reader rule".
        return type === row.type ? row : { ...row, type };
      });
    },
  };

  // `...inner` copies every backend method, so a method added to `Storage` later
  // is carried without touching this file; `...overrides` then shadows exactly
  // the four this adapter owns. `this` inside a copied method resolves to the
  // wrapper (the sqlite `updateRun` reaches `this.getRun` that way), which is the
  // wrapper's copy of the same function — the behaviour it had before.
  return { ...inner, ...overrides };
}
