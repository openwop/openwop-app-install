/**
 * ADR 1215 D5 — the seeding driver for an upgrade fixture.
 *
 * NOT run from this tree. `scripts/build-upgrade-fixture.sh` copies it into a
 * detached worktree of an OLD release tag (as `src/scripts/__upgradeFixtureSeed.mts`)
 * and runs it there with that release's own `tsx`, so every import below resolves
 * to THAT release's code. It is that release's `src/scripts/seedTenant.ts`
 * (`npm run seed:tenant`, ADR 0292) widened to several tenants: the same boot
 * lines, the same `provisionDemoFeatures` + `runExampleDataSeed` calls, plus the
 * release's own user, workspace and project services for the structure D5 names
 * (one owner, two workspaces, two projects).
 *
 * Why in-process and not over HTTP: every release in the fixture set refuses its
 * `/test/login` seam and any loopback OIDC issuer when the store is Postgres
 * (ADR 0833 D8 / ADR 0745 D4, `deploymentMarker`), so no HTTP caller can sign in
 * to the Postgres boot. `seedTenant.ts` is the release's own path that writes
 * without a request, and the same driver runs for both backends so the two dumps
 * hold the same data.
 *
 * Usage (inside the release worktree's backend/typescript):
 *   tsx src/scripts/__upgradeFixtureSeed.mts --dsn <dsn> --variant standard|50t --report <file>
 *
 * Every id and secret value here is synthetic. The secret values are labelled
 * fixture values and protect nothing.
 */

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { initHostExtPersistence } from '../host/hostExtPersistence.js';
import { openStorage } from '../storage/index.js';
import { initInMemorySurfaces } from '../host/inMemorySurfaces.js';
import { configureSecretResolver, setSecret } from '../byok/secretResolver.js';
import { BACKEND_FEATURES } from '../features/index.js';
import { registerToggleDefault } from '../host/featureToggles/registry.js';
import { runExampleDataSeed } from '../host/exampleDataSeeders.js';
import { provisionDemoFeatures } from '../host/demoProvision.js';
import { upsertFromPrincipal } from '../features/users/usersService.js';
import { createWorkspace, ensurePersonalWorkspace } from '../host/accessControlService.js';
import { createProject } from '../features/projects/projectsService.js';
import { seedWorkforceHistory } from '../host/workforceService.js';

/** The OIDC issuer the fixture users' subjects are minted under. Never contacted. */
const FIXTURE_ISSUER = 'https://issuer.upgrade-fixture.invalid';
/**
 * The owner's demo steps. Not the whole demo seed: that is ~1.5 MB of gzip per
 * file per release (measured on this tree, 2026-12-09), and ADR 1215 D5's budget
 * is 5 MB for every fixture together. These steps write the shapes the 0.24.0
 * conversions read: people and entities, inline media bytes (`demo-media`), agent
 * boards and schedules (unstamped KV rows), and CRM records with their audit rows.
 * Each later step's `dependsOn` ancestors are added by the release itself.
 */
const OWNER_STEPS = ['demo-people', 'demo-media', 'agents', 'demo-crm'];
/**
 * Runs per instrumented workforce, through the release's own
 * `seedWorkforceHistory` and its `runCount` option. The `workforces` demo step
 * writes 300 per workforce (1,090 runs and 11,171 events, ~0.9 MB of gzip);
 * a few runs with their events and annotations are enough for the run-children
 * conversion to have rows to convert.
 */
const OWNER_RUNS_PER_WORKFORCE = 3;
/** The demo steps an "active" tenant other than the owner gets in the 50-tenant variant. */
const LIGHT_STEPS = ['cms-homepage'];

interface Args { dsn: string; variant: 'standard' | '50t'; report: string }

function parseArgs(argv: readonly string[]): Args {
  let dsn = '';
  let variant = '';
  let report = '';
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dsn') dsn = argv[++i] ?? '';
    else if (a === '--variant') variant = argv[++i] ?? '';
    else if (a === '--report') report = argv[++i] ?? '';
  }
  if (!dsn || !report || (variant !== 'standard' && variant !== '50t')) {
    throw new Error('usage: --dsn <dsn> --variant standard|50t --report <file>');
  }
  return { dsn, variant, report };
}

/** The release's own personal-tenant rule for an `oidc:` subject (`middleware/auth.ts` personalTenantForSubject). */
function personalTenant(sub: string): string {
  return `user:${createHash('sha256').update(`${FIXTURE_ISSUER}:${sub}`).digest('hex').slice(0, 32)}`;
}

interface SeedReport { steps: string; created: number; skipped: number; errors: number; failed: string[] }
interface TenantReport { tenantId: string; kind: 'owner' | 'active' | 'idle' | 'anonymous'; userId?: string; seed?: SeedReport }

async function seedDemo(tenantId: string, storage: Awaited<ReturnType<typeof openStorage>>, steps: readonly string[] | undefined): Promise<SeedReport> {
  await provisionDemoFeatures(tenantId, 'cli:upgrade-fixture');
  const failed: string[] = [];
  const result = await runExampleDataSeed(tenantId, storage, {
    ...(steps ? { steps } : {}),
    onStep: (r) => { if (r.action === 'error') failed.push(`${r.step}: ${r.message}`); },
  });
  const { created, skipped, errors } = result.summary;
  return { steps: steps ? steps.join(',') : 'all', created, skipped, errors, failed };
}

/** A user as the release's sign-in writes one: the durable user row plus its personal workspace. */
async function signIn(n: string): Promise<{ tenantId: string; userId: string; email: string }> {
  const sub = `fixture-user-${n}`;
  const tenantId = personalTenant(sub);
  const email = `${sub}@upgrade-fixture.invalid`;
  const user = await upsertFromPrincipal({ tenantId, principalId: `oidc:${sub}`, source: 'oidc', email, displayName: `Fixture user ${n}` });
  await ensurePersonalWorkspace({ tenantId, ownerSubject: user.userId, ownerEmail: email, ownerDisplayName: `Fixture user ${n}` });
  return { tenantId, userId: user.userId, email };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // Boot: exactly `seedTenant.ts`'s lines.
  const storage = await openStorage(args.dsn);
  const dataDir = args.dsn.startsWith('sqlite://')
    ? dirname(resolvePath(args.dsn.slice('sqlite://'.length)))
    : resolvePath('./data');
  initHostExtPersistence(storage);
  initInMemorySurfaces({ dataDir });
  configureSecretResolver({ storage, dataDir });
  for (const feature of BACKEND_FEATURES) {
    if (feature.toggleDefault) registerToggleDefault(feature.toggleDefault);
  }

  const tenants: TenantReport[] = [];
  const secrets: { ref: string; scope: string; written: boolean; error?: string }[] = [];

  // The owner: two workspaces (personal + one shared), one project in each, the
  // full demo seed in the personal tenant, and one BYOK secret per scope.
  const owner = await signIn('owner');
  const shared = await createWorkspace({ name: 'Fixture shared workspace', ownerSubject: owner.userId, ownerEmail: owner.email, ownerDisplayName: 'Fixture user owner' });
  const projectA = await createProject(owner.tenantId, owner.tenantId, { name: 'Fixture project A' }, owner.userId);
  const projectB = await createProject(shared.tenantId, shared.tenantId, { name: 'Fixture project B' }, owner.userId);
  tenants.push({ tenantId: owner.tenantId, kind: 'owner', userId: owner.userId, seed: await seedDemo(owner.tenantId, storage, OWNER_STEPS) });
  const history = await seedWorkforceHistory(storage, owner.tenantId, { nowMs: Date.now(), runCount: OWNER_RUNS_PER_WORKFORCE });
  for (const [ref, scope] of [['fixture-tenant-key', owner.tenantId], ['fixture-host-key', '']] as const) {
    try {
      await setSecret(ref, `fixture-value-${ref}-not-a-secret`, scope ? { tenantId: scope } : undefined);
      secrets.push({ ref, scope: scope || 'host-global', written: true });
    } catch (err) {
      secrets.push({ ref, scope: scope || 'host-global', written: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (args.variant === '50t') {
    // 50 tenants in all: the owner, 29 more active, 10 that signed in and did
    // nothing, and 10 anonymous ones (no user row; the demo seed is their activity).
    for (let i = 2; i <= 30; i += 1) {
      const u = await signIn(String(i).padStart(2, '0'));
      tenants.push({ tenantId: u.tenantId, kind: 'active', userId: u.userId, seed: await seedDemo(u.tenantId, storage, LIGHT_STEPS) });
    }
    for (let i = 31; i <= 40; i += 1) {
      const u = await signIn(String(i).padStart(2, '0'));
      tenants.push({ tenantId: u.tenantId, kind: 'idle', userId: u.userId });
    }
    for (let i = 41; i <= 50; i += 1) {
      const tenantId = `anon:upgrade-fixture-${String(i).padStart(2, '0')}`;
      tenants.push({ tenantId, kind: 'anonymous', seed: await seedDemo(tenantId, storage, LIGHT_STEPS) });
    }
  }

  const report = {
    variant: args.variant,
    oidcIssuer: FIXTURE_ISSUER,
    owner: { subject: 'oidc:fixture-user-owner', userId: owner.userId, email: owner.email, personalTenant: owner.tenantId },
    workspaces: [
      { workspaceId: owner.tenantId, kind: 'personal' },
      { workspaceId: shared.tenantId, kind: 'shared', name: shared.name },
    ],
    projects: [
      { projectId: projectA.id, tenantId: owner.tenantId, name: projectA.name },
      { projectId: projectB.id, tenantId: shared.tenantId, name: projectB.name },
    ],
    ownerSteps: OWNER_STEPS,
    workforceHistory: { runsPerWorkforce: OWNER_RUNS_PER_WORKFORCE, ...history },
    lightSteps: args.variant === '50t' ? LIGHT_STEPS : [],
    tenants,
    secrets,
  };
  writeFileSync(args.report, `${JSON.stringify(report, null, 2)}\n`);
  const close = (storage as { close?: () => Promise<void> | void }).close;
  if (typeof close === 'function') await close.call(storage);
  process.stdout.write(`seeded ${tenants.length} tenant(s); report at ${args.report}\n`);
}

main().then(() => process.exit(0), (err: unknown) => {
  process.stderr.write(`upgrade-fixture seed failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
