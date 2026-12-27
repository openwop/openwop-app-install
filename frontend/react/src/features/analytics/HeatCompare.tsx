/**
 * Campaign Studio BEH-08 (part) — two heat maps side by side: the selection on screen
 * against another device, period or experiment version of the same page, with the
 * sample size on each side.
 *
 * Both sides are the same aggregate, identifier-free read the single map uses; this
 * only asks for it twice. A side with too few page views is said to have too few and
 * is never drawn or compared (BEH-18). Every number is in a table; the two click
 * figures are never the only carrier.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { InlineState } from '../../ui/InlineState.js';
import { formatNumber } from '../../i18n/format.js';
import { getHeatmap, HEAT_SOURCES, type HeatDevice, type HeatmapView, type HeatSource } from './analyticsClient.js';

export type HeatWindow = 7 | 30 | 90;
/** `version` (ADR 1279) — one page layout. Both sides keep it, so a comparison is of
 *  the same layout and differs only in the one thing chosen. `source` (BEH-01) — where
 *  the visits came from. */
export interface HeatSelection { device: HeatDevice; days: HeatWindow; arm?: string; source?: HeatSource; version?: number }

const DEVICES: readonly HeatDevice[] = ['all', 'desktop', 'tablet', 'mobile'];
const WINDOWS: readonly HeatWindow[] = [7, 30, 90];

/** What the selection can be compared with: each other device, each other period, and
 *  each other experiment version that has enough page views to be shown on its own.
 *  One thing differs per choice, so a difference can be read. */
export function compareChoices(sel: HeatSelection, arms: readonly string[], sources: readonly HeatSource[] = []): string[] {
  return [
    ...DEVICES.filter((d) => d !== sel.device).map((d) => `device:${d}`),
    ...WINDOWS.filter((d) => d !== sel.days).map((d) => `days:${d}`),
    // With no version selected, "all versions" against one version is offered.
    ...arms.filter((a) => a !== sel.arm).map((a) => `arm:${a}`),
    // BEH-01 — the same for where visits came from.
    ...sources.filter((s) => s !== sel.source).map((s) => `source:${s}`),
  ];
}

/** The other side's selection, or null for a choice that is not a real one. */
export function compareSelection(sel: HeatSelection, choice: string): HeatSelection | null {
  const i = choice.indexOf(':');
  const [kind, value] = [choice.slice(0, i), choice.slice(i + 1)];
  if (kind === 'device') { const d = DEVICES.find((x) => x === value); return d && d !== sel.device ? { ...sel, device: d } : null; }
  if (kind === 'days') { const d = WINDOWS.find((x) => String(x) === value); return d && d !== sel.days ? { ...sel, days: d } : null; }
  if (kind === 'arm') return value && value !== sel.arm ? { ...sel, arm: value } : null;
  if (kind === 'source') { const s = HEAT_SOURCES.find((x) => x === value); return s && s !== sel.source ? { ...sel, source: s } : null; }
  return null;
}

const drawable = (v: HeatmapView): boolean => v.sufficient !== false && (v.views > 0 || v.totalClicks > 0 || v.attention.length > 0);

/** Scroll reach every 10% of the page on both sides, and the gap in percentage points. */
export function scrollCompare(a: HeatmapView, b: HeatmapView): Array<{ depth: number; a: number; b: number; points: number }> {
  return Array.from({ length: 11 }, (_, i) => {
    const [x, y] = [a.scrollReach[i * 2] ?? 0, b.scrollReach[i * 2] ?? 0];
    return { depth: i / 10, a: x, b: y, points: Math.round((y - x) * 100) };
  });
}

/** Named elements and sections on either side, as a share of that side's own clicks
 *  (the two sides rarely have the same number of clicks, so counts alone mislead). */
export function namedCompare(a: HeatmapView, b: HeatmapView): Array<{ id: string; a: { count: number; share: number }; b: { count: number; share: number } }> {
  const side = (v: HeatmapView): Map<string, number> => new Map(v.clicks.flatMap((c) => (c.cell.startsWith('s:') ? [[c.cell.slice(2), c.count] as const] : [])));
  const [ma, mb] = [side(a), side(b)];
  const of = (m: Map<string, number>, total: number, id: string): { count: number; share: number } => {
    const count = m.get(id) ?? 0;
    return { count, share: total > 0 ? count / total : 0 };
  };
  return [...new Set([...ma.keys(), ...mb.keys()])]
    .map((id) => ({ id, a: of(ma, a.totalClicks, id), b: of(mb, b.totalClicks, id) }))
    .sort((x, y) => Math.max(y.a.share, y.b.share) - Math.max(x.a.share, x.b.share) || x.id.localeCompare(y.id))
    .slice(0, 15);
}

/** Average time in view per section on both sides; null where a side recorded none. */
export function attentionCompare(a: HeatmapView, b: HeatmapView): Array<{ section: string; a: number | null; b: number | null }> {
  const [ma, mb] = [new Map(a.attention.map((x) => [x.section, x.avgMs])), new Map(b.attention.map((x) => [x.section, x.avgMs]))];
  return [...new Set([...ma.keys(), ...mb.keys()])].map((section) => ({ section, a: ma.get(section) ?? null, b: mb.get(section) ?? null }));
}

const GRID = 50;
function ClickFigure({ view, label }: { view: HeatmapView; label: string }): JSX.Element {
  const { t } = useTranslation('analytics');
  const cells = useMemo(() => view.clicks.flatMap((c) => {
    const m = /^g(\d+)\.(\d+)$/.exec(c.cell);
    return m ? [{ x: Number(m[1]), y: Number(m[2]), count: c.count }] : [];
  }), [view]);
  const max = cells.reduce((m, c) => Math.max(m, c.count), 0);
  return (
    <figure className="u-m-0 u-flex u-flex-col u-gap-1 u-flex-1">
      <svg className="heatmap-grid" viewBox={`0 0 ${GRID} ${GRID}`} preserveAspectRatio="none" role="img" aria-label={t('heatCompareGridAlt', { label, clicks: formatNumber(view.totalClicks) })}>
        {cells.map((c) => <rect key={`${c.x}.${c.y}`} x={c.x} y={c.y} width={1} height={1} fill="var(--clay)" fillOpacity={max > 0 ? 0.15 + 0.85 * (c.count / max) : 0} />)}
      </svg>
      <figcaption className="u-fs-12 muted">{label}</figcaption>
    </figure>
  );
}

export function HeatCompare({ orgId, page, mode, a, aLabel, other, bLabel, sectionName }: {
  orgId: string; page: string; mode: 'clicks' | 'scroll' | 'attention';
  a: HeatmapView; aLabel: string; other: HeatSelection; bLabel: string;
  sectionName: (id: string) => string | null;
}): JSX.Element {
  const { t } = useTranslation('analytics');
  const [b, setB] = useState<HeatmapView | 'error' | null>(null);
  const { device, days, arm, source, version } = other;
  useEffect(() => {
    let live = true;
    setB(null);
    getHeatmap(orgId, { page, device, days, ...(arm ? { arm } : {}), ...(source ? { source } : {}), ...(version !== undefined ? { version } : {}) }).then((v) => { if (live) setB(v); }).catch(() => { if (live) setB('error'); });
    return () => { live = false; };
  }, [orgId, page, device, days, arm, source, version]);

  const pct = (n: number): string => formatNumber(n, { style: 'percent', maximumFractionDigits: 0 });
  const secs = (ms: number | null): string => (ms === null ? t('heatAttentionNoTime') : formatNumber(ms / 1000, { maximumFractionDigits: 1 }));
  const name = (id: string): string => { const s = sectionName(id); return s ? t('heatInSection', { section: s }) : id; };

  if (b === null) return <InlineState kind="loading" message={t('heatLoading')} />;
  if (b === 'error') return <InlineState kind="failed" message={t('heatCompareFailed', { label: bLabel })} announce={t('heatCompareFailed', { label: bLabel })} announcePolite />;

  const sample = (
    <table className="u-w-full" data-testid="heat-compare-sample">
      <caption className="u-text-left u-fs-12 muted">{t('heatCompareSampleCaption')}</caption>
      <thead><tr><th className="u-text-left">{t('heatCompareColSide')}</th><th className="u-text-right">{t('heatColViews')}</th><th className="u-text-right">{t('heatColClicks')}</th></tr></thead>
      <tbody>
        {[[aLabel, a] as const, [bLabel, b] as const].map(([label, v]) => (
          <tr key={label}><th scope="row" className="u-text-left u-fs-12">{label}</th><td className="u-text-right">{formatNumber(v.views)}</td><td className="u-text-right">{formatNumber(v.totalClicks)}</td></tr>
        ))}
      </tbody>
    </table>
  );
  if (!drawable(b)) {
    return (
      <div className="u-flex u-flex-col u-gap-2" data-testid="heat-compare">
        {sample}
        <p className="u-m-0" data-testid="heat-compare-thin">
          {b.sufficient === false ? t('heatCompareTooFew', { label: bLabel, count: b.views, min: formatNumber(b.minViews ?? 30) }) : t('heatCompareEmpty', { label: bLabel })}
        </p>
      </div>
    );
  }
  return (
    <div className="u-flex u-flex-col u-gap-3" data-testid="heat-compare">
      {sample}
      {mode === 'clicks' ? (
        <>
          <div className="u-flex u-gap-3"><ClickFigure view={a} label={aLabel} /><ClickFigure view={b} label={bLabel} /></div>
          <p className="u-m-0 u-fs-12 muted">{t('heatCompareGridNote')}</p>
          {namedCompare(a, b).length > 0 ? (
            <table className="u-w-full">
              <caption className="u-text-left u-fs-12 muted">{t('heatCompareNamedCaption')}</caption>
              <thead><tr><th className="u-text-left">{t('heatColElement')}</th><th className="u-text-right">{aLabel}</th><th className="u-text-right">{bLabel}</th></tr></thead>
              <tbody>
                {namedCompare(a, b).map((r) => (
                  <tr key={r.id}>
                    <td className="u-fs-12">{name(r.id)}</td>
                    <td className="u-text-right">{t('heatCompareShare', { share: pct(r.a.share), count: formatNumber(r.a.count) })}</td>
                    <td className="u-text-right">{t('heatCompareShare', { share: pct(r.b.share), count: formatNumber(r.b.count) })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </>
      ) : mode === 'scroll' ? (
        <table className="u-w-full">
          <caption className="u-text-left u-fs-12 muted">{t('heatScrollCaption')}</caption>
          <thead><tr><th className="u-text-left">{t('heatColDepth')}</th><th className="u-text-right">{aLabel}</th><th className="u-text-right">{bLabel}</th><th className="u-text-right">{t('heatCompareColGap')}</th></tr></thead>
          <tbody>
            {scrollCompare(a, b).map((r) => (
              <tr key={r.depth}>
                <td className="u-fs-12">{pct(r.depth)}</td>
                <td className="u-text-right">{pct(r.a)}</td>
                <td className="u-text-right">{pct(r.b)}</td>
                <td className="u-text-right">{r.points === 0 ? t('heatCompareGapNone') : t(r.points > 0 ? 'heatCompareGapUp' : 'heatCompareGapDown', { count: Math.abs(r.points) })}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : attentionCompare(a, b).length === 0 ? (
        <InlineState kind="empty" message={t('heatNoSections')} />
      ) : (
        <table className="u-w-full">
          <caption className="u-text-left u-fs-12 muted">{t('heatCompareAttentionCaption')}</caption>
          <thead><tr><th className="u-text-left">{t('heatColSection')}</th><th className="u-text-right">{aLabel}</th><th className="u-text-right">{bLabel}</th></tr></thead>
          <tbody>
            {attentionCompare(a, b).map((r) => (
              <tr key={r.section}><td className="u-fs-12">{sectionName(r.section) ?? r.section}</td><td className="u-text-right">{secs(r.a)}</td><td className="u-text-right">{secs(r.b)}</td></tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
