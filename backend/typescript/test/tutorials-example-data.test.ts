/**
 * ADR 0488 DATA-T1 — the tutorials seeder must be REGISTERED.
 *
 * `seedTutorials()` shipped in P1 and was never invoked, so for seven increments
 * the kernel lane — the architectural centrepiece — carried no data in any
 * workspace. It degraded correctly (every read served the seed floor), which is
 * exactly why nothing surfaced it. This pins the wiring so it cannot regress to
 * "built but unreachable" again.
 *
 * Sabotage witnesses (8f W4): dropping `tutorialsSeeder` from the tutorials
 * feature's `demo.seeders` reds every case (ted-unregistered); listing it twice
 * reds the unique-id case (ted-dup-id); reverting either corrected copy line in
 * `features/tutorials/exampleData.ts` reds its copy case (ted-clear-copy,
 * ted-promise-copy). (ADR 1241 moved the seeder there from `host/exampleDataSeeders.ts`.)
 */
import { describe, it, expect } from 'vitest';
// ADR 1241 S4 — loading the feature registry records the feature-contributed seeders.
import '../src/features/index.js';
import { EXAMPLE_DATA_SEEDERS, exampleDataSeeders } from '../src/host/exampleDataSeeders.js';

describe('ADR 0488 — the tutorials example-data seeder', () => {
  const seeder = exampleDataSeeders().find((s) => s.id === 'tutorials');
  it('rides the feature, not the host list (ADR 1241 W1d)', () => {
    expect(EXAMPLE_DATA_SEEDERS.some((s) => s.id === 'tutorials')).toBe(false);
    expect(exampleDataSeeders().filter((s) => s.id === 'tutorials')).toHaveLength(1);
  });


  it('is registered (the DATA-T1 regression: defined but never invoked)', () => {
    expect(seeder, 'no seeder with id "tutorials" is registered').toBeDefined();
    // The found row is THE tutorials seeder, not an id collision.
    expect(seeder!.label).toBe('Editable tutorials');
  });

  it('its copy tells the operator that CLEAR reverts rather than removes', () => {
    // This seeder is unlike its siblings: the artifact exists with or without it,
    // so a careless "clear" would otherwise read as "delete my tutorials".
    const d = seeder!.description.toLowerCase();
    expect(d).toMatch(/revert/);
    expect(d).toMatch(/does not remove|not remove the tutorials/);
  });

  /**
   * §Correction (grade trio 2026-07-26). This used to assert the copy named
   * "the Entities feature" as a dependency — pinning a claim that was FALSE.
   * `entitiesService` gates at the route layer, not the service, so seeding
   * succeeds with the `entities` toggle off; the seeder's matching catch-message
   * ("the Entities feature is not enabled") was a fabricated diagnosis that hid a
   * real schema defect for the program's whole lifetime. A test that pins a false
   * claim actively defends it, so the assertion now pins what the copy must
   * genuinely do: be honest about what seeding gives you, and NOT promise the
   * editing/translation lane that has not shipped.
   */
  it('its copy does not promise the unshipped edit/translate lane', () => {
    const d = seeder!.description.toLowerCase();
    expect(d).toMatch(/not available yet|coming|not shipped/);
    expect(d).not.toMatch(/rewrite them for your team/);
    expect(d).not.toMatch(/translate them into your locales/);
  });

  it('its copy says what seeding actually gives the workspace', () => {
    expect(seeder!.description.toLowerCase()).toMatch(/ownership|your own content rows/);
  });

  it('ids are unique across every seeder (a duplicate would shadow one silently)', () => {
    const ids = exampleDataSeeders().map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
