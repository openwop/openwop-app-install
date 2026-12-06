/**
 * ADR 1211 D6 — the asset-owner reference registry, a LEAF module (no imports).
 *
 * It lives apart from `assetOwnerBackfill.ts` because its registrants run at
 * module load (`canvasSurface.ts` registers at top level), and the backfill sits
 * in an import cycle with them: with the Map declared in the backfill module, a
 * load that reached `canvasSurface` first threw "Cannot access 'refSources'
 * before initialization" (TDZ) and took down every importer. A module with no
 * imports is always evaluated before anything that imports it.
 */

/** One reference a record makes to an asset token, with the record's owner. */
export interface AssetOwnerRef { token: string; orgId: string; ownerSubject?: { kind: string; id: string } }
/** Every asset token the records of `tenantId` show, with each record's owner. */
export type AssetOwnerRefSource = (tenantId: string) => AsyncIterable<AssetOwnerRef>;

const refSources = new Map<string, AssetOwnerRefSource>();

/**
 * ADR 1211 D6 (as corrected for DeckTalk F3) — THE seam through which a feature or
 * an adopter tells the backfill which org (and host project) a pre-ADR byte row
 * belongs to, for bytes its own records show. Documents and canvases register
 * here; so does an adopter whose bytes live in its own stores. A name registers
 * once (registering it again replaces it). Only `kind: 'project'` owner subjects
 * are used; any other kind contributes its org only.
 */
export function registerAssetOwnerRefSource(name: string, source: AssetOwnerRefSource): void {
  refSources.set(name, source);
}

/** Test seam. */
export function __unregisterAssetOwnerRefSource(name: string): void { refSources.delete(name); }

/** The registered sources, in registration order (the backfill's read). */
export function assetOwnerRefSources(): IterableIterator<[string, AssetOwnerRefSource]> { return refSources.entries(); }
