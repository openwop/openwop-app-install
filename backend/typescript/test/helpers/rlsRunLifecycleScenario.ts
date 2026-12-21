/**
 * ADR 1235 B1 (RLS-1) — the RUN-LIFECYCLE scenario of the enforced replay
 * (`adr1185-enforce-replay-postgres-live`).
 *
 * The route suite the replay imports reaches the run tables only through the
 * happy path of `POST /runs`. Eleven `ambient` methods on those tables
 * (appendEffectEscape, appendEventsBatch, claimInvocation, clearRunRemoval,
 * completeDispatchOutbox, deleteRun, getRunsByIds, putInvocation,
 * renewRunDispatchLeaseIfOwner, rescheduleDispatchOutbox, setRunDispatchLease)
 * had run under enforcement only as direct calls, which proves their SQL and
 * not their callers. This drives each one through its REAL caller, on the same
 * app and database, as Bravo:
 *
 *  1. a run of a `conformance.effect.emit` workflow → the notification
 *     emitter's claim / escape / memo (claimInvocation, appendEffectEscape,
 *     putInvocation);
 *  2. the review inbox while a gate waits → reviewProjection (getRunsByIds);
 *  3. the era-2 event-log seed seam → appendEventsBatch;
 *  4. two dispatch-outbox passes under the daemon's job → rescheduleDispatchOutbox,
 *     then completeDispatchOutbox;
 *  5. an orphan-lane re-dispatch of a run that lives past one lease heartbeat
 *     → the executor's setRunDispatchLease, then renewRunDispatchLeaseIfOwner;
 *  6. `DELETE /runs/:runId` as the owner → deleteRun;
 *  7. a retention pass under the daemon's job → clearRunRemoval (a waiting run)
 *     and deleteRun (a completed one);
 *  8. a SIGNED trigger delivery (RFC 0230), posted with no OpenWOP credential →
 *     the ingest route's insertRunWithStartContext + getRun, which must run as
 *     the subscription's tenant (ADR 1185 D2a resolve-then-rescope).
 *
 * Daemon passes run inside `runUnderWorkerContract(fn, { job })` with the job
 * name the daemon's own timer uses; seeds that call storage directly run inside
 * a tenant scope, as Bravo. Under enforcement a wrong-tenant ambient call is a
 * silent no-op, not a refusal, so every step checks its EFFECT through the
 * superuser connection (`sql`, which bypasses RLS and is not a storage call),
 * not only that the method was observed. The replay's own zero-denial and
 * completeness checks run after this.
 *
 * Sabotage-witnessed (2026-12-07): calling step 7's retention pass without its
 * `runUnderWorkerContract(…, { job: 'retention-sweep' })` wrapper turned three
 * cases red: step 7 itself (`TenantScopeMissingError` from clearRunRemoval on
 * the enforced `runs`), the replay's zero-denial check
 * (`runs scope-missing:clearRunRemoval x1`) and its completeness ratchet. The
 * host-declared reads before it (listRunsPastRemoval,
 * listRunIdsWithLiveDependents) carry their own scope and do not need it.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { sweepDispatchOutbox, sweepOrphanedRuns, type RunSweeperDeps } from '../../src/host/runDispatchSweeper.js';
import { __runRetentionSweepOnce } from '../../src/host/runRetentionSweeper.js';
import { getInstanceId } from '../../src/host/instanceId.js';
import { toWireRunId } from '../../src/host/v2Ids.js';
import { runUnderWorkerContract } from '../../src/storage/eventEraAdapter.js';
import type { Storage } from '../../src/storage/storage.js';
import type { RunRecord } from '../../src/types.js';
import type { Call } from '../adr1185-iso10-cross-tenant-routes.test.js';
import { bareRunId } from '../support/bareRunId.js';

export interface RunLifecycleHarness {
  /** The app's origin, for a post that carries no OpenWOP credential (step 8). */
  base: string;
  bravo: Call;
  tenantId: string;
  storage: Storage;
  hostSuite: RunSweeperDeps['hostSuite'];
  /** A query on the superuser connection: bypasses RLS, never a storage call. */
  sql: (text: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;
}

const WF_EFFECT = 'wf-rls-life-effect';
const WF_NOOP = 'wf-rls-life-noop';
const WF_DELAY = 'wf-rls-life-delay';
/** Past one executor lease heartbeat (`RUN_LEASE_HEARTBEAT_MS`, 30 s), so the run renews its lease once. */
const DELAY_MS = 31_000;
/** Not this process's instance id: the executor's own stamp must replace it. */
const SWEEPER = 'rls-replay-sweeper';
const terminal = (s: string): boolean => ['completed', 'failed', 'cancelled'].includes(s);

export function registerRunLifecycleScenario(getHarness: () => RunLifecycleHarness): void {
  let h: RunLifecycleHarness;
  const wire = (bare: string): string => encodeURIComponent(toWireRunId(bare, h.tenantId));
  const asBravo = <T>(fn: () => Promise<T>): Promise<T> => runUnderWorkerContract(fn, { tenantId: h.tenantId });

  async function statusOf(bare: string): Promise<string> {
    const r = await h.bravo('GET', `/runs/${wire(bare)}`);
    expect(r.status, r.text).toBe(200);
    return String(r.json?.status ?? '');
  }
  async function waitFor(bare: string, done: (s: string) => boolean, timeout = 20_000): Promise<string> {
    return vi.waitFor(async () => {
      const s = await statusOf(bare);
      if (!done(s)) throw new Error(`run ${bare} at '${s}'`);
      return s;
    }, { timeout, interval: 100 });
  }
  async function workflow(workflowId: string, node: { typeId: string; config?: Record<string, unknown> }): Promise<void> {
    const r = await h.bravo('POST', '/host/openwop-app/workflows', {
      workflowId, metadata: { name: workflowId }, nodes: [{ nodeId: 'a', ...node, config: node.config ?? {} }], edges: [],
    });
    expect(r.status, r.text).toBe(201);
  }
  async function startRun(workflowId: string): Promise<string> {
    const r = await h.bravo('POST', '/runs', { workflowId, inputs: workflowId === 'openwop-app.uppercase' ? { text: 'rls' } : {} });
    expect(r.status, r.text).toBe(201);
    return bareRunId(String(r.json?.runId));
  }
  /** A run row written straight to storage (as Bravo), the way a crashed instance leaves one. */
  async function seedPending(workflowId: string, opts?: { dispatchOutbox: { nextAttemptAt: number } }): Promise<string> {
    const now = new Date().toISOString();
    const run: RunRecord = {
      runId: randomUUID(), workflowId, tenantId: h.tenantId, status: 'pending',
      inputs: {}, metadata: {}, configurable: {}, createdAt: now, updatedAt: now,
    };
    await asBravo(() => h.storage.insertRun(run, opts));
    return run.runId;
  }
  const one = async (text: string, params: unknown[]): Promise<Record<string, unknown> | undefined> => (await h.sql(text, params))[0];
  const count = async (text: string, params: unknown[]): Promise<number> => Number((await one(text, params))?.n ?? 0);

  /** Step 2's waiting gate, reused by step 7 as its non-terminal run. */
  let gateRun = '';

  describe('ADR 1235 B1 — the run lifecycle, through its real callers, under enforcement', () => {
    it('setup: Bravo owns three workflows (effect, noop, a 31 s delay)', async () => {
      h = getHarness();
      await workflow(WF_EFFECT, { typeId: 'conformance.effect.emit' });
      await workflow(WF_NOOP, { typeId: 'core.noop' });
      await workflow(WF_DELAY, { typeId: 'core.delay', config: { durationMs: DELAY_MS } });
    });

    it('1. a side-effecting node: the emitter claims, records the escape and memoizes (claimInvocation, appendEffectEscape, putInvocation)', async () => {
      const runId = await startRun(WF_EFFECT);
      expect(await waitFor(runId, terminal)).toBe('completed');
      expect(await count(`SELECT count(*)::int AS n FROM invocation_claim WHERE run_id = $1`, [runId]), 'claimInvocation wrote no claim').toBeGreaterThanOrEqual(1);
      expect(await count(`SELECT count(*)::int AS n FROM effect_escape_ledger WHERE run_id = $1 AND tenant_id = $2`, [runId, h.tenantId]), 'appendEffectEscape wrote no row').toBe(1);
      expect(await count(`SELECT count(*)::int AS n FROM invocation_log WHERE run_id = $1 AND tenant_id = $2`, [runId, h.tenantId]), 'putInvocation wrote no memo').toBeGreaterThanOrEqual(1);
      expect(await count(`SELECT count(*)::int AS n FROM notifications WHERE tenant_id = $1 AND type = 'conformance.replay-effect'`, [h.tenantId]), 'the effect itself').toBeGreaterThanOrEqual(1);
    }, 60_000);

    it('2. the review inbox loads the waiting gate\'s run in one read (getRunsByIds)', async () => {
      gateRun = await startRun('openwop-app.approval-gate');
      await waitFor(gateRun, (s) => s.startsWith('waiting') || terminal(s));
      expect(await statusOf(gateRun)).toMatch(/^waiting/);
      const r = await h.bravo('GET', '/host/openwop-app/reviews');
      expect(r.status, r.text).toBe(200);
      const items = (r.json?.items as Array<Record<string, unknown>> | undefined) ?? [];
      expect(items.some((it) => JSON.stringify(it).includes(gateRun)), r.text.slice(0, 500)).toBe(true);
    }, 60_000);

    it('3. the era-2 event-log seed seam writes its log in one batch (appendEventsBatch)', async () => {
      // The route is registered unconditionally and gated per request.
      const saved = process.env.OPENWOP_TEST_SEAM_ENABLED;
      process.env.OPENWOP_TEST_SEAM_ENABLED = 'true';
      let r: Awaited<ReturnType<Call>>;
      try {
        r = await h.bravo('POST', '/host/sample/event-log/seed', {
          eventLogSchemaVersion: 2, status: 'completed',
          events: [
            { type: 'run.started', sequence: 0, payload: { workflowId: 'conformance-noop' } },
            { type: 'run.completed', sequence: 1, payload: {} },
          ],
        });
      } finally {
        if (saved === undefined) delete process.env.OPENWOP_TEST_SEAM_ENABLED; else process.env.OPENWOP_TEST_SEAM_ENABLED = saved;
      }
      expect(r.status, r.text).toBe(201);
      const seeded = bareRunId(String(r.json?.runId));
      const rows = await h.sql(`SELECT sequence FROM events WHERE run_id = $1 AND tenant_id = $2 ORDER BY sequence`, [seeded, h.tenantId]);
      expect(rows.map((x) => Number(x.sequence))).toEqual([0, 1]);
    });

    it('4. the dispatch outbox: a pass dispatches and reschedules, the next retires the row (rescheduleDispatchOutbox, completeDispatchOutbox)', async () => {
      const t0 = Date.now();
      const runId = await seedPending(WF_NOOP, { dispatchOutbox: { nextAttemptAt: t0 } });
      const deps: RunSweeperDeps = { storage: h.storage, hostSuite: h.hostSuite };
      const first = await runUnderWorkerContract(() => sweepDispatchOutbox(deps, SWEEPER, t0), { job: 'run-dispatch-sweep' });
      expect(first, 'the pass dispatched nothing').toBeGreaterThanOrEqual(1);
      const row = await one(`SELECT attempts, status FROM dispatch_outbox WHERE run_id = $1`, [runId]);
      expect(row, 'rescheduleDispatchOutbox did not keep the row pending with one attempt').toEqual({ attempts: 1, status: 'pending' });
      expect(await waitFor(runId, terminal)).toBe('completed');
      await runUnderWorkerContract(() => sweepDispatchOutbox(deps, SWEEPER, t0 + 31_000), { job: 'run-dispatch-sweep' });
      expect(await count(`SELECT count(*)::int AS n FROM dispatch_outbox WHERE run_id = $1`, [runId]), 'completeDispatchOutbox did not retire the row').toBe(0);
    }, 60_000);

    it('5. the orphan lane: the executor stamps its lease, then renews it past one heartbeat (setRunDispatchLease, renewRunDispatchLeaseIfOwner)', async () => {
      const runId = await seedPending(WF_DELAY);
      const deps: RunSweeperDeps = { storage: h.storage, hostSuite: h.hostSuite };
      const n = await runUnderWorkerContract(() => sweepOrphanedRuns(deps, SWEEPER, Date.now() + 5 * 60_000), { job: 'run-dispatch-sweep' });
      expect(n, 'the orphan lane re-dispatched nothing').toBeGreaterThanOrEqual(1);
      // The claim stamped SWEEPER; the executor's own stamp replaces it with this
      // instance. A no-op stamp would leave SWEEPER, and the renewal below
      // (conditional on owner) would then fail and abandon the run.
      const stamped = await vi.waitFor(async () => {
        const r = await one(`SELECT dispatch_owner, dispatch_lease_expires_at FROM runs WHERE run_id = $1`, [runId]);
        if (r?.dispatch_owner !== getInstanceId()) throw new Error(`owner still ${String(r?.dispatch_owner)}`);
        return Number(r.dispatch_lease_expires_at);
      }, { timeout: 10_000, interval: 100 });
      expect(await waitFor(runId, terminal, DELAY_MS + 30_000)).toBe('completed');
      const after = await one(`SELECT dispatch_owner, dispatch_lease_expires_at FROM runs WHERE run_id = $1`, [runId]);
      expect(after?.dispatch_owner).toBe(getInstanceId());
      expect(Number(after?.dispatch_lease_expires_at), 'renewRunDispatchLeaseIfOwner did not move the lease').toBeGreaterThan(stamped);
    }, DELAY_MS + 60_000);

    it('6. DELETE /runs/:runId as the owner removes the run (deleteRun, route)', async () => {
      const runId = await startRun('openwop-app.uppercase');
      await waitFor(runId, terminal);
      const del = await h.bravo('DELETE', `/runs/${wire(runId)}`);
      expect(del.status, del.text).toBe(204);
      expect((await h.bravo('GET', `/runs/${wire(runId)}`)).status).toBe(404);
      expect(await count(`SELECT count(*)::int AS n FROM runs WHERE run_id = $1`, [runId])).toBe(0);
    }, 60_000);

    it('7. a retention pass clears a waiting run\'s stamp and deletes an expired completed run (clearRunRemoval, deleteRun)', async () => {
      const done = await startRun('openwop-app.uppercase');
      expect(await waitFor(done, terminal)).toBe('completed');
      const past = new Date(Date.now() - 60_000).toISOString();
      await asBravo(async () => {
        await h.storage.updateRun(gateRun, { removalAt: past });
        await h.storage.updateRun(done, { removalAt: past });
      });
      expect(await count(`SELECT count(*)::int AS n FROM runs WHERE run_id = ANY($1) AND removal_at IS NOT NULL`, [[gateRun, done]]), 'the seed stamps did not land').toBe(2);
      const c = await runUnderWorkerContract(() => __runRetentionSweepOnce(h.storage, new Date()), { job: 'retention-sweep' });
      expect(c.clearedNonTerminal).toBeGreaterThanOrEqual(1);
      expect(c.swept).toBeGreaterThanOrEqual(1);
      expect(await one(`SELECT removal_at FROM runs WHERE run_id = $1`, [gateRun]), 'clearRunRemoval did not clear the waiting run').toEqual({ removal_at: null });
      expect(await count(`SELECT count(*)::int AS n FROM runs WHERE run_id = $1`, [done]), 'the sweeper\'s deleteRun did not remove the run').toBe(0);
    }, 60_000);

    // Found by the 2026-12-19 certify cut: `runs` has been enforced in production
    // since 2026-12-10, and every signed delivery answered 409
    // subscription_not_active. The route looked the subscription up but never
    // rescoped to its tenant, so the run insert was refused scope-missing, and
    // deliver() swallowed the refusal, retried, and dead-lettered.
    it('8. a signed trigger delivery with no credential starts its run as the subscription\'s tenant (insertRunWithStartContext, getRun)', async () => {
      const saved = process.env.OPENWOP_TRIGGER_INBOUND_SIGNING;
      process.env.OPENWOP_TRIGGER_INBOUND_SIGNING = 'true';
      try {
        const reg = await h.bravo('POST', '/trigger-subscriptions', { source: 'webhook', workflowId: 'openwop-app.uppercase', verification: { mode: 'none' } });
        expect(reg.status, reg.text).toBe(201);
        const binding = reg.json?.binding as { ingestUrl: string; signingSecret: string };
        const body = '{"text":"rls"}';
        const id = `msg_${randomBytes(12).toString('hex')}`;
        const ts = String(Math.floor(Date.now() / 1000));
        const key = Buffer.from(binding.signingSecret.slice('whsec_'.length), 'base64');
        const sig = `v1,${createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64')}`;
        const r = await fetch(`${h.base}${binding.ingestUrl}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': sig },
          body,
        });
        const text = await r.text();
        expect(r.status, text).toBe(202);
        const runId = bareRunId(String((JSON.parse(text) as { runId?: string }).runId));
        expect(await one(`SELECT tenant_id FROM runs WHERE run_id = $1`, [runId]), 'the run did not land as Bravo').toEqual({ tenant_id: h.tenantId });
      } finally {
        if (saved === undefined) delete process.env.OPENWOP_TRIGGER_INBOUND_SIGNING; else process.env.OPENWOP_TRIGGER_INBOUND_SIGNING = saved;
      }
    }, 60_000);
  });
}
