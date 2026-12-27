/**
 * ADR 1276 D5 (Campaign Studio ANL-03) — one page's views broken down by source,
 * device, location, variant and new or returning visitor. Opened from a row of the
 * top-pages table and read on open for that page and window only.
 *
 * Every state is said: loading, a failed read, a page with no views in the window, and
 * the parts the data cannot answer yet (no country without a configured region lookup,
 * no device on views recorded before this shipped) as an explicit "Unknown" row.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from '../../ui/Modal.js';
import { InlineState } from '../../ui/InlineState.js';
import { TableScroll } from '../../ui/DataTable.js';
import { useFormat } from '../../i18n/useFormat.js';
import { getPageBreakdown, type AnalyticsWindow, type BreakdownDimension, type PageBreakdown } from './analyticsClient.js';

type DimensionKey = 'source' | 'device' | 'location' | 'variant' | 'visitorType';
const DIMENSIONS: DimensionKey[] = ['source', 'device', 'location', 'visitorType', 'variant'];

/** A country code in the reader's language; the code itself when the browser cannot name it. */
function countryName(code: string, lang: string): string {
  try { return new Intl.DisplayNames([lang], { type: 'region' }).of(code) ?? code; } catch { return code; }
}

function DimensionTable({ dim, data }: { dim: DimensionKey; data: BreakdownDimension }): JSX.Element {
  const { t, i18n } = useTranslation('analytics');
  const f = useFormat();
  const label = (value: string): string => {
    if (value === 'unknown') return t('breakdownUnknown');
    if (dim === 'source' && value === '(direct)') return t('breakdownDirect');
    if (dim === 'device') return t(`breakdownDevice_${value}`, { defaultValue: value });
    if (dim === 'visitorType') return t(`breakdownVisitor_${value}`, { defaultValue: value });
    if (dim === 'variant' && value === 'none') return t('breakdownNoVariant');
    if (dim === 'location') return countryName(value, i18n.language);
    return value;
  };
  const heading = t(`breakdownDim_${dim}`);
  return (
    <section className="u-flex u-flex-col u-gap-1" data-testid={`breakdown-${dim}`}>
      <h3 className="u-label-sm u-m-0">{heading}</h3>
      {data.rows.length === 0 ? <p className="muted u-fs-13 u-m-0">{t('breakdownNoRows')}</p> : (
        <TableScroll label={heading}>
          <table className="data-table">
            <caption className="visually-hidden">{heading}</caption>
            <thead>
              <tr>
                <th scope="col">{heading}</th>
                <th scope="col" className="u-text-right">{t('colViews')}</th>
                <th scope="col" className="u-text-right">{t('breakdownColVisitors')}</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={`${r.experimentId ?? ''}:${r.value}`}>
                  <td>{label(r.value)}{r.experimentId ? <span className="muted u-fs-12"> · {t('breakdownTest', { id: r.experimentId })}</span> : null}</td>
                  <td className="u-text-right u-tabular">{f.number(r.views)}</td>
                  <td className="u-text-right u-tabular">{f.number(r.visitors)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      {data.otherViews > 0 ? <p className="muted u-fs-12 u-m-0">{t('breakdownOther', { count: data.otherViews })}</p> : null}
    </section>
  );
}

export function PageBreakdownPanel({ orgId, path, days, onClose }: { orgId: string; path: string; days: AnalyticsWindow; onClose: () => void }): JSX.Element {
  const { t } = useTranslation('analytics');
  const f = useFormat();
  const [state, setState] = useState<PageBreakdown | 'loading' | 'failed'>('loading');

  useEffect(() => {
    let live = true;
    setState('loading');
    getPageBreakdown(orgId, path, days)
      .then((r) => { if (live) setState(r); })
      .catch(() => { if (live) setState('failed'); });
    return () => { live = false; };
  }, [orgId, path, days]);

  const title = t('breakdownTitle', { path });
  return (
    <Modal label={title} onClose={onClose} showClose>
      <div className="u-grid u-gap-3">
        <h2 className="u-fs-16 u-m-0">{title}</h2>
        <p className="muted u-fs-13 u-m-0">{days ? t('breakdownWindow', { count: days }) : t('breakdownAllTime')}</p>
        {state === 'loading' ? <InlineState kind="loading" message={t('breakdownLoading')} />
          : state === 'failed' ? <InlineState kind="failed" message={t('breakdownFailed')} announce={t('breakdownFailed')} />
          : state.views === 0 ? <InlineState kind="empty" message={t('breakdownEmpty')} />
          : (
            <>
              <p className="u-m-0" data-testid="breakdown-totals">
                {t('breakdownTotals', { views: f.number(state.views), visitors: f.number(state.visitors) })}
                {state.viewsWithoutVisitor > 0 ? <span className="muted u-fs-13"> {t('breakdownWithoutVisitor', { count: state.viewsWithoutVisitor })}</span> : null}
              </p>
              <p className="muted u-fs-12 u-m-0">{t('breakdownHow')}</p>
              <div className="u-grid u-gap-3 card-grid">
                {DIMENSIONS.map((d) => <DimensionTable key={d} dim={d} data={state[d]} />)}
              </div>
            </>
          )}
      </div>
    </Modal>
  );
}
