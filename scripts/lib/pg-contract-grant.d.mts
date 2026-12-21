/** Types for scripts/lib/pg-contract-grant.mjs (ADR 1169 F6, decision 2026-12-20; consumed by backend tests). */

export type ContractGrant = 'all' | number;
export interface DeclaredKind {
  kind: 'expand' | 'contract';
  expands: { family: 'postgres' | 'app'; version: number } | null;
}

export function pgEntries(src: string): Map<number, string>;
export function declaredKind(text: string): DeclaredKind | null;
export function pgContracts(src: string): Map<number, number | null>;
export function parseContractGrant(raw: string | undefined | null): { grant: ContractGrant; invalid?: string };
export function grantAllows(grant: ContractGrant, version: number): boolean;
export function pgReached(src: string, grant: ContractGrant, from?: number): { reached: number; deferred: number | null; latest: number };
