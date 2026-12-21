/**
 * ADR 0586 D6 correction (ADR 0366) — a distribution build may report a DSAR
 * eraser as `excluded` only when the BUNDLE holds no module of its feature.
 *
 * Why reachability and not composition: `gen-distribution` removes a feature's
 * `feature.ts` import and registry entry, and nothing else. esbuild still bundles
 * every module of that feature that host code imports. MEASURED on slim-proof:
 * `index.ts → features/index.ts → host/featureDemoContributions.ts →
 * host/exampleDataSeeders.ts → host/demoTerritoriesSeed.ts →
 * features/territories/entities/territories.ts`. territories is not composed, its
 * eraser (registered from a module the bundle drops) is absent, and its rows can
 * still be written. A composition rule called that eraser `excluded`, so a DSAR
 * read `failed: 0` over unerased rows.
 *
 * UPDATED 2026-12-17 (ADR 1241 S4, #6745): the demo seeders moved into their
 * features, so that territories path no longer exists and slim-proof bundles no
 * territories module at all: its eraser is now correctly `excluded`. The same
 * hazard still exists on slim-proof through commerce (`commerce/telemetry.ts` is
 * bundled, `commerce/feature.ts` is not), so the pin moved there, and the
 * territories half became a positive assertion. A deployed distribution that once
 * shipped a feature keeps its eraser (ADR 1241 Q5, q5-shipped-eraser-retention).
 *
 * This file bundles the backend for every committed distribution with the SAME
 * esbuild options `scripts/build.mjs` uses, then checks the list the build would
 * compile in: no listed eraser may have its registering module, or any module of
 * its feature directory, in the bundle.
 *
 * An eraser registered by a feature but DEFINED elsewhere (review B1': the two
 * experiments erasers live in host/experiments/) is a host eraser: composed cms
 * code bundles and writes those stores on no-sales, where experiments is absent.
 *
 * Sabotage-witnessed: judging by the registering module only reds the slim-proof
 * commerce case; keying on the registering directory instead of the defining
 * module reds the no-sales experiments case.
 */
import { join } from 'node:path';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import {
  backendBundleOptions, bundledFiles, definedInOwnFeature, excludableErasers, featureEraserRegistrations,
} from '../scripts/lib/subject-eraser-exclusions.mjs';
import { generate } from '../../../scripts/gen-distribution.mjs';
import { EXPECTED_SUBJECT_ERASERS } from '../src/host/subjectEraserManifest.js';
import { forkDefaultExcludeIds } from './helpers/forkAware.js';

const PKG = join(__dirname, '..');
const registrations = featureEraserRegistrations(PKG);

async function measure(name: string): Promise<{ bundled: Set<string>; excluded: string[]; excludedFeatures: string[] }> {
  const r = generate(name, { write: false }) as { generated: boolean; excludedBackend?: string[]; backendSource?: string };
  const registrySource = r.generated ? r.backendSource : undefined;
  if (r.generated) expect(registrySource, `${name}: generate() must return the registry source`).toBeTruthy();
  const out = await build({ ...backendBundleOptions(PKG, registrySource === undefined ? {} : { registrySource }), write: false, metafile: true, logLevel: 'silent' });
  const bundled = bundledFiles(out.metafile!, PKG, PKG);
  return { bundled, excluded: excludableErasers(bundled, registrations), excludedFeatures: r.excludedBackend ?? [] };
}

/** The independent check: every listed eraser's whole feature directory is absent. */
function reachableViolations(bundled: Set<string>, excluded: string[]): string[] {
  const v: string[] = [];
  for (const id of excluded) {
    for (const reg of registrations.filter((x) => x.id === id)) {
      if (bundled.has(reg.file)) v.push(`${id}: its registering module ${reg.file} is bundled`);
      if (reg.definedIn === null || bundled.has(reg.definedIn)) v.push(`${id}: its defining module ${reg.definedIn ?? '(untraced)'} is bundled or untraced`);
      if (!definedInOwnFeature(reg)) v.push(`${id}: defined outside features/${reg.dir} (${reg.definedIn}), so it is a host eraser`);
      const reached = [...bundled].filter((f) => f.startsWith(`src/features/${reg.dir}/`));
      if (reached.length) v.push(`${id}: ${reached.length} module(s) of features/${reg.dir} are bundled, e.g. ${reached[0]}`);
    }
  }
  return v;
}

describe('subject-eraser build exclusions follow bundle reachability', () => {
  it('the source scan finds the feature registrations and traces where each eraser is DEFINED', () => {
    expect(registrations.length).toBeGreaterThanOrEqual(100);
    expect(registrations.find((r) => r.id === 'eraseSubjectTerritories')?.dir).toBe('territories');
    // Every registration's definition is traced (an untraced one would be held
    // non-excludable anyway, but the tracer must not be silently blind).
    expect(registrations.filter((r) => r.definedIn === null).map((r) => `${r.id} in ${r.file}`)).toEqual([]);
    // Review B1': registered by features/experiments, DEFINED in host code whose
    // stores composed cms code writes. They must read as host erasers.
    const hostDefined = registrations.filter((r) => !definedInOwnFeature(r)).map((r) => r.id);
    expect(hostDefined).toEqual(expect.arrayContaining(['eraseExperimentFirstExposures', 'eraseExperimentCreatorSubject']));
  });

  it('default: everything is bundled, nothing is excludable', async () => {
    const { excluded } = await measure('default');
    // ADR 1241 G4 fork overlay (2026-12-20): a fork's default drops its overlay's
    // steward-only features, whose own erasers may then go. Upstream has no overlay,
    // so this is `toEqual([])` there.
    const overlay = new Set(forkDefaultExcludeIds());
    expect(excluded.filter((id) => !registrations.some((r) => r.id === id && overlay.has(r.dir)))).toEqual([]);
  }, 180_000);

  it('slim-proof: no excludable eraser has a reachable module, commerce (still reached) is NOT excludable, territories (not reached) is', async () => {
    const { bundled, excluded, excludedFeatures } = await measure('slim-proof');
    expect(excludedFeatures).toContain('territories');
    // commerce is left out, its erasers' registering modules are dropped, and a
    // commerce module is still bundled: the failure mode this file exists for.
    expect(excludedFeatures).toContain('commerce');
    expect(bundled.has('src/features/commerce/telemetry.ts'), 'the measured path into a left-out feature').toBe(true);
    for (const id of ['eraseCommerce', 'eraseSubjectUcpPurchases']) {
      const reg = registrations.find((x) => x.id === id);
      expect(reg?.dir, `${id} is registered by commerce`).toBe('commerce');
      expect(bundled.has(reg!.file), `${id}: its registering module is dropped`).toBe(false);
      expect(excluded).not.toContain(id);
    }
    // ADR 1241 S4: nothing of territories is bundled, so nothing can write its rows.
    expect([...bundled].filter((f) => f.startsWith('src/features/territories/'))).toEqual([]);
    expect(excluded).toContain('eraseSubjectTerritories');
    expect(reachableViolations(bundled, excluded)).toEqual([]);
    for (const id of excluded) expect(EXPECTED_SUBJECT_ERASERS.has(id), `${id} is a manifest eraser`).toBe(true);
  }, 180_000);

  it('no-sales: no excludable eraser has a reachable module', async () => {
    const { bundled, excluded, excludedFeatures } = await measure('no-sales');
    expect(excludedFeatures.length).toBeGreaterThan(10);
    expect(reachableViolations(bundled, excluded)).toEqual([]);
    // Review B1': experiments is left out of no-sales, but its two erasers are
    // defined in host/experiments/, which composed cms code bundles and writes
    // (pageExperimentsService → stickyAssign → exposures.putIfAbsent).
    expect(excludedFeatures).toContain('experiments');
    expect(bundled.has('src/host/experiments/sticky.ts'), 'the measured cms → sticky path').toBe(true);
    expect(excluded).not.toContain('eraseExperimentFirstExposures');
    expect(excluded).not.toContain('eraseExperimentCreatorSubject');
    // Non-vacuity: a genuinely absent feature is still excludable.
    expect(excluded.length).toBeGreaterThan(0);
    for (const id of excluded) expect(EXPECTED_SUBJECT_ERASERS.has(id), `${id} is a manifest eraser`).toBe(true);
  }, 180_000);
});
