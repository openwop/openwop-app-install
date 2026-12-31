/** ADR 1315 — a live page just left the site: offer to send its visitors somewhere else. */
import i18n from '../../i18n/index.js';
import { confirm } from '../../ui/confirm.js';
import type { Page } from './cmsClient.js';
import { redirectsPath } from './redirectClient.js';

/** Where a customer site served the page (the server's `sitePathOfPage`). Null for the home
 *  page: the front of a site cannot be redirected. */
export function addressOfPage(page: Pick<Page, 'slug' | 'kind'>): string | null {
  if (page.kind === 'post') return `/blog/${encodeURIComponent(page.slug)}`;
  if (page.slug === 'home') return null;
  return page.slug === 'pricing' ? '/pricing' : `/p/${encodeURIComponent(page.slug)}`;
}

export async function offerRedirect(orgId: string, page: Pick<Page, 'slug' | 'kind' | 'title'>, navigate: (to: string) => void): Promise<void> {
  const path = addressOfPage(page);
  if (path === null) return;
  const t = i18n.getFixedT(null, 'cms');
  if (await confirm({ title: t('cms:redirectOfferTitle', { title: page.title }), body: t('cms:redirectOfferBody', { path }), confirmLabel: t('cms:redirectOfferYes') })) navigate(redirectsPath(orgId, path));
}
