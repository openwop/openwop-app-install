/** Types for scripts/check-film-scene-pins.mjs (ADR 1208 D3a). */
export const DESCRIPTORS_REL: string;
export const MODULES_REL: string;
export function lfNormalise(source: string): string;
export function sourceSha256(source: string): string;
export function filmSceneImportIssues(source: string): string[];
export function filmScenePinIssues(root?: string): string[];
