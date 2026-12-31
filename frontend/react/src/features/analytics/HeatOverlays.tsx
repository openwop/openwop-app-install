/**
 * ADR 0951 P5 (BEH-02) — scroll depth and attention drawn on the page.
 *
 * Both are laid over the page in document fractions, like the click squares: a band per
 * 5% of the page's height, darker where more page views got that far, and a tint per
 * section by its attention level. The tables under them carry every number.
 */
import type { JSX, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../i18n/format.js';
import type { AttentionLevel, AttentionRow } from './heatAttention.js';

/** The drawing's own units on both axes (one click square). */
export const GRID = 50;
/** Where a section sits on the drawn page, as shares of the page's height. */
export interface SectionBox { id: string; top: number; height: number }

/** One band per 5% of the page: `reach` is the share of page views that got to its top
 *  edge, which is the same figure the table prints for that depth. */
export function scrollBands(scrollReach: readonly number[]): Array<{ depth: number; reach: number }> {
  return scrollReach.slice(0, 20).map((reach, i) => ({ depth: i / 20, reach }));
}

const TINT: Record<AttentionLevel, number> = { hot: 0.6, warm: 0.35, cold: 0.12, none: 0 };

function Frame({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return <svg className="heatmap-grid" viewBox={`0 0 ${GRID} ${GRID}`} preserveAspectRatio="none" role="img" aria-label={label}>{children}</svg>;
}

export function ScrollBands({ scrollReach, foldLine }: { scrollReach: readonly number[]; foldLine: ReactNode }): JSX.Element {
  const { t } = useTranslation('analytics');
  return (
    <Frame label={t('heatScrollAlt')}>
      {scrollBands(scrollReach).map((b) => (
        <rect key={b.depth} data-depth={b.depth} data-reach={b.reach} x={0} y={b.depth * GRID} width={GRID} height={GRID / 20} fill="var(--clay)" fillOpacity={0.65 * b.reach} />
      ))}
      {foldLine}
    </Frame>
  );
}

/** Only a section that is both on the drawn page and in the table is tinted. */
export function SectionTints({ rows, boxes }: { rows: readonly AttentionRow[]; boxes: readonly SectionBox[] }): JSX.Element {
  const { t } = useTranslation('analytics');
  const level = new Map(rows.map((r) => [r.section, r.level]));
  const drawn = boxes.flatMap((b) => { const l = level.get(b.id); return l && b.height > 0 ? [{ ...b, level: l }] : []; });
  return (
    <Frame label={t('heatAttentionAlt', { n: formatNumber(drawn.length) })}>
      {drawn.map((b, i) => (
        <rect key={`${b.id}.${i}`} data-section={b.id} data-attention={b.level} x={0} y={b.top * GRID} width={GRID} height={b.height * GRID} fill="var(--clay)" fillOpacity={TINT[b.level]} />
      ))}
    </Frame>
  );
}
