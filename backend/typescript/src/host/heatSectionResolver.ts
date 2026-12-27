/**
 * ADR 0951 P1 — names for the section ids a heat map counted. Heat rows hold the
 * stored `sectionId` only; the heading belongs to the page, which the cms feature
 * owns. The slot lives in the host so that neither feature imports the other (ADR
 * 1106 D4): cms registers a resolver at boot and analytics reads through it.
 *
 * A name is an aid: with no resolver, or when the page read fails, the heat map
 * still answers and the caller shows the id.
 *
 * ADR 1279 (BEH-09) — the same slot also answers which versions of a page are
 * stored, so the heat intake keeps a batch's version only when the page really had
 * it, and the viewer can draw a version's own layout. `version` on a section read
 * names that version's sections and places instead of the live page's.
 */
import { createLogger } from '../observability/logger.js';

const log = createLogger('feature.analytics.heatSections');

export interface HeatSectionLabel {
  id: string;
  /** The CMS section type (`hero`, `columns`, …). */
  type: string;
  /** The section's heading, or `''` when it has none. */
  heading: string;
  /** 1-based place on the page now; absent for a section no longer on it. */
  position?: number;
}

export type HeatSectionResolver = (tenantId: string, orgId: string, pageKey: string, ids: readonly string[], version?: number) => Promise<HeatSectionLabel[]>;

/** ADR 1279 — one stored version of the page a heat key names. */
export interface HeatPageVersion {
  version: number;
  /** The CMS version row, for reading its sections (`…/pages/:pageId/versions/:versionId`). */
  versionId: string;
  /** When it went live; absent for a version that was only submitted (an experiment variant). */
  publishedAt?: string;
}
export interface HeatPageVersions { pageId: string; versions: HeatPageVersion[] }
export type HeatPageVersionsResolver = (tenantId: string, orgId: string, pageKey: string) => Promise<HeatPageVersions | null>;

let resolver: HeatSectionResolver | null = null;
let versionsResolver: HeatPageVersionsResolver | null = null;

/** Called once from the cms feature's boot path. Last registration wins. */
export function registerHeatSectionResolver(fn: HeatSectionResolver): void {
  resolver = fn;
}

export async function resolveHeatSections(tenantId: string, orgId: string, pageKey: string, ids: readonly string[], version?: number): Promise<HeatSectionLabel[]> {
  if (!resolver || ids.length === 0) return [];
  try {
    return await resolver(tenantId, orgId, pageKey, ids, version);
  } catch (e) {
    log.warn('heat_section_labels_unavailable', { tenantId, orgId, error: e instanceof Error ? e.name : 'unknown' });
    return [];
  }
}

/** ADR 1279 — called once from the cms feature's boot path. Last registration wins. */
export function registerHeatPageVersions(fn: HeatPageVersionsResolver): void {
  versionsResolver = fn;
  versionCache.clear();
}

/** The page's stored versions, or null with no resolver, no such page, or a failed read. */
export async function heatPageVersions(tenantId: string, orgId: string, pageKey: string): Promise<HeatPageVersions | null> {
  if (!versionsResolver) return null;
  try {
    return await versionsResolver(tenantId, orgId, pageKey);
  } catch (e) {
    log.warn('heat_page_versions_unavailable', { tenantId, orgId, error: e instanceof Error ? e.name : 'unknown' });
    return null;
  }
}

/** The intake asks this on every batch, so the answer is held for a minute per page.
 *  A batch naming a version newer than any held re-reads after 5 s, so a new publish
 *  is known within seconds; an older unknown number waits out the minute. Until known,
 *  a batch is kept without a version, never under a wrong one. Bounded: the oldest
 *  entry goes. */
const VERSION_CACHE_MS = 60_000;
/** A miss on a version NEWER than any the cache holds re-reads early, at most this
 *  often per page: a page publishes (or, with every live edit kept, edits) and its
 *  first visitors name a version the cached set predates. Bounded, so a forged high
 *  number costs at most one read per page per window. */
const VERSION_NEWER_RECHECK_MS = 5_000;
const VERSION_CACHE_MAX = 2_000;
const versionCache = new Map<string, { at: number; versions: ReadonlySet<number>; max: number }>();

export async function heatVersionKnown(tenantId: string, orgId: string, pageKey: string, version: number, now: number = Date.now()): Promise<boolean> {
  if (!versionsResolver) return false;
  const key = `${tenantId}\u0000${orgId}\u0000${pageKey}`;
  let hit = versionCache.get(key);
  const stale = !hit || now - hit.at > VERSION_CACHE_MS
    || (!hit.versions.has(version) && version > hit.max && now - hit.at > VERSION_NEWER_RECHECK_MS);
  if (stale) {
    const found = await heatPageVersions(tenantId, orgId, pageKey);
    const nums = (found?.versions ?? []).map((v) => v.version);
    hit = { at: now, versions: new Set(nums), max: nums.length ? Math.max(...nums) : 0 };
    versionCache.delete(key);
    if (versionCache.size >= VERSION_CACHE_MAX) versionCache.delete(versionCache.keys().next().value as string);
    versionCache.set(key, hit);
  }
  return hit!.versions.has(version);
}

export function __resetHeatVersionCacheForTests(): void { versionCache.clear(); }
