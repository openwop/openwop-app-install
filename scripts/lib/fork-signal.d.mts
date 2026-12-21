/** Types for scripts/lib/fork-signal.mjs (ADR 1241 Q18 / ADR 0630 P3; consumed by backend tests). */
export const ADOPTER_SIGNAL_PATHS: string[];
export const DEFAULT_EXCLUDE_OVERLAY: string;
export function upstreamPins(root: string): Array<{ file: string; commit: string }>;
export function forkSignal(root: string): string[];
