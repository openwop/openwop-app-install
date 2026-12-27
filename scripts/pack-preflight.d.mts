// Types for pack-preflight.mjs (ADR 1217 D1 / P6), for the TypeScript tests that import it.
export const TIERS: readonly string[];
export interface PackRequirements {
  requirements: Record<string, { levels: Record<string, 'none' | 'recommended' | 'required'> }>;
  packs: Record<string, { defaultTier: string; sets: Record<string, string>; where: Record<string, string> }>;
}
export interface PreflightRow { id: string; level: string; status: 'ok' | 'missing' | 'manual' | 'skip'; message: string }
export function loadRequirements(path?: string): PackRequirements;
export function parseEnvFile(text: string): Record<string, string>;
export function recoveryTierErrors(env: Record<string, string | undefined>): string[];
export function preflight(opts: { pack: string; tier?: string; env: Record<string, string>; requirements?: PackRequirements }): { tier: string; rows: PreflightRow[]; exitCode: 0 | 1 };
export function format(r: { pack: string; tier: string; rows: PreflightRow[]; exitCode: number }): string;
export function parseArgs(argv: string[]): { pack?: string; tier?: string; envFile?: string; help?: boolean };
export class UsageError extends Error {}
