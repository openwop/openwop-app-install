/**
 * ADR 1343 D3/D4 (Campaign Studio ANL-12) — "Customers over time": retention by the
 * month of first purchase (or of sign-up), net value per currency, and observed
 * lifetime value by source. The server does every count; this only lays it out.
 *
 * - A month that has not ended is marked "so far", never drawn as a drop.
 * - Each currency is its own figure; nothing is added across currencies.
 * - An average below the server's customer floor shows the count and no figure.
 * - With the store off the section says so, instead of an empty table that would
 *   read as "no customers".
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Notice } from '../../ui/Notice.js';
import { SelectField } from '../../ui/Field.js';
import { TableScroll } from '../../ui/DataTable.js';
import { formatCurrency, formatNumber, formatPercent } from '../../i18n/format.js';
import { minorToMajorString } from '../campaign-brief/budgetUnits.js';
import {
  COHORT_BASES, FeatureDisabledError, getCustomerCohorts,
  type CohortBasis, type CustomerCohortsResult,
} from './campaignIntelClient.js';

const money = (minor: number, currency: string): string => formatCurrency(Number(minorToMajorString(minor, currency)), currency);

function browserTimeZone(): string | undefined {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined; } catch { return undefined; }
}

export function CustomerCohortsSection({ orgId }: { orgId: string }): JSX.Element | null {
  const { t } = useTranslation('campaign-intel');
  const [basis, setBasis] = useState<CohortBasis>('purchase');
  const [source, setSource] = useState('');
  const [result, setResult] = useState<CustomerCohortsResult | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setError(null);
    setBusy(true);
    try {
      const tz = browserTimeZone();
      const r = await getCustomerCohorts(orgId, { basis, ...(source ? { source } : {}), ...(tz ? { tz } : {}) });
      if (mine !== seq.current) return;
      setResult(r);
      setHidden(false);
    } catch (e) {
      if (mine !== seq.current) return;
      if (e instanceof FeatureDisabledError) { setHidden(true); return; }
      setError(t('cohortsLoadFailed'));
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  }, [orgId, basis, source, t]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setResult(null); setSource(''); setBasis('purchase'); }, [orgId]);

  if (hidden) return null;
  const head = (
    <>
      <h2 id="customer-cohorts-title" className="u-mt-0 u-fs-15">{t('cohortsTitle')}</h2>
      <p className="muted u-fs-13 u-mt-0">{t('cohortsHint')}</p>
    </>
  );
  if (!result) {
    return error
      ? <section className="surface-card u-mb-4" aria-labelledby="customer-cohorts-title">{head}<Notice variant="error" announce={error}>{error}</Notice></section>
      : null;
  }
  if (result.status === 'unavailable') {
    return <section className="surface-card u-mb-4" aria-labelledby="customer-cohorts-title" data-testid="cohorts-unavailable">{head}<p className="muted u-fs-13 u-mb-0">{t('cohortsUnavailable')}</p></section>;
  }

  const r = result;
  const maxMonths = r.cohorts.reduce((m, c) => Math.max(m, c.retention.length), 0);
  const monthCols = Array.from({ length: maxMonths }, (_, k) => k);
  const sourceNames = r.sources.map((s) => s.source);
  const label = (s: string): string => (s === 'unknown' ? t('cohortSourceUnknown') : s);

  return (
    <section className="surface-card u-mb-4" aria-labelledby="customer-cohorts-title" aria-busy={busy} data-testid="customer-cohorts">
      {head}
      <div className="u-flex u-items-end u-gap-3 u-flex-wrap u-mb-3">
        <SelectField label={t('cohortBasisLabel')} value={basis} onChange={(e) => { const next = COHORT_BASES.find((b) => b === e.target.value); if (next) setBasis(next); }}>
          {COHORT_BASES.map((b) => <option key={b} value={b}>{t(`cohortBasis_${b}`)}</option>)}
        </SelectField>
        <SelectField label={t('cohortSourceLabel')} value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">{t('cohortSourceAll')}</option>
          {sourceNames.map((s) => <option key={s} value={s}>{label(s)}</option>)}
        </SelectField>
      </div>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      <p className="muted u-fs-13" data-testid="cohorts-coverage">
        {t('cohortsCoverage', { customers: formatNumber(r.coverage.customers), touched: formatNumber(r.coverage.customersWithTouch), guests: formatNumber(r.coverage.ordersWithoutContact), tz: r.timeZone })}
      </p>
      {r.cohorts.length === 0 ? (
        <p className="muted u-fs-13">{t('cohortsEmpty')}</p>
      ) : (
        <TableScroll className="table--stack" label={t('cohortsTableCaption')}>
          <table className="u-w-full">
            <caption className="sr-only">{t('cohortsTableCaption')}</caption>
            <thead>
              <tr className="muted u-fs-13">
                <th scope="col" className="u-text-left u-py-2">{t('colCohort')}</th>
                <th scope="col" className="u-text-right u-py-2">{r.basis === 'signup' ? t('colCohortSignups') : t('colCohortCustomers')}</th>
                {monthCols.map((k) => <th key={k} scope="col" className="u-text-right u-py-2">{t('colCohortMonth', { n: k })}</th>)}
                <th scope="col" className="u-text-right u-py-2">{t('colCohortValue')}</th>
              </tr>
            </thead>
            <tbody>
              {r.cohorts.map((c) => (
                <tr key={c.cohort} data-testid="cohort-row">
                  <td className="u-py-2"><span className="data-stack-label">{t('colCohort')}</span><span className="u-fw-600">{c.cohort}</span></td>
                  <td className="u-text-right u-py-2">
                    <span className="data-stack-label">{r.basis === 'signup' ? t('colCohortSignups') : t('colCohortCustomers')}</span>
                    {formatNumber(c.size)}
                    {c.buyers !== undefined ? <span className="muted"> · {t('cohortBuyers', { n: formatNumber(c.buyers) })}</span> : null}
                  </td>
                  {monthCols.map((k) => {
                    const cell = c.retention[k];
                    return (
                      <td key={k} className="u-text-right u-py-2">
                        <span className="data-stack-label">{t('colCohortMonth', { n: k })}</span>
                        {cell ? <>{formatPercent(cell.share)}{cell.open ? <> <span className="chip chip--muted" data-testid="cohort-open">{t('cohortOpen')}</span></> : null}</> : <span aria-hidden="true">·</span>}
                      </td>
                    );
                  })}
                  <td className="u-text-right u-py-2">
                    <span className="data-stack-label">{t('colCohortValue')}</span>
                    {c.value.length === 0 ? <span aria-hidden="true">—</span> : c.value.map((v) => (
                      <div key={v.currency} data-testid="cohort-value">
                        {money(v.totalMinor, v.currency)}
                        <span className="muted"> · {v.perCustomerMinor === null ? t('cohortTooFew', { n: formatNumber(v.customers) }) : t('cohortPerCustomer', { value: money(v.perCustomerMinor, v.currency) })}</span>
                      </div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      <h3 className="u-fs-13 u-mb-2">{t('ltvTitle')}</h3>
      <p className="muted u-fs-13 u-mt-0">{t('ltvHint', { min: formatNumber(r.minCustomersForAverage) })}</p>
      <TableScroll className="table--stack" label={t('ltvTitle')}>
        <table className="u-w-full">
          <caption className="sr-only">{t('ltvTitle')}</caption>
          <thead>
            <tr className="muted u-fs-13">
              <th scope="col" className="u-text-left u-py-2">{t('colLtvSource')}</th>
              <th scope="col" className="u-text-right u-py-2">{t('colCohortCustomers')}</th>
              {[3, 6, 12].map((m) => <th key={m} scope="col" className="u-text-right u-py-2">{t('colLtvAfter', { n: m })}</th>)}
            </tr>
          </thead>
          <tbody>
            {r.sources.map((s) => (
              <tr key={s.source} data-testid="ltv-row">
                <td className="u-py-2"><span className="data-stack-label">{t('colLtvSource')}</span>{s.source === 'unknown' ? <span className="muted">{label(s.source)}</span> : <span className="u-fw-600">{s.source}</span>}</td>
                <td className="u-text-right u-py-2"><span className="data-stack-label">{t('colCohortCustomers')}</span>{formatNumber(s.customers)}</td>
                {s.ltv.map((cell) => (
                  <td key={cell.months} className="u-text-right u-py-2">
                    <span className="data-stack-label">{t('colLtvAfter', { n: cell.months })}</span>
                    {cell.eligible < r.minCustomersForAverage || cell.value.length === 0
                      ? <span className="muted">{t('cohortTooFew', { n: formatNumber(cell.eligible) })}</span>
                      : cell.value.map((v) => <div key={v.currency}>{v.avgMinor === null ? t('cohortTooFew', { n: formatNumber(cell.eligible) }) : money(v.avgMinor, v.currency)}</div>)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      <p className="muted u-fs-13 u-mb-0">{t('cohortsHeldToday')}</p>
    </section>
  );
}
