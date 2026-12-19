/**
 * ADR 0951 P1 — names for the section ids a heat map counted. Heat rows hold the
 * stored `sectionId` only; the heading belongs to the page, which the cms feature
 * owns. The slot lives in the host so that neither feature imports the other (ADR
 * 1106 D4): cms registers a resolver at boot and analytics reads through it.
 *
 * A name is an aid: with no resolver, or when the page read fails, the heat map
 * still answers and the caller shows the id.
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

export type HeatSectionResolver = (tenantId: string, orgId: string, pageKey: string, ids: readonly string[]) => Promise<HeatSectionLabel[]>;

let resolver: HeatSectionResolver | null = null;

/** Called once from the cms feature's boot path. Last registration wins. */
export function registerHeatSectionResolver(fn: HeatSectionResolver): void {
  resolver = fn;
}

export async function resolveHeatSections(tenantId: string, orgId: string, pageKey: string, ids: readonly string[]): Promise<HeatSectionLabel[]> {
  if (!resolver || ids.length === 0) return [];
  try {
    return await resolver(tenantId, orgId, pageKey, ids);
  } catch (e) {
    log.warn('heat_section_labels_unavailable', { tenantId, orgId, error: e instanceof Error ? e.name : 'unknown' });
    return [];
  }
}
