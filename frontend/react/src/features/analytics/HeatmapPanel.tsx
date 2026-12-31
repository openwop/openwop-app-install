/**
 * ADR 0951 P1 — the heat-map view on the Analytics page (lazy-loaded).
 *
 * Aggregate, identifier-free data only: where visitors clicked (2% squares of the
 * page, plus the element or section clicked), how far they scrolled, and how long sections
 * stayed in view. Bots are excluded and their count is stated. An experiment arm
 * under the k-anonymity floor is listed as suppressed, never shown on its own.
 *
 * The click map is drawn on the page's own coordinate space (fractions of the
 * document), not over a screenshot: the host has no page-snapshot capability, so
 * the figure says so and links to the live page, and every number is also in a
 * table (the figure is never the only carrier of the data).
 *
 * ADR 1279 (BEH-09) — a "Layout" picker lists the page versions visitors were shown.
 * Choosing one reads only those visits and draws the map over that version's own
 * sections (HeatLayout, its own chunk), with section names and places from it. A
 * layout the page no longer stores is still listed, and its map is the plain grid.
 *
 * ADR 0951 P5 — scroll depth and attention are drawn on the page too (HeatOverlays), the
 * filters live in the page address (heatLink), and the map on screen can be saved as CSV
 * or PNG (HeatActions). A withheld map has no export.
 */
import { Fragment, Suspense, lazy, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { DeepLinkMissNotice, isDeepLinkMiss } from '../../ui/DeepLinkMissNotice.js';
import { InlineState } from '../../ui/InlineState.js';
import { Tabs, TabPanel } from '../../ui/Tabs.js';
import { formatDate, formatNumber } from '../../i18n/format.js';
import { stripHeadingEmphasis } from '../../lib/headingEmphasis.js';
import { getHeatPages, getHeatmap, type HeatDevice, type HeatLayoutRef, type HeatPageRef, type HeatmapView, type HeatSource } from './analyticsClient.js';

// ADR 1279 — the section renderer is large; only the layout view loads it.
const HeatLayout = lazy(() => import('./HeatLayout.js').then((m) => ({ default: m.HeatLayout })));
import { ATTENTION_CHIP, PATTERN_MIN_SECTIONS, PATTERN_MIN_VIEWS, attentionRows, readingPattern } from './heatAttention.js';
import { HeatActions } from './HeatActions.js';
import { HeatCompare, compareChoices, compareSelection, type HeatSelection, type HeatWindow } from './HeatCompare.js';
import type { MetaLine } from './heatExport.js';
import { heatFiltersForAnother, readHeatFilters, withHeatFilters, withoutHeatFilters, type HeatFilters, type HeatMode } from './heatLink.js';
import { GRID, ScrollBands, SectionTints } from './HeatOverlays.js';

const DEVICE_LABEL = { mobile: 'heatDeviceMobile', tablet: 'heatDeviceTablet', desktop: 'heatDeviceDesktop' } as const;

/** BEH-02 — the scroll table has a row every 10% of the page. The first-screen marker
 *  goes under the last row at or above where the first screen ends. */
export function foldRowAfter(avg: number): number {
  return Math.min(20, Math.max(0, Math.floor(avg * 10 + 1e-9) * 2));
}

function parseGrid(cell: string): { x: number; y: number } | null {
  const m = /^g(\d+)\.(\d+)$/.exec(cell);
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
}

export function HeatmapPanel({ orgId }: { orgId: string }): JSX.Element {
  const { t } = useTranslation(['analytics', 'cms']); // `cms` names the section types
  const ids = useId();
  const [pages, setPages] = useState<HeatPageRef[] | 'error' | null>(null);
  // ADR 0951 P5 — the filters are the page address, so the view can be sent to a colleague.
  const [params, setParams] = useSearchParams();
  const linked = readHeatFilters(params, orgId);
  const listed = Array.isArray(pages) ? pages : [];
  const matched = listed.find((p) => p.pageKey === linked.page);
  const page = matched?.pageKey ?? listed[0]?.pageKey ?? '';
  const { device, days, mode, source } = linked;
  // BEH-08 — one experiment version, and a second selection to set beside this one. ADR
  // 1279 — one page layout (version), or every visit. They belong to the page they were
  // chosen on: a link to a page that is not measured here carries none of them.
  const { arm, compare, layout } = matched ? linked : { arm: '', compare: '', layout: undefined };
  const filters: HeatFilters = { page, device, days, mode, arm, source, compare, ...(layout !== undefined ? { layout } : {}) };
  const update = (patch: Partial<HeatFilters>): void => { setParams(withHeatFilters(params, orgId, { ...filters, ...patch }), { replace: true }); };
  // The read is kept with the selection it answered: until the answer for the selection on
  // screen arrives there is no view, so nothing (a version list, a comparison) is taken from
  // the previous selection's answer.
  const [loaded, setLoaded] = useState<{ key: string; value: HeatmapView | 'error' } | null>(null);
  // Filters left from another client are not this one's: take them out of the address.
  useEffect(() => { if (heatFiltersForAnother(params, orgId)) setParams(withoutHeatFilters(params), { replace: true }); }, [params, orgId, setParams]);
  // The maps are far down the page: someone who opened a link to one is taken to it.
  const root = useRef<HTMLDivElement>(null);
  const opened = useRef(linked.page !== '');
  useEffect(() => {
    if (!opened.current || !root.current) return;
    opened.current = false;
    root.current.scrollIntoView?.({ block: 'start' });
  }, [pages]);

  const viewKey = JSON.stringify([orgId, page, device, days, arm, source, layout ?? null]);
  const view = loaded && loaded.key === viewKey ? loaded.value : null;

  useEffect(() => {
    let live = true;
    setPages(null);
    getHeatPages(orgId).then((p) => { if (live) setPages(p); })
      .catch(() => { if (live) setPages('error'); });
    return () => { live = false; };
  }, [orgId]);

  useEffect(() => {
    if (!page) return;
    let live = true;
    getHeatmap(orgId, { page, device, days, ...(arm ? { arm } : {}), ...(source ? { source } : {}), ...(layout !== undefined ? { version: layout } : {}) }).then((v) => { if (live) setLoaded({ key: viewKey, value: v }); }).catch(() => { if (live) setLoaded({ key: viewKey, value: 'error' }); });
    return () => { live = false; };
  }, [orgId, page, device, days, arm, source, layout, viewKey]);
  // The layouts measured, kept across reads that narrow to one (that answer lists the
  // same layouts), so the picker does not empty itself when one is chosen.
  const [layouts, setLayouts] = useState<HeatLayoutRef[]>([]);
  useEffect(() => { setLayouts([]); }, [orgId, page]);
  useEffect(() => { if (view && view !== 'error' && view.versions) setLayouts(view.versions); }, [view]);

  const grid = useMemo(() => {
    if (!view || view === 'error') return { cells: [] as Array<{ x: number; y: number; count: number }>, max: 0, named: [] as Array<{ id: string; count: number }>, unplaced: 0 };
    const cells: Array<{ x: number; y: number; count: number }> = [];
    const named: Array<{ id: string; count: number }> = [];
    for (const c of view.clicks) {
      const g = parseGrid(c.cell);
      if (g) cells.push({ ...g, count: c.count });
      else if (c.cell.startsWith('s:')) named.push({ id: c.cell.slice(2), count: c.count });
    }
    const placed = cells.reduce((n, c) => n + c.count, 0);
    return { cells, max: cells.reduce((m, c) => Math.max(m, c.count), 0), named: named.slice(0, 20), unplaced: Math.max(0, view.totalClicks - placed) };
  }, [view]);

  const labels = useMemo(() => new Map((view && view !== 'error' ? view.sections ?? [] : []).map((s) => [s.id, s])), [view]);

  /** A section's name: its heading, else its type and place on the page. Null for an
   *  id that is not a page section (an element's own id). */
  const sectionName = (id: string): string | null => {
    const s = labels.get(id);
    if (!s) return id.startsWith('sec:') ? t('heatSectionUnknown', { id: id.slice(4) }) : null;
    if (s.heading) return stripHeadingEmphasis(s.heading);
    const type = t(`cms:sectionType_${s.type}`, { defaultValue: s.type });
    return s.position === undefined ? type : t('heatSectionAt', { type, n: formatNumber(s.position) });
  };

  if (pages === 'error') return <InlineState kind="failed" message={t('heatPagesFailed')} announce={t('heatPagesFailed')} announcePolite />;
  if (pages === null) return <InlineState kind="loading" message={t('heatLoading')} />;
  if (pages.length === 0) return <InlineState kind="empty" message={t('heatNoPages')} />;

  const pct = (n: number): string => formatNumber(n, { style: 'percent', maximumFractionDigits: 0 });
  // Versions with enough page views to be shown on their own; the rest stay disclosed below.
  const arms = view && view !== 'error' ? view.arms.filter((a) => !a.suppressed).map((a) => a.arm) : [];
  // Sources with enough page views to be shown on their own; the rest stay disclosed below.
  const sources = view && view !== 'error' ? (view.sources ?? []).filter((s) => !s.suppressed).map((s) => s.source) : [];
  const selection: HeatSelection = { device, days, ...(arm ? { arm } : {}), ...(source ? { source } : {}), ...(layout !== undefined ? { version: layout } : {}) };
  const layoutRef = layout === undefined ? undefined : layouts.find((l) => l.version === layout);
  const layoutName = (l: HeatLayoutRef | number): string => {
    const ref = typeof l === 'number' ? layouts.find((x) => x.version === l) : l;
    const n = formatNumber(typeof l === 'number' ? l : l.version);
    if (!ref || !ref.versionId) return t('heatLayoutGoneOption', { n });
    return ref.publishedAt ? t('heatLayoutOption', { n, date: formatDate(ref.publishedAt) }) : t('heatLayoutTestOption', { n });
  };
  const choices = compareChoices(selection, arms, sources);
  // A choice the selection has since moved onto (or a version no longer listed) is not compared.
  const other = choices.includes(compare) ? compareSelection(selection, compare) : null;
  const deviceName = (d: HeatDevice): string => (d === 'all' ? t('heatDeviceAll') : t(DEVICE_LABEL[d]));
  // The source joins the labels only when a side is filtered by one, so both sides say it.
  const bySource = Boolean(source || other?.source);
  const sideLabel = (s: HeatSelection): string => [deviceName(s.device), t(`window${s.days}`), s.arm ? t('heatVersion', { arm: s.arm }) : t('heatVersionAll'), ...(bySource ? [s.source ? t(`heatSource_${s.source}`) : t('heatSourceAll')] : []), ...(s.version !== undefined ? [layoutName(s.version)] : [])].join(', ');
  const choiceLabel = (c: string): string => {
    const [kind, value] = [c.slice(0, c.indexOf(':')), c.slice(c.indexOf(':') + 1)];
    return kind === 'device' ? deviceName(value as HeatDevice) : kind === 'days' ? t(`window${value}`) : kind === 'source' ? t(`heatSource_${value}`) : t('heatVersion', { arm: value });
  };
  const secs = (ms: number): string => formatNumber(ms / 1000, { maximumFractionDigits: 1 });
  const share = (n: number, total: number): string => (total > 0 ? pct(n / total) : pct(0));

  const foldLine = view && view !== 'error' && view.fold ? (
    <line data-testid="heat-fold-line" x1={0} x2={GRID} y1={view.fold.avg * GRID} y2={view.fold.avg * GRID} stroke="var(--ink)" strokeWidth={1.5} strokeDasharray="4 3" vectorEffect="non-scaling-stroke">
      <title>{t('heatFoldRow', { depth: pct(view.fold.avg) })}</title>
    </line>
  ) : null;
  const openPage = <a href={page === '/' ? '/' : `/p/${encodeURIComponent(page.replace(/^\//, ''))}`} target="_blank" rel="noreferrer">{t('heatOpenPage')}</a>;
  /** The figure for one tab: over the chosen layout when the page still stores it (ADR
   *  1279), else the plain figure, with a note when a chosen layout is gone. */
  const drawn = (v: HeatmapView, overlay: ComponentProps<typeof HeatLayout>['overlay'], plain: ReactNode): JSX.Element => {
    if (layoutRef?.versionId && v.cmsPageId) {
      return (
        <Suspense fallback={plain}>
          <HeatLayout orgId={orgId} cmsPageId={v.cmsPageId} versionId={layoutRef.versionId} device={device} mode={mode} overlay={overlay} plain={plain} />
        </Suspense>
      );
    }
    if (layout === undefined) return <>{plain}</>;
    const gone = mode === 'clicks' ? 'heatLayoutGone' : mode === 'scroll' ? 'heatLayoutGoneScroll' : 'heatLayoutGoneTable';
    return <div className="u-flex u-flex-col u-gap-1"><p className="u-m-0 u-fs-12 muted" data-testid="heat-layout-gone">{t(gone)}</p>{plain}</div>;
  };
  // What an exported file says it was drawn from.
  const meta: MetaLine[] = view && view !== 'error' ? [
    [t('heatPageLabel'), page],
    [t('heatLayoutLabel'), layout === undefined ? t('heatLayoutAll') : layoutName(layout)],
    [t('heatVersionLabel'), arm ? t('heatVersion', { arm }) : t('heatVersionAll')],
    [t('heatDeviceLabel'), deviceName(device)],
    [t('windowPickerLabel'), t(`window${days}`)],
    [t('heatSourceLabel'), source ? t(`heatSource_${source}`) : t('heatSourceAll')],
    [t('heatColViews'), formatNumber(view.views)],
    ...(mode === 'scroll' && view.fold ? [[t('heatExportFold'), pct(view.fold.avg)] as const] : []),
  ] : [];
  const nameOf = (id: string): string => sectionName(id) ?? id;

  return (
    <div ref={root} className="u-flex u-flex-col u-gap-3">
      <DeepLinkMissNotice show={isDeepLinkMiss(linked.page, true, matched)} onClear={() => setParams(withoutHeatFilters(params), { replace: true })} />
      <div className="action-bar u-gap-2 u-items-center">
        <select value={page} onChange={(e) => update({ page: e.target.value, arm: '', compare: '', layout: undefined })} className="u-w-auto" aria-label={t('heatPageLabel')}>
          {pages.map((p) => <option key={p.pageKey} value={p.pageKey}>{p.pageKey}</option>)}
        </select>
        <select value={device} onChange={(e) => update({ device: e.target.value as HeatDevice })} className="u-w-auto" aria-label={t('heatDeviceLabel')}>
          <option value="all">{t('heatDeviceAll')}</option>
          <option value="desktop">{t('heatDeviceDesktop')}</option>
          <option value="tablet">{t('heatDeviceTablet')}</option>
          <option value="mobile">{t('heatDeviceMobile')}</option>
        </select>
        <select value={String(days)} onChange={(e) => update({ days: Number(e.target.value) as HeatWindow })} className="u-w-auto" aria-label={t('windowPickerLabel')}>
          <option value="7">{t('window7')}</option>
          <option value="30">{t('window30')}</option>
          <option value="90">{t('window90')}</option>
        </select>
        {arms.length > 0 || arm ? (
          <select value={arm} onChange={(e) => update({ arm: e.target.value })} className="u-w-auto" aria-label={t('heatVersionLabel')}>
            <option value="">{t('heatVersionAll')}</option>
            {[...new Set([...(arm ? [arm] : []), ...arms])].map((a) => <option key={a} value={a}>{t('heatVersion', { arm: a })}</option>)}
          </select>
        ) : null}
        {sources.length > 0 || source ? (
          <select value={source} onChange={(e) => update({ source: e.target.value as HeatSource | '' })} className="u-w-auto" aria-label={t('heatSourceLabel')}>
            <option value="">{t('heatSourceAll')}</option>
            {[...new Set([...(source ? [source] : []), ...sources])].map((s) => <option key={s} value={s}>{t(`heatSource_${s}`)}</option>)}
          </select>
        ) : null}
        {layouts.length > 0 || layout !== undefined ? (
          <select value={layout === undefined ? '' : String(layout)} onChange={(e) => update({ layout: e.target.value ? Number(e.target.value) : undefined })} className="u-w-auto" aria-label={t('heatLayoutLabel')}>
            <option value="">{t('heatLayoutAll')}</option>
            {(layout !== undefined && !layouts.some((l) => l.version === layout) ? [{ version: layout, views: 0 }, ...layouts] : layouts).map((l) => (
              <option key={l.version} value={String(l.version)}>{layoutName(l)}</option>
            ))}
          </select>
        ) : null}
        <select value={other ? compare : ''} onChange={(e) => update({ compare: e.target.value })} className="u-w-auto" aria-label={t('heatCompareLabel')}>
          <option value="">{t('heatCompareNone')}</option>
          {choices.map((c) => <option key={c} value={c}>{t('heatCompareWith', { what: choiceLabel(c) })}</option>)}
        </select>
      </div>
      <Tabs<HeatMode>
        idBase={`${ids}-heat`}
        label={t('heatModeLabel')}
        value={mode}
        onChange={(m) => update({ mode: m })}
        items={[{ id: 'clicks', label: t('heatModeClicks') }, { id: 'scroll', label: t('heatModeScroll') }, { id: 'attention', label: t('heatModeAttention') }]}
      />
      <TabPanel idBase={`${ids}-heat`} tabId={mode}>
        {view === 'error' ? (
          <InlineState kind="failed" message={t('heatFailed')} announce={t('heatFailed')} announcePolite />
        ) : view === null ? (
          <InlineState kind="loading" message={t('heatLoading')} />
        ) : view.views === 0 && view.totalClicks === 0 && view.attention.length === 0 ? (
          <InlineState kind="empty" message={t('heatEmpty')} />
        ) : view.sufficient === false ? (
          // BEH-18 — too few page views to draw: say how many there are and how many it takes.
          <div className="u-flex u-flex-col u-gap-2" data-testid="heat-too-few">
            <InlineState kind="empty" message={t('heatTooFew', { count: view.views, min: formatNumber(view.minViews ?? 30) })} />
            <p className="u-m-0 u-fs-12 muted">{t('heatTooFewHelp')}</p>
          </div>
        ) : (
          <div className="u-flex u-flex-col u-gap-3">
            <p className="u-m-0 u-fs-12 muted">
              {t('heatSummary', { views: formatNumber(view.views), clicks: formatNumber(view.totalClicks), bots: formatNumber(view.bots) })}
            </p>
            {view.arms.some((a) => a.suppressed) ? <p className="u-m-0 u-fs-12 muted">{t('heatArmsSuppressed', { n: 30 })}</p> : null}
            {(view.sources ?? []).some((s) => s.suppressed) ? <p className="u-m-0 u-fs-12 muted">{t('heatSourcesSuppressed', { n: 30 })}</p> : null}
            {other ? (
              <HeatCompare orgId={orgId} page={page} mode={mode} a={view} aLabel={sideLabel(selection)} other={other} bLabel={sideLabel(other)} sectionName={sectionName} />
            ) : mode === 'clicks' ? (
              <div className="u-flex u-flex-col u-gap-3">
                {(() => {
                  const gridSvg = (
                    <svg
                      className="heatmap-grid"
                      viewBox={`0 0 ${GRID} ${GRID}`}
                      preserveAspectRatio="none"
                      role="img"
                      aria-label={t('heatGridAlt', { clicks: formatNumber(view.totalClicks) })}
                    >
                      {grid.cells.map((c) => (
                        <rect key={`${c.x}.${c.y}`} x={c.x} y={c.y} width={1} height={1} fill="var(--clay)" fillOpacity={grid.max > 0 ? 0.15 + 0.85 * (c.count / grid.max) : 0} />
                      ))}
                      {foldLine}
                    </svg>
                  );
                  const plain = (
                    <figure className="u-m-0 u-flex u-flex-col u-gap-1">
                      {gridSvg}
                      <figcaption className="u-fs-12 muted">
                        {view.fold ? <>{t('heatFoldLine', { depth: pct(view.fold.avg) })}{' '}</> : null}
                        {t('heatGridCaption')}{' '}
                        {openPage}
                      </figcaption>
                    </figure>
                  );
                  return drawn(view, gridSvg, plain);
                })()}
                {grid.unplaced > 0 ? <p className="u-m-0 u-fs-12 muted">{t('heatUnplaced', { n: formatNumber(grid.unplaced) })}</p> : null}
                {grid.named.length > 0 ? (
                  <table className="u-w-full">
                    <caption className="u-text-left u-fs-12 muted">{t('heatNamedCaption')}</caption>
                    <thead><tr><th className="u-text-left">{t('heatColElement')}</th><th className="u-text-right">{t('heatColClicks')}</th><th className="u-text-right">{t('heatColShare')}</th></tr></thead>
                    <tbody>
                      {grid.named.map((n) => {
                        const section = sectionName(n.id);
                        return <tr key={n.id}>{section ? <td className="u-fs-12">{t('heatInSection', { section })}</td> : <td className="u-mono u-fs-12">{n.id}</td>}<td className="u-text-right">{formatNumber(n.count)}</td><td className="u-text-right">{share(n.count, view.totalClicks)}</td></tr>;
                      })}
                    </tbody>
                  </table>
                ) : null}
                {grid.cells.length > 0 ? (
                  <table className="u-w-full">
                    <caption className="u-text-left u-fs-12 muted">{t('heatAreasCaption')}</caption>
                    <thead><tr><th className="u-text-left">{t('heatColArea')}</th><th className="u-text-right">{t('heatColClicks')}</th></tr></thead>
                    <tbody>
                      {[...grid.cells].sort((a, b) => b.count - a.count).slice(0, 10).map((c) => (
                        <tr key={`${c.x}.${c.y}`}>
                          <td className="u-fs-12">{t('heatArea', { x: c.x * 2, y: c.y * 2 })}</td>
                          <td className="u-text-right">{formatNumber(c.count)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : null}
              </div>
            ) : mode === 'scroll' ? (
              <div className="u-flex u-flex-col u-gap-3">
              {view.fold ? (
                <div className="u-flex u-flex-col u-gap-1" data-testid="heat-fold">
                  <p className="u-m-0">{t('heatFold', { depth: pct(view.fold.avg), past: pct(view.fold.past) })}</p>
                  <p className="u-m-0 u-fs-12 muted">{t('heatFoldFrom', { count: view.fold.views, views: formatNumber(view.fold.views) })}</p>
                  {(view.foldByDevice?.length ?? 0) > 1 ? (
                    <ul className="u-m-0 u-pl-3 u-fs-12" aria-label={t('heatFoldDevices')}>
                      {view.foldByDevice!.map((d) => (
                        <li key={d.device}>{t('heatFoldDevice', { device: t(DEVICE_LABEL[d.device]), depth: pct(d.avg), past: pct(d.past) })}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : (
                <p className="u-m-0 u-fs-12 muted" data-testid="heat-fold-none">{t('heatFoldNone')}</p>
              )}
              {(() => {
                if (view.scrollReach.length === 0) return null;
                const bands = <ScrollBands scrollReach={view.scrollReach} foldLine={foldLine} />;
                return drawn(view, bands, (
                  <figure className="u-m-0 u-flex u-flex-col u-gap-1">
                    {bands}
                    <figcaption className="u-fs-12 muted">
                      {view.fold ? <>{t('heatFoldLine', { depth: pct(view.fold.avg) })}{' '}</> : null}
                      {t('heatScrollFigure')}{' '}{openPage}
                    </figcaption>
                  </figure>
                ));
              })()}
              <table className="u-w-full">
                <caption className="u-text-left u-fs-12 muted">{t('heatScrollCaption')}</caption>
                <thead><tr><th className="u-text-left">{t('heatColDepth')}</th><th className="u-text-left">{t('heatColReached')}</th></tr></thead>
                <tbody>
                  {view.scrollReach.map((r, i) => (i % 2 === 0 ? (
                    <Fragment key={i}>
                      <tr>
                        <td className="u-fs-12">{pct(i / 20)}</td>
                        <td className="u-flex u-gap-2 u-items-center">
                          <meter className="heatmap-meter" min={0} max={1} value={r} aria-label={t('heatReachedAria', { depth: pct(i / 20), share: pct(r) })} />
                          <span className="u-fs-12">{pct(r)}</span>
                        </td>
                      </tr>
                      {view.fold && foldRowAfter(view.fold.avg) === i ? (
                        <tr data-testid="heat-fold-row">
                          <td colSpan={2}><span className="chip chip--accent">{t('heatFoldRow', { depth: pct(view.fold.avg) })}</span></td>
                        </tr>
                      ) : null}
                    </Fragment>
                  ) : null))}
                </tbody>
              </table>
              </div>
            ) : view.attention.length === 0 ? (
              <InlineState kind="empty" message={t('heatNoSections')} />
            ) : (
              <div className="u-flex u-flex-col u-gap-3">
              {(() => {
                // The order of the sections is one layout's: over several there is no one pattern.
                if (layout === undefined && layouts.length > 1) return <p className="u-m-0 u-fs-12 muted" data-testid="heat-pattern-pick">{t('heatPatternPickLayout')}</p>;
                const pattern = readingPattern(view.attention, view.sections, view.views);
                return pattern === null
                  ? <p className="u-m-0 u-fs-12 muted" data-testid="heat-pattern-none">{t('heatPatternNotEnough', { views: formatNumber(PATTERN_MIN_VIEWS), sections: formatNumber(PATTERN_MIN_SECTIONS) })}</p>
                  : <p className="u-m-0" data-testid="heat-pattern">{t(`heatPattern_${pattern}`)}</p>;
              })()}
              {layout === undefined && view.cmsPageId && layouts.some((l) => l.versionId)
                ? <p className="u-m-0 u-fs-12 muted" data-testid="heat-attention-pick">{t('heatAttentionPickLayout')}</p>
                : drawn(view, (boxes) => <SectionTints rows={attentionRows(view.attention, view.sections)} boxes={boxes} />, null)}
              <table className="u-w-full">
                <caption className="u-text-left u-fs-12 muted">{t('heatAttentionCaption')}</caption>
                <thead><tr><th className="u-text-left">{t('heatColSection')}</th><th className="u-text-left">{t('heatColAttention')}</th><th className="u-text-right">{t('heatColAvgSeconds')}</th><th className="u-text-right">{t('heatColViews')}</th></tr></thead>
                <tbody>
                  {attentionRows(view.attention, view.sections).map((a) => {
                    const section = sectionName(a.section);
                    return (
                      <tr key={a.section} data-attention={a.level}>
                        <td className={section ? 'u-fs-12' : 'u-mono u-fs-12'}>{section ?? a.section}</td>
                        <td><span className={ATTENTION_CHIP[a.level]}>{t(`heatAttention_${a.level}`)}</span></td>
                        <td className="u-text-right">{a.avgMs === null ? t('heatAttentionNoTime') : secs(a.avgMs)}</td>
                        <td className="u-text-right">{formatNumber(a.views)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
            )}
          </div>
        )}
        <HeatActions
          key={`${mode}:${viewKey}`}
          view={view && view !== 'error' && !other ? view : null}
          mode={mode} page={page} meta={meta} nameOf={nameOf}
          link={() => `${window.location.origin}${window.location.pathname}?${withHeatFilters(params, orgId, filters).toString()}`}
        />
      </TabPanel>
    </div>
  );
}
