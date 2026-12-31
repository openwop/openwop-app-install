/**
 * ADR 0951 P5 (BEH-17) — save the heat map on screen as CSV or PNG, and copy a link to it.
 *
 * The export buttons are absent when there is nothing to export (a withheld map, an empty
 * tab, a comparison); the link is always offered. A picture that could not be made says so.
 */
import { useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { copyToClipboard } from '../../ui/copyToClipboard.js';
import { downloadBlob, svgStringToPngBlob } from '../../canvas/exportUtils.js';
import { formatDate } from '../../i18n/format.js';
import type { HeatmapView } from './analyticsClient.js';
import { canExport, heatCsv, heatFileName, heatPicture, type HeatInk, type MetaLine } from './heatExport.js';
import type { HeatMode } from './heatLink.js';

/** The theme's colours as plain values, read from the page the person is looking at. */
function themeInk(): HeatInk {
  const probe = document.createElement('span');
  document.body.append(probe);
  const read = (token: string): string => { probe.style.color = `var(${token})`; return getComputedStyle(probe).color || 'currentColor'; };
  const ink = { paper: read('--paper'), ink: read('--ink'), mark: read('--clay') };
  probe.remove();
  return ink;
}

export function HeatActions({ view, mode, page, meta, nameOf, link }: {
  /** The view on screen, or null when there is none to export. */
  view: HeatmapView | null;
  mode: HeatMode;
  page: string;
  meta: readonly MetaLine[];
  nameOf: (id: string) => string;
  link: () => string;
}): JSX.Element {
  const { t } = useTranslation('analytics');
  const [png, setPng] = useState<'idle' | 'busy' | 'failed'>('idle');
  const dated = (now: Date): MetaLine[] => [...meta, [t('heatExportDate'), formatDate(now)]];

  const saveCsv = (v: HeatmapView): void => {
    const now = new Date();
    const csv = heatCsv(v, mode, dated(now), nameOf);
    // The mark at the start makes a spreadsheet read the file as UTF-8.
    if (csv !== null) downloadBlob(new Blob([`\ufeff${csv}`], { type: 'text/csv;charset=utf-8' }), heatFileName(page, mode, 'csv', now));
  };
  const savePng = async (v: HeatmapView): Promise<void> => {
    const now = new Date();
    const pic = heatPicture(v, mode, dated(now), nameOf, themeInk());
    if (!pic) return;
    setPng('busy');
    const blob = await svgStringToPngBlob(pic.svg, pic.width, pic.height);
    if (blob) downloadBlob(blob, heatFileName(page, mode, 'png', now));
    setPng(blob ? 'idle' : 'failed');
  };

  return (
    <div className="u-flex u-flex-col u-gap-1">
      <div className="action-bar u-gap-2 u-items-center">
        {view && canExport(view, mode) ? (
          <>
            <Button variant="secondary" size="sm" onClick={() => saveCsv(view)}>{t('heatExportCsv')}</Button>
            <Button variant="secondary" size="sm" loading={png === 'busy'} onClick={() => { void savePng(view); }}>{t('heatExportPng')}</Button>
          </>
        ) : null}
        <Button variant="quiet" size="sm" onClick={() => { void copyToClipboard(link(), t('heatLinkCopied')); }}>{t('heatLinkCopy')}</Button>
      </div>
      <p className="u-m-0 u-fs-12 muted">{t('heatLinkHelp')}</p>
      {png === 'failed' ? <InlineState kind="failed" message={t('heatExportPngFailed')} announce={t('heatExportPngFailed')} /> : null}
    </div>
  );
}
