/** ADR 1366 — site releases: pages that are launched, timed and undone as one. */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import i18n from '../../i18n/index.js';
import { asJson, base, CmsApiError, type Section } from './cmsClient.js';

export type ReleaseState = 'draft' | 'in_review' | 'approved' | 'scheduled' | 'switching' | 'live' | 'undone' | 'failed';
export type ReleaseItemKind = 'page' | 'new-page' | 'unpublish';
export interface ReleaseItem { kind: ReleaseItemKind; pageId: string; title: string }
/** ADR 1369 — what a workflow says about the release it prepared. */
export interface ReleaseAbout {
  changes: Array<{ pageId: string; title: string; reason: string; toFix?: number; warnings?: number; unknown?: number }>;
  leftOut: Array<{ pageId: string; title: string; reason: string }>;
}
export interface SiteReleaseSummary {
  releaseId: string; orgId: string; name: string; state: ReleaseState; items: ReleaseItem[];
  /** The site's look goes live with the pages. */
  siteStyles?: true;
  about?: ReleaseAbout;
  scheduledAt?: string; liveAt?: string; undoOf?: string; note?: string; createdAt: string; updatedAt: string;
}
export interface SiteRelease extends SiteReleaseSummary {
  problems: Array<{ pageId: string; title: string; reason: string }>;
  editedSince: Array<{ pageId: string; title: string }>;
  canUndo: boolean;
  /** The site has a look that is not live yet and may join. */
  canAddStyles?: boolean;
}
/** How the site's look is named where pages are named by their id. */
export const SITE_STYLE_ITEM = 'site-style';
/** While a release is in one of these, its pages go live with it and not on their own. */
export const OPEN_RELEASE_STATES: ReadonlySet<ReleaseState> = new Set(['draft', 'in_review', 'approved', 'scheduled', 'switching', 'failed']);

const url = (orgId: string, tail = ''): string => `${base(orgId)}/releases${tail}`;
const one = (releaseId: string, tail = ''): string => `/${encodeURIComponent(releaseId)}${tail}`;
async function send<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, ctx: string, body?: object): Promise<T> {
  const res = await fetch(path, fetchOpts({ method, headers: authedHeaders(body ? { 'content-type': 'application/json' } : {}), ...(body ? { body: JSON.stringify(body) } : {}) }));
  return asJson<T>(res, ctx);
}

export const listReleases = async (orgId: string): Promise<{ releases: SiteReleaseSummary[]; approvalRequired: boolean }> => send('GET', url(orgId), 'listReleases');
export const getRelease = (orgId: string, releaseId: string): Promise<SiteRelease> => send('GET', url(orgId, one(releaseId)), 'getRelease');
export const createRelease = (orgId: string, name: string): Promise<SiteRelease> => send('POST', url(orgId), 'createRelease', { name });
export const renameRelease = (orgId: string, releaseId: string, name: string): Promise<SiteRelease> => send('PATCH', url(orgId, one(releaseId)), 'renameRelease', { name });
export async function deleteRelease(orgId: string, releaseId: string): Promise<void> {
  const res = await fetch(url(orgId, one(releaseId)), fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) await asJson<void>(res, 'deleteRelease');
}
export const addToRelease = (orgId: string, releaseId: string, pageId: string, kind?: ReleaseItemKind): Promise<SiteRelease> =>
  send('POST', url(orgId, one(releaseId, '/items')), 'addToRelease', { pageId, ...(kind ? { kind } : {}) });
export const removeFromRelease = (orgId: string, releaseId: string, pageId: string): Promise<SiteRelease> =>
  send('DELETE', url(orgId, one(releaseId, `/items/${encodeURIComponent(pageId)}`)), 'removeFromRelease');
export const addStylesToRelease = (orgId: string, releaseId: string): Promise<SiteRelease> => send('POST', url(orgId, one(releaseId, '/items')), 'addToRelease', { kind: SITE_STYLE_ITEM });
/** What one page will show once the release is live. */
export const getReleaseContent = (orgId: string, releaseId: string, pageId: string): Promise<{ title: string; sections: Section[]; look?: object }> =>
  send('GET', url(orgId, one(releaseId, `/items/${encodeURIComponent(pageId)}/content`)), 'getReleaseContent');
export const submitRelease = (orgId: string, releaseId: string, at?: string): Promise<SiteRelease> => send('POST', url(orgId, one(releaseId, '/submit')), 'submitRelease', at ? { at } : {});
export const reopenRelease = (orgId: string, releaseId: string): Promise<SiteRelease> => send('POST', url(orgId, one(releaseId, '/reopen')), 'reopenRelease', {});
export const publishRelease = (orgId: string, releaseId: string): Promise<SiteRelease> => send('POST', url(orgId, one(releaseId, '/publish')), 'publishRelease', {});
export const scheduleRelease = (orgId: string, releaseId: string, at: string): Promise<SiteRelease> => send('POST', url(orgId, one(releaseId, '/schedule')), 'scheduleRelease', { at });
export const undoRelease = (orgId: string, releaseId: string, edited?: 'leave' | 'replace'): Promise<SiteRelease> => send('POST', url(orgId, one(releaseId, '/undo')), 'undoRelease', edited ? { edited } : {});

/** ADR 1366 D4 — what the holder of a release link gets; the link is the only credential. */
export interface SharedSite {
  name: string; state: ReleaseState; siteStyles?: true;
  /** The address the pages are drawn for. */
  origin: string;
  pages: Array<{ pageId: string; title: string; path: string; change?: ReleaseItemKind; comparable?: boolean }>;
  page: { pageId: string; show: 'now' | 'after'; html: string | null } | null;
}
export function getSharedSite(token: string, pageId: string, show?: 'now'): Promise<SharedSite> {
  const q = new URLSearchParams({ ...(pageId ? { page: pageId } : {}), ...(show ? { show } : {}) }).toString();
  return send('GET', `${config.baseUrl}/host/openwop-app/shared/${encodeURIComponent(token)}/site${q ? `?${q}` : ''}`, 'getSharedSite');
}

/** The pages changed since the launch, when that is why an undo was refused. */
export function editedSinceOf(e: unknown): Array<{ title: string }> | null {
  if (!(e instanceof CmsApiError) || e.details?.reason !== 'edited_since' || !Array.isArray(e.details.edited)) return null;
  return (e.details.edited as Array<{ pageId: string; title: string }>).map((p) => (p.pageId === SITE_STYLE_ITEM ? { title: i18n.t('cms:releaseStyles') } : p));
}
