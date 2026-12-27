/**
 * ADR 1366 D4 — a release seen before it goes live: the site's pages as visitors would find
 * them, and the `cms_release` share link that opens them to someone without an account.
 * `publishing/releasePreviewRoutes.ts` draws the pages.
 */
import { assetTokensInValue } from '../../host/assetServePath.js';
import type { SiteLook } from '../../host/siteBrand.js';
import { freezeLook, LOOKING } from '../../host/siteLookRelease.js';
import { ORG_SCOPED_ENTITLEMENT, registerShareResolver, shareResourceNotFound } from '../sharing/shareResolverRegistry.js';
import { listLivePages, getPage, type Page } from './cmsService.js';
import { getRelease, pageAfter, type ReleaseItemKind, type SiteRelease } from './releaseStore.js';
import { previewContentOf } from './releaseSwitch.js';

export interface PreviewPage {
  /** The page as it will be; for one that is taken down, as it is now. */
  page: Page;
  change?: ReleaseItemKind;
  /** What visitors see now, when the release changes that. */
  now?: Page;
}

/** Once it is live or undone there is nothing to preview: the site itself shows it. */
export const isPreviewable = (r: SiteRelease): boolean => !['live', 'undone', 'switching'].includes(r.state);

/** Every page visitors can open, with this release applied. Docs pages are left out: a
 *  customer's site has no door to them. */
export async function siteWithRelease(r: SiteRelease): Promise<PreviewPage[]> {
  const live = new Map((await listLivePages(r.tenantId, r.orgId)).filter((p) => p.collection !== 'docs').map((p) => [p.pageId, p]));
  const changed = await Promise.all(r.items.map(async (item): Promise<PreviewPage | null> => {
    const now = live.get(item.pageId);
    if (item.kind === 'unpublish') return now ? { page: now, now, change: item.kind } : null;
    const [stored, content] = await Promise.all([getPage(r.tenantId, r.orgId, item.pageId), previewContentOf(r, item.pageId)]);
    if (!stored || !content) return null;
    const page = pageAfter(stored, { kind: item.kind, content: { title: content.title, sections: content.sections }, by: stored.updatedBy, at: stored.updatedAt, baseVersion: stored.version });
    return { page, change: item.kind, ...(now ? { now } : {}) };
  }));
  const items = changed.filter((x): x is PreviewPage => x !== null);
  const ids = new Set(items.map((x) => x.page.pageId));
  const first = (p: Page): string => `${p.slug === 'home' ? '0' : '1'}${p.title.toLowerCase()}`;
  return [...items, ...[...live.values()].filter((p) => !ids.has(p.pageId)).map((page) => ({ page }))]
    .sort((a, b) => (first(a.page) < first(b.page) ? -1 : 1));
}

/** P5 — the look the site will have, when the release changes it. The draft until it is sent. */
export async function lookWithRelease(r: SiteRelease): Promise<SiteLook | undefined> {
  if (!r.look) return undefined;
  if (r.look.next) return r.look.next;
  const now = await freezeLook(r.tenantId, r.orgId, r.releaseId, LOOKING);
  return typeof now === 'string' ? undefined : now.next;
}

export function registerReleaseShareResolver(): void {
  registerShareResolver('cms_release', {
    toggleId: 'cms-site-releases',
    async validate(tenantId, orgId, releaseId) {
      const r = await getRelease(tenantId, orgId, releaseId);
      if (!r || !isPreviewable(r)) throw shareResourceNotFound(releaseId);
    },
    async load(tenantId, orgId, releaseId) {
      const r = await getRelease(tenantId, orgId, releaseId);
      if (!r) return null;
      if (!isPreviewable(r)) return { kind: 'cms_release', title: r.name, state: r.state };
      // The pictures of pages that are not live yet are private. The link opens them, and
      // this list is what it opens (`publicAssetTokensForLink`). The pages are read apart.
      const media = new Set((await siteWithRelease(r)).filter((x) => x.change).flatMap((x) => assetTokensInValue(x.page.sections)));
      return { kind: 'cms_release', title: r.name, state: r.state, media: [...media] };
    },
    async card(tenantId, orgId, releaseId) {
      const r = await getRelease(tenantId, orgId, releaseId);
      return r ? { title: r.name, description: r.name } : null;
    },
    entitlement: ORG_SCOPED_ENTITLEMENT,
  });
}
