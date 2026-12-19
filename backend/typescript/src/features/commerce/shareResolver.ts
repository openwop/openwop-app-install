/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the `commerce_order` and `commerce_quote` share resolvers, registered into the sharing
 * resolver seam (`sharing/shareResolverRegistry.ts`) by this feature's
 * `feature.ts`. Moved VERBATIM from the closed `RESOLVERS` map that used to live
 * in `sharing/sharingService.ts`: the toggle id, the mint `validate`, the
 * publisher `entitlement` and the public `load`/`card` projections are
 * unchanged. A build without this feature has no resolver for `commerce_order`, `commerce_quote`, so
 * those links answer the uniform 404 (fail closed).
 */
import { registerShareResolver, shareResourceNotFound, ORG_SCOPED_ENTITLEMENT } from '../sharing/shareResolverRegistry.js';
import { OpenwopError } from '../../types.js';
import { getQuote, projectQuotePublic, SHAREABLE_QUOTE_STATUSES } from './quotes.js';
import { getOrder } from './commerceService.js';

/** Register `commerce_order`, `commerce_quote` (idempotent: a later registration replaces). */
export function registerCommerceShareResolvers(): void {
  // D1 (ecommerce gap plan) — the customer-identity FLOOR: an order-status link
  // the confirmation email carries. PII-free projection rendered as markdown by
  // the generic shared viewer (no accounts, no addresses, no payment ids).
  registerShareResolver('commerce_order', {
    // SHARE-1 — was UNGATED: a tenant that disabled `commerce` kept serving
    // order status (items, totals) to anyone holding the link.
    toggleId: 'commerce',
    async validate(tenantId, orgId, resourceId) {
      if (!(await getOrder(tenantId, orgId, resourceId))) throw shareResourceNotFound(resourceId);
    },
    async load(tenantId, orgId, resourceId) {
      const o = await getOrder(tenantId, orgId, resourceId);
      if (!o) return null;
      const rows = o.items.map((i) => `| ${i.name} | ${i.quantity} | ${i.unitPrice.toFixed(2)} ${o.currency} |`).join('\n');
      const markdown = [
        `**Status:** ${o.status}${o.status === 'paid' || o.status === 'fulfilled' ? ` · **Fulfillment:** ${o.fulfillmentStatus}` : ''}`,
        '',
        '| Item | Qty | Price |',
        '|---|---|---|',
        rows,
        '',
        `**Total:** ${o.total.toFixed(2)} ${o.currency}`,
      ].join('\n');
      return { kind: 'commerce_order', title: `Order ${o.orderId}`, markdown, status: o.status };
    },
    async card(tenantId, orgId, resourceId) {
      const o = await getOrder(tenantId, orgId, resourceId);
      if (!o) return null;
      return { title: `Order ${o.orderId}`, description: `${o.status} · ${o.total.toFixed(2)} ${o.currency}` };
    },
    entitlement: ORG_SCOPED_ENTITLEMENT,
  });
  // C3 (ecommerce gap plan) — a SENT quote as a shareable offer: the buyer opens
  // a read-only, PII-free projection; acceptance happens on the commerce public
  // route with this link's live token as the capability proof.
  registerShareResolver('commerce_quote', {
    // SHARE-1 — was UNGATED: a priced offer with a public Accept button kept
    // resolving after the tenant disabled `commerce`.
    toggleId: 'commerce',
    async validate(tenantId, orgId, resourceId) {
      const q = await getQuote(tenantId, orgId, resourceId);
      if (!q) throw shareResourceNotFound(resourceId);
      if (q.status !== 'sent') {
        throw new OpenwopError('validation_error', 'Only a sent quote can be shared.', 409, { status: q.status });
      }
    },
    // SHWF-3 / ADR 0644 D3 — `validate` above demands `sent` at MINT; these two
    // re-check at READ, the asymmetry SHARE-3 already closed for `creative_brief`
    // and `document`. Without it a quote revised back to `draft`, declined, or
    // expired kept resolving on the minted link at its stale price.
    async load(tenantId, orgId, resourceId) {
      const q = await getQuote(tenantId, orgId, resourceId);
      if (!q || !SHAREABLE_QUOTE_STATUSES.includes(q.status)) return null;
      return { kind: 'commerce_quote', orgId, ...projectQuotePublic(q) };
    },
    async card(tenantId, orgId, resourceId) {
      const q = await getQuote(tenantId, orgId, resourceId);
      if (!q || !SHAREABLE_QUOTE_STATUSES.includes(q.status)) return null;
      return { title: `Quote — ${q.total} ${q.currency}`, description: `${q.lines.length} item${q.lines.length === 1 ? '' : 's'}${q.expiresAt ? ` · valid until ${q.expiresAt.slice(0, 10)}` : ''}` };
    },
    entitlement: ORG_SCOPED_ENTITLEMENT,
  });
}
