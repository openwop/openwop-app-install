/**
 * ADR 1201 — the install's recovery tier.
 *
 * WHY THIS EXISTS. The user decided (2026-11-30) that database recovery is a
 * per-install choice: production for customers with the budget, small-team at
 * zero extra spend. Every recovery artifact reads ONE declaration
 * (`OPENWOP_RECOVERY_TIER`), so the properties that matter are: a typo or a
 * self-contradiction refuses to start (fail closed); an unset tier never breaks
 * an existing install; Data Health never claims the tier's substance is `ok`,
 * because the app cannot see backups; and the drill's copy of the targets is the
 * same as the app's.
 *
 * Red when: an invalid tier or PITR value boots (1); production on SQLite or
 * with PITR off boots (2); an unset tier refuses to start, or is reported as
 * declared (3); the recovery-tier check is ever `ok`, or production without its
 * key or object store is not `attention` (4); the backups check loses the
 * targets or turns green (5); `deploy/recovery-tiers.json` drifts from the
 * TypeScript table (6); the doctor stops printing the tier (7).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import {
  RECOVERY_TIER_TARGETS, RECOVERY_TIERS, recoveryTierStartupErrors, resolveRecoveryTier,
} from '../src/host/recoveryTier.js';
import { serverStartupErrors } from '../src/host/startupChecks.js';
import { buildDataHealthReport, recoveryTierCheck, type DataHealthReport } from '../src/features/data-health/service.js';
import { formatReport } from '../../../scripts/doctor.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PG = 'postgres://u:p@h:5432/db';
const byId = (r: DataHealthReport, id: string) => r.checks.find((c) => c.id === id)!;

describe('ADR 1201 D1b — the declaration fails closed', () => {
  it('1. a tier or PITR value that is not one of the allowed values refuses to start', () => {
    for (const bad of ['Production', 'prod', 'small_team', 'smallteam', 'gold']) {
      const errors = recoveryTierStartupErrors(PG, { OPENWOP_RECOVERY_TIER: bad });
      expect(errors, bad).toEqual([expect.stringContaining(`OPENWOP_RECOVERY_TIER is '${bad}'`)]);
    }
    for (const bad of ['yes', '1', 'on', 'TRUE']) {
      expect(recoveryTierStartupErrors(PG, { OPENWOP_RECOVERY_TIER: 'small-team', OPENWOP_RECOVERY_PITR: bad }), bad)
        .toEqual([expect.stringContaining('OPENWOP_RECOVERY_PITR')]);
    }
    for (const ok of RECOVERY_TIERS) {
      expect(recoveryTierStartupErrors(ok === 'evaluation' ? 'sqlite://x.db' : PG, { OPENWOP_RECOVERY_TIER: ok }), ok).toEqual([]);
    }
    // Surrounding whitespace is not a typo.
    expect(recoveryTierStartupErrors(PG, { OPENWOP_RECOVERY_TIER: ' production ' })).toEqual([]);
  });

  it('1b. the server start list carries the rows (the guard is wired, not just defined)', () => {
    const prev = process.env.OPENWOP_RECOVERY_TIER;
    process.env.OPENWOP_RECOVERY_TIER = 'gold';
    try {
      expect(serverStartupErrors(PG)).toEqual(expect.arrayContaining([expect.stringContaining("OPENWOP_RECOVERY_TIER is 'gold'")]));
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_RECOVERY_TIER; else process.env.OPENWOP_RECOVERY_TIER = prev;
    }
  });

  it('2. production on a non-Postgres store, or with PITR declared off, refuses to start', () => {
    expect(recoveryTierStartupErrors('sqlite://data.db', { OPENWOP_RECOVERY_TIER: 'production' }))
      .toEqual([expect.stringContaining('needs Postgres')]);
    expect(recoveryTierStartupErrors('memory://', { OPENWOP_RECOVERY_TIER: 'production' }))
      .toEqual([expect.stringContaining('needs Postgres')]);
    expect(recoveryTierStartupErrors(PG, { OPENWOP_RECOVERY_TIER: 'production', OPENWOP_RECOVERY_PITR: 'false' }))
      .toEqual([expect.stringContaining('requires point-in-time recovery')]);
    expect(recoveryTierStartupErrors(PG, { OPENWOP_RECOVERY_TIER: 'evaluation', OPENWOP_RECOVERY_PITR: 'true' }))
      .toEqual([expect.stringContaining('no meaning on the evaluation tier')]);
    // Every contradiction is listed, not the first one only.
    expect(recoveryTierStartupErrors('sqlite://d.db', { OPENWOP_RECOVERY_TIER: 'production', OPENWOP_RECOVERY_PITR: 'false' })).toHaveLength(2);
  });

  it('3. unset never refuses to start, resolves by store, and is reported as assumed', () => {
    expect(recoveryTierStartupErrors(PG, {})).toEqual([]);
    expect(recoveryTierStartupErrors('sqlite://d.db', {})).toEqual([]);
    expect(resolveRecoveryTier({ OPENWOP_STORAGE_DSN: PG })).toMatchObject({ tier: 'small-team', declared: false, pitr: false, pitrDeclared: false });
    expect(resolveRecoveryTier({ OPENWOP_STORAGE_DSN: 'sqlite://d.db' })).toMatchObject({ tier: 'evaluation', declared: false, targets: null });
    expect(resolveRecoveryTier({})).toMatchObject({ tier: 'evaluation', targets: null });
    expect(resolveRecoveryTier({ OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_PITR: 'true' })).toMatchObject({ tier: 'small-team', pitr: true });
    // An invalid value resolves to the default (the startup check refuses it), never to the typo.
    expect(resolveRecoveryTier({ OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'Production' })).toMatchObject({ tier: 'small-team', declared: false });
  });

  it('3b. each tier resolves to its own targets; production always has PITR', () => {
    const prod = resolveRecoveryTier({ OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'production' });
    expect(prod).toMatchObject({ tier: 'production', declared: true, pitr: true });
    expect(prod.targets).toMatchObject({ rpoSeconds: 300, rtoMinutes: 60, drillRestoreBudgetMinutes: 30, ha: true, pitr: true, backupRetentionDays: 30, failoverMinutes: null });
    const st = resolveRecoveryTier({ OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'small-team' });
    expect(st.targets).toMatchObject({ rpoSeconds: 86400, rtoMinutes: 240, drillRestoreBudgetMinutes: 120, ha: false, pitr: false, failoverMinutes: null });
    const stp = resolveRecoveryTier({ OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'small-team', OPENWOP_RECOVERY_PITR: 'true' });
    expect(stp.targets).toMatchObject({ rpoSeconds: 300, rtoMinutes: 240, pitr: true, pitrLogRetentionDays: 7 });
    // Deletion protection is in every tier that has targets.
    for (const t of Object.values(RECOVERY_TIER_TARGETS)) expect(t.deletionProtection).toBe(true);
    // The drill budget is half the RTO (ADR 1201 D2).
    for (const t of Object.values(RECOVERY_TIER_TARGETS)) expect(t.drillRestoreBudgetMinutes * 2).toBe(t.rtoMinutes);
  });
});

describe('ADR 1201 D2a — Data Health reports declared, observed and targets', () => {
  it('4. the recovery-tier check is never ok, and production without its key or store is attention', async () => {
    const storage = await openStorage('memory://');
    const cases: Array<[NodeJS.ProcessEnv, string, string]> = [
      [{}, 'info', 'evaluation'],
      [{ OPENWOP_STORAGE_DSN: PG }, 'info', 'assumed'],
      [{ OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'small-team' }, 'info', 'declared'],
      [{ OPENWOP_STORAGE_DSN: 'sqlite://d.db', OPENWOP_RECOVERY_TIER: 'small-team' }, 'attention', 'small-team-sqlite'],
      // Memory blob in the test host ⇒ the evaluation profile, so production is unmet.
      [{ OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'production', OPENWOP_BYOK_KMS_KEY: 'projects/x' }, 'attention', 'production-unmet'],
    ];
    for (const [env, status, code] of cases) {
      const r = await buildDataHealthReport({ storage, env });
      expect(byId(r, 'recovery-tier'), code).toMatchObject({ status, code });
      for (const c of r.checks) if (c.status === 'attention' || c.status === 'unknown') expect(c.action, c.id).toBeTruthy();
    }
    // UX grade fix RT-1 — the evaluation check names the database it sees.
    expect(byId(await buildDataHealthReport({ storage, env: { OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'evaluation' } }), 'recovery-tier').params)
      .toEqual({ declared: 'yes', database: 'postgres' });
    expect(byId(await buildDataHealthReport({ storage, env: {} }), 'recovery-tier').params).toEqual({ declared: 'no', database: 'sqlite' });
    const unmet = byId(await buildDataHealthReport({ storage, env: cases[4][0] }), 'recovery-tier');
    expect(unmet.params).toEqual({ missing: 'OPENWOP_SURFACE_BLOB' });

    // Even a production install the app sees as fully production is `info`, not `ok`.
    const full = recoveryTierCheck(resolveRecoveryTier({ OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'production' }),
      { kind: 'postgres', profile: 'production', durableBlob: true, kms: true });
    expect(full).toMatchObject({ status: 'info', code: 'declared', params: { tier: 'production', pitr: 'on' } });
  });

  it('4b. the report carries the recovery block: declaration, observation and targets', async () => {
    const storage = await openStorage('memory://');
    const r = await buildDataHealthReport({ storage, env: { OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'small-team', OPENWOP_RECOVERY_PITR: 'true' } });
    expect(r.recovery).toEqual({
      tier: 'small-team', declared: true, pitr: true, pitrDeclared: true,
      targets: RECOVERY_TIER_TARGETS['small-team+pitr'],
      observed: { database: 'postgres', profile: 'evaluation' },
      // PITR on: a day of writes is no longer at risk, only the zone limit stays.
      limits: ['zone-outage-downtime'],
    });
    expect(resolveRecoveryTier({ OPENWOP_STORAGE_DSN: PG }).limits).toEqual(['zone-outage-downtime', 'day-of-writes']);
    expect(resolveRecoveryTier({}).limits).toEqual(['no-backup-assumed', 'no-targets']);
  });

  it('5. the backups check stays unknown and carries the tier targets and drill command', async () => {
    const storage = await openStorage('memory://');
    for (const [env, cmd] of [
      [{ OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'production' }, '--tier production '],
      [{ OPENWOP_STORAGE_DSN: PG }, '--tier small-team --pitr off'],
    ] as const) {
      const b = byId(await buildDataHealthReport({ storage, env }), 'backups');
      expect(b.status).toBe('unknown');
      expect(b.code).toBe('unobservable-targets');
      expect(b.action).toContain(`restore-drill.sh ${cmd}`);
    }
    const prod = byId(await buildDataHealthReport({ storage, env: { OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'production' } }), 'backups');
    expect(prod.params).toEqual({ tier: 'production', rpoMinutes: 5, rtoMinutes: 60, drillBudgetMinutes: 30 });
    expect(prod.detail).toContain('at most 5 minutes of lost data and serving again within 1 hour');
    const st = byId(await buildDataHealthReport({ storage, env: { OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_PITR: 'true' } }), 'backups');
    expect(st.params).toEqual({ tier: 'small-team', rpoMinutes: 5, rtoMinutes: 240, drillBudgetMinutes: 120, pitr: 'on' });
    // Evaluation has no targets to carry.
    expect(byId(await buildDataHealthReport({ storage, env: {} }), 'backups').code).toBe('unobservable');
  });
});

describe('ADR 1201 D1a — one table, two readers', () => {
  it('6. deploy/recovery-tiers.json is exactly the TypeScript table', () => {
    const copy = JSON.parse(readFileSync(join(ROOT, 'deploy', 'recovery-tiers.json'), 'utf8')) as { tiers: unknown; targets: unknown };
    expect(copy.tiers).toEqual([...RECOVERY_TIERS]);
    expect(copy.targets).toEqual(RECOVERY_TIER_TARGETS);
  });

  it('7. the doctor prints the tier, whether it was declared, and the drill budget', async () => {
    const storage = await openStorage('memory://');
    const assumed = formatReport(await buildDataHealthReport({ storage, env: { OPENWOP_STORAGE_DSN: PG } }));
    expect(assumed).toContain('Recovery tier: small-team, assumed');
    expect(assumed).toContain('lose at most 24 h · serving again within 4 h · no standby');
    expect(assumed).toContain('--tier small-team --pitr off must restore within 2 h');
    const prod = formatReport(await buildDataHealthReport({ storage, env: { OPENWOP_STORAGE_DSN: PG, OPENWOP_RECOVERY_TIER: 'production' } }));
    expect(prod).toContain('Recovery tier: production, declared');
    // Grade fix RT-4 — ADR 1201 D2 states "minutes": no invented figure.
    expect(prod).toContain('lose at most 5 min · serving again within 1 h · automatic failover, in minutes');
    expect(prod).not.toMatch(/failover in about/);
    expect(formatReport(await buildDataHealthReport({ storage, env: {} }))).toContain('Targets: none. The evaluation tier promises no recovery.');
  });
});
