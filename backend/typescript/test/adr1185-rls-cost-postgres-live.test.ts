/**
 * ADR 1185 ISO-11 — the tiny live version of `scripts/bench-rls-cost.mjs`, on
 * REAL Postgres (production runs Cloud SQL POSTGRES_15). It runs the same
 * library as the CLI, so the facts ADR 1185's model rests on are re-checked on
 * the engine every time this file runs:
 *   - a policy written TO the owner, with FORCE, admits nothing when no tenant
 *     is set and only the set tenant's rows when one is;
 *   - SET LOCAL (set_config(..., true)) does not outlive its transaction on a
 *     pooled connection, and session-level set_config does (the rejected shape);
 *   - the host scope (SET LOCAL ROLE to a NOINHERIT-granted role with a
 *     USING (true) policy) sees every row and ends with the transaction;
 *   - without FORCE the owner bypasses its own policy (why ISO-12 exists);
 *   - the log-only shadow policy admits every row, stays silent for the set
 *     tenant's rows and logs every other row (unscoped or cross-tenant);
 *   - every mode, including per-transaction scoping on a 4-connection pool
 *     under 16 concurrent callers, completes with zero errors and never opens
 *     more than 4 connections.
 * It asserts no latency number: those are machine-dependent and live in the ADR.
 *
 * THE DEFAULT GATE SKIPS THE LIVE PART (no OPENWOP_PG_TEST_DSN there; a skip is
 * not a pass). Run it with OPENWOP_PG_TEST_DSN set to a SUPERUSER DSN on a
 * database whose name starts with `openwop_rls` (e.g. openwop_rls2): it creates
 * a `rls_bench_<random>` schema and two `rls_bench_{app,host}_<random>` roles,
 * and drops exactly those afterwards, so two worktrees on one shared Postgres
 * cannot drop each other's roles. OPENWOP_PG_TEST_DSN is shared with the other
 * `*-postgres-live` files, which run against PGlite and ordinary databases, so
 * this file SKIPS with a warning (never goes red) when the DSN is PGlite, not a
 * superuser, or not a scratch database. The guard itself is asserted below
 * without any server: `setup()` refuses a non-scratch name before it connects.
 *
 * Sabotage, measured on Postgres 15.20 (this PR): granting the host role to the
 * app role WITH inherit (dropping NOINHERIT) → seven facts red:
 * noTenantSeesZero, noTenantAfterCommitSeesZero, unfilteredSeesOnlyOwnTenant,
 * crossTenantPointReadIsEmpty, crossTenantWriteRefused and both shared-policy
 * facts (the host policy's USING (true) reached the app role). That was the
 * bench's own first run, before the NOINHERIT fix. Making the shadow function
 * never log (`IF false AND …`) → shadowLogsUnscopedRows and
 * shadowLogsCrossTenantRows red.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  checkModel, MODES, probe, RlsBenchRefusal, runCell, SCRATCH_DB_PREFIX, setup, teardown,
  type ModelChecks, type Shape,
} from '../../../scripts/lib/rls-cost-bench.mjs';

const dsn = process.env.OPENWOP_PG_TEST_DSN ?? '';
// ADR 1200 (SEC-6) — the real-Postgres lane (`scripts/pg-live-lane.sh`) creates a
// scratch database per file and names it in OPENWOP_PG_LIVE_SCRATCH_DB. When the
// DSN points at exactly that database it is scratch by construction, so the
// name guard is satisfied without the `openwop_rls` prefix. Any other DSN keeps
// the guard. Without this the file skipped inside the lane, and a skip in a lane
// reads as a pass. The name must also carry the lane's `_live_<pid>_<n>` suffix,
// so a stray OPENWOP_PG_LIVE_SCRATCH_DB naming a real database cannot lift the guard.
const LANE_SCRATCH_SUFFIX = /_live_\d+_\d+$/;
const laneScratch = (process.env.OPENWOP_PG_LIVE_SCRATCH_DB ?? '').trim();
const dsnDatabase = ((): string => {
  try { return decodeURIComponent(new URL(dsn).pathname.replace(/^\//, '')); } catch { return ''; }
})();
const allowAnyDatabase = laneScratch !== '' && dsnDatabase === laneScratch && LANE_SCRATCH_SUFFIX.test(laneScratch);
const probed = dsn === '' ? { ok: false as const, code: 'no_dsn', reason: 'no OPENWOP_PG_TEST_DSN' } : await probe(pg, dsn, { allowAnyDatabase });
const available = probed.ok;

let shape: Shape | null = null;

beforeAll(async () => {
  if (!probed.ok) {
    console.warn(`[adr1185-rls-cost-postgres-live] skipping the live part: ${probed.reason}`);
    return;
  }
  shape = await setup(pg, dsn, { rows: 2000, tenants: 20, nullFraction: 0.05, allowAnyDatabase });
}, 120_000);

afterAll(async () => {
  if (shape) await teardown(pg, dsn, shape).catch(() => {});
}, 60_000);

describe('ADR 1185 bench guard', () => {
  it('refuses a non-scratch database before it connects', async () => {
    // Port 1 has no server: a guard that connected first would fail with
    // ECONNREFUSED instead of the refusal.
    const err = await setup(pg, 'postgres://postgres@127.0.0.1:1/openwop_app').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RlsBenchRefusal);
    expect(err instanceof RlsBenchRefusal ? err.code : null).toBe('not_scratch_database');
    expect(String(err)).toContain(SCRATCH_DB_PREFIX);
  });
});

describe.skipIf(!available)('ADR 1185 isolation model on real Postgres', () => {
  it('holds every fact the model rests on', async () => {
    if (!shape) throw new Error('setup did not run');
    const m: ModelChecks = await checkModel(pg, dsn, shape);
    const { plans, localSettingAfterCommitValue, ...facts } = m;
    expect(facts).toEqual({
      ownerIsQueryingRole: true,
      noTenantSeesZero: true,
      unfilteredSeesOnlyOwnTenant: true,
      crossTenantPointReadIsEmpty: true,
      crossTenantWriteRefused: true,
      localSettingEmptyAfterCommit: true,
      noTenantAfterCommitSeesZero: true,
      sessionSettingLeaksAcrossCheckouts: true,
      hostRoleSeesAllRows: true,
      hostRoleEndsWithTransaction: true,
      sharedPolicyAdmitsHostGlobalRead: true,
      sharedPolicyRefusesHostGlobalWrite: true,
      ownerWithoutForceBypasses: true,
      shadowAdmitsUnscopedRead: true,
      shadowLogsUnscopedRows: true,
      shadowSilentForOwnTenant: true,
      shadowLogsCrossTenantRows: true,
    });
    expect(localSettingAfterCommitValue).toBe('');
    // The point read stays on the primary key under the policy.
    expect(plans.rlsPoint.join(' ')).toContain('Index Scan(runs_rls_pkey)');
  }, 60_000);

  it('runs every mode on a 4-connection pool with no errors and no extra connections', async () => {
    if (!shape) throw new Error('setup did not run');
    for (const workload of ['point', 'list'] as const) {
      for (const concurrency of [4, 16]) {
        for (const mode of MODES) {
          const cell = await runCell(pg, shape.appDsn, shape, { mode, workload, concurrency, poolMax: 4, durationMs: 150, warmupMs: 30 });
          expect({ mode, workload, concurrency, errors: cell.errors, firstError: cell.firstError }).toEqual({ mode, workload, concurrency, errors: 0, firstError: null });
          expect(cell.ops).toBeGreaterThan(0);
          expect(cell.maxTotal).toBeLessThanOrEqual(4);
          if (concurrency > 4) expect(cell.maxWaiting).toBeGreaterThan(0);
        }
      }
    }
  }, 120_000);
});
