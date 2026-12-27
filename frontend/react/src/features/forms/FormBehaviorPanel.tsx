/**
 * ADR 1322 D1 (Campaign Studio BEH-06) — form analysis on a form's own page:
 * where people slow down, come back, correct, hit errors and leave, per field.
 *
 * Counts and timing only. The page says so, and it is true: the capture never reads
 * what anyone typed, and the server keeps only field keys the form allows
 * (`features/site/formCapture.ts`, `analytics/formBehavior.ts`). Under 30 starts the
 * fields are withheld and the page says how many more are needed. The browser's
 * count of sends is shown beside the stored sends and never divided by it: the two
 * are counted in different places. Shown only where heat maps are on (the same
 * purpose and data class, ADR 1322 dimension 2). The figures load when the panel is
 * opened, so a form page view costs no analytics read unless someone asks.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { useFormat } from '../../i18n/useFormat.js';
import { Button } from '../../ui/Button.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { InlineState } from '../../ui/InlineState.js';
import { getFormBehavior, type FormBehavior, type FormFieldBehavior } from './formsClient.js';

const DAYS = [7, 30, 90] as const;
const DEVICES = ['all', 'mobile', 'tablet', 'desktop'] as const;

export function FormBehaviorPanel({ orgId, formId }: { orgId: string; formId: string }): JSX.Element | null {
  const { enabled } = useFeatureAccess('analytics.heatmaps');
  if (!enabled || !orgId || !formId) return null;
  return <FormBehaviorBody orgId={orgId} formId={formId} />;
}

function FormBehaviorBody({ orgId, formId }: { orgId: string; formId: string }): JSX.Element {
  const { t } = useTranslation('forms');
  const fmt = useFormat();
  const [days, setDays] = useState<(typeof DAYS)[number]>(30);
  const [device, setDevice] = useState<(typeof DEVICES)[number]>('all');
  const [view, setView] = useState<FormBehavior | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    if (!open) return undefined;
    let live = true;
    setView(null); setFailed(false);
    getFormBehavior(orgId, formId, { days, device }).then((v) => { if (live) setView(v); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [orgId, formId, days, device, open]);
  useEffect(load, [load]);

  const pct = (n: number): string => fmt.percent(n, { maximumFractionDigits: 0 });
  const timeOf = (slot: number | null): string => (slot === null ? '—' : t(`behaviorTime_${Math.min(slot, 7)}`));
  const columns: DataColumn<FormFieldBehavior>[] = [
    { key: 'label', header: t('behaviorColField'), render: (f) => f.label },
    { key: 'reached', header: t('behaviorColReached'), render: (f) => pct(f.reachedShare), sortValue: (f) => f.reachedShare, align: 'right' },
    { key: 'time', header: t('behaviorColTime'), render: (f) => timeOf(f.typicalSlot), sortValue: (f) => f.typicalSlot, align: 'right' },
    { key: 'returns', header: t('behaviorColReturns'), render: (f) => fmt.number(f.returns), sortValue: (f) => f.returns, align: 'right' },
    { key: 'deletes', header: t('behaviorColDeletes'), render: (f) => fmt.number(f.deletes), sortValue: (f) => f.deletes, align: 'right' },
    { key: 'errors', header: t('behaviorColErrors'), render: (f) => fmt.number(f.errors), sortValue: (f) => f.errors, align: 'right' },
    { key: 'left', header: t('behaviorColLeft'), render: (f) => pct(f.leftShare), sortValue: (f) => f.leftShare, align: 'right' },
  ];

  return (
    <section className="surface-card u-gap-2" aria-labelledby="form-behavior-heading">
      <div className="u-flex u-items-center u-gap-2 u-flex-wrap">
        <h2 id="form-behavior-heading" className="u-fs-16 u-m-0 u-flex-1">{t('behaviorHeading')}</h2>
        <Button variant="secondary" size="sm" aria-expanded={open} aria-controls="form-behavior-body" onClick={() => setOpen((o) => !o)}>{open ? t('behaviorHide') : t('behaviorShow')}</Button>
      </div>
      <p className="u-m-0 u-fs-12 muted">{t('behaviorPromise')}</p>
      {!open ? null : (
      <div id="form-behavior-body" className="u-grid u-gap-2">
      <div className="u-flex u-items-center u-gap-2 u-flex-wrap">
        <select className="u-w-auto" value={days} onChange={(e) => setDays(Number(e.target.value) as (typeof DAYS)[number])} aria-label={t('behaviorDaysLabel')}>
          {DAYS.map((d) => <option key={d} value={d}>{t('behaviorDays', { n: d })}</option>)}
        </select>
        <select className="u-w-auto" value={device} onChange={(e) => setDevice(e.target.value as (typeof DEVICES)[number])} aria-label={t('behaviorDeviceLabel')}>
          {DEVICES.map((d) => <option key={d} value={d}>{t(`behaviorDevice_${d}`)}</option>)}
        </select>
      </div>
      {failed ? (
        <InlineState kind="failed" announce={t('behaviorFailed')} announcePolite message={t('behaviorFailed')} action={<Button variant="secondary" size="sm" onClick={load}>{t('behaviorRetry')}</Button>} />
      ) : view === null ? (
        <InlineState kind="loading" message={t('behaviorLoading')} />
      ) : (
        <>
          <dl className="u-flex u-gap-4 u-flex-wrap u-m-0" data-testid="form-behavior-totals">
            <div><dt className="u-label-sm">{t('behaviorViews')}</dt><dd className="u-m-0">{fmt.number(view.views)}</dd></div>
            <div><dt className="u-label-sm">{t('behaviorStarted')}</dt><dd className="u-m-0">{fmt.number(view.started)}</dd></div>
            <div><dt className="u-label-sm">{t('behaviorSubmitted')}</dt><dd className="u-m-0">{fmt.number(view.submitted)}</dd></div>
            <div><dt className="u-label-sm">{t('behaviorServerSubmitted')}</dt><dd className="u-m-0">{fmt.number(view.serverSubmitted)}</dd></div>
          </dl>
          {view.shortfall > 0 ? (
            <InlineState kind="empty" message={t('behaviorTooFew', { n: view.shortfall })} />
          ) : view.fields.length === 0 ? (
            <InlineState kind="empty" message={t('behaviorNoFields')} />
          ) : (
            <DataTable caption={t('behaviorHeading')} columns={columns} rows={view.fields} rowKey={(f) => f.key} />
          )}
        </>
      )}
      </div>
      )}
    </section>
  );
}
