/** Types for `ratchet-scan.mjs` (ADR 1216 D4): the scans that seed the break-it inventory. */
export const IN_SCOPE: (adr: number) => boolean;
export const KEYWORDS: RegExp;
export interface RatchetScan { keyword: string[]; header: string[]; prose: string[]; all: string[] }
export function scanRatchets(repoRoot: string): RatchetScan;
