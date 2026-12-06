/**
 * ADR 1194 I1 — dual-read the canonical ledger namespace, still write the `/v1` one.
 *
 * Three things are held here:
 *
 *   1. The persisted bytes. `LEGACY_LEDGER_NAMESPACE` spells exactly the strings
 *      pre-I1 binaries wrote, and `canonicalRequestDigest(body, legacyNs)` is
 *      byte-identical to origin/main's digest (the golden hex values were
 *      computed by evaluating origin/main `57bc2e5a45`'s own
 *      `canonicalRequestDigest` on these bodies). A drift here makes every
 *      legacy row a 409 mismatch, or every pre-I1 instance blind to I1's rows.
 *   2. The adapter cases (`support/adr1194LedgerCases.ts`) on SQLite. The same
 *      list runs on real Postgres in `storage-adapter-parity-testcontainers`.
 *   3. Route routing: `POST /runs` and the agents create commit, replay and
 *      release the row the claim returned (`claimedAs`), so the row a pre-I1
 *      binary reads is the one that holds the response.
 *
 * Sabotage witnesses (each red with the mutation, green without; ADR 1194 I1):
 *   - `ledgerClaimNamespaces` returns the canonical half only (the naive rename):
 *     the pre-I1 replay case is `claimed` (a second run), and every route case reds.
 *   - the adapters skip the other-namespace lookup: the canonical-row
 *     (rolling back I2 → I1) case is `claimed`.
 *   - `routes/runs.ts` commits to `RUNS_ENDPOINT` instead of `heldNamespace`:
 *     the run-create commit finds zero rows and the create fails.
 *   - `routes/runs.ts` releases `RUNS_ENDPOINT`: the retry after a failed create
 *     is 409 in flight.
 *   - `routes/userAgents.ts` completes `AGENTS_ENDPOINT`: the pre-I1 read of the
 *     agent's row is still in flight.
 *   - the digest prefix uses the canonical id for a legacy namespace: golden reds.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/index.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import {
  canonicalRequestDigest,
  IDEMPOTENT_ENDPOINTS,
  LEGACY_LEDGER_NAMESPACE,
  ledgerInsertNamespace,
} from '../src/host/idempotentResponse.js';
import { __budgetReadsForTests, type WorkflowBudgetRecord } from '../src/host/workflowBudgets.js';
import { PERSISTED_RUNS_NAMESPACE, registerAdr1194LedgerCases } from './support/adr1194LedgerCases.js';

const PERSISTED_AGENTS_NAMESPACE = 'POST:/v1/host/openwop-app/agents';

describe('ADR 1194 I1 — the persisted namespaces and their digests are byte-identical', () => {
  it('LEGACY_LEDGER_NAMESPACE names exactly the strings rows were written under', () => {
    expect(LEGACY_LEDGER_NAMESPACE).toEqual({
      'POST:/runs': PERSISTED_RUNS_NAMESPACE,
      'POST:/host/openwop-app/agents': PERSISTED_AGENTS_NAMESPACE,
    });
    // The code speaks canonical ids only: no participating endpoint spells /v1.
    for (const e of IDEMPOTENT_ENDPOINTS) expect(e).not.toMatch(/\/v1(?!\w)/);
  });

  it('a legacy-namespace digest equals the pre-I1 golden value', () => {
    expect(canonicalRequestDigest(
      { workflowId: 'openwop-app.uppercase', tenantId: 'demo', inputs: { text: 'golden', z: [1, { b: 2, a: 1 }] } },
      PERSISTED_RUNS_NAMESPACE,
    )).toBe('8886aa36969ef5c14ced2179acd8bf3ea671293945e308843536621824d8d5ea');
    expect(canonicalRequestDigest({ persona: 'Golden', modelClass: 'chat', systemPrompt: 'x' }, PERSISTED_AGENTS_NAMESPACE))
      .toBe('e746813601a00c9a0ecd2d8edf1914e6e5c178f2e691d810a073c1552c7e7087');
  });

  it('the canonical namespace digests differently (its own rows, its own digest)', () => {
    const body = { text: 'x' };
    expect(canonicalRequestDigest(body, 'POST:/runs')).not.toBe(canonicalRequestDigest(body, PERSISTED_RUNS_NAMESPACE));
  });

  it('I1 still INSERTS (and labels the claim metric) under the persisted namespace', () => {
    expect(ledgerInsertNamespace('POST:/runs')).toBe(PERSISTED_RUNS_NAMESPACE);
    expect(ledgerInsertNamespace('POST:/host/openwop-app/agents')).toBe(PERSISTED_AGENTS_NAMESPACE);
    expect(ledgerInsertNamespace('POST:/host/events/test')).toBe('POST:/host/events/test');
  });
});

describe('ADR 1194 I1 — adapter cases (SQLite)', () => {
  let s: Storage;
  beforeAll(async () => { s = await openStorage(':memory:'); });
  afterAll(async () => { await s.close(); });
  registerAdr1194LedgerCases('sqlite', () => s);
});

describe('ADR 1194 I1 — the routes address the row the claim returned', () => {
  let server: http.Server;
  let appStorage: Storage;
  let BASE: string;

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    appStorage = app.locals.storage as Storage;
    await new Promise<void>((res) => {
      server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
    });
  });
  afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

  async function post(path: string, body: unknown, key: string) {
    const res = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer dev-token', 'idempotency-key': key },
      body: JSON.stringify(body),
    });
    return { status: res.status, replay: res.headers.get('openwop-Idempotent-Replay'), body: (await res.json()) as { runId?: string; agentId?: string; error?: string } };
  }

  /** What a pre-I1 instance beside this one would see for `key`. */
  function preI1Read(tenantId: string, ns: string, key: string, body: unknown) {
    return appStorage.claimIdempotentResponse({
      tenantId, endpoint: ns, key, requestDigest: canonicalRequestDigest(body, ns as typeof PERSISTED_RUNS_NAMESPACE),
      createdAt: new Date().toISOString(), leaseMs: 60_000,
    });
  }

  it('POST /runs commits its response into the persisted row (the run-create commit routes to claimedAs)', async () => {
    const key = `adr1194-run-${randomUUID()}`;
    const body = { workflowId: 'openwop-app.uppercase', tenantId: 'demo', inputs: { text: 'i1' } };
    const first = await post('/runs', body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect((await preI1Read('demo', PERSISTED_RUNS_NAMESPACE, key, body)).outcome).toBe('replay');
    const again = await post('/runs', body, key);
    expect(again.status).toBe(201);
    expect(again.replay).toBe('true');
    expect(again.body.runId).toBe(first.body.runId);
  });

  it('POST /runs releases the persisted row after a post-claim failure, so the retry runs', async () => {
    const realBudget = __budgetReadsForTests.budget;
    const realSpend = __budgetReadsForTests.spend;
    const key = `adr1194-release-${randomUUID()}`;
    const body = { workflowId: 'openwop-app.uppercase', tenantId: 'demo', inputs: { text: 'rel' } };
    const cap: WorkflowBudgetRecord = {
      key: 'demo:openwop-app.uppercase', tenantId: 'demo', workflowId: 'openwop-app.uppercase',
      dailyUsd: 1, hardCap: true, updatedAt: '2026-01-01T00:00:00.000Z',
    };
    try {
      __budgetReadsForTests.budget = async () => cap;
      __budgetReadsForTests.spend = async () => 999;
      expect((await post('/runs', body, key)).status).toBe(429);
    } finally {
      __budgetReadsForTests.budget = realBudget;
      __budgetReadsForTests.spend = realSpend;
    }
    const retry = await post('/runs', body, key);
    expect(retry.status, JSON.stringify(retry.body)).toBe(201);
  });

  it('the agents create completes the persisted row, so a pre-I1 instance replays it', async () => {
    const key = `adr1194-agent-${randomUUID()}`;
    const body = { persona: `I1 Routing ${randomUUID().slice(0, 8)}`, modelClass: 'chat', systemPrompt: 'You are helpful.' };
    const first = await post('/host/openwop-app/agents', body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    // The dev bearer resolves to the shared `default` tenant on this route (userAgents.ts header).
    const tenantId = 'default';
    expect(await appStorage.getUserAgent(tenantId, first.body.agentId ?? ''), 'the agent landed in the tenant probed below').not.toBeNull();
    expect((await preI1Read(tenantId, PERSISTED_AGENTS_NAMESPACE, key, body)).outcome).toBe('replay');
    const again = await post('/host/openwop-app/agents', body, key);
    expect(again.status).toBe(201);
    expect(again.replay).toBe('true');
  });
});
