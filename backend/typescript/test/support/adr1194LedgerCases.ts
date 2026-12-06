/**
 * ADR 1194 I1 — the dual-read ledger cases, shared by both adapters.
 *
 * Registered against SQLite by `adr1194-i1-idempotency-dual-read.test.ts` and
 * against a real Postgres (testcontainers) by
 * `storage-adapter-parity-testcontainers.test.ts`, so the two adapters are held
 * to ONE case list (the parity file is the one the `ci:full` live lane runs).
 *
 * A "pre-I1" claim is a direct storage call with the persisted namespace, its
 * golden digest and no `legacy` field: exactly what a pre-I1 binary sends.
 * An "I1" claim goes through `claimIdempotentLedger`, as every route does.
 */
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Storage } from '../../src/storage/storage.js';
import {
  canonicalRequestDigest,
  claimIdempotentLedger,
  RUNS_IDEMPOTENT_ENDPOINT,
  type IdempotentClaim,
} from '../../src/host/idempotentResponse.js';
import { buildRunRecord } from '../../src/host/runDispatch.js';

/** The persisted spelling, written out ONCE so the test pins the bytes in the table. */
export const PERSISTED_RUNS_NAMESPACE = 'POST:/v1/runs';
const BODY = { workflowId: 'openwop-app.uppercase', tenantId: 'demo', inputs: { text: 'adr1194' } };
const LEASE_MS = 60_000;

function tokenOf(claim: IdempotentClaim): { claimToken: string; claimedAs: string } {
  if (claim.outcome !== 'claimed') throw new Error(`expected a claim, got ${claim.outcome}`);
  return claim;
}

/** What a pre-I1 binary sends: the persisted namespace, its digest, no `legacy`. */
function preI1Claim(s: Storage, tenantId: string, key: string, body: unknown, createdAt: string, leaseMs = LEASE_MS) {
  return s.claimIdempotentResponse({
    tenantId, endpoint: PERSISTED_RUNS_NAMESPACE, key,
    requestDigest: canonicalRequestDigest(body, PERSISTED_RUNS_NAMESPACE), createdAt, leaseMs,
  });
}

/** What I2 will send: canonical first, legacy looked up, nothing inserted there. */
function i2StyleClaim(s: Storage, tenantId: string, key: string, body: unknown, createdAt: string) {
  return s.claimIdempotentResponse({
    tenantId, endpoint: RUNS_IDEMPOTENT_ENDPOINT, key,
    requestDigest: canonicalRequestDigest(body, RUNS_IDEMPOTENT_ENDPOINT), createdAt, leaseMs: LEASE_MS,
    legacy: { endpoint: PERSISTED_RUNS_NAMESPACE, requestDigest: canonicalRequestDigest(body, PERSISTED_RUNS_NAMESPACE), insertHere: false },
  });
}

function i1Claim(s: Storage, tenantId: string, key: string, body: unknown, createdAt = new Date().toISOString()) {
  return claimIdempotentLedger(s, { tenantId, endpoint: RUNS_IDEMPOTENT_ENDPOINT, key, body, createdAt, leaseMs: LEASE_MS });
}

export function registerAdr1194LedgerCases(label: string, storageOf: () => Storage, skip = false): void {
  const t = `ADR 1194 I1 (${label})`;
  const k = (tag: string) => `adr1194-${tag}-${randomUUID()}`;

  it.skipIf(skip)(`${t}: a COMPLETED pre-I1 row is replayed by an I1 claim, not claimed again`, async () => {
    const s = storageOf();
    const key = k('replay');
    const now = new Date().toISOString();
    const pre = tokenOf(await preI1Claim(s, 'tenant-a', key, BODY, now));
    expect(await s.completeIdempotentResponse({
      tenantId: 'tenant-a', endpoint: PERSISTED_RUNS_NAMESPACE, key, claimToken: pre.claimToken,
      responseStatus: 201, responseBody: '{"runId":"r-pre"}', updatedAt: now,
    })).toBe(true);
    const after = await i1Claim(s, 'tenant-a', key, BODY);
    expect(after).toEqual({ outcome: 'replay', responseStatus: 201, responseBody: '{"runId":"r-pre"}' });
  });

  it.skipIf(skip)(`${t}: a pre-I1 row with a DIFFERENT body is a mismatch for an I1 claim`, async () => {
    const s = storageOf();
    const key = k('mismatch');
    const now = new Date().toISOString();
    tokenOf(await preI1Claim(s, 'tenant-a', key, BODY, now));
    expect((await i1Claim(s, 'tenant-a', key, { ...BODY, inputs: { text: 'OTHER' } })).outcome).toBe('mismatch');
  });

  it.skipIf(skip)(`${t}: a LIVE pending pre-I1 row is in flight for an I1 claim`, async () => {
    const s = storageOf();
    const key = k('inflight');
    tokenOf(await preI1Claim(s, 'tenant-a', key, BODY, new Date().toISOString()));
    expect((await i1Claim(s, 'tenant-a', key, BODY)).outcome).toBe('in-flight');
  });

  it.skipIf(skip)(`${t}: an EXPIRED pending pre-I1 row is reclaimed in place, claimedAs the persisted namespace`, async () => {
    const s = storageOf();
    const key = k('reclaim');
    tokenOf(await preI1Claim(s, 'tenant-a', key, BODY, new Date(Date.now() - 600_000).toISOString(), 0));
    const c = await i1Claim(s, 'tenant-a', key, BODY);
    expect(c).toMatchObject({ outcome: 'claimed', reclaimed: true, claimedAs: PERSISTED_RUNS_NAMESPACE });
  });

  it.skipIf(skip)(`${t}: an I1 claim WRITES the persisted namespace, so a pre-I1 binary sees it (rolling-safe)`, async () => {
    const s = storageOf();
    const key = k('write-legacy');
    const now = new Date().toISOString();
    const c = tokenOf(await i1Claim(s, 'tenant-a', key, BODY, now));
    expect(c.claimedAs).toBe(PERSISTED_RUNS_NAMESPACE);
    // The pre-I1 instance beside it contends on the same primary key...
    expect((await preI1Claim(s, 'tenant-a', key, BODY, now)).outcome).toBe('in-flight');
    // ...and, once I1 completes the row it claimed, replays I1's response.
    expect(await s.completeIdempotentResponse({
      tenantId: 'tenant-a', endpoint: c.claimedAs, key, claimToken: c.claimToken,
      responseStatus: 201, responseBody: '{"runId":"r-i1"}', updatedAt: now,
    })).toBe(true);
    expect(await preI1Claim(s, 'tenant-a', key, BODY, now)).toEqual({ outcome: 'replay', responseStatus: 201, responseBody: '{"runId":"r-i1"}' });
  });

  it.skipIf(skip)(`${t}: a CANONICAL row (as I2 writes it) is replayed by I1, so rolling back I2 → I1 re-executes nothing`, async () => {
    const s = storageOf();
    const key = k('canonical');
    const now = new Date().toISOString();
    const i2 = tokenOf(await i2StyleClaim(s, 'tenant-a', key, BODY, now));
    expect(i2.claimedAs).toBe(RUNS_IDEMPOTENT_ENDPOINT);
    expect(await s.completeIdempotentResponse({
      tenantId: 'tenant-a', endpoint: i2.claimedAs, key, claimToken: i2.claimToken,
      responseStatus: 201, responseBody: '{"runId":"r-i2"}', updatedAt: now,
    })).toBe(true);
    expect(await i1Claim(s, 'tenant-a', key, BODY)).toEqual({ outcome: 'replay', responseStatus: 201, responseBody: '{"runId":"r-i2"}' });
    // A different body is judged against the CANONICAL row's own digest.
    expect((await i1Claim(s, 'tenant-a', key, { ...BODY, inputs: { text: 'OTHER' } })).outcome).toBe('mismatch');
  });

  it.skipIf(skip)(`${t}: the other tenant's legacy row stays invisible`, async () => {
    const s = storageOf();
    const key = k('tenant');
    tokenOf(await preI1Claim(s, 'tenant-a', key, BODY, new Date().toISOString()));
    expect((await i1Claim(s, 'tenant-b', key, BODY)).outcome).toBe('claimed');
  });

  it.skipIf(skip)(`${t}: release addresses claimedAs — the key is retryable at once`, async () => {
    const s = storageOf();
    const key = k('release');
    const c = tokenOf(await i1Claim(s, 'tenant-a', key, BODY));
    await s.releaseIdempotentResponse({ tenantId: 'tenant-a', endpoint: c.claimedAs, key, claimToken: c.claimToken });
    expect((await i1Claim(s, 'tenant-a', key, BODY)).outcome).toBe('claimed');
    expect((await preI1Claim(s, 'tenant-a', key, BODY, new Date().toISOString())).outcome).toBe('in-flight');
  });

  it.skipIf(skip)(`${t}: the run-create in-transaction commit addresses claimedAs and lands the replay`, async () => {
    const s = storageOf();
    const key = k('commit');
    const now = new Date().toISOString();
    const c = tokenOf(await i1Claim(s, 'tenant-a', key, BODY, now));
    const run = buildRunRecord({ workflowId: BODY.workflowId, tenantId: 'tenant-a', inputs: BODY.inputs, idempotencyKey: key, now });
    await s.insertRun(run, {
      dispatchOutbox: { nextAttemptAt: Date.now() + 10_000 },
      idempotencyCommit: {
        tenantId: 'tenant-a', endpoint: c.claimedAs, key, claimToken: c.claimToken,
        responseStatus: 201, responseBody: JSON.stringify({ runId: run.runId }), updatedAt: now,
      },
    });
    // Both a pre-I1 binary and an I1 claim replay the committed row.
    expect((await preI1Claim(s, 'tenant-a', key, BODY, now)).outcome).toBe('replay');
    expect((await i1Claim(s, 'tenant-a', key, BODY)).outcome).toBe('replay');
  });

  it.skipIf(skip)(`${t}: a commit addressed to the canonical id finds no row in I1 and rolls the run back`, async () => {
    // The mis-routing the ADR names: complete/commit hard-coded to the canonical
    // namespace while the claim lives in the persisted one.
    const s = storageOf();
    const key = k('misroute');
    const now = new Date().toISOString();
    const c = tokenOf(await i1Claim(s, 'tenant-a', key, BODY, now));
    const run = buildRunRecord({ workflowId: BODY.workflowId, tenantId: 'tenant-a', inputs: BODY.inputs, idempotencyKey: key, now });
    await expect(s.insertRun(run, {
      idempotencyCommit: {
        tenantId: 'tenant-a', endpoint: RUNS_IDEMPOTENT_ENDPOINT, key, claimToken: c.claimToken,
        responseStatus: 201, responseBody: '{}', updatedAt: now,
      },
    })).rejects.toMatchObject({ code: 'idempotency_commit_rejected' });
  });
}
