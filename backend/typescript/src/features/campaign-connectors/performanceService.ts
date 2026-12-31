/**
 * Campaign performance service (ADR 0159). Stores `CampaignPerformanceRecord`s on
 * `DurableCollection`, dedups by the natural key `platform|campaignName|adSet|date`
 * (re-import is idempotent — overlapping date ranges don't double-count), and
 * projects a KPI summary. Tenant+org keyed (CTI-1).
 *
 * @see docs/adr/0159-campaign-studio-connectors-performance.md
 */

import { randomUUID } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { onCampaignDeleted } from '../../host/campaignLifecycle.js';
import { mapAndValidate, parseCsv, autodetectMapping, mappingWithPreset, type ColumnMapping, type ParsedRow } from './csvImport.js';
import type { AdPlatform, CampaignPerformanceRecord, ImportResult, KpiSummary } from './types.js';
// Existing campaign-connectors → campaign-orchestration edge (syncService already
// reads getCampaignByBrief there) — used to resolve the display currency (CMPUX-15).
import { getCampaign, listCampaigns } from '../campaign-orchestration/campaignService.js';

const records = new DurableCollection<CampaignPerformanceRecord>(
  'campaign-connectors:perf',
  (r) => `${r.tenantId}::${r.id}`,
);
declareCollection('campaign-connectors:perf', { // ADR 1169 P2
  owner: 'campaign-connectors', description: 'One daily ad performance row of an org: platform, campaign and ad set names, optional campaign link, spend, impressions, clicks, conversions, revenue and currency', tenantKey: 'id-prefix', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'kept until a re-pull replaces a legacy labelled row or its linked campaign is deleted' }, references: [{ field: 'campaignId', target: 'campaign-orchestration:campaign', onDelete: 'cascade' }],
});

// JSON-encode the parts (grade-code AUDIT-6): a raw `|`-joined key collides
// when a campaignName/adSet CONTAINS a `|` (e.g. "Brand | Q3"), silently
// overwriting a different (name, adSet) pair's row — data loss. JSON-encoding
// makes the delimiter unambiguous (the same fix adsAdapter's idemKey uses).
function requireOrg(orgId: unknown): asserts orgId is string {
  if (typeof orgId !== 'string' || orgId.length === 0) {
    throw new OpenwopError('validation_error', '`orgId` is required: performance records belong to one organization.', 400, { field: 'orgId' });
  }
}

const naturalKey = (r: { platform: string; campaignName: string; adSet: string; date: string }): string =>
  JSON.stringify([r.platform, r.campaignName, r.adSet, r.date]);

/** ADR 1022 D3 — one org's records. The org is REQUIRED: an absent or empty
 *  org used to mean "every org in the tenant", and that reached a run surface
 *  and a chain whose org was never filled in. */
export async function listRecords(tenantId: string, orgId: string, campaignId?: string): Promise<CampaignPerformanceRecord[]> {
  requireOrg(orgId);
  const all = await records.listByPrefix(`${tenantId}::`);
  return all
    .filter((r) => r.orgId === orgId && (!campaignId || r.campaignId === campaignId))
    .sort((a, b) => b.date.localeCompare(a.date));
}

/** Persist parsed rows; dedup by natural key (existing row of the same key is
 *  replaced, not duplicated). Returns counts. */
export async function persistRecords(
  tenantId: string, orgId: string, rows: ParsedRow[], source: 'csv' | 'api', campaignId?: string,
  /** INT-01 — count what WOULD be new and what would replace a stored row, and write nothing. */
  opts: { dryRun?: boolean } = {},
): Promise<{ imported: number; deduped: number }> {
  const existing = await records.listByPrefix(`${tenantId}::`);
  const byKey = new Map<string, CampaignPerformanceRecord>();
  for (const r of existing) if (r.orgId === orgId) byKey.set(naturalKey(r), r);

  const importBatchId = randomUUID();
  const now = new Date().toISOString();
  let imported = 0;
  let deduped = 0;
  for (const row of rows) {
    const key = naturalKey(row);
    const prior = byKey.get(key);
    const rec: CampaignPerformanceRecord = {
      id: prior?.id ?? randomUUID(),
      tenantId, orgId,
      ...(campaignId ? { campaignId } : prior?.campaignId ? { campaignId: prior.campaignId } : {}),
      platform: row.platform,
      campaignName: row.campaignName,
      adSet: row.adSet,
      date: row.date,
      spend: row.spend, impressions: row.impressions, clicks: row.clicks, conversions: row.conversions, revenue: row.revenue,
      // R2 CC-SP-7 — keep the intake currency; a re-import WITHOUT one keeps
      // the prior row's (never downgrade captured truth).
      ...(row.currency ? { currency: row.currency } : prior?.currency ? { currency: prior.currency } : {}),
      ctr: row.ctr, cpc: row.cpc, cvr: row.cvr, cpa: row.cpa, roas: row.roas,
      source,
      importBatchId,
      createdAt: prior?.createdAt ?? now,
    };
    if (prior) deduped++; else imported++;
    if (opts.dryRun !== true) await records.put(rec);
    byKey.set(key, rec);
  }
  return { imported, deduped };
}

/** ADR 0907 D3 — before ADR 0907 a campaign-level synced row was labelled
 *  `adSet:'dispatched'`; it is now `'(campaign)'`. When a re-pull lands a
 *  campaign-level row, delete the legacy-labelled API row for the same
 *  (platform, campaign, date), or both would count that day. CSV rows are
 *  never touched. */
export async function deleteLegacyDispatchedRows(
  tenantId: string, orgId: string, rows: ReadonlyArray<{ platform: string; campaignName: string; date: string }>,
): Promise<number> {
  const wanted = new Set(rows.map((r) => naturalKey({ ...r, adSet: 'dispatched' })));
  let removed = 0;
  for (const rec of await records.listByPrefix(`${tenantId}::`)) {
    if (rec.orgId !== orgId || rec.source !== 'api' || rec.adSet !== 'dispatched') continue;
    if (!wanted.has(naturalKey(rec))) continue;
    if (await records.delete(`${tenantId}::${rec.id}`)) removed += 1;
  }
  return removed;
}

/** Import a CSV blob: parse → map (autodetect unless overridden) → validate → persist. */
export async function importCsv(
  tenantId: string, orgId: string, csv: string,
  opts: { mapping?: ColumnMapping; defaultPlatform?: AdPlatform; campaignId?: string; preset?: string; dryRun?: boolean } = {},
): Promise<ImportResult> {
  requireOrg(orgId);
  const { headers, rows } = parseCsv(csv);
  const mapping = opts.mapping ?? (opts.preset ? mappingWithPreset(headers, opts.preset) : autodetectMapping(headers));
  const today = new Date().toISOString().slice(0, 10);
  const { records: parsed, issues } = mapAndValidate(headers, rows, mapping, opts.defaultPlatform ?? 'google', today);
  const { imported, deduped } = await persistRecords(tenantId, orgId, parsed, 'csv', opts.campaignId, { dryRun: opts.dryRun === true });
  const invalid = issues.filter((i) => i.severity === 'error').length;
  // Campaign Studio INT-01 — a preview also says which of the file's columns were read
  // as which field, so a wrong match is seen before anything is saved.
  if (opts.dryRun === true) return { imported, deduped, invalid, issues, dryRun: true, headers, mapping: { ...mapping } };
  return { imported, deduped, invalid, issues };
}

/** Delete the records linked to one MarketingCampaign (tenant+org scoped) —
 *  the demo-seeder clear path (never touches unlinked, user-imported rows). */
export async function deleteRecordsByCampaign(tenantId: string, orgId: string, campaignId: string): Promise<number> {
  const all = await records.listByPrefix(`${tenantId}::`);
  let removed = 0;
  for (const r of all) {
    if (r.orgId !== orgId || r.campaignId !== campaignId) continue;
    await records.delete(`${r.tenantId}::${r.id}`);
    removed += 1;
  }
  return removed;
}

// Content-scout residue — perf rows key on a campaignId; when the campaign is deleted
// they were left dangling. Prune them via the campaign delete seam (this feature cleans
// its OWN store; no reverse-import from campaign-orchestration).
onCampaignDeleted('perf-records-by-campaign', async ({ tenantId, orgId, campaignId }) => {
  await deleteRecordsByCampaign(tenantId, orgId, campaignId);
});

/** Resolve the display currency for a KPI summary (CMPUX-15, no FX): the
 *  RECORDS' own captured currencies first (R2 CC-SP-7 — the intake truth),
 *  merged with campaign budget currencies; a campaign filter uses that
 *  campaign's budget currency. */
export async function resolveKpiCurrency(tenantId: string, recordCurrencies: Set<string>, orgId: string, campaignId?: string): Promise<{ currency: string; mixed: boolean; known: boolean }> {
  if (campaignId) {
    const c = await getCampaign(tenantId, campaignId).catch(() => null);
    // ADR 1022 (CP71WF-36) — another org's campaign tells this org nothing.
    const cur = c && c.orgId === orgId ? c.budget?.currency : undefined;
    return { currency: cur ?? 'USD', mixed: false, known: !!cur };
  }
  const campaigns = await listCampaigns(tenantId, orgId).catch(() => []);
  const currencies = new Set([...recordCurrencies, ...campaigns.map((c) => c.budget?.currency).filter((v): v is string => !!v)]);
  // CC-G2 — the `else 'USD'` branch fires for a MIXED org, and collapsed it into
  // the same string a unanimously-USD org returns. The console then labelled a
  // EUR+GBP workspace's KPI band and per-platform table `$`. Report the
  // ambiguity so the reader is not told something false (same fix as the
  // attribution report's `currencyMixed`).
  // R2 CC-SP-2 — the size-0 branch was ALSO collapsed into 'USD, not mixed':
  // an org with records but no currency evidence anywhere got labelled `$`
  // with confidence. Unknown is its own honest state (`known:false`).
  return { currency: currencies.size === 1 ? [...currencies][0]! : 'USD', mixed: currencies.size > 1, known: currencies.size > 0 };
}

/** Project a KPI summary over the records (optionally scoped to one campaign). */
export async function kpiSummary(tenantId: string, orgId: string, campaignId?: string): Promise<KpiSummary> {
  const all = await listRecords(tenantId, orgId, campaignId);
  const recordCurrencies = new Set(all.map((r) => r.currency).filter((v): v is string => !!v));
  const { currency, mixed: currencyMixed, known: currencyKnown } = await resolveKpiCurrency(tenantId, recordCurrencies, orgId, campaignId);
  return { ...summarizePerformance(all), currency, currencyMixed, currencyKnown };
}

/** ADR 1246 D2.5 — THE aggregation of performance records: every per-campaign or
 *  per-platform total the app shows (`kpiSummary`, campaign-intel's funnel, the
 *  campaign results read) comes from here, so two screens cannot disagree about
 *  the same records. Pure; currency is resolved by the caller. */
export function summarizePerformance(all: CampaignPerformanceRecord[]): Omit<KpiSummary, 'currency' | 'currencyMixed' | 'currencyKnown'> {
  // ADR 0907 D3 — a `null` conversions/revenue is UNREPORTED, not zero. Totals
  // sum the reported values; each ratio divides by the spend/clicks of the rows
  // that reported its numerator (`spendR`, `spendC`, `clicksC`), so a platform
  // that cannot report revenue does not drag ROAS toward 0. `unreported`
  // counts the rows left out, so a reader can say so.
  type Acc = { spend: number; impressions: number; clicks: number; conversions: number; revenue: number; spendC: number; clicksC: number; spendR: number; reportedRevenueRecordCount: number; reportedConversionRecordCount: number };
  const zero = (): Acc => ({ spend: 0, impressions: 0, clicks: 0, conversions: 0, revenue: 0, spendC: 0, clicksC: 0, spendR: 0, reportedRevenueRecordCount: 0, reportedConversionRecordCount: 0 });
  const add = (a: Acc, r: CampaignPerformanceRecord): void => {
    a.spend += r.spend; a.impressions += r.impressions; a.clicks += r.clicks;
    if (r.conversions !== null) { a.conversions += r.conversions; a.spendC += r.spend; a.clicksC += r.clicks; a.reportedConversionRecordCount += 1; }
    if (r.revenue !== null) { a.revenue += r.revenue; a.spendR += r.spend; a.reportedRevenueRecordCount += 1; }
  };
  const t = zero();
  const byPlat = new Map<AdPlatform, Acc>();
  const unreported = { conversions: 0, revenue: 0 };
  let start = ''; let end = '';
  for (const r of all) {
    add(t, r);
    const p = byPlat.get(r.platform) ?? zero();
    add(p, r);
    byPlat.set(r.platform, p);
    if (r.conversions === null) unreported.conversions += 1;
    if (r.revenue === null) unreported.revenue += 1;
    if (!start || r.date < start) start = r.date;
    if (!end || r.date > end) end = r.date;
  }
  const div = (a: number, b: number): number => (b > 0 ? Number((a / b).toFixed(4)) : 0);
  // PERF-4: numeric sentinels/math stay compatible; disclose numerator availability
  // separately, counting actual nonnull rows rather than spend or revenue truthiness.
  const pub = ({ spend, impressions, clicks, conversions, revenue, reportedRevenueRecordCount, reportedConversionRecordCount }: Acc) => ({ spend, impressions, clicks, conversions, revenue, reportedRevenueRecordCount, reportedConversionRecordCount });
  return {
    totals: { ...pub(t), ctr: div(t.clicks, t.impressions), cpc: div(t.spend, t.clicks), cvr: div(t.conversions, t.clicksC), cpa: div(t.spendC, t.conversions), roas: div(t.revenue, t.spendR) },
    byPlatform: [...byPlat.entries()].map(([platform, p]) => ({ platform, ...pub(p), roas: div(p.revenue, p.spendR) })).sort((a, b) => b.spend - a.spend),
    recordCount: all.length,
    ...(unreported.conversions > 0 || unreported.revenue > 0 ? { unreported } : {}),
    dateRange: start ? { start, end } : null,
  };
}

/** Test-only: drop every record. */
export async function __clearPerformance(): Promise<void> {
  await records.__clear();
}

/** ADR 1227 P5 (PRV-7) — the workspace's daily ad performance rows. Keys begin
 *  with `${tenantId}::` and each row's tenant is re-checked. Read only. */
export async function exportPerformanceRecords(tenantId: string): Promise<CampaignPerformanceRecord[]> {
  if (!tenantId) return [];
  return (await records.listByPrefix(`${tenantId}::`)).filter((r) => r.tenantId === tenantId);
}
