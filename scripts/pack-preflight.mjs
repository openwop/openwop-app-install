#!/usr/bin/env node
/**
 * ADR 1217 D1 (P6, plan WL-9) — before a deploy, name what a deploy pack's
 * configuration is missing.
 *
 *   node scripts/pack-preflight.mjs --pack <aws|azure|gcp|fly|render|compose>
 *                                   [--tier <evaluation|small-team|production>]
 *                                   [--env-file <path>]
 *
 * It reads deploy/pack-requirements.json, the settings the pack's template sets
 * itself, the process environment and the env file (later wins), and checks each
 * requirement at the tier's level. Exit 0 when nothing required is missing, 1
 * otherwise, 2 on bad usage.
 *
 * Files and environment only: no cloud call, no credentials, nothing sent. A
 * value is never printed (a key is reported as present, absent or malformed).
 * What only the platform can show (backups, bucket versioning, the vector
 * extension) is printed under "Check by hand" and never decides the exit code.
 *
 * The preflight answers "is my configuration complete" before a deploy;
 * scripts/doctor.mjs answers "what does the running install observe" after.
 * No dependencies: it ships in the white-label bundle.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './lib/entry-module.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const TIERS = ['evaluation', 'small-team', 'production'];

export function loadRequirements(path = join(ROOT, 'deploy', 'pack-requirements.json')) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Parse KEY=VALUE lines; `#` comments, optional `export`, optional quotes. */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

/**
 * The same contradictions the app refuses at boot (recoveryTierStartupErrors in
 * backend/typescript/src/host/recoveryTier.ts). adr1201-deploy-pack-tiers.test.ts
 * holds the two in parity.
 */
export function recoveryTierErrors(env) {
  const errors = [];
  const tier = (env.OPENWOP_RECOVERY_TIER ?? '').trim();
  const pitr = (env.OPENWOP_RECOVERY_PITR ?? '').trim();
  const dsn = (env.OPENWOP_STORAGE_DSN ?? '').trim();
  if (tier !== '' && !TIERS.includes(tier)) errors.push(`OPENWOP_RECOVERY_TIER is '${tier}', which is not a recovery tier. Use one of: ${TIERS.join(', ')}.`);
  if (pitr !== '' && pitr !== 'true' && pitr !== 'false') errors.push(`OPENWOP_RECOVERY_PITR is '${pitr}'. Use true or false, or unset it.`);
  if (tier === 'production') {
    if (!isPostgres(dsn)) errors.push('OPENWOP_RECOVERY_TIER=production needs Postgres in OPENWOP_STORAGE_DSN.');
    if (pitr === 'false') errors.push('OPENWOP_RECOVERY_TIER=production requires point-in-time recovery, but OPENWOP_RECOVERY_PITR=false.');
  }
  if (tier === 'evaluation' && pitr === 'true') errors.push('OPENWOP_RECOVERY_PITR=true has no meaning on the evaluation tier.');
  return errors;
}

const isPostgres = (dsn) => /^postgres(ql)?:\/\//.test(dsn);
const present = (v) => typeof v === 'string' && v.trim() !== '';

/** Each check: true when met, or a message saying what is missing. Never a value. */
const CHECKS = {
  postgres: (env) => isPostgres(env.OPENWOP_STORAGE_DSN ?? '') || 'OPENWOP_STORAGE_DSN is not a Postgres DSN. SQLite is the evaluation tier only.',
  'byok-key': (env) => {
    if ((env.OPENWOP_BYOK_EPHEMERAL ?? '') === 'true') return true;
    const k = env.OPENWOP_BYOK_ENCRYPTION_KEY;
    if (!present(k)) return 'OPENWOP_BYOK_ENCRYPTION_KEY is not set. Generate one with: openssl rand -hex 32, and keep a copy outside the platform.';
    return /^[0-9a-fA-F]{64}$/.test(k.trim()) || 'OPENWOP_BYOK_ENCRYPTION_KEY is set but is not 64 hex characters. Generate one with: openssl rand -hex 32.';
  },
  'kms-key': (env) => present(env.OPENWOP_BYOK_KMS_KEY) || 'OPENWOP_BYOK_KMS_KEY is not set (DEPLOY.md step 12). Without it, stored credentials are wrapped by the local key only.',
  blob: (env) => {
    const s = (env.OPENWOP_SURFACE_BLOB ?? '').trim();
    if (s === 's3') return present(env.OPENWOP_BLOB_S3_BUCKET) || 'OPENWOP_SURFACE_BLOB=s3 but OPENWOP_BLOB_S3_BUCKET is not set.';
    if (s === 'gcs') return present(env.OPENWOP_BLOB_GCS_BUCKET) || 'OPENWOP_SURFACE_BLOB=gcs but OPENWOP_BLOB_GCS_BUCKET is not set.';
    if (s === 'azure') {
      // ADR 1219 P8 — the Azure Blob adapter needs all three; it refuses to start without them.
      const missing = ['OPENWOP_BLOB_AZURE_ACCOUNT', 'OPENWOP_BLOB_AZURE_CONTAINER', 'OPENWOP_BLOB_AZURE_KEY'].filter((k) => !present(env[k]));
      return missing.length === 0 || `OPENWOP_SURFACE_BLOB=azure but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set.`;
    }
    return 'No durable object store: OPENWOP_SURFACE_BLOB is not s3, gcs or azure, so media bytes stay in the database.';
  },
  'recovery-tier': (env, tier) => {
    const declared = (env.OPENWOP_RECOVERY_TIER ?? '').trim();
    if (declared === '') return 'OPENWOP_RECOVERY_TIER is not declared, so Data Health reports the tier as assumed and the restore drill has no targets.';
    if (declared !== tier && TIERS.includes(declared)) return `--tier ${tier} was asked for, but the configuration declares OPENWOP_RECOVERY_TIER=${declared}.`;
    const errors = recoveryTierErrors(env);
    return errors.length === 0 || errors.join(' ');
  },
};

/**
 * Run the preflight. Returns { tier, rows, exitCode }; each row is
 * { id, level, status: 'ok' | 'missing' | 'manual' | 'skip', message }.
 */
export function preflight({ pack, tier, env, requirements = loadRequirements() }) {
  const p = requirements.packs[pack];
  if (!p) throw new UsageError(`unknown pack '${pack}'. Use one of: ${Object.keys(requirements.packs).join(', ')}.`);
  const merged = { ...p.sets, ...env };
  // A placeholder (`<var.recovery_tier>`) means the template passes its tier
  // variable through: the app is told whichever tier the operator deploys.
  const passesTierThrough = (merged.OPENWOP_RECOVERY_TIER ?? '').startsWith('<');
  const declared = passesTierThrough ? '' : (merged.OPENWOP_RECOVERY_TIER ?? '').trim();
  const t = tier ?? (TIERS.includes(declared) ? declared : p.defaultTier);
  if (!TIERS.includes(t)) throw new UsageError(`unknown tier '${t}'. Use one of: ${TIERS.join(', ')}.`);
  if (passesTierThrough) merged.OPENWOP_RECOVERY_TIER = t;
  const rows = [];
  for (const [id, req] of Object.entries(requirements.requirements)) {
    const level = req.levels[t];
    const where = p.where[id];
    if (level === 'none') { rows.push({ id, level, status: 'skip', message: '' }); continue; }
    const check = CHECKS[id];
    if (!check) { rows.push({ id, level, status: 'manual', message: where }); continue; }
    const r = check(merged, t);
    rows.push(r === true ? { id, level, status: 'ok', message: '' } : { id, level, status: 'missing', message: `${r} ${where}` });
  }
  const exitCode = rows.some((r) => r.status === 'missing' && r.level === 'required') ? 1 : 0;
  return { tier: t, rows, exitCode };
}

export class UsageError extends Error {}

export function format({ pack, tier, rows, exitCode }) {
  const lines = [`pack-preflight: ${pack}, tier ${tier}`];
  const section = (title, pick) => {
    const sel = rows.filter(pick);
    if (sel.length === 0) return;
    lines.push('', title);
    for (const r of sel) lines.push(`  ${r.id}${r.message ? `: ${r.message}` : ''}`);
  };
  section('Missing (required):', (r) => r.status === 'missing' && r.level === 'required');
  section('Missing (recommended):', (r) => r.status === 'missing' && r.level === 'recommended');
  section('Check by hand (the platform shows these, this script cannot):', (r) => r.status === 'manual');
  section('OK:', (r) => r.status === 'ok');
  lines.push('', exitCode === 0
    ? 'Nothing required is missing. After the deploy, run scripts/doctor.mjs against the running install.'
    : 'Required settings are missing. Fix them before deploying.');
  return lines.join('\n');
}

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = () => { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value.`); i += 1; return v; };
    if (a === '--pack') out.pack = take();
    else if (a === '--tier') out.tier = take();
    else if (a === '--env-file') out.envFile = take();
    else if (a === '-h' || a === '--help') out.help = true;
    else throw new UsageError(`unknown argument '${a}'.`);
  }
  if (!out.help && !out.pack) throw new UsageError('--pack is required.');
  return out;
}

const USAGE = 'usage: node scripts/pack-preflight.mjs --pack <aws|azure|gcp|fly|render|compose> [--tier <evaluation|small-team|production>] [--env-file <path>]';

if (isEntryModule(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) { console.log(USAGE); process.exit(0); }
    const fileEnv = args.envFile ? parseEnvFile(readFileSync(args.envFile, 'utf8')) : {};
    const env = { ...pickOpenwop(process.env), ...fileEnv };
    const result = preflight({ pack: args.pack, tier: args.tier, env });
    console.log(format({ pack: args.pack, ...result }));
    process.exit(result.exitCode);
  } catch (e) {
    if (e instanceof UsageError || e?.code === 'ENOENT') { console.error(`pack-preflight: ${e.message}\n${USAGE}`); process.exit(2); }
    throw e;
  }
}

/** Only OPENWOP_* settings from the shell, so an unrelated variable never matters. */
function pickOpenwop(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('OPENWOP_')));
}
