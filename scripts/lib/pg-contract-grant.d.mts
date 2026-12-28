/** Types for scripts/lib/pg-contract-grant.mjs (ADR 1169 F6, decision 2026-12-20; ADR 1374; consumed by backend tests). */

export type ContractGrant = 'all' | number;
export interface DeclaredKind {
  kind: 'expand' | 'contract';
  expands: { family: 'postgres' | 'app'; version: number } | null;
  /** ADR 1374: the earlier Postgres steps declared with `after=pg:N` (NaN for an unreadable part). */
  after: number[];
}

export function pgEntries(src: string): Map<number, string>;
export function declaredKind(text: string): DeclaredKind | null;
export function pgContracts(src: string): Map<number, number | null>;
export function pgAfter(src: string): Map<number, number[]>;
export function stepDeps(version: number, contracts: Map<number, number | null>, after: Map<number, number[]>): number[];
export function parseContractGrant(raw: string | undefined | null): { grant: ContractGrant; invalid?: string };
export function grantAllows(grant: ContractGrant, version: number): boolean;
export function pgReached(src: string, grant: ContractGrant, from?: number, pendingFrom?: number[]): { reached: number; deferred: number | null; pending: number[]; latest: number };
export function touchedObjects(text: string): Set<string> | null;
