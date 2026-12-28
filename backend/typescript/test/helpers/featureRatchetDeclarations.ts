/**
 * ADR 1031 P2 — collect every feature package's `ratchetDeclarations`
 * (`FeatureRatchetDeclarations`, src/features/types.ts) from every feature root:
 * `src/features/<dir>/ratchetDeclarations.ts` and, in an adopter checkout,
 * `src/adopter/features/<dir>/ratchetDeclarations.ts`. A ratchet merges these
 * with its own host table, so a feature package (first-party or adopter) carries
 * its own reviewed exceptions and an upstream table never has to name it.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { FeatureRatchetDeclarations } from '../../src/features/types.js';
import { ADOPTER_FEATURES_ROOT, featureSourceRoots } from './featureSourceRoots.js';

const SRC_ROOT = join(__dirname, '..', '..', 'src');

export interface CollectedRatchetDeclarations {
  /** The feature directory name (the feature id by convention). */
  featureDir: string;
  /** The directory relative to `src/`, `/`-separated (`features/x`, `adopter/features/x`). */
  srcRel: string;
  /** Where the package lives: upstream's `src/features/` or an adopter's
   *  `src/adopter/features/` (ADR 1031). An adopter's stores are never in
   *  upstream's committed artifacts (e.g. `docs/data-catalog.json`). */
  origin: 'first-party' | 'adopter';
  declarations: FeatureRatchetDeclarations;
}

/** Every product source file of a package, except the declarations themselves (issue 6760). */
export function featurePackageSources(srcRel: string): string[] {
  const root = join(SRC_ROOT, srcRel);
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'ratchetDeclarations.ts')
    .map((f) => readFileSync(join(root, f), 'utf8'));
}

export async function collectFeatureRatchetDeclarations(): Promise<CollectedRatchetDeclarations[]> {
  const out: CollectedRatchetDeclarations[] = [];
  for (const root of featureSourceRoots()) {
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const file = join(root, dir.name, 'ratchetDeclarations.ts');
      if (!existsSync(file)) continue;
      const mod = (await import(file)) as { ratchetDeclarations?: FeatureRatchetDeclarations };
      if (!mod.ratchetDeclarations) throw new Error(`${file} must export \`ratchetDeclarations\` (ADR 1031 P2)`);
      out.push({
        featureDir: dir.name,
        srcRel: relative(SRC_ROOT, join(root, dir.name)).split(sep).join('/'),
        origin: root === ADOPTER_FEATURES_ROOT ? 'adopter' : 'first-party',
        declarations: mod.ratchetDeclarations,
      });
    }
  }
  return out;
}
