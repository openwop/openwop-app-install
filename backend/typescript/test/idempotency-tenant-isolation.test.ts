/**
 * ADR 0549 P0 — adversarial tests for the tenant-scoped idempotency ledger.
 *
 * Three defects are pinned here, all of which shipped and all of which were
 * reachable by an ordinary authenticated caller with a chosen header value:
 *
 *   1. CROSS-TENANT REPLAY — tenant B sends the same `Idempotency-Key` string
 *      as tenant A and receives A's cached response body and run id.
 *   2. CROSS-LANE MUTEX POISONING — a caller sends
 *      `Idempotency-Key: schedule-fire:<jobId>:<slot>`, winning the row the
 *      scheduler daemon uses as its fire-once mutex, so the scheduled job is
 *      skipped. Denial of service against host-scheduled work.
 *   3. CROSS-ENDPOINT REPLAY — one tenant reuses a key across two different
 *      endpoints and is served the other endpoint's body (a CreateRunResponse
 *      returned from the agent-create route).
 *
 * All three had ONE root cause: `idempotency.key` was the sole primary key, so
 * caller-supplied strings and host-generated strings shared a keyspace across
 * every tenant and every route.
 *
 * VERIFICATION SCOPE (ADR 0549 CORRECTION 5). These run against SQLite, which
 * is also what `memory://` resolves to — `storage/index.ts` re-opens the SQLite
 * backend at `:memory:` rather than carrying a second implementation, so a
 * "memory" run is NOT independent evidence. Postgres equivalence is covered by
 * the parity suites; pg-mem cannot stand in for the claim race because its
 * `ON CONFLICT DO NOTHING RETURNING` is not faithful.
 *
 * TST-DGA-2. Red when the ledger read drops `tenant_id` or `endpoint_id` from its
 * key, when the digest check stops winning over replay, when expiry never
 * reclaims, when `complete` loses its claim-token compare-and-set (the stale
 * holder commits BEFORE the reclaimer, so the `state != 'completed'` guard
 * cannot hide it), when `release` ignores the token or the completed state,
 * when either prune reaches the other lane, when the digest stops sorting keys
 * or binding the endpoint, when the lease is not derived from the request
 * timeout, when the route's `finally` stops releasing, when the replay header
 * goes, and when an HTTP Idempotency-Key lands in the daemons' mutex table of
 * the app's OWN storage (sabotage-witnessed, wave 71).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/index.js';
import { queuedWriteOwner, replaySafe } from '../src/host/replaySafe.js';
import { errorEnvelopeMiddleware } from '../src/middleware/errorEnvelope.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import {
  canonicalRequestDigest,
  idempotencyLeaseMs,
  claimIdempotentLedger,
  RUNS_IDEMPOTENT_ENDPOINT,
  type IdempotentClaim,
} from '../src/host/idempotentResponse.js';
import { resolveRequestTimeoutMs } from '../src/middleware/requestTimeout.js';
import { __budgetReadsForTests, type WorkflowBudgetRecord } from '../src/host/workflowBudgets.js';
import { bareRunId } from './support/bareRunId.js';

let server: http.Server;
/** The app's OWN storage — the one its routes write. */
let appStorage: Storage;
let BASE: string;
const TOKEN = 'dev-token';

/** ADR 0549 P1 — a lease comfortably longer than any test's critical section. */
const LEASE_MS = 60_000;

/**
 * The claim token, or a loud failure.
 *
 * Deliberately NOT `claim.outcome === 'claimed' ? claim.claimToken : 'some
 * placeholder'`: a placeholder token makes `completeIdempotentResponse`
 * silently no-op (that is what the compare-and-set is FOR), so the test would
 * fail somewhere else, or not at all. Fail at the line that is actually wrong.
 */
function tokenOf(claim: IdempotentClaim): string {
  if (claim.outcome !== 'claimed') throw new Error(`expected a claim, got ${claim.outcome}`);
  return claim.claimToken;
}


beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  const app = await createApp({
    port: 0,
    storageDsn: 'memory://',
    serviceName: 'test',
    serviceVersion: '0.0.1',
    enableConsoleTracer: false,
  });
  appStorage = app.locals.storage as Storage;
  await new Promise<void>((res) => {
    server = app.listen(0, '127.0.0.1', () => {
      BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      res();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

async function post<T = unknown>(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: T }> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as T };
}

interface CreateRunBody {
  runId?: string;
  message?: string;
  /** `OpenwopError.toEnvelope()` serializes the code as `error`, not `code`. */
  error?: string;
}

describe('ADR 0549 P0 — storage-level tenant isolation (SQLite)', () => {
  let storage: Storage;
  const ENDPOINT = RUNS_IDEMPOTENT_ENDPOINT;

  beforeAll(async () => {
    storage = await openStorage(':memory:');
  });

  it('the SAME key in two tenants yields two independent claims', async () => {
    const key = 'shared-key-value';
    const digest = canonicalRequestDigest({ text: 'a' }, RUNS_IDEMPOTENT_ENDPOINT);
    const now = new Date().toISOString();

    const a = await storage.claimIdempotentResponse({
      tenantId: 'tenant-a', endpoint: ENDPOINT, key, requestDigest: digest, createdAt: now,
      leaseMs: LEASE_MS,
    });
    const b = await storage.claimIdempotentResponse({
      tenantId: 'tenant-b', endpoint: ENDPOINT, key, requestDigest: digest, createdAt: now,
      leaseMs: LEASE_MS,
    });

    // Before ADR 0549, B's claim collided with A's row and returned the
    // existing record. Both tenants must now win their own claim.
    expect(a.outcome).toBe('claimed');
    expect(b.outcome).toBe('claimed');
  });

  it("tenant B never receives tenant A's cached response body or run id", async () => {
    const key = 'victim-key';
    const digest = canonicalRequestDigest({ text: 'a' }, RUNS_IDEMPOTENT_ENDPOINT);
    const now = new Date().toISOString();

    const __claim0 = await storage.claimIdempotentResponse({
      tenantId: 'victim', endpoint: ENDPOINT, key, requestDigest: digest, createdAt: now,
      leaseMs: LEASE_MS,
    });
    await storage.completeIdempotentResponse({
      claimToken: tokenOf(__claim0),
      tenantId: 'victim',
      endpoint: ENDPOINT,
      key,
      responseStatus: 201,
      responseBody: JSON.stringify({ runId: 'run-VICTIM-SECRET' }),
      runId: 'run-VICTIM-SECRET',
      updatedAt: now,
    });

    const attacker = await storage.claimIdempotentResponse({
      tenantId: 'attacker', endpoint: ENDPOINT, key, requestDigest: digest, createdAt: now,
      leaseMs: LEASE_MS,
    });

    // The whole point: the attacker gets a fresh claim, not a replay, and
    // nothing in the outcome carries the victim's run id.
    expect(attacker.outcome).toBe('claimed');
    expect(JSON.stringify(attacker)).not.toContain('run-VICTIM-SECRET');
  });

  it('the same key on two ENDPOINTS in one tenant does not cross over', async () => {
    const key = 'one-tenant-two-endpoints';
    const now = new Date().toISOString();
    const runsDigest = canonicalRequestDigest({ text: 'a' }, RUNS_IDEMPOTENT_ENDPOINT);
    const agentsDigest = canonicalRequestDigest({ text: 'a' }, 'POST:/host/openwop-app/agents');

    const __claim1 = await storage.claimIdempotentResponse({
      tenantId: 't1', endpoint: RUNS_IDEMPOTENT_ENDPOINT, key, requestDigest: runsDigest, createdAt: now,
      leaseMs: LEASE_MS,
    });
    await storage.completeIdempotentResponse({
      claimToken: tokenOf(__claim1),
      tenantId: 't1',
      endpoint: RUNS_IDEMPOTENT_ENDPOINT,
      key,
      responseStatus: 201,
      responseBody: JSON.stringify({ runId: 'run-from-runs-endpoint' }),
      updatedAt: now,
    });

    const onAgents = await storage.claimIdempotentResponse({
      tenantId: 't1',
      endpoint: 'POST:/host/openwop-app/agents',
      key,
      requestDigest: agentsDigest,
      createdAt: now,
      leaseMs: LEASE_MS,
    });
    expect(onAgents.outcome).toBe('claimed');
    expect(JSON.stringify(onAgents)).not.toContain('run-from-runs-endpoint');
  });

  it('a completed claim replays, and a divergent body is a mismatch not a replay', async () => {
    const key = 'digest-check';
    const now = new Date().toISOString();
    const d1 = canonicalRequestDigest({ text: 'original' }, RUNS_IDEMPOTENT_ENDPOINT);
    const d2 = canonicalRequestDigest({ text: 'DIFFERENT' }, RUNS_IDEMPOTENT_ENDPOINT);

    const __claim2 = await storage.claimIdempotentResponse({
      tenantId: 't2', endpoint: ENDPOINT, key, requestDigest: d1, createdAt: now,
      leaseMs: LEASE_MS,
    });
    await storage.completeIdempotentResponse({
      claimToken: tokenOf(__claim2),
      tenantId: 't2', endpoint: ENDPOINT, key, responseStatus: 201,
      responseBody: '{"runId":"r1"}', updatedAt: now,
    });

    const replay = await storage.claimIdempotentResponse({
      tenantId: 't2', endpoint: ENDPOINT, key, requestDigest: d1, createdAt: now,
      leaseMs: LEASE_MS,
    });
    expect(replay).toEqual({ outcome: 'replay', responseStatus: 201, responseBody: '{"runId":"r1"}' });

    const mismatch = await storage.claimIdempotentResponse({
      tenantId: 't2', endpoint: ENDPOINT, key, requestDigest: d2, createdAt: now,
      leaseMs: LEASE_MS,
    });
    // Mismatch must win over replay: a caller who reused a key with a new body
    // broke the contract and must be told so, not handed the old response.
    expect(mismatch.outcome).toBe('mismatch');
  });

  it('the ledger has its OWN retention, independent of the mutex table', async () => {
    // Splitting the lanes also split their retention: the
    // `pruneOnceByPrefix('')` sweep that used to be the HTTP cache's only
    // cleaner no longer reaches these rows. Without this, P0 would have traded
    // a security defect for an unbounded-growth defect.
    const s = await openStorage(':memory:');
    const digest = canonicalRequestDigest({ text: 'x' }, RUNS_IDEMPOTENT_ENDPOINT);
    const old = '2020-01-01T00:00:00.000Z';
    const recent = new Date().toISOString();

    // A ten-year lease, so the claim below cannot be won by RECLAIMING an
    // expired row: only the prune can make 'stale' claimable again.
    await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'stale', requestDigest: digest, createdAt: old,
      leaseMs: 10 * 365 * 86_400_000,
    });
    await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'fresh', requestDigest: digest, createdAt: recent,
      leaseMs: LEASE_MS,
    });

    const deleted = await s.pruneIdempotentResponses('2021-01-01T00:00:00.000Z');
    expect(deleted).toBe(1);

    // The stale key is claimable again; the fresh one is still held.
    const staleAgain = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'stale', requestDigest: digest, createdAt: recent,
      leaseMs: LEASE_MS,
    });
    expect(staleAgain.outcome).toBe('claimed');
    const freshAgain = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'fresh', requestDigest: digest, createdAt: recent,
      leaseMs: LEASE_MS,
    });
    expect(freshAgain.outcome).toBe('in-flight');
  });

  it('pruning the mutex table does NOT prune the ledger (and vice versa)', async () => {
    // The two lanes must not share a cleaner any more than they share a
    // keyspace — a prefix sweep over one must leave the other intact.
    const s = await openStorage(':memory:');
    const digest = canonicalRequestDigest({ text: 'x' }, RUNS_IDEMPOTENT_ENDPOINT);
    const old = '2020-01-01T00:00:00.000Z';

    await s.claimOnce('schedule-fire:j:1', old);
    await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'ledger-row', requestDigest: digest, createdAt: old,
      leaseMs: LEASE_MS,
    });

    const mutexDeleted = await s.pruneOnceByPrefix('', '2021-01-01T00:00:00.000Z');
    expect(mutexDeleted).toBe(1);
    // The ledger row survived the mutex sweep.
    const still = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'ledger-row', requestDigest: digest, createdAt: old,
      leaseMs: LEASE_MS,
    });
    expect(still.outcome).toBe('in-flight');
  });

  it('digest is stable across key order but sensitive to the endpoint', () => {
    const a = canonicalRequestDigest({ x: 1, y: { b: 2, a: 3 } }, RUNS_IDEMPOTENT_ENDPOINT);
    const b = canonicalRequestDigest({ y: { a: 3, b: 2 }, x: 1 }, RUNS_IDEMPOTENT_ENDPOINT);
    expect(a).toBe(b);
    // Same body, different endpoint ⇒ different digest, so a digest lifted
    // from one endpoint can never validate a claim on another.
    expect(canonicalRequestDigest({ x: 1 }, RUNS_IDEMPOTENT_ENDPOINT)).not.toBe(
      canonicalRequestDigest({ x: 1 }, 'POST:/host/openwop-app/agents'),
    );
  });
});

describe('ADR 0549 P0 — route-level adversarial cases', () => {
  it('a caller CANNOT poison the scheduler mutex with a crafted Idempotency-Key', async () => {
    // The exact attack: the scheduler claims `schedule-fire:<jobId>:<slot>` as
    // its fire-once mutex. Before the lane split, a request carrying that
    // string as its Idempotency-Key took the row first, and the daemon's own
    // claim then reported "already claimed" and SKIPPED the job.
    const mutexKey = `schedule-fire:victim-job-${randomUUID()}:1`;

    // ADR 0812 P2b — major 2's Idempotency-Key grammar (`idempotency.md`, no
    // `:`) refuses this exact string on the protocol lane before any claim...
    const refused = await post<{ error?: string }>(
      '/runs',
      { workflowId: 'openwop-app.uppercase', tenantId: 'demo', inputs: { text: 'poison' } },
      { 'idempotency-key': mutexKey },
    );
    expect(refused.status).toBe(400);
    // ...so the attack is carried by a lane that still accepts a free-form key
    // and claims in the SAME `idempotent_response` table: the agents create.
    const created = await post<{ agentId?: string }>(
      '/host/openwop-app/agents',
      { persona: 'Mutex Poison', modelClass: 'chat', systemPrompt: 'You are helpful.' },
      { 'idempotency-key': mutexKey },
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    // The daemon's mutex must still be free. This asserts the two lanes do not
    // share storage: the HTTP claim above landed in `idempotent_response`,
    // never in the `idempotency` table the daemons use. Read through the APP's
    // own storage — a fresh database would say "free" whatever the route did.
    const daemonClaim = await appStorage.claimOnce(mutexKey, new Date().toISOString());
    expect(daemonClaim.claimed).toBe(true);
  });

  it('reusing one key across /runs and the agents route returns each route its OWN response', async () => {
    const key = `cross-endpoint-probe-${randomUUID()}`;
    const run = await post<CreateRunBody>(
      '/runs',
      { workflowId: 'openwop-app.uppercase', tenantId: 'demo', inputs: { text: 'x' } },
      { 'idempotency-key': key },
    );
    expect(run.status).toBe(201);
    expect(typeof run.body.runId).toBe('string');

    // H56: the runs ledger row is `completed` inside the run insert, i.e. before
    // the 201 above — the state that used to make the cross-endpoint leak
    // observable. No wait needed.

    const agent = await post<{ agentId?: string; runId?: string }>(
      '/host/openwop-app/agents',
      { persona: 'Cross Endpoint', modelClass: 'chat', systemPrompt: 'You are helpful.' },
      { 'idempotency-key': key },
    );
    // Must be a real agent create, NOT the run's cached 201 body.
    expect(agent.status).toBe(201);
    expect(agent.body.runId).toBeUndefined();
    expect(agent.body.agentId).toBe('user.cross-endpoint');
    expect(agent.headers.get('openwop-Idempotent-Replay')).toBeNull();
  });

  it('same key + same body on one endpoint still replays with the marker header', async () => {
    // The behaviour the fix must NOT break.
    const key = `happy-path-replay-${randomUUID()}`;
    const body = { workflowId: 'openwop-app.uppercase', tenantId: 'demo', inputs: { text: 'same' } };
    const first = await post<CreateRunBody>('/runs', body, { 'idempotency-key': key });
    expect(first.status).toBe(201);
    const second = await post<CreateRunBody>('/runs', body, { 'idempotency-key': key });
    expect(second.status).toBe(201);
    expect(second.headers.get('openwop-Idempotent-Replay')).toBe('true');
    expect(second.body.runId).toBe(first.body.runId);
  });

  it('same key + DIFFERENT body returns 409 idempotency_key_mismatch', async () => {
    const key = `mismatch-durable-${randomUUID()}`;
    const one = await post('/runs', { workflowId: 'openwop-app.uppercase', tenantId: 'demo', inputs: { text: 'one' } }, { 'idempotency-key': key });
    expect(one.status).toBe(201);
    const divergent = await post<CreateRunBody>(
      '/runs',
      { workflowId: 'openwop-app.uppercase', tenantId: 'demo', inputs: { text: 'TWO' } },
      { 'idempotency-key': key },
    );
    expect(divergent.status).toBe(409);
    expect(divergent.body.error).toBe('idempotency_key_mismatch');
    // Durability is the P0 gain here: the digest lives in the row, not in a
    // process-local Map. The restart itself is exercised at the storage layer
    // below ('a mismatch is still detected against a reopened database').
  });
});

describe('ADR 0549 P0 — the digest survives a process restart', () => {
  it('a mismatch is still detected against a reopened database', async () => {
    // The old implementation kept body hashes in a module-scope Map, so a
    // restart silently downgraded a 409 mismatch into a served replay of the
    // WRONG body. Same file on disk, two Storage instances.
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'idem-restart-'));
    const dsn = `sqlite://${join(dir, 'test.db')}`;
    const key = 'survives-restart-adr0549';
    const now = new Date().toISOString();
    const d1 = canonicalRequestDigest({ text: 'first' }, RUNS_IDEMPOTENT_ENDPOINT);
    const d2 = canonicalRequestDigest({ text: 'second' }, RUNS_IDEMPOTENT_ENDPOINT);

    const before = await openStorage(dsn);
    const __claim3 = await before.claimIdempotentResponse({
      tenantId: 't', endpoint: RUNS_IDEMPOTENT_ENDPOINT, key, requestDigest: d1, createdAt: now,
      leaseMs: LEASE_MS,
    });
    await before.completeIdempotentResponse({
      claimToken: tokenOf(__claim3),
      tenantId: 't', endpoint: RUNS_IDEMPOTENT_ENDPOINT, key, responseStatus: 201,
      responseBody: '{"runId":"before-restart"}', updatedAt: now,
    });
    await before.close?.();

    const after = await openStorage(dsn);
    const mismatch = await after.claimIdempotentResponse({
      tenantId: 't', endpoint: RUNS_IDEMPOTENT_ENDPOINT, key, requestDigest: d2, createdAt: now,
      leaseMs: LEASE_MS,
    });
    expect(mismatch.outcome).toBe('mismatch');

    const replay = await after.claimIdempotentResponse({
      tenantId: 't', endpoint: RUNS_IDEMPOTENT_ENDPOINT, key, requestDigest: d1, createdAt: now,
      leaseMs: LEASE_MS,
    });
    expect(replay).toMatchObject({ outcome: 'replay', responseBody: '{"runId":"before-restart"}' });
    await after.close?.();
  });
});

/**
 * ADR 0549 P1 — LIVENESS. P0 settled *who owns a key*; P1 settles *what happens
 * when the owner stalls or dies*.
 *
 * The pre-P1 failure this closes: an exception between claim and commit left
 * the row `pending` forever, so the caller was 409-locked on that key for good
 * — a transient error converted into permanent denial of service.
 *
 * The failure P1 must NOT introduce: reclaiming from a merely-SLOW holder, so
 * that both it and the reclaimer create work. That is prevented by the lease
 * being DERIVED from the request timeout rather than picked — see
 * `idempotencyLeaseMs()` and the config-invariant test at the bottom.
 */
describe('ADR 0549 P1 — lease, reclaim, CAS and release', () => {
  const ENDPOINT = RUNS_IDEMPOTENT_ENDPOINT;
  const digest = canonicalRequestDigest({ text: 'p1' }, RUNS_IDEMPOTENT_ENDPOINT);

  it('a claim returns a token, and a second caller is in-flight while the lease is live', async () => {
    const s = await openStorage(':memory:');
    const now = new Date().toISOString();
    const first = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'k', requestDigest: digest, createdAt: now, leaseMs: LEASE_MS,
    });
    expect(first.outcome).toBe('claimed');
    if (first.outcome !== 'claimed') throw new Error('unreachable');
    expect(typeof first.claimToken).toBe('string');
    expect(first.claimToken.length).toBeGreaterThan(0);

    const second = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'k', requestDigest: digest, createdAt: now, leaseMs: LEASE_MS,
    });
    expect(second.outcome).toBe('in-flight');
  });

  it('an EXPIRED claim is reclaimed, and the reclaimer gets a DIFFERENT token', async () => {
    const s = await openStorage(':memory:');
    const t0 = new Date('2026-08-11T10:00:00.000Z').toISOString();
    const afterLease = new Date('2026-08-11T10:05:00.000Z').toISOString(); // t0 + 5 min

    const first = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'stale', requestDigest: digest, createdAt: t0, leaseMs: 60_000,
    });
    if (first.outcome !== 'claimed') throw new Error('expected claimed');

    const reclaim = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'stale', requestDigest: digest, createdAt: afterLease, leaseMs: 60_000,
    });
    expect(reclaim.outcome).toBe('claimed');
    if (reclaim.outcome !== 'claimed') throw new Error('unreachable');
    expect(reclaim.claimToken).not.toBe(first.claimToken);
  });

  it('the ORIGINAL holder cannot commit after being reclaimed (compare-and-set)', async () => {
    // The heart of P1: a stalled holder waking up late must not overwrite the
    // response the reclaimer already gave the client.
    const s = await openStorage(':memory:');
    const t0 = new Date('2026-08-11T10:00:00.000Z').toISOString();
    const afterLease = new Date('2026-08-11T10:05:00.000Z').toISOString();

    const first = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'cas', requestDigest: digest, createdAt: t0, leaseMs: 60_000,
    });
    if (first.outcome !== 'claimed') throw new Error('expected claimed');
    const second = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'cas', requestDigest: digest, createdAt: afterLease, leaseMs: 60_000,
    });
    if (second.outcome !== 'claimed') throw new Error('expected reclaim');

    // The stale holder wakes FIRST, while the row is still pending: only the
    // claim-token compare can refuse it here (the completed-state guard has
    // nothing to say yet).
    const early = await s.completeIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'cas', responseStatus: 201,
      responseBody: '{"runId":"STALE-EARLY"}', updatedAt: afterLease, claimToken: first.claimToken,
    });
    expect(early).toBe(false);

    const winner = await s.completeIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'cas', responseStatus: 201,
      responseBody: '{"runId":"reclaimer"}', updatedAt: afterLease, claimToken: second.claimToken,
    });
    expect(winner).toBe(true);

    const loser = await s.completeIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'cas', responseStatus: 201,
      responseBody: '{"runId":"STALE-HOLDER"}', updatedAt: afterLease, claimToken: first.claimToken,
    });
    expect(loser).toBe(false);

    const replay = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'cas', requestDigest: digest, createdAt: afterLease, leaseMs: 60_000,
    });
    expect(replay).toMatchObject({ outcome: 'replay', responseBody: '{"runId":"reclaimer"}' });
  });

  it('release makes the key immediately retryable instead of 409-locked', async () => {
    const s = await openStorage(':memory:');
    const now = new Date().toISOString();
    const first = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'rel', requestDigest: digest, createdAt: now, leaseMs: LEASE_MS,
    });
    if (first.outcome !== 'claimed') throw new Error('expected claimed');

    // Without release this would be `in-flight` until the lease expired.
    await s.releaseIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'rel', claimToken: first.claimToken,
    });
    const retry = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'rel', requestDigest: digest, createdAt: now, leaseMs: LEASE_MS,
    });
    expect(retry.outcome).toBe('claimed');
  });

  it('release is a NO-OP once the row is completed', async () => {
    // This is what makes the route's `finally` safe without it classifying
    // errors: the state machine closes the window, not the handler.
    const s = await openStorage(':memory:');
    const now = new Date().toISOString();
    const c = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'done', requestDigest: digest, createdAt: now, leaseMs: LEASE_MS,
    });
    if (c.outcome !== 'claimed') throw new Error('expected claimed');
    await s.completeIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'done', responseStatus: 201,
      responseBody: '{"runId":"committed"}', updatedAt: now, claimToken: c.claimToken,
    });

    await s.releaseIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'done', claimToken: c.claimToken,
    });

    const after = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'done', requestDigest: digest, createdAt: now, leaseMs: LEASE_MS,
    });
    expect(after).toMatchObject({ outcome: 'replay', responseBody: '{"runId":"committed"}' });
  });

  it('release with the WRONG token does nothing', async () => {
    const s = await openStorage(':memory:');
    const now = new Date().toISOString();
    const c = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'wrong-tok', requestDigest: digest, createdAt: now, leaseMs: LEASE_MS,
    });
    if (c.outcome !== 'claimed') throw new Error('expected claimed');
    await s.releaseIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'wrong-tok', claimToken: 'some-other-token',
    });
    const still = await s.claimIdempotentResponse({
      tenantId: 't', endpoint: ENDPOINT, key: 'wrong-tok', requestDigest: digest, createdAt: now, leaseMs: LEASE_MS,
    });
    expect(still.outcome).toBe('in-flight');
  });
});

describe('ADR 0549 P1 — the lease is DERIVED, and that is the safety property', () => {
  const prior = process.env.OPENWOP_REQUEST_TIMEOUT_MS;
  afterAll(() => {
    if (prior === undefined) delete process.env.OPENWOP_REQUEST_TIMEOUT_MS;
    else process.env.OPENWOP_REQUEST_TIMEOUT_MS = prior;
  });

  it('always exceeds the request timeout, at every configured value', () => {
    // THE invariant. A lease shorter than a legal request means a merely-slow
    // holder gets reclaimed, and then two callers each create work — the exact
    // duplicate the ledger exists to prevent. Anyone "tuning" the lease down
    // trips this rather than silently arming duplicate execution.
    for (const cfg of ['1000', '30000', '120000', '300000']) {
      process.env.OPENWOP_REQUEST_TIMEOUT_MS = cfg;
      expect(idempotencyLeaseMs()).toBeGreaterThan(resolveRequestTimeoutMs());
    }
  });

  it('clears Cloud Run’s outer timeout when the middleware is DISABLED', () => {
    // `OPENWOP_REQUEST_TIMEOUT_MS=0` turns the in-process bound off entirely,
    // so the real ceiling becomes Cloud Run's `--timeout=300`. A lease derived
    // naively from the configured value would be 60s here — shorter than a
    // request can legally run.
    process.env.OPENWOP_REQUEST_TIMEOUT_MS = '0';
    expect(resolveRequestTimeoutMs()).toBe(0);
    expect(idempotencyLeaseMs()).toBeGreaterThan(300_000);
  });
});

describe('ADR 0549 P1 — the route releases a claim it never committed', () => {
  /**
   * FIRST ATTEMPT AT THIS TEST WAS VACUOUS, and the correction is the point.
   *
   * It used an unknown `workflowId` to force a failure — but `routes/runs.ts`
   * throws "Workflow not found" at :317, BEFORE the idempotency claim at :343.
   * No claim was ever taken, so the retry trivially succeeded and the test
   * proved nothing about the release. A guard that cannot fail is worse than
   * no guard, because it reports coverage it does not have.
   *
   * The first throw that actually lands AFTER the claim is the ADR 0482 daily
   * budget cap (:391), which has a documented test seam. So that is the lever.
   */
  const realBudget = __budgetReadsForTests.budget;
  const realSpend = __budgetReadsForTests.spend;
  afterAll(() => {
    __budgetReadsForTests.budget = realBudget;
    __budgetReadsForTests.spend = realSpend;
  });

  it('a post-claim failure leaves the key retryable, not 409-locked forever', async () => {
    const key = `release-on-failure-${randomUUID()}`;
    const body = { workflowId: 'openwop-app.uppercase', tenantId: 'demo', inputs: { text: 'x' } };

    // Force the budget cap so the handler throws 429 AFTER winning the claim.
    const cap: WorkflowBudgetRecord = {
      key: 'demo:openwop-app.uppercase', tenantId: 'demo', workflowId: 'openwop-app.uppercase',
      dailyUsd: 1, hardCap: true, updatedAt: '2026-01-01T00:00:00.000Z',
    };
    __budgetReadsForTests.budget = async () => cap;
    __budgetReadsForTests.spend = async () => 999;

    const failed = await post<{ error?: string }>('/runs', body, { 'idempotency-key': key });
    expect(failed.status).toBe(429);
    expect(failed.body.error).toBe('rate_limited');

    // Lift the cap. Before P1 the row was stranded `pending`, so this retry
    // returned 409 in-flight — permanently, for the life of that key.
    __budgetReadsForTests.budget = realBudget;
    __budgetReadsForTests.spend = realSpend;

    const retry = await post<CreateRunBody>('/runs', body, { 'idempotency-key': key });
    expect(retry.status).toBe(201);
    expect(typeof retry.body.runId).toBe('string');
  });

  it('a committed response is still replayed — release must not eat it', async () => {
    // The other side of the same `finally`: once `complete` has run, the token
    // is cleared and the row must survive to be replayed.
    // Distinct from the happy-path replay above: this reads the LEDGER ROW the
    // route's `finally` would have deleted, not just the second response.
    const key = `commit-then-replay-${randomUUID()}`;
    const body = { workflowId: 'openwop-app.uppercase', tenantId: 'demo', inputs: { text: 'keep' } };
    const first = await post<CreateRunBody>('/runs', body, { 'idempotency-key': key });
    expect(first.status).toBe(201);
    // ADR 1194 I1 — through the one ledger helper, as the route claims: the row
    // lives in the persisted namespace, and a bare canonical claim would miss it.
    const row = await claimIdempotentLedger(appStorage, {
      tenantId: 'demo', endpoint: RUNS_IDEMPOTENT_ENDPOINT, key, body, leaseMs: LEASE_MS,
    });
    expect(row.outcome, 'the completed ledger row survived the finally').toBe('replay');
    if (row.outcome !== 'replay') throw new Error('unreachable');
    // The ledger stores the pre-projection body (a bare run id).
    expect((JSON.parse(row.responseBody) as { runId?: string }).runId).toBe(bareRunId(first.body.runId ?? ''));
    const second = await post<CreateRunBody>('/runs', body, { 'idempotency-key': key });
    expect(second.status).toBe(201);
    expect(second.headers.get('openwop-Idempotent-Replay')).toBe('true');
    expect(second.body.runId).toBe(first.body.runId);
  });
});

/** ADR 0873 D14. Red when: a repeated key runs the work again; a failed write keeps its key;
 *  the answer's body is stored; a write saved by another person or in another workspace is
 *  accepted; a key is reused for another path, person or body; the marker names another route. */
describe('replaySafe — writes a device sends again after being offline', () => {
  const ROUTE = 'POST /host/openwop-app/dock/:id/counts';
  let dock: http.Server; let url: string; let storage: Storage;
  let runs = 0; let fail = false; let refuse = false;
  beforeAll(async () => {
    storage = await openStorage('memory://');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const [principalId, tenantId] = String(req.header('x-who') ?? 'u1/t1').split('/');
      Object.assign(req, { tenantId, principal: { principalId } }); next();
    });
    const count: express.RequestHandler = async (req, res, next) => {
      try {
        await replaySafe(ROUTE, storage, req, res, async () => {
          if (fail) throw new Error('disk');
          if (refuse) return { status: 409, body: { error: 'conflict', message: 'Closed.' } };
          runs += 1; return { status: 201, body: { person: 'Ada', runs } };
        });
      } catch (err) { next(err); }
    };
    app.post('/host/openwop-app/dock/:id/counts', count);
    app.post('/host/openwop-app/dock/:id/mislabelled', count);
    app.use(errorEnvelopeMiddleware());
    dock = http.createServer(app);
    await new Promise<void>((r) => dock.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(dock.address() as AddressInfo).port}/host/openwop-app/dock`;
  });
  afterAll(async () => { dock.close(); await storage.close(); });
  const post = async (key: string | undefined, o: { who?: string; path?: string; n?: number } = {}) => {
    const r = await fetch(`${url}/${o.path ?? 'a/counts'}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-who': o.who ?? 'u1/t1', ...(key ? { 'idempotency-key': key } : {}) }, body: JSON.stringify({ n: o.n ?? 1 }) });
    return { status: r.status, replay: r.headers.get('openwop-idempotent-replay'), body: await r.json() as Record<string, unknown> };
  };
  const mine = (who = 'u1', tenant = 't1') => `q.${queuedWriteOwner(who, tenant)}.${randomUUID()}`;

  it('runs a key once, and stores no answer body', async () => {
    const key = mine(); runs = 0;
    expect(await post(key)).toMatchObject({ status: 201, replay: null, body: { person: 'Ada' } });
    expect(await post(key)).toEqual({ status: 201, replay: 'true', body: { replayed: true } });
    expect(runs).toBe(1);
    await post(undefined); await post(undefined);
    expect(runs, 'without a key it is an ordinary write').toBe(3);
  });

  it('a failed write can be sent again under its key', async () => {
    const key = mine(); runs = 0;
    fail = true; expect((await post(key)).status).toBe(500);
    fail = false;
    refuse = true; expect(await post(key), 'a refusal the route returns').toMatchObject({ status: 409, body: { message: 'Closed.' } });
    refuse = false; expect((await post(key)).status).toBe(201);
    expect(runs).toBe(1);
  });

  it('refuses a write saved by someone else or elsewhere, a reused key, and a wrong marker', async () => {
    runs = 0;
    for (const who of ['u2/t1', 'u1/t2']) {
      const r = await post(mine(), { who });
      expect(r).toMatchObject({ status: 409, body: { details: { reason: 'queued_write_owner' } } });
    }
    expect(runs).toBe(0);
    const key = randomUUID();
    expect((await post(key)).status).toBe(201);
    for (const o of [{ path: 'b/counts' }, { n: 2 }, { who: 'u2/t1' }]) expect((await post(key, o)).status, JSON.stringify(o)).toBe(409);
    expect((await post(key, { who: 'u1/t2' })).status, 'another tenant has its own keys').toBe(201);
    expect((await post(undefined, { path: 'a/mislabelled' })).status).toBe(500);
    expect(runs).toBe(2);
  });
});
