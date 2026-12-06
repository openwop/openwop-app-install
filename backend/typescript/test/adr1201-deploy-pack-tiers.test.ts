/**
 * ADR 1201 D1a / D9 — every deploy pack declares a recovery tier, and the
 * declaration it puts on the app matches what it provisions.
 *
 * WHY THIS EXISTS. The tier is one setting in each pack that both chooses the
 * database's recovery posture and sets OPENWOP_RECOVERY_TIER on the app. If a
 * pack stops passing the tier to the app, Data Health reports "assumed" forever
 * and the drill runs with no targets; if a pack offers a tier the app does not
 * know, the app refuses to start. No CI here can run terraform, bicep or the
 * platforms, so this reads the templates.
 *
 * Red when: a pack stops setting OPENWOP_RECOVERY_TIER, or sets a value that is
 * not a tier (1); the AWS or Azure tier switch stops choosing HA, retention or
 * deletion protection (2); the GCP script accepts a tier typo (3); Compose
 * declares production, or its backup override stops raising it to small-team (4).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const TIERS = (JSON.parse(read('deploy/recovery-tiers.json')) as { tiers: string[] }).tiers;

describe('ADR 1201 — the deploy packs declare a recovery tier', () => {
  it('1. every pack sets OPENWOP_RECOVERY_TIER on the app, to a known tier', () => {
    expect(TIERS).toEqual(['evaluation', 'small-team', 'production']);
    const aws = read('deploy/aws/main.tf');
    expect(aws).toMatch(/\{ name = "OPENWOP_RECOVERY_TIER", value = var\.recovery_tier \}/);
    const awsAllowed = /contains\(\[([^\]]+)\], var\.recovery_tier\)/.exec(read('deploy/aws/variables.tf'))?.[1] ?? '';
    expect(awsAllowed.split(',').map((x) => x.trim().replace(/"/g, ''))).toEqual(['small-team', 'production']);

    const az = read('deploy/azure/main.bicep');
    expect(az).toContain("{ name: 'OPENWOP_RECOVERY_TIER', value: recoveryTier }");
    expect(az).toContain("@allowed(['small-team', 'production'])\nparam recoveryTier string = 'small-team'");

    expect(read('deploy/gcp/up.sh')).toContain('OPENWOP_RECOVERY_TIER=$RECOVERY_TIER,');

    const fly = /^\s*OPENWOP_RECOVERY_TIER = "([^"]+)"/m.exec(read('deploy/fly/fly.toml'))?.[1];
    const render = /- key: OPENWOP_RECOVERY_TIER\n\s+value: (\S+)/.exec(read('deploy/render/render.yaml'))?.[1];
    for (const v of [fly, render]) expect(TIERS).toContain(v);
  });

  it('2. the AWS and Azure tier switch chooses HA, retention and deletion protection', () => {
    const aws = read('deploy/aws/main.tf');
    expect(aws).toContain('multi_az = local.db_multi_az');
    expect(aws).toContain('backup_retention_period = local.db_backup_retention_days');
    expect(aws).toContain('deletion_protection       = local.db_deletion_protection');
    expect(aws).toMatch(/db_backup_retention_days = .*\(local\.recovery_production \? 30 : 7\)/);
    expect(aws).toMatch(/db_multi_az += .*: local\.recovery_production/);
    expect(aws).toMatch(/db_deletion_protection += .*: true\n/);
    // Grade fix RT-2 (code) / RT-5 (data) — every tier refuses to plan under 7 days.
    expect(aws).toContain('condition     = local.db_backup_retention_days >= 7');
    expect(aws).not.toContain('local.db_backup_retention_days > 0');
    // Production refuses to plan below its targets.
    expect(aws).toContain('var.recovery_tier != "production" || (local.db_multi_az && local.db_backup_retention_days >= 30 && local.db_deletion_protection)');

    const az = read('deploy/azure/main.bicep');
    expect(az).toContain('max(30, dbBackupRetentionDays)');
    // Grade fix RT-2 (code) / RT-5 (data) — small-team keeps its 7-day floor too.
    expect(az).toContain('(dbBackupRetentionDays == 0 ? 7 : max(7, dbBackupRetentionDays))');
    expect(az).toContain("recoveryProduction ? 'ZoneRedundant'");
    expect(az).toContain("highAvailability: { mode: effectiveHaMode }");
    expect(az).toMatch(/param dbDeleteLock bool = true/);
    expect(az).toContain("level: 'CanNotDelete'");
  });

  it('2b. Render never generates the BYOK key: the operator sets it and keeps a copy (DEBT-7b)', () => {
    const render = read('deploy/render/render.yaml');
    const block = /- key: OPENWOP_BYOK_ENCRYPTION_KEY\n((?:\s+(?!- key:)[^\n]*\n)*)/.exec(render)?.[1] ?? '';
    expect(block).toContain('sync: false');
    expect(block).not.toContain('generateValue');
    expect(read('deploy/render/README.md')).toContain('openssl rand -hex 32');
  });

  it('3. the GCP script refuses a tier or PITR typo before any cloud call', () => {
    for (const env of [{ OPENWOP_RECOVERY_TIER: 'Production' }, { OPENWOP_RECOVERY_TIER: 'small-team', OPENWOP_RECOVERY_PITR: 'yes' }]) {
      const r = spawnSync('bash', [join(ROOT, 'deploy/gcp/up.sh')], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });
      expect(r.status, JSON.stringify(env)).toBe(2);
      expect(r.stderr).toContain('OPENWOP_RECOVERY_');
    }
  });

  it('4. Compose is evaluation and small teams: never production, backups raise it to small-team', () => {
    const base = read('deploy/compose/docker-compose.yml');
    expect(base).toContain('OPENWOP_RECOVERY_TIER: ${OPENWOP_RECOVERY_TIER:-evaluation}');
    const backup = read('deploy/compose/docker-compose.backup.yml');
    expect(backup).toMatch(/backend:\n\s+environment:\n\s+OPENWOP_RECOVERY_TIER: \$\{OPENWOP_RECOVERY_TIER:-small-team\}/);
    for (const f of [base, backup]) expect(f).not.toMatch(/OPENWOP_RECOVERY_TIER:-production/);
    expect(read('deploy/compose/README.md')).toContain('**Compose is for evaluation and small teams**');
  });
});
