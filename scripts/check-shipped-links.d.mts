// Types for check-shipped-links.mjs (ADR 1217 D7 / P4), for the TypeScript tests that import it.
export const OPERATOR_DOCS: readonly string[];
export const ACTION_SOURCES: readonly string[];
export function operatorDocs(root: string): string[];
export function checkShippedLinks(root: string, opts?: { stripped?: readonly string[] }): string[];
