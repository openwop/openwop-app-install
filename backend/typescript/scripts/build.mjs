#!/usr/bin/env node
/**
 * Backend build wrapper (ADR 0366 P1b) — replicates the former package.json
 * esbuild one-liner exactly, plus the distribution alias: when
 * OPENWOP_DISTRIBUTION names a non-default manifest, the feature registry
 * resolves to the GENERATED `index.distribution.ts` (produced by
 * scripts/gen-distribution.mjs, which this wrapper runs first) so excluded
 * features tree-shake out of the bundle. Default: generator no-ops and the
 * plugin never engages — byte-identical to the previous build.
 */
import { build } from 'esbuild';
import { isolationWorkerBuildOptions } from './lib/isolation-worker-build.mjs';
import {
  backendBundleOptions, bundledFiles, excludableErasers, exclusionsModuleSource, featureEraserRegistrations,
} from './lib/subject-eraser-exclusions.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const repoRoot = join(pkgRoot, '..', '..');
const distribution = process.env.OPENWOP_DISTRIBUTION ?? 'default';

// The generator lives at the REPO root. The Docker builder copies only the
// backend subtree, so for the default distribution its absence is expected
// (default generates nothing anyway); a NAMED distribution without it must
// fail loud — never silently build the full registry.
const genScript = join(repoRoot, 'scripts/gen-distribution.mjs');
if (existsSync(genScript)) {
  // `--backend`: this is the backend image's registry, so the ADR 1241 Q5
  // shipped-feature rules apply (a frontend build of the same manifest skips them).
  execFileSync('node', [genScript, '--backend'], { stdio: 'inherit', env: process.env });
} else if (distribution !== 'default') {
  console.error(`OPENWOP_DISTRIBUTION=${distribution} but ${genScript} is missing (build context without the repo root) — refusing to build the full registry silently.`);
  process.exit(1);
}

// ADR 1031 — the adopter seam: turn `src/adopter/features/*/feature.ts` (absent
// in openwop-app, so an empty list) into the gitignored static module the
// registry imports. INSIDE this package so the Docker builder, which copies only
// `backend/typescript/`, runs it too and the image carries adopter features.
const { generateAdopterFeatures } = await import('./gen-adopter-features.mjs');
const adopter = generateAdopterFeatures({ pkgRoot });
if (adopter.features.length > 0) console.log(`adopter features: ${adopter.features.join(', ')}`);

const GENERATED = resolve(pkgRoot, 'src/features/index.distribution.ts');
// ADR 1241 G4 fork overlay (2026-12-20): a FORK's default drops the steward-only ids
// listed in `distributions/adopter/default-exclude.json` (scripts/lib/fork-signal.mjs
// DEFAULT_EXCLUDE_OVERLAY; spelled out here because the Docker context has no
// scripts/), and the generator above just wrote that registry. Upstream never has
// the file, and neither does a build context without the repo root.
const forkDefaultOverlay = distribution === 'default' && existsSync(join(repoRoot, 'distributions/adopter/default-exclude.json'));
const useDistribution = distribution !== 'default' || forkDefaultOverlay;
if (useDistribution && !existsSync(GENERATED)) {
  console.error(`OPENWOP_DISTRIBUTION=${distribution} but ${GENERATED} was not generated — refusing to build the full registry silently.`);
  process.exit(1);
}

rmSync(join(pkgRoot, 'lib'), { recursive: true, force: true });
if (!useDistribution) {
  // Default: no substitution; the checked-in exclusion list is empty, so every
  // manifest eraser is expected (ADR 0586 D6 correction).
  await build(backendBundleOptions(pkgRoot));
} else {
  // ADR 0586 D6 correction (ADR 0366) — two passes. Pass 1 measures what the
  // bundle actually contains (the metafile); an eraser is excludable only when
  // no module of its feature directory is in it. Pass 2 compiles that list in.
  const registrySource = readFileSync(GENERATED, 'utf8');
  const measure = await build({ ...backendBundleOptions(pkgRoot, { registrySource }), write: false, metafile: true });
  const bundled = bundledFiles(measure.metafile, pkgRoot, pkgRoot);
  const registrations = featureEraserRegistrations(pkgRoot);
  const excluded = excludableErasers(bundled, registrations);
  // ADR 1241 Q5 — a retained (shipped, then dropped) feature's erasers must be
  // bundled and so expected. One that measures excludable means the eraser-only
  // import did not land, and a DSAR would report it `excluded` over old rows.
  const retainedDirs = JSON.parse(/\/\/ Q5-RETAINED-DIRS: (\[.*\])/.exec(registrySource)?.[1] ?? '[]');
  const dropped = registrations.filter((r) => retainedDirs.includes(r.dir) && excluded.includes(r.id)).map((r) => r.id);
  if (dropped.length > 0) {
    console.error(`ADR 1241 Q5: retained eraser(s) measured excludable — the eraser-only retention did not bundle them: ${dropped.join(', ')}. Refusing to build.`);
    process.exit(1);
  }
  const final = await build({
    ...backendBundleOptions(pkgRoot, { registrySource, exclusionsSource: exclusionsModuleSource(excluded, distribution) }),
    metafile: true,
  });
  // The list imports nothing, so pass 2 must bundle exactly what pass 1 measured.
  const after = bundledFiles(final.metafile, pkgRoot, pkgRoot);
  if (after.size !== bundled.size || [...after].some((f) => !bundled.has(f))) {
    console.error('subject-eraser exclusions: the second pass bundled a different module set than the first measured — refusing to ship an unmeasured exclusion list.');
    process.exit(1);
  }
  console.log(`subject erasers excluded by reachability (${excluded.length}): ${excluded.join(', ') || 'none'}`);
}

// ADR 0555 P2 — a SECOND artifact: the pack-isolation worker entry.
//
// It cannot be part of the main bundle. The worker is `fork`ed as its own
// process with a filesystem allowlist that names only itself and one pack
// directory, so it has to be a standalone file — and it must never drag the
// host in behind it (see `scripts/lib/isolation-worker-build.mjs`). Emitted
// unconditionally: the child adapter refuses a dispatch it cannot spawn rather
// than downgrading, so a missing artifact is a production outage for untrusted
// packs, not a soft degradation.
await build(isolationWorkerBuildOptions(pkgRoot));

console.log(`backend built (distribution: ${distribution})`);
