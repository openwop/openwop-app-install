/**
 * ADR 1241 S4 — feature-owned app-migration bodies.
 *
 * The app-migration slots that touched a non-core feature now run a body the
 * owning feature contributes (`hostContributions.appMigrations[name]`). The host
 * keeps every numbered slot, so this file pins what must not move:
 *
 *  1. The slot list (version, name, owners) is the pre-S4 list, in order, with the
 *     owners this PR gave it. The derived latest version is unchanged (27).
 *  2. In the default build every owned slot has a body from each owner, and no
 *     feature contributes a body for a slot that does not name it (an orphan body
 *     would never run).
 *  3. A slot calls its owners' bodies in `owners` order. A build WITHOUT an owner
 *     advances the counter but records the skipped (slot, owner) pair durably, and
 *     the first boot that composes the owner again runs that body exactly once, in
 *     slot order (S4 review: "an excluded owner has no rows" is not enforceable). An
 *     owner that IS composed but has no body, or a composed list with an import-cycle
 *     hole, fails closed.
 *  4. `host/appMigrations.ts` imports no non-core feature package any more.
 *
 * Sabotage: swapping the owners of slot 24, or swapping two slots, reds (1) and
 * (3a); dropping a feature's `appMigrations` line reds (2); removing the pending-pair
 * replay reds (3b); re-adding a crm import to `host/appMigrations.ts` reds (4).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BACKEND_FEATURES } from '../src/features/index.js';
import { APP_MIGRATIONS, APP_MIGRATION_KEY, APP_MIGRATION_PENDING_OWNERS_KEY, latestAppMigration, runAppMigrations } from '../src/host/appMigrations.js';
import {
  __recomposeFeatureAppMigrationsForTests,
  featureAppMigrationOwners,
  featureComposed,
} from '../src/host/featureContributions.js';
import type { BackendFeature } from '../src/features/types.js';
import { stripComments } from './helpers/stripComments.js';
import { openStorage } from '../src/storage/index.js';

const BE = join(import.meta.dirname, '..');
const REPO = join(BE, '..', '..');

/** version → [name, owners] — the pre-S4 names and order, verbatim. */
const SLOTS: Array<[number, string, string[]]> = [
  [1, 'backfill-builtin-tool-permissions', []],
  [2, 'rename-guided-tours-to-walkthroughs', []],
  [3, 'delete-orphan-agent-run-activity', []],
  [4, 'backfill-company-size-from-employees', ['crm']],
  [5, 'rekey-roster-rows-tenant-qualified', []],
  [6, 'rekey-roster-rows-tenant-qualified-resweep', []],
  [7, 'rekey-agent-profiles-tenant-qualified', []],
  [8, 'rekey-roster-and-profile-rows-post-rollout-resweep', []],
  [9, 'cms-pages-to-content-kernel', []],
  [10, 'crm-companies-to-content-kernel', ['crm']],
  [11, 'crm-deals-to-content-kernel', ['crm']],
  [12, 'commerce-products-to-content-kernel', ['commerce']],
  [13, 'crm-company-size-backfill-post-kernel', ['crm']],
  [14, 'reseed-chain-workflows-deferred', []],
  [15, 'retarget-seeded-notification-push', []],
  [16, 'reseed-seeded-rows-deferred', []],
  [17, 'drop-orphaned-invite-hashidx-markers', []],
  [18, 'promote-profile-media-tokens-durable', []],
  [19, 'retenant-misfiled-crm-org-rows', ['crm']],
  [20, 'stamp-user-email-provenance', []],
  [21, 'rekey-demo-auto-ingest-subscription-ids', []],
  [22, 'retract-internal-seed-ownership', []],
  [23, 'grandfather-crm-on-for-existing-users', ['crm']],
  [24, 'grandfather-planning-on-for-existing-users', ['strategy', 'priority-matrix', 'advisory-board']],
  [25, 'rekey-partner-tokens-hashed', ['dealers']],
  [26, 'rekey-geocode-cache', ['sales-maps']],
  [27, 'stamp-legacy-roster-autonomy', []],
  [28, 'keep-existing-sites-undesigned', ['custom-domains']],
];

afterEach(() => __recomposeFeatureAppMigrationsForTests(BACKEND_FEATURES));

describe('ADR 1241 S4 — feature-owned app-migration bodies', () => {
  it('1. the slot list, its order and its owners are pinned; latest is 28', () => {
    expect(APP_MIGRATIONS.map((m) => [m.version, m.name, [...(m.owners ?? [])]])).toEqual(SLOTS);
    expect(latestAppMigration()).toBe(28);
  });

  it('2. every owned slot has each owner’s body, and no body is an orphan', () => {
    const contributed = featureAppMigrationOwners().map((o) => `${o.name} ← ${o.featureId}`).sort();
    const expected = APP_MIGRATIONS.flatMap((m) => (m.owners ?? []).map((f) => `${m.name} ← ${f}`)).sort();
    expect(expected.length).toBe(13); // anti-vacuity: the twelve owner bodies ADR 1241 moved (slot 24 has three), and slot 28
    expect(contributed).toEqual(expected);
  });

  it('3a. a slot calls its owners’ bodies in owners order', async () => {
    const calls: string[] = [];
    const fake = (id: string): Pick<BackendFeature, 'id' | 'hostContributions'> => ({
      id,
      hostContributions: { appMigrations: { 'grandfather-planning-on-for-existing-users': async () => { calls.push(id); } } },
    });
    // registry order deliberately reversed: the slot's `owners` decides, not the registry
    __recomposeFeatureAppMigrationsForTests([fake('advisory-board'), fake('priority-matrix'), fake('strategy')]);
    await APP_MIGRATIONS.find((m) => m.version === 24)!.run(await openStorage('memory://'));
    expect(calls).toEqual(['strategy', 'priority-matrix', 'advisory-board']);
  });

  // The owned slots alone, and fake owners whose bodies record each call: the real
  // bodies are covered by their own tests; this pins the runner's bookkeeping.
  const ownedSlots = APP_MIGRATIONS.filter((m) => (m.owners ?? []).length > 0);
  const OWNER_IDS = [...new Set(ownedSlots.flatMap((m) => [...m.owners!]))];
  function fakeOwners(calls: string[], ids: readonly string[] = OWNER_IDS): Array<Pick<BackendFeature, 'id' | 'hostContributions'>> {
    return ids.map((id) => ({
      id,
      hostContributions: {
        appMigrations: Object.fromEntries(ownedSlots.filter((m) => m.owners!.includes(id)).map((m) => [m.name, async () => { calls.push(`${m.version}:${id}`); }])),
      },
    }));
  }
  /** Every (slot, owner) pair in slot order — what a full replay must run, once. */
  const ALL_PAIRS = ownedSlots.flatMap((m) => m.owners!.map((o) => `${m.version}:${o}`));

  it('3b. exclude then include: the skipped bodies run exactly once, in slot order', async () => {
    expect(ownedSlots.length).toBe(11);
    expect(ALL_PAIRS.length).toBe(13);
    const storage = await openStorage('memory://');
    const calls: string[] = [];

    // A slim build composes none of the owners: the counter still advances past every
    // owned slot, and each skipped pair is recorded.
    __recomposeFeatureAppMigrationsForTests([]);
    const first = await runAppMigrations(storage, ownedSlots);
    expect(first.applied).toEqual(ownedSlots.map((m) => m.version));
    expect(await storage.getAppMeta(APP_MIGRATION_KEY)).toBe('28');
    expect(calls).toEqual([]);
    expect(JSON.parse((await storage.getAppMeta(APP_MIGRATION_PENDING_OWNERS_KEY))!)).toHaveLength(13);

    // A later build composes crm only: only crm's seven bodies replay; the rest wait.
    __recomposeFeatureAppMigrationsForTests(fakeOwners(calls, ['crm']));
    const second = await runAppMigrations(storage, ownedSlots);
    expect(second.applied).toEqual([]);
    expect(calls).toEqual(ALL_PAIRS.filter((p) => p.endsWith(':crm')));
    expect(JSON.parse((await storage.getAppMeta(APP_MIGRATION_PENDING_OWNERS_KEY))!)).toHaveLength(7);

    // Every owner back: the remaining six run, in slot order (24's owners in order).
    __recomposeFeatureAppMigrationsForTests(fakeOwners(calls));
    await runAppMigrations(storage, ownedSlots);
    expect(calls).toEqual([...ALL_PAIRS.filter((p) => p.endsWith(':crm')), ...ALL_PAIRS.filter((p) => !p.endsWith(':crm'))]);
    expect(JSON.parse((await storage.getAppMeta(APP_MIGRATION_PENDING_OWNERS_KEY))!)).toEqual([]);

    // And never again: a further boot runs nothing.
    const before = calls.length;
    expect((await runAppMigrations(storage, ownedSlots)).applied).toEqual([]);
    expect(calls.length).toBe(before);
    expect(new Set(calls).size).toBe(calls.length); // each pair exactly once
  });

  it('3c. a re-run of a skipping slot records its pair once (idempotent)', async () => {
    const storage = await openStorage('memory://');
    __recomposeFeatureAppMigrationsForTests([]);
    const slot25 = ownedSlots.find((m) => m.version === 25)!;
    await slot25.run(storage);
    await slot25.run(storage);
    expect(JSON.parse((await storage.getAppMeta(APP_MIGRATION_PENDING_OWNERS_KEY))!)).toEqual([
      { version: 25, name: 'rekey-partner-tokens-hashed', owner: 'dealers' },
    ]);
  });

  it('3d. an owner that is composed but contributes no body fails closed', async () => {
    const storage = await openStorage('memory://');
    __recomposeFeatureAppMigrationsForTests([{ id: 'crm' }]);
    await expect(ownedSlots.find((m) => m.version === 10)!.run(storage)).rejects.toThrow(/feature 'crm' is composed but contributes no body/);
    // …and a replay of a recorded pair whose owner came back without a body throws too.
    const s2 = await openStorage('memory://');
    __recomposeFeatureAppMigrationsForTests([]);
    await runAppMigrations(s2, ownedSlots);
    __recomposeFeatureAppMigrationsForTests([{ id: 'dealers' }]);
    await expect(runAppMigrations(s2, ownedSlots)).rejects.toThrow(/feature 'dealers' is composed but contributes no body/);
  });

  it('3e. a composed list with an import-cycle hole fails closed', async () => {
    __recomposeFeatureAppMigrationsForTests([undefined, ...fakeOwners([])]);
    await expect(ownedSlots[0]!.run(await openStorage('memory://'))).rejects.toThrow(/import-cycle hole/);
  });

  it('3f. the default build composes every owner (so nothing is recorded or replayed)', async () => {
    for (const id of OWNER_IDS) expect(featureComposed(id), id).toBe(true);
  });

  it('4. host/appMigrations.ts imports no non-core feature package', () => {
    const core = new Set((JSON.parse(readFileSync(join(REPO, 'distributions', 'bundles.json'), 'utf8')) as { core: string[] }).core);
    const text = stripComments(readFileSync(join(BE, 'src', 'host', 'appMigrations.ts'), 'utf8'));
    const targets = [...text.matchAll(/(?:from|import)\s*\(?\s*['"]\.\.\/features\/([^/'"]+)\//g)].map((m) => m[1]!);
    expect(targets.length).toBeGreaterThan(0); // the scan reads real imports (cms, profiles, users stay)
    expect(targets.filter((id) => !core.has(id))).toEqual([]);
  });
});
