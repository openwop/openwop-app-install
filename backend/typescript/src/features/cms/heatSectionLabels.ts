/**
 * ADR 0951 P1 — tells the heat map which section an id is (see
 * `host/heatSectionResolver.ts`). The page's live sections answer first, and
 * EVERY live section is returned, asked for or not, each with its place on the
 * page: a section nobody spent time on has no heat row, and the map can only say
 * so if it knows the section exists (Campaign Studio BEH-03). Ids the live page
 * does not hold (an experiment variant's section, or one since removed) are
 * looked up in the page's version history, newest first.
 *
 * ADR 1279 (BEH-09) — asked for one version, the sections and places are that
 * version's (the layout visitors of that version saw), and the page's stored
 * versions are listed for the heat intake and the viewer.
 */
import { registerHeatPageVersions, registerHeatSectionResolver, type HeatPageVersions, type HeatSectionLabel } from '../../host/heatSectionResolver.js';
import { getPublishedBySlug, listPages, listVersionSummaries, listVersions, resolveSharedRefs, type Page, type Section } from './cmsService.js';

const HEADING_MAX = 120;

function labelOf(s: Section, position?: number): HeatSectionLabel {
  const heading = s.data.heading;
  return {
    id: s.sectionId,
    type: s.type,
    heading: typeof heading === 'string' && s.type !== 'fields' ? heading.trim().slice(0, HEADING_MAX) : '',
    ...(position !== undefined ? { position } : {}),
  };
}

/** The page a heat page key names: its slug, or `/` for the home page. A page
 *  unpublished since it was measured still names its sections. */
async function pageOf(tenantId: string, orgId: string, pageKey: string): Promise<Page | null> {
  const slug = pageKey.replace(/^\/+/, '') || 'home';
  const live = await getPublishedBySlug(tenantId, orgId, slug);
  if (live) return live.page;
  const any = (await listPages(tenantId, orgId)).find((p) => p.slug === slug);
  return any ? resolveSharedRefs(any) : null;
}

export async function labelHeatSections(tenantId: string, orgId: string, pageKey: string, ids: readonly string[], version?: number): Promise<HeatSectionLabel[]> {
  const page = await pageOf(tenantId, orgId, pageKey);
  if (!page) return [];
  const wanted = new Set(ids);
  const out: HeatSectionLabel[] = [];
  const take = (s: Section, position?: number): void => {
    if (wanted.delete(s.sectionId)) out.push(labelOf(s, position));
  };
  // ADR 1279 — that version's layout gives the places; a version no longer stored
  // falls back to the live page (the viewer says the layout is gone).
  const shown = version !== undefined
    ? (await listVersions(tenantId, orgId, page.pageId)).find((v) => v.version === version)?.snapshot.sections ?? page.sections
    : page.sections;
  shown.forEach((s, i) => { wanted.delete(s.sectionId); out.push(labelOf(s, i + 1)); });
  // Only a stored section id can be in the history; an author's element id cannot.
  if ([...wanted].some((id) => id.startsWith('sec:'))) {
    for (const v of await listVersions(tenantId, orgId, page.pageId)) v.snapshot.sections.forEach((s) => take(s));
  }
  return out;
}

/** ADR 1279 — the page's stored versions, newest first, one entry per version
 *  number. A version only submitted (an experiment variant's) has no `publishedAt`. */
export async function heatPageVersionsOf(tenantId: string, orgId: string, pageKey: string): Promise<HeatPageVersions | null> {
  const page = await pageOf(tenantId, orgId, pageKey);
  if (!page) return null;
  const seen = new Set<number>();
  const versions: HeatPageVersions['versions'] = [];
  for (const v of await listVersionSummaries(tenantId, orgId, page.pageId)) {
    if (v.origin === 'agent' || seen.has(v.version)) continue; // ADR 1368 — kept for undo; readers never saw it as such
    seen.add(v.version);
    versions.push({ version: v.version, versionId: v.versionId, ...(v.origin !== 'submit' ? { publishedAt: v.publishedAt } : {}) });
  }
  return { pageId: page.pageId, versions: versions.sort((a, b) => b.version - a.version) };
}

export function registerCmsHeatSectionResolver(): void {
  registerHeatSectionResolver(labelHeatSections);
  registerHeatPageVersions(heatPageVersionsOf);
}
