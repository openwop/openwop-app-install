// Types for scripts/draft-collection-declarations.mjs (ADR 1217 D5 / P3), for the tests that import it.
export const DRAFT_REL: string;
export interface DraftEntry { namespace: string; declared: boolean; owner: string; indexed: boolean; registered?: false }
export function renderDraft(entries: readonly DraftEntry[], adopterFeatureIds?: readonly string[]): string;
export function adopterFeatureIds(pkgRoot?: string): string[];
export function writeDraft(entries: readonly DraftEntry[], pkgRoot?: string): { file: string | null; drafted: number };
