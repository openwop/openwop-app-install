/**
 * ADR 1322 D3 (ANL-04) — the funnel's steps for one device class or one traffic
 * source, beside the all-visitor table above it. Views, completions and the rate
 * only: orders join by step, not by visitor, so money and timing are never split,
 * and the screen says so. Views with no device or source (older rows, a browser
 * that sent no agent) are counted, not guessed, and named as such.
 */
import { useEffect, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { useFormat } from '../../i18n/useFormat.js';
import {
  FUNNEL_SPLIT_DEVICES, FUNNEL_SPLIT_SOURCES, getFunnelSplitStats,
  type FunnelSplit, type FunnelSplitStats, type FunnelStatsPeriod,
} from './funnelsClient.js';

type Row = FunnelSplitStats['steps'][number];

function parseSplit(raw: string): FunnelSplit | null {
  const [by, value] = raw.split(':');
  if (by === 'device' && (FUNNEL_SPLIT_DEVICES as readonly string[]).includes(value ?? '')) return { by, value: value as FunnelSplit['value'] } as FunnelSplit;
  if (by === 'source' && (FUNNEL_SPLIT_SOURCES as readonly string[]).includes(value ?? '')) return { by, value: value as FunnelSplit['value'] } as FunnelSplit;
  return null;
}

export function FunnelSplitPanel({ orgId, funnelId, period, reloadKey }: { orgId: string; funnelId: string; period: FunnelStatsPeriod; reloadKey: string | null }): JSX.Element {
  const { t } = useTranslation('funnels');
  const { t: tc } = useTranslation('common');
  const fmt = useFormat();
  const [choice, setChoice] = useState('');
  const [data, setData] = useState<FunnelSplitStats | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const split = parseSplit(choice);

  useEffect(() => {
    const chosen = parseSplit(choice);
    if (!chosen) { setData(null); setFailed(false); return; }
    let live = true;
    setLoading(true);
    getFunnelSplitStats(orgId, funnelId, chosen, period ?? undefined)
      .then((d) => { if (live) { setData(d); setFailed(false); } })
      .catch(() => { if (live) { setData(null); setFailed(true); } })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [orgId, funnelId, period, choice, reloadKey, attempt]);

  const label = (s: FunnelSplit): string => s.by === 'device' ? t(`splitDevice_${s.value}`) : t(`splitSource_${s.value}`);
  const columns: DataColumn<Row>[] = [
    { key: 'step', header: t('colStep'), render: (s) => s.name ?? t(`kind_${s.kind}`) },
    { key: 'views', header: t('colViews'), render: (s) => fmt.number(s.views), sortValue: (s) => s.views },
    { key: 'completions', header: t('colCompletions'), render: (s) => fmt.number(s.completions), sortValue: (s) => s.completions },
    { key: 'conversion', header: t('colConversion'), render: (s) => s.conversion === null ? '—' : `${Math.round(s.conversion * 100)}%`, sortValue: (s) => s.conversion },
  ];

  return (
    <div className="u-grid u-gap-2" data-testid="funnel-split">
      <label className="u-flex u-items-center u-gap-1">
        <span className="u-label-sm">{t('statsSplitLabel')}</span>
        <select value={choice} onChange={(e) => setChoice(e.target.value)}>
          <option value="">{t('statsSplitNone')}</option>
          <optgroup label={t('statsSplitDevices')}>
            {FUNNEL_SPLIT_DEVICES.map((d) => <option key={d} value={`device:${d}`}>{t(`splitDevice_${d}`)}</option>)}
          </optgroup>
          <optgroup label={t('statsSplitSources')}>
            {FUNNEL_SPLIT_SOURCES.map((s) => <option key={s} value={`source:${s}`}>{t(`splitSource_${s}`)}</option>)}
          </optgroup>
        </select>
      </label>
      {!split ? null : loading ? <Skeleton /> : failed ? (
        <div role="alert" className="u-grid u-gap-1 u-justify-start">
          <p className="u-m-0">{t('splitLoadFailed')}</p>
          <Button variant="quiet" size="sm" className="u-w-auto" onClick={() => setAttempt((n) => n + 1)}>{tc('retry')}</Button>
        </div>
      ) : data ? (
        <>
          <h4 className="u-m-0">{t('splitHeading', { value: label(split) })}</h4>
          <DataTable caption={t('captionSplit', { value: label(split) })} columns={columns} rows={data.steps} rowKey={(s) => s.stepId} />
          {data.split.notMeasuredViews > 0 ? <p className="u-label-sm muted u-m-0" data-testid="split-not-measured">{t('splitNotMeasured', { count: data.split.notMeasuredViews })}</p> : null}
          <p className="u-label-sm muted u-m-0">{t('splitNoMoney')}</p>
        </>
      ) : null}
    </div>
  );
}
