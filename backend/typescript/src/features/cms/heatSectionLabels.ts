/**
 * ADR 0951 P1 — tells the heat map which section an id is (see
 * `host/heatSectionResolver.ts`). The page's live sections answer first, and
 * EVERY live section is returned, asked for or not, each with its place on the
 * page: a section nobody spent time on has no heat row, and the map can only say
 * so if it knows the section exists (Campaign Studio BEH-03). Ids the live page
 * does not hold (an experiment variant's section, or one since removed) are
 * looked up in the page's version history, newest first.
 */
import { registerHeatSectionResolver, type HeatSectionLabel } from '../../host/heatSectionResolver.js';
import { getPublishedBySlug, listPages, listVersions, resolveSharedRefs, type Page, type Section } from './cmsService.js';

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

export async function labelHeatSections(tenantId: string, orgId: string, pageKey: string, ids: readonly string[]): Promise<HeatSectionLabel[]> {
  const page = await pageOf(tenantId, orgId, pageKey);
  if (!page) return [];
  const wanted = new Set(ids);
  const out: HeatSectionLabel[] = [];
  const take = (s: Section, position?: number): void => {
    if (wanted.delete(s.sectionId)) out.push(labelOf(s, position));
  };
  page.sections.forEach((s, i) => { wanted.delete(s.sectionId); out.push(labelOf(s, i + 1)); });
  // Only a stored section id can be in the history; an author's element id cannot.
  if ([...wanted].some((id) => id.startsWith('sec:'))) {
    for (const v of await listVersions(tenantId, orgId, page.pageId)) v.snapshot.sections.forEach((s) => take(s));
  }
  return out;
}

export function registerCmsHeatSectionResolver(): void {
  registerHeatSectionResolver(labelHeatSections);
}
