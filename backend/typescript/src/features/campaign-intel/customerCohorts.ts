/**
 * ADR 1343 D3/D4 (Campaign Studio ANL-12) — customer cohorts, retention and observed
 * lifetime value, read from orders at request time. Nothing is stored: an erased
 * contact or order leaves the next read, so there is no eraser of its own.
 *
 * - A **customer** is a contact (after following merges) with a paid order in this
 *   org. A guest order with no contact is counted in `coverage.ordersWithoutContact`
 *   and joins no cohort.
 * - A **paid order** is one that was paid and is not fully refunded
 *   (`paid`, `fulfilled`, `refunding`, `partially_refunded`). A fully refunded order
 *   adds no value and is not a purchase.
 * - The **cohort** is the month of the first paid order in the report time zone
 *   (`signup` basis: the month the contact was created).
 * - **Retention** month k is the share of the cohort with a paid order k months after
 *   the cohort month (month 0: a second order in the cohort month). The month that
 *   has not ended is `open`, never a drop; months after it are not listed.
 * - **Value** is the charge minus refunds, in minor units, per currency. Nothing is
 *   converted.
 * - **Source** (D4) is the first touch before the first order, else the order's own
 *   captured source, else `unknown`, which is always a row with its count.
 * - **Lifetime value is observed, not predicted**: the average net value per customer
 *   after 3, 6 and 12 months, over customers old enough to have reached that age. A
 *   cell with fewer than `MIN_CUSTOMERS_FOR_AVERAGE` customers shows its count and no
 *   average, and so does a cohort's value per customer.
 */
import { iterateOrders, orderChargeMinor, type Order } from '../commerce/commerceService.js';
import { listContacts, resolveContactSurvivor } from '../crm/contactsService.js';
import { contactsBySession } from '../analytics/identityLinkService.js';
import { listTouchEventsForSessions } from '../analytics/analyticsService.js';
import { currencyExponent } from '../../host/currencyUnits.js';
import { isTouch, toTouch } from './touchPaths.js';

export const COHORT_BASES = ['purchase', 'signup'] as const;
export type CohortBasis = (typeof COHORT_BASES)[number];
export const LTV_AGES = [3, 6, 12] as const;
export const RETENTION_MONTHS = 12;
/** D4 — a cell with fewer customers than this shows its count and no average. */
export const MIN_CUSTOMERS_FOR_AVERAGE = 20;

const PURCHASE_STATUSES: ReadonlySet<Order['status']> = new Set(['paid', 'fulfilled', 'refunding', 'partially_refunded']);
const VALUE_STATUSES: ReadonlySet<Order['status']> = new Set(['paid', 'fulfilled', 'refunding', 'partially_refunded', 'refunded']);

export interface MoneyCell { currency: string; totalMinor: number; perCustomerMinor: number | null; customers: number }
export interface RetentionCell { month: number; active: number; share: number; open: boolean }
export interface CohortRow {
  /** `YYYY-MM` in the report time zone. */
  cohort: string;
  /** Purchase basis: customers. Signup basis: contacts created that month. */
  size: number;
  /** Signup basis only: how many of them later bought. */
  buyers?: number;
  retention: RetentionCell[];
  value: MoneyCell[];
}
export interface LtvCell { months: (typeof LTV_AGES)[number]; eligible: number; value: { currency: string; avgMinor: number | null }[] }
export interface SourceRow { source: string; customers: number; ltv: LtvCell[] }
export interface CustomerCohorts {
  basis: CohortBasis;
  timeZone: string;
  /** The month that has not ended, `YYYY-MM`. */
  openMonth: string;
  source: string | null;
  cohorts: CohortRow[];
  sources: SourceRow[];
  coverage: { ordersWithoutContact: number; customers: number; customersWithTouch: number };
  minCustomersForAverage: number;
  note: 'computed_from_data_held_today';
}

export function isValidTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** `YYYY-MM` of an instant in `tz`. */
export function monthOf(iso: string, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit' }).formatToParts(new Date(iso));
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  return `${y}-${m}`;
}

const monthIndex = (ym: string): number => { const [y, m] = ym.split('-').map(Number); return (y! * 12) + (m! - 1); };

interface Purchase { at: string; month: number; currency: string; netMinor: number; counts: boolean }
interface Customer { contactId: string; purchases: Purchase[]; first: Purchase; source: string }

/** The net value of an order in minor units: the charge minus what was refunded. */
export function netMinor(o: Pick<Order, 'total' | 'taxTotal' | 'shippingCost' | 'currency' | 'refundedAmount'>): number {
  const refunded = Math.round((o.refundedAmount ?? 0) * 10 ** currencyExponent(o.currency));
  return Math.max(0, orderChargeMinor(o) - refunded);
}

function orderSourceLabel(o: Order): string | null {
  const medium = o.source?.utm?.medium?.toLowerCase();
  if (medium) return medium;
  if (o.source?.referrer) return 'referral';
  return null;
}

function moneyCells(byCurrency: Map<string, { total: number; customers: Set<string> }>): MoneyCell[] {
  return [...byCurrency.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, v]) => ({
    currency,
    totalMinor: v.total,
    customers: v.customers.size,
    perCustomerMinor: v.customers.size >= MIN_CUSTOMERS_FOR_AVERAGE ? Math.round(v.total / v.customers.size) : null,
  }));
}

export async function readCustomerCohorts(
  tenantId: string,
  orgId: string,
  opts: { basis?: CohortBasis; source?: string; timeZone?: string; now?: Date } = {},
): Promise<CustomerCohorts> {
  const basis = opts.basis ?? 'purchase';
  const tz = opts.timeZone ?? 'UTC';
  const now = opts.now ?? new Date();
  const openMonth = monthOf(now.toISOString(), tz);
  const openIdx = monthIndex(openMonth);

  // 1. Orders → customers (merges followed once per id).
  const survivors = new Map<string, string | null>();
  const survivorOf = async (id: string): Promise<string | null> => {
    if (!survivors.has(id)) survivors.set(id, (await resolveContactSurvivor(tenantId, id))?.contactId ?? null);
    return survivors.get(id)!;
  };
  let ordersWithoutContact = 0;
  const byContact = new Map<string, { purchases: Purchase[]; firstOrder: Order | null }>();
  for await (const o of iterateOrders(tenantId, orgId)) {
    if (!VALUE_STATUSES.has(o.status)) continue;
    const at = o.paidAt ?? o.createdAt;
    const contactId = o.contactId ? await survivorOf(o.contactId) : null;
    if (!contactId) { ordersWithoutContact += 1; continue; }
    const p: Purchase = { at, month: monthIndex(monthOf(at, tz)), currency: o.currency.toUpperCase(), netMinor: netMinor(o), counts: PURCHASE_STATUSES.has(o.status) };
    const row = byContact.get(contactId) ?? { purchases: [], firstOrder: null };
    row.purchases.push(p);
    if (p.counts && (!row.firstOrder || at < (row.firstOrder.paidAt ?? row.firstOrder.createdAt))) row.firstOrder = o;
    byContact.set(contactId, row);
  }

  // 2. Source of each customer: first touch before the first order (one read of the
  //    tenant's touch events, grouped by the deterministic identity link).
  const customers: Customer[] = [];
  const sessionsByContact = new Map<string, string[]>();
  const sessionToContact = await contactsBySession(tenantId);
  for (const [sessionKey, rawContact] of sessionToContact) {
    const list = sessionsByContact.get(rawContact) ?? [];
    list.push(sessionKey);
    sessionsByContact.set(rawContact, list);
  }
  const buyerIds = [...byContact.entries()].filter(([, v]) => v.firstOrder).map(([id]) => id);
  const wantedSessions = new Set<string>();
  const sessionOwner = new Map<string, string>();
  for (const [rawContact, sessions] of sessionsByContact) {
    const survivor = await survivorOf(rawContact);
    if (!survivor || !byContact.get(survivor)?.firstOrder) continue;
    for (const s of sessions) { wantedSessions.add(s); sessionOwner.set(s, survivor); }
  }
  const firstTouch = new Map<string, { at: string; channel: string }>();
  for (const e of await listTouchEventsForSessions(tenantId, wantedSessions)) {
    if (!isTouch(e) || e.orgId !== orgId || !e.sessionKey) continue;
    const contactId = sessionOwner.get(e.sessionKey);
    const first = contactId ? byContact.get(contactId)?.firstOrder : null;
    if (!contactId || !first || e.ts > (first.paidAt ?? first.createdAt)) continue;
    const prev = firstTouch.get(contactId);
    if (!prev || e.ts < prev.at) firstTouch.set(contactId, { at: e.ts, channel: toTouch(e, () => null).channel });
  }
  for (const id of buyerIds) {
    const row = byContact.get(id)!;
    const purchases = row.purchases.sort((a, b) => a.at.localeCompare(b.at));
    const first = purchases.find((p) => p.counts)!;
    const source = firstTouch.get(id)?.channel ?? orderSourceLabel(row.firstOrder!) ?? 'unknown';
    customers.push({ contactId: id, purchases, first, source });
  }
  const sourceFilter = opts.source?.trim() || null;
  const inScope = sourceFilter ? customers.filter((c) => c.source === sourceFilter) : customers;

  // 3. Cohorts.
  const cohortOf = new Map<string, { idx: number; members: string[] }>();
  if (basis === 'purchase') {
    for (const c of inScope) {
      const key = monthLabel(c.first.month);
      const g = cohortOf.get(key) ?? { idx: c.first.month, members: [] };
      g.members.push(c.contactId);
      cohortOf.set(key, g);
    }
  } else {
    const allowed = sourceFilter ? new Set(inScope.map((c) => c.contactId)) : null;
    for (const contact of await listContacts(tenantId)) {
      if (contact.orgId !== orgId || (allowed && !allowed.has(contact.contactId))) continue;
      const idx = monthIndex(monthOf(contact.createdAt, tz));
      const key = monthLabel(idx);
      const g = cohortOf.get(key) ?? { idx, members: [] };
      g.members.push(contact.contactId);
      cohortOf.set(key, g);
    }
  }
  const customerById = new Map(customers.map((c) => [c.contactId, c]));
  const cohorts: CohortRow[] = [...cohortOf.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([cohort, g]) => {
    const members = g.members.map((id) => customerById.get(id)).filter((c): c is Customer => !!c);
    const retention: RetentionCell[] = [];
    for (let k = 0; k <= RETENTION_MONTHS && g.idx + k <= openIdx; k += 1) {
      const target = g.idx + k;
      // Purchase basis, month 0: a SECOND order in the first month (the first one is
      // what put them in the cohort). Every other cell: any paid order that month.
      const need = basis === 'purchase' && k === 0 ? 2 : 1;
      const active = members.filter((c) => c.purchases.filter((p) => p.counts && p.month === target).length >= need).length;
      retention.push({ month: k, active, share: g.members.length ? active / g.members.length : 0, open: target === openIdx });
    }
    const money = new Map<string, { total: number; customers: Set<string> }>();
    for (const c of members) for (const p of c.purchases) {
      const m = money.get(p.currency) ?? { total: 0, customers: new Set<string>() };
      m.total += p.netMinor;
      if (p.netMinor > 0 || p.counts) m.customers.add(c.contactId);
      money.set(p.currency, m);
    }
    return {
      cohort,
      size: g.members.length,
      ...(basis === 'signup' ? { buyers: members.length } : {}),
      retention,
      value: moneyCells(money),
    };
  });

  // 4. Observed lifetime value by source (always over every source, `unknown` included).
  const bySource = new Map<string, Customer[]>();
  for (const c of customers) bySource.set(c.source, [...(bySource.get(c.source) ?? []), c]);
  if (!bySource.has('unknown')) bySource.set('unknown', []);
  const sources: SourceRow[] = [...bySource.entries()].sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b)).map(([source, list]) => ({
    source,
    customers: list.length,
    ltv: LTV_AGES.map((months) => {
      // Old enough: the age window has fully ended before the open month.
      const eligible = list.filter((c) => c.first.month + months <= openIdx);
      const money = new Map<string, { total: number; customers: Set<string> }>();
      for (const c of eligible) for (const p of c.purchases) {
        if (p.month >= c.first.month + months) continue;
        const m = money.get(p.currency) ?? { total: 0, customers: new Set<string>() };
        m.total += p.netMinor;
        m.customers.add(c.contactId);
        money.set(p.currency, m);
      }
      return {
        months,
        eligible: eligible.length,
        value: [...money.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, v]) => ({
          currency,
          avgMinor: eligible.length >= MIN_CUSTOMERS_FOR_AVERAGE ? Math.round(v.total / eligible.length) : null,
        })),
      };
    }),
  }));

  return {
    basis,
    timeZone: tz,
    openMonth,
    source: sourceFilter,
    cohorts,
    sources,
    coverage: { ordersWithoutContact, customers: customers.length, customersWithTouch: customers.filter((c) => firstTouch.has(c.contactId)).length },
    minCustomersForAverage: MIN_CUSTOMERS_FOR_AVERAGE,
    note: 'computed_from_data_held_today',
  };
}

function monthLabel(idx: number): string {
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
}
