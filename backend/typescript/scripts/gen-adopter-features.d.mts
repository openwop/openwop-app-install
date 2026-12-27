/** Types for scripts/gen-adopter-features.mjs (ADR 1031; consumed by tests and vitest.config.ts). */
export const ADOPTER_FEATURE_ID_RE: RegExp;
export const GENERATED_FEATURES_REL: string;
export const GENERATED_PINS_REL: string;
export const GENERATED_FILM_SCENES_REL: string;
export const ADOPTER_FILM_SCENES_REL: string;
export function scanAdopterFilmDescriptors(pkgRoot?: string): Array<{ path: string; importPath: string }>;
export function renderFilmScenesModule(descriptors: Array<{ path: string; importPath: string }>, featureDirs?: string[]): string;
export const ADOPTER_FEATURES_REL: string;
export const ADOPTER_PACK_PINS_REL: string;
export const ADOPTER_DECLARATIONS_REL: string;
export function hasAdopterDeclarations(pkgRoot?: string): boolean;
export function adopterExportName(id: string): string;
export function scanAdopterBackendFeatures(pkgRoot?: string): Array<{ id: string; exportName: string; importPath: string }>;
export function hasAdopterPackPins(pkgRoot?: string): boolean;
export function adopterDependsOn(pkgRoot?: string): Record<string, string[]>;
export function renderFeaturesModule(features: Array<{ id: string; exportName: string; importPath: string }>, opts?: { withDeclarations?: boolean }): string;
export function renderPinsModule(withPins: boolean): string;
export function generateAdopterFeatures(opts?: { pkgRoot?: string; write?: boolean }): {
  features: string[];
  withPins: boolean;
  withDeclarations: boolean;
  filmDescriptors: string[];
  featuresSource: string;
  pinsSource: string;
  filmScenesSource: string;
  changed: boolean;
};
