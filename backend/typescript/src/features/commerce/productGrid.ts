/**
 * A page's product grid, drawn on the server (ADR 0384 + ADR 0407 D3). It shows what the
 * public store lists: a store that is off, or a product that is archived or unlisted, shows
 * nothing. Only a store of the page's own workspace, like every referenced section.
 */
import { getOrg } from '../../host/accessControlService.js';
import type { ContentSectionResolver } from '../../host/contentDataSources.js';
import { getProducts, isPubliclyListed } from './commerceService.js';
import { storefrontOwnerServes } from './routes.js';

function priceText(price: number, currency: string, locale: string | undefined): string {
  for (const l of [locale, 'en']) {
    try { return new Intl.NumberFormat(l, { style: 'currency', currency }).format(price); } catch { /* an unknown language or currency code */ }
  }
  return `${price} ${currency}`;
}

export const productGridResolver: ContentSectionResolver = async (data, ctx) => {
  const org = typeof data.storeOrgId === 'string' ? await getOrg(data.storeOrgId) : null;
  if (!org || org.tenantId !== ctx.pageTenantId) return null;
  if (!(await storefrontOwnerServes(org.tenantId))) return null;
  const ids = Array.isArray(data.productIds) ? data.productIds.filter((x): x is string => typeof x === 'string') : [];
  const byId = new Map((await getProducts(org.tenantId, org.orgId, ids)).map((p) => [p.productId, p]));
  return {
    items: ids.flatMap((id) => {
      const p = byId.get(id);
      if (!p || !isPubliclyListed(p)) return [];
      return [{
        title: p.name,
        ...(p.description ? { body: p.description } : {}),
        ...(p.imageAssetTokens[0] ? { imageToken: p.imageAssetTokens[0] } : {}),
        meta: [{ label: '', value: priceText(p.price, p.currency, ctx.locale) }],
      }];
    }),
  };
};
