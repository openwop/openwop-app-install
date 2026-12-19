/** Types for scripts/lib/subject-eraser-exclusions.mjs (consumed by build.mjs and backend tests). */
import type { BuildOptions, Metafile } from 'esbuild';

export interface FeatureEraserRegistration { id: string; file: string; dir: string; definedIn: string | null }

export function featureEraserRegistrations(pkgRoot: string): FeatureEraserRegistration[];
export function definedInOwnFeature(r: FeatureEraserRegistration): boolean;
export function bundledFiles(metafile: Metafile, absWorkingDir: string, pkgRoot: string): Set<string>;
export function excludableErasers(bundled: ReadonlySet<string>, registrations: readonly FeatureEraserRegistration[]): string[];
export function exclusionsModuleSource(ids: readonly string[], distribution: string): string;
export function backendBundleOptions(pkgRoot: string, opts?: { registrySource?: string; exclusionsSource?: string }): BuildOptions;
