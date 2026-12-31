/**
 * ADR 1296 (Campaign Studio CRM-13) — won, lost and open deals credited to the
 * campaigns whose touches brought their contact.
 *
 * A PROJECTION over the deals' current state: there is no credit row, so nothing
 * can be credited twice, a reopened deal leaves "won" by itself, and erasing a
 * visit or a contact takes its credit with it (D1).
 *
 * The credited touches are the contact's, up to the moment the deal was CREATED
 * (D2): what sourced the deal, not what it met during the sales cycle. Model,
 * settings, joins and campaign resolver are the conversion report's own
 * (`loadAttributionContext`), so the two cannot disagree on what a touch is.
 *
 * Money (D3): ISO minor units per currency, never converted and never summed
 * across currencies. A deal with no usable amount is counted in `withoutAmount`,
 * never as 0. A deal that mirrors a paid order is left out: the order carries that
 * money. Never add these figures to order or platform-reported revenue.
 */
import { currencyExponent } from '../../host/currencyUnits.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { isOrderDeal, listDeals, type Deal, type DealLossReason, type DealStatus } from '../crm/entities/deals.js';
import { mergedContactMap } from '../crm/crmMergeEventsService.js';
import { loadAttributionContext } from './attribution.js';
import { getAttributionSettings } from './attributionSettings.js';
import { CONVERSION_UNITS, creditPath, type AttributionModel } from './attributionModels.js';
import { contactTouchIndex } from './touchPaths.js';

export interface CurrencyAmount { currency: string; minor: number }

/** Deals in one state. Counts are fractional when a model splits a deal. */
export interface DealCredit {
  deals: number;
  /** Per currency; empty with `withoutAmount > 0` means "not reported". */
  amounts: CurrencyAmount[];
  /** The part of `deals` that has no amount, or no valid currency. */
  withoutAmount: number;
}

export interface CampaignDealRow {
  /** `null` = touches whose campaign tag matches no campaign. */
  campaignId: string | null;
  name: string | null;
  won: DealCredit;
  lost: DealCredit & { reasons: Array<{ reason: DealLossReason | null; deals: number }> };
  open: DealCredit;
}

export interface DealRevenueCoverage {
  /** Deals the caller may see in this org, order deals excluded. A deal they may
   *  not see is in no figure here, not even as a count. */
  deals: number;
  credited: number;
  /** Not linked to a contact, so no touch can be known. */
  noContact: number;
  /** The contact has no marketing touch in the window before the deal. */
  noTouch: number;
  /** Deals that mirror a paid order: their money is the order's. */
  fromOrders: number;
}

export type DealRevenue =
  | { status: 'ok'; rows: CampaignDealRow[]; unmapped: CampaignDealRow; coverage: DealRevenueCoverage }
  | { status: 'unavailable'; reason: 'feature_off' | 'no_viewer' };

export interface CampaignRevenueReport {
  model: AttributionModel;
  lookbackDays: number;
  deals: DealRevenue;
  computedAt: string;
}

/** A deal's amount in ISO minor units, or null when it states no usable amount. */
function dealValue(d: Deal): { currency: string; minor: number } | null {
  const currency = d.currency?.trim().toUpperCase() ?? '';
  if (typeof d.amount !== 'number' || !Number.isFinite(d.amount) || d.amount < 0 || !/^[A-Z]{3}$/.test(currency)) return null;
  const minor = Math.round(d.amount * 10 ** currencyExponent(currency));
  return Number.isSafeInteger(minor) ? { currency, minor } : null;
}

interface Bucket { units: number; withoutAmountUnits: number; amounts: Map<string, number>; reasonUnits: Map<DealLossReason | null, number> }
type Slot = Record<DealStatus, Bucket>;
const bucket = (): Bucket => ({ units: 0, withoutAmountUnits: 0, amounts: new Map(), reasonUnits: new Map() });

const add = <K>(m: Map<K, number>, k: K, n: number): void => { m.set(k, (m.get(k) ?? 0) + n); };
const toDeals = (units: number): number => Number((units / CONVERSION_UNITS).toFixed(4));
const creditOf = (b: Bucket): DealCredit => ({
  deals: toDeals(b.units),
  amounts: [...b.amounts].sort(([a], [c]) => a.localeCompare(c)).map(([currency, minor]) => ({ currency, minor })),
  withoutAmount: toDeals(b.withoutAmountUnits),
});

export async function readCampaignRevenue(input: {
  tenantId: string;
  orgId: string;
  /** Who is reading: deals are read as this person (ADR 0272 territory rules).
   *  Nobody identified = `no_viewer` and no figures. The CRM list treats a missing
   *  viewer as the system and shows it everything, so it must never get that far. */
  viewerSubject: string | undefined;
  /** Default: the org's model. The caller has already checked the sub-toggle
   *  (`resolveReadModel`). */
  model?: AttributionModel | undefined;
}): Promise<CampaignRevenueReport> {
  const { tenantId, orgId, viewerSubject } = input;
  if (!viewerSubject) {
    const { settings } = await getAttributionSettings(tenantId, orgId);
    return { model: input.model ?? settings.defaultModel, lookbackDays: settings.lookbackDays, computedAt: new Date().toISOString(), deals: { status: 'unavailable', reason: 'no_viewer' } };
  }
  const crm = await resolveOne('crm', { tenantId, userId: viewerSubject });
  const ctx = await loadAttributionContext(tenantId, orgId);
  const model = input.model ?? ctx.settings.defaultModel;
  const head = { model, lookbackDays: ctx.settings.lookbackDays, computedAt: new Date().toISOString() };
  if (!crm?.enabled) return { ...head, deals: { status: 'unavailable', reason: 'feature_off' } };

  const [allDeals, merged] = await Promise.all([listDeals(tenantId, orgId, {}, viewerSubject), mergedContactMap(tenantId)]);
  // A merge moves the deals to the surviving contact but leaves its visits on the
  // absorbed one, so follow the merges that are still in force.
  const survivorOf = (contactId: string): string => {
    const seen = new Set<string>();
    let current = contactId;
    for (let next = merged.get(current); next && !seen.has(next); next = merged.get(current)) { seen.add(next); current = next; }
    return current;
  };
  const contactBySession = new Map([...ctx.contactBySession].map(([session, contact]) => [session, survivorOf(contact)] as const));
  const touchesBefore = contactTouchIndex({ events: ctx.events, contactBySession, lookbackDays: ctx.settings.lookbackDays, resolveCampaign: ctx.resolve });

  const slots = new Map<string | null, Slot>();
  const slotOf = (campaignId: string | null): Slot => {
    let s = slots.get(campaignId);
    if (!s) { s = { open: bucket(), won: bucket(), lost: bucket() }; slots.set(campaignId, s); }
    return s;
  };
  const coverage: DealRevenueCoverage = { deals: 0, credited: 0, noContact: 0, noTouch: 0, fromOrders: 0 };
  for (const deal of allDeals) {
    if (isOrderDeal(deal)) { coverage.fromOrders += 1; continue; }
    coverage.deals += 1;
    if (!deal.contactId) { coverage.noContact += 1; continue; }
    const createdMs = Date.parse(deal.createdAt);
    const touches = touchesBefore(survivorOf(deal.contactId), createdMs);
    if (touches.length === 0) { coverage.noTouch += 1; continue; }
    coverage.credited += 1;
    const times = touches.map((t) => Date.parse(t.at));
    const opts = { halfLifeDays: ctx.settings.halfLifeDays };
    const units = creditPath(model, times, createdMs, CONVERSION_UNITS, opts);
    const value = dealValue(deal);
    const minor = value ? creditPath(model, times, createdMs, value.minor, opts) : null;
    touches.forEach((t, i) => {
      if (units[i] === 0 && !minor?.[i]) return; // this model gives the touch nothing
      const b = slotOf(t.campaignId)[deal.status ?? 'open'];
      b.units += units[i]!;
      if (value && minor) add(b.amounts, value.currency, minor[i]!);
      else b.withoutAmountUnits += units[i]!;
      if (deal.status === 'lost') add(b.reasonUnits, deal.lossReason ?? null, units[i]!);
    });
  }

  const names = new Map(ctx.campaigns.map((c) => [c.id, c.name] as const));
  const row = (campaignId: string | null): CampaignDealRow => {
    const s = slots.get(campaignId) ?? { open: bucket(), won: bucket(), lost: bucket() };
    return {
      campaignId,
      name: campaignId === null ? null : names.get(campaignId) ?? null,
      won: creditOf(s.won),
      lost: {
        ...creditOf(s.lost),
        reasons: [...s.lost.reasonUnits].map(([reason, u]) => ({ reason, deals: toDeals(u) }))
          .sort((a, b) => b.deals - a.deals || String(a.reason).localeCompare(String(b.reason))),
      },
      open: creditOf(s.open),
    };
  };
  const rows = ctx.campaigns.map((c) => row(c.id))
    .sort((a, b) => b.won.deals - a.won.deals || b.open.deals - a.open.deals || String(a.name).localeCompare(String(b.name)));
  return { ...head, deals: { status: 'ok', rows, unmapped: row(null), coverage } };
}
