/** Types for scripts/lib/firstPartyFiles.mjs (ADR 1031 P3; consumed by scripts/__tests__). */
export const ADOPTER_DIR: string;
export function isAdopterRoot(src: string, dir: string): boolean;
export function firstPartyFiles(
  root: string,
  opts?: { src?: string; file?: (full: string, name: string) => boolean; dir?: (full: string, name: string) => boolean },
): string[];
