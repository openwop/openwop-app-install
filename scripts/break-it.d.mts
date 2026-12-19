/**
 * Types for `break-it.mjs` (ADR 1216 D4), so `test/adr1216-break-it-ledger`
 * imports the runner's verdict rules under `tsc --noEmit`.
 */
export interface TestSummary {
  report: boolean;
  exit: number | null;
  passed: number;
  failed: number;
  skipped: number;
  loadError: boolean;
  failingCases: string[];
  /** pg-live: a skipped case makes the control red. */
  strict?: boolean;
}
export type Outcome = 'red' | 'red-off-case' | 'green-under-sabotage' | 'control-red' | 'patch-stale';
export function controlGreen(control: TestSummary): boolean;
export function verdict(control: TestSummary, sabotaged: TestSummary | null, caseName: string): Outcome;
export function patchPaths(patchFile: string, cwd?: string): string[];
export const TEST_PATH: RegExp;
export function outsideGuards(paths: string[], guards: string[]): string[];
export function patchProblems(row: { id: string; sabotage: string; guards: string[] }, cwd?: string): string[];
