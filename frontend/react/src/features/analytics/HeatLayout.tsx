/**
 * ADR 1279 (Campaign Studio BEH-09) — a heat map drawn on the layout visitors saw: the
 * clicks, and (ADR 0951 P5, BEH-02) how far they scrolled and which sections held them.
 *
 * The chosen page version's own sections, read from the CMS history, rendered by the
 * same public renderer the site uses, at the width of the device being looked at, and
 * scaled down to fit. The click grid is laid over it in the same document fractions
 * the clicks were recorded in. The rendered page is a picture: inert, hidden from
 * assistive technology (the grid keeps its own description, and every number is in the
 * tables below), and nothing in it can be clicked.
 *
 * It is a re-render, not a screenshot: fonts, images still loading and content that
 * depends on the visitor can place things a little differently from what a visitor saw,
 * so the caption says the layout is approximate. A version the page no longer stores,
 * or one that cannot be read, falls back to the plain figure with a note. An overlay that
 * needs to know where each section landed (attention) is a function of the measured places.
 *
 * Lazy (own chunk): the section renderer is large and only this view needs it here.
 */
import { useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { InlineState } from '../../ui/InlineState.js';
import { RenderSections } from '../cms/SectionRenderer.js';
import { getVersion, type Section } from '../cms/cmsClient.js';
import type { HeatDevice } from './analyticsClient.js';
import type { HeatMode } from './heatLink.js';
import type { SectionBox } from './HeatOverlays.js';

/** The page width each device class is drawn at (the middle of its range on the site). */
export const LAYOUT_WIDTH: Record<HeatDevice, number> = { all: 1280, desktop: 1280, tablet: 820, mobile: 390 };

const CAPTION = { clicks: 'heatLayoutCaption', scroll: 'heatLayoutScrollCaption', attention: 'heatLayoutAttentionCaption' } as const;
const UNREADABLE = { clicks: 'heatLayoutUnreadable', scroll: 'heatLayoutUnreadableScroll', attention: 'heatLayoutUnreadableTable' } as const;

/** Where each section landed on the drawn page, as shares of its height. */
function sectionBoxes(page: HTMLElement): SectionBox[] {
  const whole = page.getBoundingClientRect();
  if (whole.height <= 0) return [];
  return [...page.querySelectorAll<HTMLElement>('[data-owx-section]')].map((el) => {
    const r = el.getBoundingClientRect();
    return { id: el.dataset.owxSection ?? '', top: (r.top - whole.top) / whole.height, height: r.height / whole.height };
  });
}

type Load = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; sections: Section[] };

export function HeatLayout({ orgId, cmsPageId, versionId, device, mode, overlay, plain }: {
  orgId: string;
  cmsPageId: string;
  versionId: string;
  device: HeatDevice;
  mode: HeatMode;
  /** What is drawn over the layout. */
  overlay: ReactNode | ((sections: readonly SectionBox[]) => ReactNode);
  /** The figure without a layout, shown while it loads or when it cannot be read. */
  plain: ReactNode;
}): JSX.Element {
  const { t } = useTranslation('analytics');
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const frame = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<{ scale: number; height: number; sections: SectionBox[] } | null>(null);
  const width = LAYOUT_WIDTH[device];

  useEffect(() => {
    let live = true;
    setLoad({ kind: 'loading' });
    getVersion(orgId, cmsPageId, versionId)
      .then((v) => { if (live) setLoad({ kind: 'ready', sections: v.snapshot.sections }); })
      .catch(() => { if (live) setLoad({ kind: 'failed' }); });
    return () => { live = false; };
  }, [orgId, cmsPageId, versionId]);

  // Scale the full-width page down to the frame, and give the frame the scaled height.
  useLayoutEffect(() => {
    if (load.kind !== 'ready') return;
    // React 18 has no `inert` prop: nothing in the picture is focusable or clickable.
    pageRef.current?.setAttribute('inert', '');
    const measure = (): void => {
      const box = frame.current; const page = pageRef.current;
      if (!box || !page) return;
      const scale = Math.min(1, (box.clientWidth || width) / width);
      setFit({ scale, height: Math.ceil(page.scrollHeight * scale), sections: sectionBoxes(page) });
    };
    measure();
    if (typeof ResizeObserver === 'undefined' || !frame.current) return;
    const ro = new ResizeObserver(measure);
    ro.observe(frame.current);
    if (pageRef.current) ro.observe(pageRef.current);
    return () => ro.disconnect();
  }, [load, width]);

  if (load.kind === 'failed') {
    return (
      <div className="u-flex u-flex-col u-gap-1" data-testid="heat-layout-failed">
        <p className="u-m-0 u-fs-12 muted">{t(UNREADABLE[mode])}</p>
        {plain}
      </div>
    );
  }
  if (load.kind === 'loading') {
    return (
      <div className="u-flex u-flex-col u-gap-1">
        <InlineState kind="loading" message={t('heatLayoutLoading')} />
        {plain}
      </div>
    );
  }
  return (
    <figure className="u-m-0 u-flex u-flex-col u-gap-1" data-testid="heat-layout">
      <div ref={frame} className="heatmap-layout" style={fit ? { height: `${fit.height}px` } : undefined}>
        <div
          ref={pageRef}
          className="heatmap-layout-page"
          aria-hidden="true"
          data-width={width}
          style={{ width: `${width}px`, transform: `scale(${fit?.scale ?? 1})` }}
        >
          <RenderSections sections={load.sections} mode="public" />
        </div>
        <div className="heatmap-layout-overlay">{typeof overlay === 'function' ? overlay(fit?.sections ?? []) : overlay}</div>
      </div>
      <figcaption className="u-fs-12 muted">{t(CAPTION[mode], { width })}</figcaption>
    </figure>
  );
}
