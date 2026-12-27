/**
 * ADR-1329 D2/D3 — a product's own price record, and the ONE place that decides
 * which value claims it proves: an item's worth, a stack's total and saving, and a
 * "was" price.
 *
 * Nothing here is typed by a merchant and nothing here sets a price. Charging stays
 * with `resolvePrice` and `createOrder`; this file only says what may be CLAIMED, so
 * every doubt ends in no claim. The rules are deliberately stricter than the common
 * ones (ADR-1329, "Security, privacy and money review").
 */
import { toStripeMinorUnits } from '../../host/stripe/stripeApi.js';
import { isPubliclyListed, type Product } from './commerceService.js';

/** One stretch of time at one price. The last entry is open (`to` absent). */
export interface PriceHistoryEntry {
  priceMinor: number;
  currency: string;
  from: string;
  to?: string;
  /** The catalog offered the product to everyone at exactly this price: it was publicly
   *  listed, and no variant carried a different price of its own. It does NOT say the
   *  product was in stock (nothing dates stock per product, so days sold out count), nor
   *  that no promotion lowered the price at checkout (`PromotionRecord` covers that). */
  listed: boolean;
}

/**
 * When automatic promotions could lower one product's price. They apply at checkout,
 * after `resolvePrice`, so the price history never sees them. Build this only from a
 * record that is written as promotions change: the promotion rows themselves can be
 * edited, paused and deleted, so today's rows say nothing about last month.
 */
export interface PromotionRecord {
  /** Every promotion that could apply to the product since this instant is in `periods`. */
  completeSince: string;
  /** No `to` while it still runs. */
  periods: ReadonlyArray<{ from: string; to?: string }>;
}

export const MAX_PRICE_HISTORY = 60;
const DAY_MS = 86_400_000;
/** The look-back before a reduction, and how long an item must have sold at its price. */
const PROOF_MS = 30 * DAY_MS;
const ITEM_WINDOW_MS = 90 * DAY_MS;

type Priced = Pick<Product, 'price' | 'currency' | 'active' | 'unlisted' | 'variants' | 'priceHistory'>;
type PriceState = Pick<PriceHistoryEntry, 'priceMinor' | 'currency' | 'listed'>;

function stateOf(p: Priced): PriceState {
  const priceMinor = toStripeMinorUnits(p.price, p.currency);
  const ownPrice = (p.variants ?? []).some((v) => v.price !== undefined && toStripeMinorUnits(v.price, p.currency) !== priceMinor);
  return { priceMinor, currency: p.currency, listed: isPubliclyListed(p) && !ownPrice };
}
const sameMoney = (a: PriceState, b: PriceState): boolean => a.priceMinor === b.priceMinor && a.currency === b.currency;
const sameState = (a: PriceState, b: PriceState): boolean => sameMoney(a, b) && a.listed === b.listed;

/** The record, only while its open entry says what the row says. A row written by
 *  something that did not record (a product from before this ADR, or an older build
 *  serving during a rollback) has no usable record: nobody knows when its price began. */
function trustedHistory(p: Priced): PriceHistoryEntry[] {
  const open = p.priceHistory?.at(-1);
  return p.priceHistory && open && open.to === undefined && sameState(open, stateOf(p)) ? p.priceHistory : [];
}

/**
 * The history to store with `next`, given the stored row it replaces (`null` on
 * create). Appends once when the price, currency or listing changed, and otherwise
 * returns the record as it was. `stored` must be the row the CAS compares against, so
 * a retry after a lost race describes what was really on sale.
 */
export function nextPriceHistory(stored: Priced | null, next: Priced, at: string): PriceHistoryEntry[] {
  const past = stored ? trustedHistory(stored) : [];
  const state = stateOf(next);
  const open = past.at(-1);
  if (!open) return [{ ...state, from: at }];
  if (sameState(open, state)) return past;
  const from = open.from > at ? open.from : at; // another instance's clock may be ahead
  return [...past.slice(0, -1), { ...open, to: from }, { ...state, from }].slice(-MAX_PRICE_HISTORY);
}

/** The lowest price of the 30 days before the last reduction, or undefined unless the
 *  product was listed to everyone, in this currency, for all of them, and no promotion
 *  could have sold it for less on any of them. */
function provenWas(p: Priced, promo: PromotionRecord | undefined, now: number): { priceMinor: number; reducedAt: string } | undefined {
  const h = trustedHistory(p);
  const current = h.at(-1);
  if (!current?.listed) return undefined;
  let i = h.length - 1;
  while (i > 0 && sameMoney(h[i - 1]!, current)) i -= 1; // hiding and showing again is not a reduction
  const reducedAt = h[i]!.from;
  const reduced = Date.parse(reducedAt);
  const start = reduced - PROOF_MS;
  if (i === 0 || reduced > now || Date.parse(h[0]!.from) > start) return undefined;
  // Written so that an unreadable date withholds the claim.
  if (!promo || !(Date.parse(promo.completeSince) <= start)) return undefined;
  if (!promo.periods.every((d) => Date.parse(d.from) >= reduced || (d.to !== undefined && Date.parse(d.to) <= start))) return undefined;
  const before = h.slice(0, i).filter((e) => Date.parse(e.to!) > start);
  if (before.length === 0 || before.some((e) => !e.listed || e.currency !== current.currency)) return undefined;
  const lowest = Math.min(...before.map((e) => e.priceMinor));
  return lowest > current.priceMinor ? { priceMinor: lowest, reducedAt } : undefined;
}

/** Listed by itself, at the price it has now and with no promotion that could lower it,
 *  for 30 of the last 90 days. */
function provenItemValue(p: Priced, promo: PromotionRecord | undefined, now: number): number | undefined {
  const h = trustedHistory(p);
  const current = h.at(-1);
  if (!current?.listed || current.priceMinor <= 0 || !promo) return undefined;
  // An unreadable date makes the sum NaN, which proves nothing.
  const start = Math.max(now - ITEM_WINDOW_MS, Date.parse(promo.completeSince));
  const overlap = (from: number, to: number, d: { from: string; to?: string }): number =>
    Math.max(0, Math.min(to, d.to !== undefined ? Date.parse(d.to) : now) - Math.max(from, Date.parse(d.from)));
  const sold = h.filter((e) => e.listed && sameMoney(e, current))
    .reduce((ms, e) => {
      const from = Math.max(Date.parse(e.from), start);
      const to = Math.max(from, Math.min(e.to ? Date.parse(e.to) : now, now));
      // Promotions that overlap each other are subtracted twice: stricter, never looser.
      return ms + (to - from) - promo.periods.reduce((lost, d) => lost + overlap(from, to, d), 0);
    }, 0);
  return sold >= PROOF_MS ? current.priceMinor : undefined;
}

/** What is being offered. There is no field for a value: an editor cannot state one. */
export interface ValueOffer {
  productId: string;
  /** Components of the sold bundle, named in the stack. */
  items?: ReadonlyArray<{ productId: string }>;
  /** Off unless the merchant turned it on. */
  showSavings?: boolean;
}

export interface ValueClaims {
  currency: string;
  /** The catalog price now, for reference. Never what an order is charged from. */
  priceMinor: number;
  was?: { priceMinor: number; reducedAt: string };
  /** Each named item once. `valueMinor` is absent when nothing proves one. */
  items: Array<{ productId: string; valueMinor?: number }>;
  /** Only when every item has a value. Counts one of each item, so a bundle that
   *  delivers more is understated, never overstated. */
  totalMinor?: number;
  savingMinor?: number;
}

/** ADR-1329 D2. `products` are the offer's products, already read in the offer's own
 *  org. `promotions` is each product's promotion record by product id; a product without
 *  one proves nothing. Null when the sold product is not among `products`. */
export function deriveValueClaims(offer: ValueOffer, products: readonly Product[], promotions: ReadonlyMap<string, PromotionRecord>, now: Date): ValueClaims | null {
  const byId = new Map(products.map((p) => [p.productId, p]));
  const sold = byId.get(offer.productId);
  if (!sold) return null;
  const at = now.getTime();
  const priceMinor = toStripeMinorUnits(sold.price, sold.currency);
  const delivered = new Set(sold.kind === 'bundle' ? (sold.components ?? []).map((c) => c.productId) : []);
  const items = [...new Set((offer.items ?? []).map((i) => i.productId))].map((productId) => {
    const p = byId.get(productId);
    const valueMinor = p && delivered.has(productId) && p.currency === sold.currency ? provenItemValue(p, promotions.get(productId), at) : undefined;
    return { productId, ...(valueMinor !== undefined ? { valueMinor } : {}) };
  });
  const values = items.flatMap((i) => (i.valueMinor !== undefined ? [i.valueMinor] : []));
  const totalMinor = items.length > 0 && values.length === items.length ? values.reduce((a, b) => a + b, 0) : undefined;
  const was = provenWas(sold, promotions.get(sold.productId), at);
  return {
    currency: sold.currency, priceMinor, items,
    ...(was ? { was } : {}),
    ...(totalMinor !== undefined ? { totalMinor } : {}),
    ...(offer.showSavings === true && totalMinor !== undefined && totalMinor > priceMinor ? { savingMinor: totalMinor - priceMinor } : {}),
  };
}
