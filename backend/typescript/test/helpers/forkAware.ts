/**
 * ADR 1241 G4 fork overlay (2026-12-20) — the fork-aware forms of the assertions
 * the core-shrink tests make about "this tree".
 *
 * These tests ship in the white-label bundle, so every fork runs them on its own
 * tree. Several pinned upstream facts ("this tree has no fork signal", "default
 * generates nothing", "exactly these seeders"), and every fork went red on sync
 * (KickTodo: 27 tests in 9 files, `.git/probes/core-review/FORK-BREAKAGE.md`).
 *
 * The rule: on upstream (no fork signal) each helper makes EXACTLY the old
 * assertion. On a fork it makes the strongest assertion that is still true there,
 * never a skip that reads as a pass:
 *  - "default generates nothing" → a fork's default excludes exactly the ids its
 *    adopter-owned overlay lists (`distributions/adopter/default-exclude.json`),
 *    and nothing else;
 *  - "reads as upstream" → the evidence is exactly the adopter signal paths that
 *    exist (plus any `<dir>/upstream.json` pin), recomputed independently here.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect } from 'vitest';
import { ADOPTER_SIGNAL_PATHS, forkSignal, upstreamPins } from '../../../../scripts/lib/fork-signal.mjs';
import { featureBuildDeps, loadForkDefaultExcludes } from '../../../../scripts/gen-distribution.mjs';
import { scanTree } from '../../../../scripts/lib/distribution-import-closure.mjs';
import { adopterDependsOn } from '../../scripts/gen-adopter-features.mjs';

export const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/** Fork evidence for this tree (empty on openwop-app). */
export const FORK_EVIDENCE: string[] = forkSignal(REPO_ROOT);
export const IS_FORK = FORK_EVIDENCE.length > 0;

/** The ids this tree's fork overlay makes `default` exclude, sorted ([] upstream). */
export function forkDefaultExcludeIds(): string[] {
  return Object.keys(loadForkDefaultExcludes()?.exclude ?? {}).sort();
}

/** "the default distribution generates nothing" (upstream), fork-aware. */
export function expectStockDefault(r: { generated: boolean; excludedBackend?: string[]; excludedFrontend?: string[] }): void {
  const overlay = forkDefaultExcludeIds();
  if (!IS_FORK || overlay.length === 0) {
    expect(r.generated, 'the default distribution generates nothing: the checked-in registries are the build').toBe(false);
    return;
  }
  expect(r.generated, `fork (${FORK_EVIDENCE.join(', ')}): default drops its overlay's steward-only ids`).toBe(true);
  const dropped = [...new Set([...(r.excludedBackend ?? []), ...(r.excludedFrontend ?? [])])].sort();
  expect(dropped, 'a fork\'s default drops exactly its overlay ids, nothing else').toEqual(overlay);
}

/** "openwop-app reads as upstream" (upstream), fork-aware: on a fork the evidence
 *  must be exactly the adopter signal paths present plus the recorded pins. */
export function expectReadsAsUpstreamOrNamedFork(root: string = REPO_ROOT): void {
  const evidence = forkSignal(root);
  if (!IS_FORK) {
    expect(evidence, 'openwop-app has no adopter path and no upstream pin').toEqual([]);
    return;
  }
  const expected = [
    ...ADOPTER_SIGNAL_PATHS.filter((p) => existsSync(join(root, p))),
    ...upstreamPins(root).map((p) => p.file),
  ];
  expect(evidence.length, 'a fork shows at least one adopter path').toBeGreaterThan(0);
  expect(evidence).toEqual(expected);
}

// ── 2026-12-20 sweep (KickTodo 9c546ec67, ~22 backend files red on a fork) ─────────

/** Generated, gitignored registries (gen-distribution `*.distribution.ts(x)`). They ARE the
 *  registry, filtered: a fork's default build rewrites them on every build (the overlay), so
 *  an importer scan must give them the registry's allowance, never count them as importers. */
export const GENERATED_REGISTRY = /\.distribution\.tsx?$/;

/** The default file filter of the U1 importer scans: sources, not tests. */
const SOURCE_FILE = (name: string): boolean => /\.(ts|tsx|mts|mjs)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name);

/**
 * The ONE file walk for "who imports this package" (U1) scans in backend tests. It skips:
 *  - generated `*.distribution.ts(x)` registries (see GENERATED_REGISTRY);
 *  - a fork's own code, the top-level `<root>/adopter` (ADR 1031 P3): an adopter import
 *    is the fork's, and generation's import closure already checks it for the fork's
 *    own manifests;
 *  - `skipDirs` (default `__tests__` and `node_modules`), and files `file` rejects.
 * On a clean upstream checkout neither of the first two exists, so every scan is the old one.
 */
export function firstPartySources(
  root: string,
  opts: { file?: (name: string) => boolean; skipDirs?: readonly string[] } = {},
): string[] {
  const keep = opts.file ?? SOURCE_FILE;
  const skip = new Set(opts.skipDirs ?? ['__tests__', 'node_modules']);
  const adopter = resolve(root, 'adopter');
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir)) {
      if (skip.has(e)) continue;
      const p = join(dir, e);
      if (statSync(p).isDirectory()) { if (resolve(p) !== adopter) walk(p); }
      else if (keep(e) && !GENERATED_REGISTRY.test(e)) out.push(p);
    }
  };
  walk(root);
  return out;
}

/** A test's temp include/exclude manifest is an upstream PROOF (`proofOnly`): a fork's own
 *  features stay out of both closures (#7146). Every temp manifest goes through this. */
export function proofManifest<T extends Record<string, unknown>>(manifest: T): T & { proofOnly: true } {
  return { ...manifest, proofOnly: true };
}

/**
 * For a temp manifest that must be DEPLOYABLE (not proofOnly, so it can carry a shipped
 * ledger: q5): drop from `exclude` every feature the fork's own code needs, so the
 * fork's adopter features keep their dependsOn and import closures. That is each
 * adopter `dependsOn` target and each first-party package adopter code imports, plus
 * their own first-party build deps, transitively. Upstream has no adopter code, so the
 * list comes back unchanged.
 */
export function forkSafeExclude(exclude: readonly string[]): string[] {
  const BE = join(REPO_ROOT, 'backend/typescript');
  const need = new Set<string>(Object.values(adopterDependsOn(BE)).flat());
  if (IS_FORK) for (const e of scanTree(REPO_ROOT)) if (e.adopter) need.add(e.target);
  if (need.size === 0) return [...exclude];
  const depsOf = (id: string): string[] => {
    const f = join(BE, 'src/features', id, 'feature.ts');
    return existsSync(f) ? featureBuildDeps(readFileSync(f, 'utf8')) : [];
  };
  const stack = [...need];
  while (stack.length > 0) for (const d of depsOf(stack.pop()!)) if (!need.has(d)) { need.add(d); stack.push(d); }
  return exclude.filter((id) => !need.has(id));
}

/**
 * Upstream's snapshot of a served document ⊆ the fork's served document (S6): every key
 * upstream advertises is still there with the same value; a fork may only ADD (its own
 * artifact types, nodes). Arrays: every upstream element is present. On upstream the
 * caller compares the snapshot byte for byte instead.
 */
export function expectAdvertCovers(upstream: unknown, served: unknown, path = '$'): void {
  if (Array.isArray(upstream)) {
    expect(Array.isArray(served), `${path} is an array upstream`).toBe(true);
    const have = (served as unknown[]).map((x) => JSON.stringify(x));
    for (const [i, el] of upstream.entries()) expect(have, `${path}[${i}] is advertised upstream`).toContain(JSON.stringify(el));
  } else if (upstream && typeof upstream === 'object') {
    expect(served && typeof served === 'object' && !Array.isArray(served), `${path} is an object upstream`).toBe(true);
    for (const [k, v] of Object.entries(upstream)) {
      expect(Object.hasOwn(served as object, k), `${path}.${k} is advertised upstream`).toBe(true);
      expectAdvertCovers(v, (served as Record<string, unknown>)[k], `${path}.${k}`);
    }
  } else {
    expect(served, path).toEqual(upstream);
  }
}

/** True when this tree carries the steward lane (`backend/typescript/test/steward/`); the
 *  white-label zip strips it, so a fork does not. */
export const HAS_STEWARD_LANE = existsSync(join(REPO_ROOT, 'backend/typescript/test/steward'));
