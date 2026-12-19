/** Types for scripts/lib/proofline-ab.mjs (ADR 1237 P2). */
export interface Verdict { file: string; pool?: string; state: string }
export interface VerdictDiff { file: string; cold: string; warm: string; warmPool?: string; kind: 'warm-hides-failure' | 'warm-leak' | 'warm-missing' }
export function readVerdicts(text: string): Map<string, Verdict>;
export function readExcludeList(text: string): Set<string>;
export function compareVerdicts(cold: Map<string, Verdict>, warm: Map<string, Verdict>, exclude?: Set<string>): { compared: number; diffs: VerdictDiff[] };
export function warmExitUnexplained(cold: Map<string, Verdict>, warm: Map<string, Verdict>, exclude: Set<string>, warmExit: number): boolean;
export function coldFailedFiles(cold: Map<string, Verdict>, exclude?: Set<string>): string[];
export function restrictTo(verdicts: Map<string, Verdict>, only: Set<string>): Map<string, Verdict>;
