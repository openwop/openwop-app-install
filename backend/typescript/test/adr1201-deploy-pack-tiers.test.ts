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
 * declares production, or its backup override stops raising it to small-team (4);
 * the pack preflight (ADR 1217 D1, WL-9) loses a pack's line for a requirement,
 * drifts from the app's tier rules, or stops checking the key's shape (5–7), or
 * AWS, Azure or GCP stops handing the app its local BYOK key (2c); the Compose
 * page image stops copying a file the page imports from outside `frontend/react/`,
 * so `docker compose up --build` stops at "Could not resolve" (no other test reads
 * that image's COPY list), or loses its patches, Host header or surface defaults (8).
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadRequirements, preflight, recoveryTierErrors, parseEnvFile, TIERS as PREFLIGHT_TIERS } from '../../../scripts/pack-preflight.mjs';
import { recoveryTierStartupErrors } from '../src/host/recoveryTier.js';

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

  it('2c. AWS, Azure and GCP give the app its local BYOK key: KMS wraps tenant secrets, the local key seals host-wide ones (ADR 1217 D1)', () => {
    const awsVars = read('deploy/aws/variables.tf');
    expect(awsVars).toMatch(/variable "byok_encryption_key" \{[\s\S]*?sensitive += true[\s\S]*?\^\[0-9a-fA-F\]\{64\}\$/);
    const aws = read('deploy/aws/main.tf');
    expect(aws).toContain('[for s in aws_secretsmanager_secret.byok_local_key : { name = "OPENWOP_BYOK_ENCRYPTION_KEY", valueFrom = s.arn }]');
    expect(aws).toContain('aws_secretsmanager_secret.byok_local_key[*].arn)');
    expect(aws).toMatch(/check "byok_local_key" \{\n\s+assert \{\n\s+condition\s+= var\.byok_encryption_key != null/);
    const az = read('deploy/azure/main.bicep');
    expect(az).toContain('@secure()\nparam byokEncryptionKey string = \'\'');
    expect(az).toContain("{ name: 'OPENWOP_BYOK_ENCRYPTION_KEY', secretRef: 'byok-encryption-key' }");
    expect(az).toContain("empty(byokEncryptionKey) ? [] : [{ name: 'byok-encryption-key', value: byokEncryptionKey }]");
    const gcp = read('deploy/gcp/up.sh');
    expect(gcp).toContain('ensure_secret "$BYOK_KEY_NAME" "openssl rand -hex 32"');
    expect(gcp).toContain('OPENWOP_BYOK_ENCRYPTION_KEY=$BYOK_KEY_NAME:latest');
    expect(gcp).toContain('for secret in "$SESSION_SECRET_NAME" "$ADMIN_TOKEN_NAME" "$BYOK_KEY_NAME"; do');
  });

  it('2d. AWS and Azure create blob storage only when asked, and only then point the app at it (ADR 1219 D8)', () => {
    const TF = read('deploy/aws/blob.tf');
    expect(TF).toMatch(/variable "enable_blob_storage" \{\n\s+type\s+= bool\n\s+default\s+= false/);
    // Every resource in blob.tf is counted by the switch.
    const tfResources = [...TF.matchAll(/^resource "[^"]+" "[^"]+" \{\n\s+count\s+= local\.blob\n/gm)].length;
    expect(tfResources).toBe([...TF.matchAll(/^resource /gm)].length);
    expect(tfResources).toBeGreaterThanOrEqual(8);
    expect(TF).toContain('block_public_acls       = true');
    const MAIN = read('deploy/aws/main.tf');
    expect(MAIN).toMatch(/var\.enable_blob_storage \? \[\n\s+\{ name = "OPENWOP_SURFACE_BLOB", value = "s3" \}/);
    expect(MAIN).toContain('{ name = "OPENWOP_BLOB_S3_SECRET_ACCESS_KEY", valueFrom = s.arn }');
    const BICEP = read('deploy/azure/main.bicep');
    expect(BICEP).toContain('param enableBlobStorage bool = false');
    for (const r of ['blobAccount', 'blobService', 'blobContainer']) expect(BICEP).toMatch(new RegExp(`resource ${r} '[^']+' = if \\(enableBlobStorage\\)`));
    expect(BICEP).toContain('allowBlobPublicAccess: false');
    expect(BICEP).toMatch(/enableBlobStorage \? \[\n\s+\/\/[^\n]*\n\s+\{ name: 'OPENWOP_SURFACE_BLOB', value: 'azure' \}/);
    // The surface is set nowhere else in either template.
    expect(MAIN.match(/OPENWOP_SURFACE_BLOB/g)).toHaveLength(1);
    expect(BICEP.match(/OPENWOP_SURFACE_BLOB/g)).toHaveLength(2); // the env line and the param's description
  });

  it('2e. a pack bucket keeps old versions exactly as long as the database keeps backups (ADR 1218 D3)', () => {
    const TF = read('deploy/aws/blob.tf');
    expect(TF).toMatch(/resource "aws_s3_bucket_versioning" "blob" \{[^}]*status = "Enabled"/);
    expect(TF).toContain('noncurrent_days = local.db_backup_retention_days');
    const BICEP = read('deploy/azure/main.bicep');
    expect(BICEP).toContain('properties: { isVersioningEnabled: true }');
    expect(BICEP).toContain('version: { delete: { daysAfterCreationGreaterThan: effectiveBackupRetentionDays } }');
    const GCP = read('deploy/gcp/up.sh');
    expect(GCP).toContain('VERSION_DAYS=$([ "$RECOVERY_TIER" = "production" ] && echo 30 || echo 7)');
    expect(GCP).toContain('daysSinceNoncurrentTime\\":$VERSION_DAYS');
    // The windows are the tiers file's backup retention.
    const tiers = JSON.parse(read('deploy/recovery-tiers.json')) as { targets: Record<string, { backupRetentionDays: number }> };
    expect([tiers.targets['small-team']!.backupRetentionDays, tiers.targets.production!.backupRetentionDays]).toEqual([7, 30]);
    for (const pack of ['compose', 'fly', 'render']) expect(read(`deploy/${pack}/README.md`)).toContain('### Keep old file versions as long as your backups');
  });

  it('3. the GCP script refuses a tier or PITR typo before any cloud call', () => {
    for (const env of [{ OPENWOP_RECOVERY_TIER: 'Production' }, { OPENWOP_RECOVERY_TIER: 'small-team', OPENWOP_RECOVERY_PITR: 'yes' }]) {
      const r = spawnSync('bash', [join(ROOT, 'deploy/gcp/up.sh')], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });
      expect(r.status, JSON.stringify(env)).toBe(2);
      expect(r.stderr).toContain('OPENWOP_RECOVERY_');
    }
  });

  it('3c. RT-11: a re-run without OPENWOP_RECOVERY_TIER keeps the tier the live service declares', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rt11-'));
    try {
      // A gcloud that answers only `run services describe … --format=json`, with the env it is given.
      const stub = (name: string, body: string): void => { writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`); chmodSync(join(dir, name), 0o755); };
      stub('gcloud', 'case "$*" in *"services describe"*"--format=json"*) cat "$RT11_DESCRIBE";; esac; exit 0');
      stub('firebase', 'exit 0');
      const describe = join(dir, 'describe.json');
      const runUp = (liveEnv: Array<{ name: string; value: string }> | null, env: Record<string, string> = {}) => {
        writeFileSync(describe, liveEnv ? JSON.stringify({ spec: { template: { spec: { containers: [{ env: liveEnv }] } } } }) : '');
        return spawnSync('bash', [join(ROOT, 'deploy/gcp/up.sh')], {
          env: {
            PATH: `${dir}:${process.env.PATH ?? ''}`, HOME: dir, RT11_DESCRIBE: describe, OPENWOP_SKIP_BRAND_CHECK: '1',
            OPENWOP_GCP_PROJECT: 'p', OPENWOP_RUN_SERVICE: 's', OPENWOP_RUN_REGION: 'r', OPENWOP_FIREBASE_TARGET: 'f', OPENWOP_PUBLIC_BASE_URL: 'https://x.example',
            ...env,
          },
          encoding: 'utf8',
        });
      };
      const prod = runUp([{ name: 'OPENWOP_RECOVERY_TIER', value: 'production' }]);
      expect(prod.stdout, prod.stderr).toContain('recovery tier:   production — kept from the live service');
      expect(prod.stdout).toContain('OPENWOP_RECOVERY_TIER=production\\,OPENWOP_RECOVERY_PITR=true'); // the dry run prints with printf %q
      // An explicit tier still wins, and a new service keeps the default.
      expect(runUp([{ name: 'OPENWOP_RECOVERY_TIER', value: 'production' }], { OPENWOP_RECOVERY_TIER: 'small-team' }).stdout).toContain('OPENWOP_RECOVERY_TIER=small-team\\,');
      expect(runUp(null).stdout).toContain('recovery tier:   small-team (point-in-time recovery: false)\n');
      // A live small-team instance's PITR is kept too.
      const pitr = runUp([{ name: 'OPENWOP_RECOVERY_TIER', value: 'small-team' }, { name: 'OPENWOP_RECOVERY_PITR', value: 'true' }]);
      expect(pitr.stdout).toContain('recovery tier:   small-team (point-in-time recovery: true) — kept from the live service');
      // A live production tier with PITR explicitly off is a contradiction, refused before any write.
      const contra = runUp([{ name: 'OPENWOP_RECOVERY_TIER', value: 'production' }], { OPENWOP_RECOVERY_PITR: 'false' });
      expect(contra.status).toBe(2);
      expect(contra.stderr).toContain('requires point-in-time recovery');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3b. the Compose small-team override: pgvector and a pinned MinIO for new installs, never production, base images untouched (ADR 1217 D2)', () => {
    const base = read('deploy/compose/docker-compose.yml');
    // Existing installs keep their images: a glibc image on a musl-written data
    // directory changes text sort order under every index.
    expect(base).toMatch(/db:\n\s+image: postgres:16-alpine\n/);
    expect(base).toContain('image: minio/minio:latest');
    const o = read('deploy/compose/docker-compose.small-team.yml');
    expect(o).toMatch(/db:\n\s+image: pgvector\/pgvector:pg16\n/);
    expect(o).toContain('OPENWOP_RECOVERY_TIER: ${OPENWOP_RECOVERY_TIER:-small-team}');
    expect(o).not.toMatch(/OPENWOP_RECOVERY_TIER:-production/);
    expect(o).toContain('OPENWOP_SURFACE_BLOB: s3');
    expect(o).toContain('profiles: !reset []');
    const minio = o.match(/image: minio\/minio:(\S+)/)?.[1];
    expect(minio).toMatch(/^RELEASE\.\d{4}-\d{2}-\d{2}T/);
    expect(o).toMatch(/image: minio\/mc:RELEASE\.\d{4}-\d{2}-\d{2}T/);
    expect(o).toContain("mc mb --ignore-existing");
    // No default credentials on a small-team install.
    expect(o).not.toContain('minioadmin');
    const readme = read('deploy/compose/README.md');
    expect(readme).toContain('### Moving an existing install to the small-team override');
    expect(readme).toContain('-f docker-compose.small-team.yml up -d --build');
  });

  it('4. Compose is evaluation and small teams: never production, backups raise it to small-team', () => {
    const base = read('deploy/compose/docker-compose.yml');
    expect(base).toContain('OPENWOP_RECOVERY_TIER: ${OPENWOP_RECOVERY_TIER:-evaluation}');
    const backup = read('deploy/compose/docker-compose.backup.yml');
    expect(backup).toMatch(/backend:\n\s+environment:\n\s+OPENWOP_RECOVERY_TIER: \$\{OPENWOP_RECOVERY_TIER:-small-team\}/);
    for (const f of [base, backup]) expect(f).not.toMatch(/OPENWOP_RECOVERY_TIER:-production/);
    expect(read('deploy/compose/README.md')).toContain('**Compose is for evaluation and small teams**');
  });

  it('4b. RT-5: the backup sidecar warns, at start and after every dump, while no off-host copy is set', () => {
    // Run the sidecar's own loop (the YAML block, compose `$$` unescaped) with a stub
    // pg_dump and a sleep that ends it after one cycle. Each run gets a fresh dump dir.
    const yml = read('deploy/compose/docker-compose.backup.yml');
    const block = yml.slice(yml.indexOf('      - |\n') + '      - |\n'.length, yml.indexOf('\nvolumes:'));
    const dir = mkdtempSync(join(tmpdir(), 'rt5-'));
    try {
      const body = block.split('\n').map((l) => l.replace(/^ {8}/, '')).join('\n').replaceAll('$$', '$');
      writeFileSync(join(dir, 'loop.sh'), body.replaceAll('/backups', '"$DUMP_DIR"'));
      const stub = (name: string, text: string): void => { writeFileSync(join(dir, name), `#!/bin/sh\n${text}\n`); chmodSync(join(dir, name), 0o755); };
      stub('pg_dump', 'for a in "$@"; do case "$a" in --file=*) echo x > "${a#--file=}";; esac; done');
      stub('sleep', 'kill -TERM $PPID');
      const run = (copy: string) => spawnSync('sh', [join(dir, 'loop.sh')], {
        env: { PATH: `${dir}:${process.env.PATH ?? ''}`, DUMP_DIR: mkdtempSync(join(dir, 'b-')), BACKUP_INTERVAL_S: '1', BACKUP_KEEP_DAYS: '7', BACKUP_COPY_CMD: copy },
        encoding: 'utf8',
      });
      const hostOnly = run('');
      expect(hostOnly.stdout, hostOnly.stderr).toContain('[db-backup] wrote');
      expect(hostOnly.stderr.match(/WARNING: no off-host copy/g)?.length, hostOnly.stderr).toBe(2);
      const copied = run('true');
      expect(copied.stdout, copied.stderr).toContain('[db-backup] copied off-host');
      expect(copied.stderr).not.toContain('WARNING');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ADR 1217 D1 (WL-9) — one preflight for six packs', () => {
  const req = loadRequirements();
  const KEY = 'ab'.repeat(32);

  it('5. every pack has a line for every requirement, and every requirement a level for every tier', () => {
    expect(PREFLIGHT_TIERS).toEqual(TIERS);
    expect(Object.keys(req.packs).sort()).toEqual(['aws', 'azure', 'compose', 'fly', 'gcp', 'render']);
    for (const [id, r] of Object.entries(req.requirements)) expect(Object.keys(r.levels).sort(), id).toEqual([...TIERS].sort());
    for (const [pack, p] of Object.entries(req.packs)) {
      expect(Object.keys(p.where).sort(), pack).toEqual(Object.keys(req.requirements).sort());
      for (const [id, line] of Object.entries(p.where)) expect(line.trim().length, `${pack}/${id}`).toBeGreaterThan(20);
      expect(TIERS, pack).toContain(p.defaultTier);
      // A pack's own settings are placeholders or plain values, never a key.
      for (const v of Object.values(p.sets)) expect(v).not.toMatch(/[0-9a-f]{32}/i);
    }
  });

  it('6. the tier contradictions match the ones the app refuses at boot', () => {
    const cases: Array<Record<string, string>> = [];
    for (const tier of ['', ...TIERS, 'Production']) for (const pitr of ['', 'true', 'false', 'yes']) for (const dsn of ['postgres://h/db', 'sqlite://./x.db']) {
      cases.push({ ...(tier ? { OPENWOP_RECOVERY_TIER: tier } : {}), ...(pitr ? { OPENWOP_RECOVERY_PITR: pitr } : {}), OPENWOP_STORAGE_DSN: dsn });
    }
    for (const env of cases) {
      expect(recoveryTierErrors(env).length, JSON.stringify(env)).toBe(recoveryTierStartupErrors(env.OPENWOP_STORAGE_DSN!, env).length);
    }
  });

  it('7. per tier: a complete configuration passes; a missing or malformed key fails without printing it', () => {
    // Compose, evaluation: only the key is required.
    expect(preflight({ pack: 'compose', env: { OPENWOP_BYOK_ENCRYPTION_KEY: KEY } }).exitCode).toBe(0);
    const bad = preflight({ pack: 'compose', env: { OPENWOP_BYOK_ENCRYPTION_KEY: 'not-hex-SECRETVALUE' } });
    expect(bad.exitCode).toBe(1);
    const row = bad.rows.find((r) => r.id === 'byok-key')!;
    expect(row).toMatchObject({ status: 'missing', level: 'required' });
    expect(row.message).toContain('openssl rand -hex 32');
    expect(JSON.stringify(bad)).not.toContain('SECRETVALUE');
    // Small team on Fly: Postgres and the key are required; a bucket is only recommended.
    const fly = preflight({ pack: 'fly', env: { OPENWOP_STORAGE_DSN: 'postgres://h/db', OPENWOP_BYOK_ENCRYPTION_KEY: KEY } });
    expect(fly).toMatchObject({ tier: 'small-team', exitCode: 0 });
    expect(fly.rows.find((r) => r.id === 'blob')).toMatchObject({ status: 'missing', level: 'recommended' });
    expect(fly.rows.find((r) => r.id === 'backups')).toMatchObject({ status: 'manual' });
    // Production on AWS: the template passes the tier through; a durable bucket is required.
    const aws = preflight({ pack: 'aws', tier: 'production', env: { OPENWOP_BYOK_ENCRYPTION_KEY: KEY } });
    expect(aws.exitCode).toBe(1);
    expect(aws.rows.filter((r) => r.status === 'missing').map((r) => r.id)).toEqual(['blob']);
    expect(preflight({ pack: 'aws', tier: 'production', env: { OPENWOP_BYOK_ENCRYPTION_KEY: KEY, OPENWOP_SURFACE_BLOB: 's3', OPENWOP_BLOB_S3_BUCKET: 'b' } }).exitCode).toBe(0);
    // ADR 1219 P8 — Azure Blob counts as durable once its three settings are present; a missing one is named, its value never printed.
    const azEnv = { OPENWOP_BYOK_ENCRYPTION_KEY: KEY, OPENWOP_SURFACE_BLOB: 'azure', OPENWOP_BLOB_AZURE_ACCOUNT: 'acct', OPENWOP_BLOB_AZURE_CONTAINER: 'media' };
    const azMissing = preflight({ pack: 'azure', tier: 'production', env: azEnv });
    expect(azMissing.rows.find((r) => r.id === 'blob')).toMatchObject({ status: 'missing' });
    expect(azMissing.rows.find((r) => r.id === 'blob')!.message).toContain('OPENWOP_SURFACE_BLOB=azure but OPENWOP_BLOB_AZURE_KEY is not set.');
    const azOk = preflight({ pack: 'azure', tier: 'production', env: { ...azEnv, OPENWOP_BLOB_AZURE_KEY: 'a2V5U0VDUkVUVkFMVUU=' } });
    expect(azOk.rows.find((r) => r.id === 'blob')).toMatchObject({ status: 'ok' });
    expect(JSON.stringify(azOk)).not.toContain('a2V5U0VDUkVUVkFMVUU=');
    // A declared tier that contradicts --tier is named.
    const clash = preflight({ pack: 'fly', tier: 'production', env: { OPENWOP_STORAGE_DSN: 'postgres://h/db', OPENWOP_BYOK_ENCRYPTION_KEY: KEY } });
    expect(clash.rows.find((r) => r.id === 'recovery-tier')!.message).toContain('declares OPENWOP_RECOVERY_TIER=small-team');
    expect(parseEnvFile('# c\nexport A="x y"\nB=z # note\n')).toEqual({ A: 'x y', B: 'z' });
  });
});

// (8) The Compose pack's page image (`deploy/compose/`). Static on purpose: a real
// build takes minutes and gigabytes. It reads the imports, so a new outside file
// goes red here, by name.
const PAGE = join(ROOT, 'frontend', 'react');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : sources(p);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name) ? [p] : [];
  });
}

/** Repo-root-relative paths the page's code imports from outside `frontend/react/`. */
function outsideImports(): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of [...sources(join(PAGE, 'src')), join(PAGE, 'vite.config.ts')]) {
    for (const m of readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"](\.\.?\/[^'"]+)['"]/g)) {
      const target = join(dirname(file), m[1]!);
      if (relative(PAGE, target).startsWith('..')) out.set(relative(ROOT, target), relative(ROOT, file));
    }
  }
  return out;
}

describe('compose pack: the page image', () => {
  const dockerfile = read('deploy/compose/frontend.Dockerfile');
  const copied = [...dockerfile.matchAll(/^COPY (?!--from)(.+) \S+$/gm)].flatMap((m) => m[1]!.split(/\s+/));

  it('copies every file the page imports from outside its own folder', () => {
    const imports = outsideImports();
    expect(imports.size).toBeGreaterThan(3); // the scan still finds the ones we know of
    const missing = [...imports].filter(([path]) => !copied.some((c) => path === c || path.startsWith(c.endsWith('/') ? c : `${c}/`)));
    expect(missing).toEqual([]);
  });

  it('has the patches in place before the install that applies them', () => {
    expect(dockerfile.indexOf('COPY frontend/react/patches/')).toBeGreaterThan(-1);
    expect(dockerfile.indexOf('COPY frontend/react/patches/')).toBeLessThan(dockerfile.indexOf('RUN npm ci'));
  });

  it('nginx passes Host with its port, which the cross-site guard compares with Origin', () => {
    expect(read('deploy/compose/nginx.conf')).toMatch(/proxy_set_header Host\s+\$http_host;/);
  });

  it('the surfaces `durable` has no adapter for default to memory, so the stack starts', () => {
    const compose = read('deploy/compose/docker-compose.yml');
    for (const key of ['BLOB', 'OBSERVABILITY']) expect(compose).toContain(`OPENWOP_SURFACE_${key}: \${OPENWOP_SURFACE_${key}:-memory}`);
  });
});
