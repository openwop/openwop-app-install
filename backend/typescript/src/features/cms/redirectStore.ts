/**
 * The CMS redirect rows (ADR 0009 Phase 3, ADR-1315 D1). One store, two kinds:
 *  - `slug` (an absent `kind`, every row before ADR-1315): written by `updatePage`
 *    when a published page is renamed, so its old slug still resolves;
 *  - `path`: an old address a person points somewhere else (`redirectService.ts`).
 *
 * Imports nothing from `cmsService.ts`, which imports this module.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { registerTenantIndexAdoption } from '../../host/tenantIndexAdoption.js';
import { rewriteRowsWithCas } from '../../host/subjectActorReattribution.js';
import { listDomains, type CustomDomain } from '../../host/customDomains.js';
import { pageSlugOfPath } from './pagePath.js';

interface RedirectBase {
  redirectId: string;
  tenantId: string;
  orgId: string;
  createdAt: string;
}

export interface SlugRedirect extends RedirectBase {
  kind?: 'slug';
  fromSlug: string;
  toSlug: string;
}

/** Where a path redirect sends a visitor. A page is held by id, so a rename keeps it. */
export type RedirectTarget = { page: string } | { path: string } | { url: string };

export const REDIRECT_STATUSES = [301, 302] as const;
export type RedirectStatus = (typeof REDIRECT_STATUSES)[number];

export interface PathRedirect extends RedirectBase {
  kind: 'path';
  /** Canonical form (`normalizeRedirectPath`): no query, fragment or trailing slash. */
  fromPath: string;
  target: RedirectTarget;
  status: RedirectStatus;
  createdBy: string;
}

export type Redirect = SlugRedirect | PathRedirect;

export const isPathRedirect = (r: Redirect): r is PathRedirect => r.kind === 'path';
export const isSlugRedirect = (r: Redirect): r is SlugRedirect => r.kind !== 'path';

export const redirects = new DurableCollection<Redirect>('cms:redirect', (r) => r.redirectId, undefined, (r) => r.tenantId);
declareCollection('cms:redirect', { // ADR 1169 P2
  owner: 'cms', description: 'A redirect of an org: from a renamed page\'s old slug to the current one, or from an old path to a page, a path or an https address, with who added it', tenantKey: 'indexed', pii: ['createdBy'], erasure: 'eraser', eraser: 'eraseCmsSubject', retention: { kind: 'permanent', reason: 'kept until a person deletes it, a slug change replaces it, or the page it names is deleted' },
});
// The admin who added a path redirect; an opaque principal id, so it masks no field name.
declarePiiFields('cms:redirect', ['createdBy'], { maskGloballyByFieldName: false });
// ADR 0866 — the store gains its index in a deploy, so reads stay on the full scan
// until the hourly reconcile has verified it.
registerTenantIndexAdoption('cms:redirect', redirects);

/** Every redirect of one tenant: through the index once verified, else the full scan. */
export async function tenantRedirects(tenantId: string): Promise<Redirect[]> {
  if (await redirects.tenantIndexVerified()) return (await redirects.listForTenantIndexed(tenantId)).filter((r) => r.tenantId === tenantId);
  return (await redirects.list()).filter((r) => r.tenantId === tenantId);
}

export async function orgRedirects(tenantId: string, orgId: string): Promise<Redirect[]> {
  return (await tenantRedirects(tenantId)).filter((r) => r.orgId === orgId);
}

/** The org's own domain a url names, or undefined. A port is a different site. */
export function ownDomain(url: URL, domains: readonly CustomDomain[]): CustomDomain | undefined {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return url.port === '' ? domains.find((d) => d.hostname === host) : undefined;
}

/** `target` once the page at `fromSlug` moved to `toSlug`; null when it does not name that
 *  page by its address. A page id keeps following the page; an address with a query or
 *  fragment stays an address, because a page id cannot hold them. */
function targetAfterRename(target: RedirectTarget, page: { pageId: string; fromSlug: string; toSlug: string }, domains: readonly CustomDomain[]): RedirectTarget | null {
  if ('page' in target) return null;
  if ('path' in target) return target.path !== '/' && pageSlugOfPath(target.path) === page.fromSlug ? { page: page.pageId } : null;
  const url = new URL(target.url);
  const path = url.pathname.replace(/(?<=.)\/$/, '');
  if (!ownDomain(url, domains) || path === '/' || pageSlugOfPath(path) !== page.fromSlug) return null;
  if (!url.search && !url.hash) return { page: page.pageId };
  url.pathname = `${path.startsWith('/blog/') ? '/blog' : '/p'}/${encodeURIComponent(page.toSlug)}`;
  return { url: url.href };
}

/**
 * Keep the path redirects at one hop, and out of a loop, when a page's slug changes.
 *  - A live page answers at its new address, so a redirect from there is dropped, as
 *    is one from the old address, which the rename redirect now holds. Any other
 *    redirect that named the old address follows the page.
 *  - A page visitors cannot see changes no address, so only a redirect that would now
 *    send its own address to itself is dropped.
 */
export async function followPageRename(page: { tenantId: string; orgId: string; pageId: string; fromSlug: string; toSlug: string; live: boolean }): Promise<void> {
  const { tenantId, orgId, pageId, fromSlug, toSlug, live } = page;
  const rules = (await orgRedirects(tenantId, orgId)).filter(isPathRedirect);
  const dropped = rules.filter((r) => {
    const slug = pageSlugOfPath(r.fromPath);
    if (live) return slug === toSlug || slug === fromSlug;
    return slug === toSlug && 'page' in r.target && r.target.page === pageId;
  });
  for (const r of dropped) await redirects.delete(r.redirectId);
  if (!live) return;
  const domains = rules.some((r) => 'url' in r.target) ? await listDomains(tenantId, orgId) : [];
  const follow = (r: Redirect): Redirect | null => {
    const target = isPathRedirect(r) ? targetAfterRename(r.target, page, domains) : null;
    return target && isPathRedirect(r) ? { ...r, target } : null;
  };
  await rewriteRowsWithCas<Redirect>(redirects, (r) => r.redirectId, rules.filter((r) => !dropped.includes(r) && follow(r) !== null), follow, 'cms redirect rename');
}

/** Subject erasure: the redirect keeps working, the person's id leaves it. */
export async function eraseRedirectSubject(tenantId: string, forms: ReadonlySet<string>, erased: string): Promise<number> {
  const rewrite = (r: Redirect): Redirect | null =>
    (r.tenantId === tenantId && isPathRedirect(r) && forms.has(r.createdBy) ? { ...r, createdBy: erased } : null);
  return rewriteRowsWithCas(redirects, (r) => r.redirectId, (await tenantRedirects(tenantId)).filter((r) => rewrite(r) !== null), rewrite, 'cms redirect erasure');
}

/** The read twin of `eraseRedirectSubject`: the path redirects the person added. */
export async function listRedirectsForSubjectExport(tenantId: string, forms: ReadonlySet<string>): Promise<unknown[]> {
  return (await tenantRedirects(tenantId))
    .filter(isPathRedirect)
    .filter((r) => forms.has(r.createdBy))
    .map((r) => ({ redirectId: r.redirectId, orgId: r.orgId, fromPath: r.fromPath, target: r.target, status: r.status, createdBy: r.createdBy, createdAt: r.createdAt }));
}
