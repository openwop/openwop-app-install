/**
 * ADR 1201 — the install's recovery tier: the ONE owner of
 * `OPENWOP_RECOVERY_TIER` and `OPENWOP_RECOVERY_PITR`, and of each tier's
 * recovery targets.
 *
 * The tier is a DECLARATION by the operator (the deploy pack's tier parameter
 * sets it). The app cannot observe backups, PITR or a standby, so nothing here
 * claims they exist; Data Health reports the declaration, what the app can
 * observe, and the targets, side by side (ADR 1201 D2a).
 *
 * `deploy/recovery-tiers.json` is a test-pinned COPY of `RECOVERY_TIER_TARGETS`
 * for the shell restore drill (the image has no `deploy/`, and bash cannot
 * import this file). Change both, or `adr1201-recovery-tier.test.ts` goes red.
 */
import { isDurableStorageDsn } from './deployPosture.js';

export const RECOVERY_TIERS = ['evaluation', 'small-team', 'production'] as const;
export type RecoveryTier = (typeof RECOVERY_TIERS)[number];

export interface RecoveryTargets {
  /** Most data the tier may lose, in seconds. */
  rpoSeconds: number;
  /** Incident to serving again, in minutes. */
  rtoMinutes: number;
  /** Automatic failover on zone loss, in minutes. Always null today: ADR 1201
   *  D2 states "minutes" and invents no tighter number (grade fix RT-4). Whether
   *  there is a standby is `ha`, not this field. */
  failoverMinutes: number | null;
  /** The longest the drill's mechanical restore may take: half the RTO (ADR 1201 D2). */
  drillRestoreBudgetMinutes: number;
  /** The newest backup may be at most this old (daily cadence plus the backup's own run). */
  newestBackupMaxAgeHours: number;
  backupRetentionDays: number;
  /** Null when PITR is off. */
  pitrLogRetentionDays: number | null;
  ha: boolean;
  pitr: boolean;
  deletionProtection: boolean;
}

const DAY_S = 24 * 60 * 60;
const FIVE_MIN_S = 5 * 60;

/** The targets, per tier and PITR setting. `evaluation` promises nothing. */
export const RECOVERY_TIER_TARGETS = {
  production: {
    rpoSeconds: FIVE_MIN_S, rtoMinutes: 60, failoverMinutes: null, drillRestoreBudgetMinutes: 30,
    newestBackupMaxAgeHours: 25, backupRetentionDays: 30, pitrLogRetentionDays: 7, ha: true, pitr: true, deletionProtection: true,
  },
  'small-team': {
    rpoSeconds: DAY_S, rtoMinutes: 240, failoverMinutes: null, drillRestoreBudgetMinutes: 120,
    newestBackupMaxAgeHours: 25, backupRetentionDays: 7, pitrLogRetentionDays: null, ha: false, pitr: false, deletionProtection: true,
  },
  'small-team+pitr': {
    rpoSeconds: FIVE_MIN_S, rtoMinutes: 240, failoverMinutes: null, drillRestoreBudgetMinutes: 120,
    newestBackupMaxAgeHours: 25, backupRetentionDays: 7, pitrLogRetentionDays: 7, ha: false, pitr: true, deletionProtection: true,
  },
} as const satisfies Record<string, RecoveryTargets>;

export type RecoveryTargetKey = keyof typeof RECOVERY_TIER_TARGETS;

/** What each tier says about itself, as stable codes the page localizes. */
export const RECOVERY_TIER_LIMITS: Record<RecoveryTier, readonly string[]> = {
  evaluation: ['no-backup-assumed', 'no-targets'],
  'small-team': ['zone-outage-downtime', 'day-of-writes'],
  production: [],
};

export interface ResolvedRecoveryTier {
  tier: RecoveryTier;
  /** False when OPENWOP_RECOVERY_TIER is unset and the default applies. */
  declared: boolean;
  pitr: boolean;
  /** False when OPENWOP_RECOVERY_PITR is unset. */
  pitrDeclared: boolean;
  /** Null for `evaluation`. */
  targets: RecoveryTargets | null;
  limits: readonly string[];
}

const isTier = (v: string): v is RecoveryTier => (RECOVERY_TIERS as readonly string[]).includes(v);

/** The key into `RECOVERY_TIER_TARGETS`, or null for `evaluation`. */
export function targetKeyFor(tier: RecoveryTier, pitr: boolean): RecoveryTargetKey | null {
  if (tier === 'evaluation') return null;
  if (tier === 'production') return 'production';
  return pitr ? 'small-team+pitr' : 'small-team';
}

/**
 * The tier this install runs at. Never throws: an invalid value resolves to the
 * default here, and `recoveryTierStartupErrors` refuses to start the server on
 * it. Unset resolves to `small-team` on Postgres and `evaluation` otherwise.
 */
export function resolveRecoveryTier(env: NodeJS.ProcessEnv = process.env): ResolvedRecoveryTier {
  const rawTier = (env.OPENWOP_RECOVERY_TIER ?? '').trim();
  const rawPitr = (env.OPENWOP_RECOVERY_PITR ?? '').trim();
  const declared = rawTier !== '' && isTier(rawTier);
  const dsn = env.OPENWOP_STORAGE_DSN ?? '';
  const tier: RecoveryTier = declared ? (rawTier as RecoveryTier) : isDurableStorageDsn(dsn) ? 'small-team' : 'evaluation';
  const pitrDeclared = rawPitr === 'true' || rawPitr === 'false';
  const pitr = tier === 'production' ? true : tier === 'evaluation' ? false : rawPitr === 'true';
  const key = targetKeyFor(tier, pitr);
  // With PITR on, small-team no longer risks a day of writes; only the zone limit remains.
  const limits = tier === 'small-team' && pitr ? RECOVERY_TIER_LIMITS[tier].filter((l) => l !== 'day-of-writes') : RECOVERY_TIER_LIMITS[tier];
  return { tier, declared, pitr, pitrDeclared, targets: key ? { ...RECOVERY_TIER_TARGETS[key] } : null, limits };
}

/**
 * ADR 1201 D1b — every contradiction in the recovery declaration, for
 * `serverStartupErrors`. A typo fails closed; there is no escape hatch, because
 * each row is the operator's own declaration contradicting itself.
 */
export function recoveryTierStartupErrors(storageDsn: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const errors: string[] = [];
  const rawTier = (env.OPENWOP_RECOVERY_TIER ?? '').trim();
  const rawPitr = (env.OPENWOP_RECOVERY_PITR ?? '').trim();
  if (rawTier !== '' && !isTier(rawTier)) {
    errors.push(`OPENWOP_RECOVERY_TIER is '${rawTier}', which is not a recovery tier. Use one of: ${RECOVERY_TIERS.join(', ')} (ADR 1201).`);
  }
  if (rawPitr !== '' && rawPitr !== 'true' && rawPitr !== 'false') {
    errors.push(`OPENWOP_RECOVERY_PITR is '${rawPitr}'. Use true or false, or unset it (ADR 1201).`);
  }
  if (rawTier === 'production') {
    if (!isDurableStorageDsn(storageDsn)) {
      errors.push(`OPENWOP_RECOVERY_TIER=production needs Postgres, but OPENWOP_STORAGE_DSN is '${storageDsn.split('://')[0]}://…'. The production targets cannot be met on it. Point OPENWOP_STORAGE_DSN at Postgres, or declare small-team or evaluation (ADR 1201).`);
    }
    if (rawPitr === 'false') {
      errors.push('OPENWOP_RECOVERY_TIER=production requires point-in-time recovery, but OPENWOP_RECOVERY_PITR=false. Turn PITR on for the database and unset OPENWOP_RECOVERY_PITR, or declare small-team (ADR 1201).');
    }
  }
  if (rawTier === 'evaluation' && rawPitr === 'true') {
    errors.push('OPENWOP_RECOVERY_PITR=true has no meaning on the evaluation tier, which promises no recovery. Declare small-team, or unset OPENWOP_RECOVERY_PITR (ADR 1201).');
  }
  return errors;
}
