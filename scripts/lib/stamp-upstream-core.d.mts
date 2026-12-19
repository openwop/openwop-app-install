/** Types for scripts/lib/stamp-upstream-core.mjs (ADR 1241 Q18; consumed by backend tests). */
export interface UpstreamCoreStamp {
  $doc: string;
  version: string | null;
  commit: string;
  core: string[];
  coreSha256: string;
}
export const STAMP_PATH: string;
export const STAMP_DOC: string;
export function showAt(root: string, commit: string, path: string): string | undefined;
export function coreDigest(core: string[]): string;
export function upstreamCoreStamp(root: string, commit: string): UpstreamCoreStamp;
export function verifyStamp(stamp: { core: string[]; coreSha256?: string } | undefined, core?: string[]): string[];
export function stampZip(root: string, zip: string, prefix: string): string;
