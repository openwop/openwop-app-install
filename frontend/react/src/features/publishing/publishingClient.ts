/**
 * Publishing & SEO API client (ADR 0012). Authed SEO CRUD under
 * /host/openwop-app/publishing/orgs/:orgId; reads CMS pages + Media assets (to
 * attach SEO + pick OG images) and surfaces the PUBLIC URLs.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { CmsApiError, type Section } from '../cms/cmsClient.js';

export interface Org { orgId: string; name: string }
export type PageStatus = 'draft' | 'in_review' | 'published' | 'archived';
export interface CmsPageRef { pageId: string; title: string; slug: string; status: PageStatus }
export interface MediaAssetRef { assetId: string; name: string; serveUrl: string; serveToken?: string }

export interface PageSeo {
  metaTitle?: string;
  metaDescription?: string;
  ogTitle?: string;
  ogDescription?: string;
  ogImageToken?: string;
  canonicalUrl?: string;
  noindex: boolean;
  /** Content version; sent back with the next save so it cannot replace a newer one. */
  etag?: string;
}

const root = `${config.baseUrl}/host/openwop-app`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    // ADR 0836 D6 — keep the envelope's code + details (a typed CmsApiError,
    // still an Error) so the CMS editor can say WHY an SEO save was refused
    // (the live-tier 403) instead of echoing a bare message.
    let detail = '';
    let code: string | null = null;
    let details: Record<string, unknown> | undefined;
    try {
      const body = (await res.json()) as { error?: unknown; message?: unknown; details?: unknown };
      if (typeof body?.message === 'string') detail = body.message;
      if (typeof body?.error === 'string') code = body.error;
      if (body?.details && typeof body.details === 'object') details = body.details as Record<string, unknown>;
    } catch { /* non-JSON */ }
    throw new CmsApiError(detail || `${ctx} returned ${res.status}`, code, res.status, details);
  }
  return (await res.json()) as T;
}

export async function listOrgs(): Promise<Org[]> {
  const res = await fetch(`${root}/orgs`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ orgs: Org[] }>(res, 'listOrgs')).orgs;
}

/** The org's CMS pages (publishing attaches SEO to them). */
export async function listPages(orgId: string): Promise<CmsPageRef[]> {
  const res = await fetch(`${root}/cms/orgs/${encodeURIComponent(orgId)}/pages`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ pages: CmsPageRef[] }>(res, 'listPages')).pages;
}

/** The org's Media assets (OG-image picker). Returns [] if Media is off. */
export async function listMediaAssets(orgId: string): Promise<MediaAssetRef[]> {
  try {
    const res = await fetch(`${root}/media/orgs/${encodeURIComponent(orgId)}/assets`, fetchOpts({ headers: authedHeaders() }));
    if (!res.ok) return [];
    return ((await res.json()) as { assets: MediaAssetRef[] }).assets ?? [];
  } catch { return []; }
}

const seoPath = (orgId: string, pageId: string): string =>
  `${root}/publishing/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(pageId)}/seo`;

export async function getSeo(orgId: string, pageId: string): Promise<PageSeo | null> {
  return (await getSeoEntry(orgId, pageId)).seo;
}

/** The page's SEO plus, ADR 1349, the address a visitor can open for it: the
 *  workspace's live custom domain, else the pages host, else null (no address
 *  yet; connect a domain). Null too while the page is not published. */
export async function getSeoEntry(orgId: string, pageId: string): Promise<{ seo: PageSeo | null; address: string | null }> {
  const res = await fetch(seoPath(orgId, pageId), fetchOpts({ headers: authedHeaders() }));
  const body = await asJson<{ seo: PageSeo | null; address?: string | null }>(res, 'getSeo');
  return { seo: body.seo, address: typeof body.address === 'string' ? body.address : null };
}

/** Save a page's whole SEO record. `version` is the `etag` of the record this edit was
 *  built from; `undefined` means there was none, and the save is refused if there is one now. */
export async function putSeo(orgId: string, pageId: string, seo: PageSeo, version: string | undefined, expectedStatus?: PageStatus): Promise<PageSeo> {
  const res = await fetch(seoPath(orgId, pageId), fetchOpts({
    method: 'PUT',
    headers: { ...jsonHeaders(), ...(version !== undefined ? { 'If-Match': `"${version}"` } : { 'If-None-Match': '*' }) },
    body: JSON.stringify({ ...seo, expectedStatus }),
  }));
  return (await asJson<{ seo: PageSeo }>(res, 'putSeo')).seo;
}

/** ADR 1362 D3 — the document a visitor would get for unsaved content, or null when
 *  the organisation has no address of its own (no visitor gets that document). */
export interface EditedPageHtml {
  html: string;
  /** ADR 1364 D7 — with `marked`: section id → field address → the value drawn there. */
  fields?: Record<string, Record<string, string>>;
}
export async function renderEditedPage(orgId: string, pageId: string, edited: { title: string; sections: Section[]; locale: string; look?: object; marked?: true }, signal: AbortSignal): Promise<EditedPageHtml | null> {
  const path = `${root}/publishing/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(pageId)}/render`;
  const res = await fetch(path, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(edited), signal }));
  const body = await asJson<{ available: boolean } & Partial<EditedPageHtml>>(res, 'renderEditedPage');
  return body.available && typeof body.html === 'string' ? { html: body.html, ...(body.fields ? { fields: body.fields } : {}) } : null;
}

// Public URLs (relative to the API base) — for display + copy. A page's own
// address comes from `getSeoEntry` (ADR 1349): the JSON read is not a page.
export const sitemapUrl = (orgId: string): string => `${root}/public/${encodeURIComponent(orgId)}/sitemap.xml`;
export const feedUrl = (orgId: string): string => `${root}/public/${encodeURIComponent(orgId)}/feed.rss`;
