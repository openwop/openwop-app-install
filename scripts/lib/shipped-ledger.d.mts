/** Types for scripts/lib/shipped-ledger.mjs (ADR 1241 Q5; consumed by backend tests). */
export const LEDGER_DIR: string;

export interface ShippedLedger {
  distribution: string;
  features: Set<string>;
  log: Array<{ recorded: string; commit?: string | null; added: string[] }>;
  raw: unknown;
}

export function ledgerPathFor(manifestPath: string): string;
export function parseLedger(text: string, name: string, where?: string): ShippedLedger;
export function readLedger(manifestPath: string, name: string): ShippedLedger | null;
export function ledgerRemovals(baseText: string | null, head: ShippedLedger, name: string): string[];
export function ledgerTextAtRef(repoRoot: string, name: string, ref: string): string | null | undefined;
export function isRoutesModule(file: string): boolean;
export function closureInside(entry: string, featureDir: string): { files: Set<string>; outside: Set<string> };
export function retentionPlan(pkgRoot: string, dir: string): {
  dir: string;
  entry: string | null;
  registering: string[];
  unreached: string[];
  problems: string[];
};
