/**
 * Docs workflow surface (ADR 0392 Phase 3) — `ctx.features.docs`, the scope-bound
 * seam the docs MCP nodes read through (the notebooks/marketplace precedent; a
 * node never touches kbService directly). Search is TENANT-WIDE over the
 * tenant's managed `docs` collections (no site-org assumption); a KB hit's
 * documentId is the CMS page id, resolved back to the public `/docs/<slug>` URL.
 */
import type { FeatureSurfaceBuilder } from '../../host/featureSurfaces.js';
import type { SubjectCaller } from '../../host/subjectAccess.js';
import { listAllTenantCollections, tenantRetrieve } from '../kb/kbService.js';
import { getPage, getPublishedBySlug } from '../cms/cmsService.js';
import { flattenSections } from './docsKnowledgeService.js';

const docsUrl = (slug: string): string => `/docs/${slug}`;

/** The tenant's managed docs collections (id + owning org), for search + slug
 *  resolution across however many orgs the tenant authored docs in. */
async function docsCollections(tenantId: string, caller: SubjectCaller): Promise<Array<{ collectionId: string; orgId: string }>> {
  return (await listAllTenantCollections(tenantId, caller))
    .filter((c) => c.managed === 'docs')
    .map((c) => ({ collectionId: c.collectionId, orgId: c.orgId }))
    // Grade-pass D10: deterministic org order so a same-slug page in two docs
    // orgs always resolves to the SAME one (lowest orgId), never list-order luck.
    .sort((a, b) => a.orgId.localeCompare(b.orgId));
}

/** A docs read scope: the tenant, the docs KB collections search may read, and
 *  the orgs `get` may resolve a slug in. The tenant surface fills it from the
 *  caller's tenant; the anonymous MCP lane (`publicDocsMcp.ts`) fills it from the
 *  public site org alone (ADR 0557 revision). ONE implementation of search + get
 *  serves both, so the two lanes cannot drift in what "a published doc" means. */
export interface DocsReadScope {
  tenantId: string;
  collections: Array<{ collectionId: string; orgId: string }>;
  orgIds: string[];
  caller: SubjectCaller;
}

/** Ranked docs hits for a query — title, snippet, /docs URL, score.
 *  NOTE (grade pass D9): results index/return the BASE-LOCALE text only — the
 *  docs→KB sync embeds `flattenSections` base data (no locale overlays), and
 *  there is no locale parameter on these tools. */
export async function searchDocs(scope: DocsReadScope, args: Record<string, unknown>): Promise<{ hits: Array<{ title: string; snippet: string; url: string; score: number }> }> {
  const query = typeof args.query === 'string' ? args.query : '';
  const limit = Math.min(20, Math.max(1, typeof args.limit === 'number' ? args.limit : 8));
  if (!query.trim()) return { hits: [] };
  const { tenantId, collections, caller } = scope;
  if (collections.length === 0) return { hits: [] };
  const collectionIds = collections.map((c) => c.collectionId);
  const result = await tenantRetrieve(tenantId, { query, collectionIds, resultLimit: limit }, caller);
  const chunks = result?.chunks ?? [];
  // documentId (=pageId) → slug, resolved per hit (bounded to `limit`, cached).
  const slugByPage = new Map<string, string>();
  const hits: Array<{ title: string; snippet: string; url: string; score: number }> = [];
  const seen = new Set<string>();
  for (const c of chunks) {
    const pageId = c.assetId;
    if (!pageId || seen.has(pageId)) continue;
    seen.add(pageId);
    let slug = slugByPage.get(pageId);
    if (slug === undefined) {
      const found = await resolvePageAcross(tenantId, collections, pageId);
      slug = found?.slug ?? '';
      slugByPage.set(pageId, slug);
    }
    if (!slug) continue; // page gone/unpublished — don't surface a dead hit
    hits.push({ title: c.documentTitle ?? '', snippet: c.content.slice(0, 320), url: docsUrl(slug), score: c.relevanceScore });
  }
  return { hits };
}

/** One published doc by slug — title, full text (BASE locale — see search
 *  note), /docs URL. */
export async function getDoc(scope: DocsReadScope, args: Record<string, unknown>): Promise<{ doc: { slug: string; title: string; text: string; url: string } | null }> {
  const slug = typeof args.slug === 'string' ? args.slug : '';
  if (!slug) return { doc: null };
  for (const orgId of scope.orgIds) {
    const hit = await getPublishedBySlug(scope.tenantId, orgId, slug);
    if (hit && hit.page.collection === 'docs') {
      return { doc: { slug: hit.page.slug, title: hit.page.title, text: flattenSections(hit.page), url: docsUrl(hit.page.slug) } };
    }
  }
  return { doc: null };
}

/** The docs collections of `tenantId`, as a read scope. `onlyOrg` narrows it to
 *  one org (the public site org); unset, every docs org of the tenant. */
export async function docsReadScope(tenantId: string, caller: SubjectCaller, onlyOrg?: string): Promise<DocsReadScope> {
  const collections = (await docsCollections(tenantId, caller)).filter((c) => onlyOrg === undefined || c.orgId === onlyOrg);
  // `get` resolves in the narrowed org even before its KB collection exists:
  // a published doc is public whether or not the search index has caught up.
  const orgIds = onlyOrg === undefined ? collections.map((c) => c.orgId) : [onlyOrg];
  return { tenantId, collections, orgIds, caller };
}

export const buildDocsSurface: FeatureSurfaceBuilder = (scope) => {
  // KBC-1 (ADR 0643 D2 precondition) — the run's acting human, absent for a
  // system run, passed to the KB service exactly as `ctx.features.kb` does.
  // Docs collections are `managed:'docs'` and never subject-bound, so this
  // changes nothing today; it is here so the ONE lane the precondition names
  // ("`docs/surface.ts` reads straight past it") is gated by construction rather
  // than by a filter someone could widen.
  const caller: SubjectCaller = { ...(scope.actingUserId ? { subject: scope.actingUserId } : {}) };
  return {
    search: async (args: Record<string, unknown>) => searchDocs(await docsReadScope(scope.tenantId, caller), args),
    get: async (args: Record<string, unknown>) => getDoc(await docsReadScope(scope.tenantId, caller), args),
  };
};

/** Find a page id across the tenant's docs orgs (published only). */
async function resolvePageAcross(
  tenantId: string,
  collections: Array<{ collectionId: string; orgId: string }>,
  pageId: string,
): Promise<{ slug: string } | null> {
  for (const { orgId } of collections) {
    const page = await getPage(tenantId, orgId, pageId);
    if (page && page.status === 'published' && page.collection === 'docs') return { slug: page.slug };
  }
  return null;
}
