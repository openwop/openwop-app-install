/**
 * ADR 1227 P5 (PRV-7) — the commerce-connect business export.
 *
 * In: the workspace's Stripe Connect seller account and its client orgs' seller
 * accounts, payouts, paid listings and their dissolution records, the pack
 * purchases it made, the sales it made, and disputes on its sales. Every read
 * goes through the store's tenant index (or its tenant key) and each row is
 * re-checked for this workspace.
 *
 * The other party's workspace id is removed from purchases and sales: a buyer
 * and a seller are different tenants, and an export holds only the requester's
 * own ids.
 *
 * Left out: the account-id and payment-intent reverse indexes and the seller
 * order index (derived), the host-global webhook dedup records, and the operator
 * fee configuration (set by the operator, not the workspace). Read only; nothing
 * here calls Stripe.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import {
  clientSellers, disputes, listingTombstones, orderSellerIndex, orders, paidListings, payouts, sellers,
  type ConnectOrder,
} from './stores.js';

export async function exportCommerceConnectData(tenantId: string): Promise<FeatureDataSections> {
  if (!tenantId) return {};
  const seller = await sellers.get(tenantId);
  const purchases = (await orders.listForTenantIndexed(tenantId))
    .filter((o) => o.buyerTenantId === tenantId)
    .map((o) => { const out: Partial<ConnectOrder> = { ...o }; delete out.sellerTenantId; return out; });
  const sales: Array<Partial<ConnectOrder>> = [];
  for (const idx of await orderSellerIndex.listForTenantIndexed(tenantId)) {
    if (idx.sellerTenantId !== tenantId) continue;
    const o = await orders.get(idx.orderId);
    if (!o || o.sellerTenantId !== tenantId) continue;
    const out: Partial<ConnectOrder> = { ...o };
    delete out.buyerTenantId;
    sales.push(out);
  }
  return {
    seller: seller && seller.tenantId === tenantId ? [seller] : [],
    clientSellers: (await clientSellers.listForTenantIndexed(tenantId)).filter((s) => s.tenantId === tenantId),
    payouts: (await payouts.listForTenantIndexed(tenantId)).filter((p) => p.tenantId === tenantId),
    // `stateMeta.by` is the operator who approved or suspended the listing (PII, declared);
    // the workspace keeps the state, the time and the reason.
    paidListings: (await paidListings.listForTenantIndexed(tenantId)).filter((l) => l.sellerTenantId === tenantId).map((l) => {
      if (!l.stateMeta) return l;
      const meta: Partial<NonNullable<typeof l.stateMeta>> = { ...l.stateMeta };
      delete meta.by;
      return { ...l, stateMeta: meta };
    }),
    // The operator who dissolved a listing is the operator's identity, not the workspace's.
    listingTombstones: (await listingTombstones.listForTenantIndexed(tenantId)).filter((t) => t.sellerTenantId === tenantId).map((t) => { const out: Partial<typeof t> = { ...t }; delete out.by; return out; }),
    purchases,
    sales,
    disputes: (await disputes.listForTenantIndexed(tenantId)).filter((d) => d.sellerTenantId === tenantId),
  };
}
