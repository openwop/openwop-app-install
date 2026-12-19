/**
 * Campaign Studio BEH-03 — attention by section as hot, warm, cold or no time
 * recorded, in place of raw seconds alone. Pure.
 *
 * A level compares a section with the one held longest ON THIS PAGE, in this period
 * and device: at least two thirds of that time is hot, at least one third warm, less
 * is cold. It is a ranking within the page, not a benchmark, and the table says so.
 *
 * `none` is a section that is on the page now and has no heat row: nobody who allowed
 * analytics had it in view long enough to count. It is listed only when some section
 * WAS measured (otherwise nothing was measured and the empty state says that), and
 * only for a section the host says is on the page (it has a `position`). A section
 * removed from the page is never listed as unseen.
 */
import type { HeatmapView, HeatSectionLabel } from './analyticsClient.js';

export type AttentionLevel = 'hot' | 'warm' | 'cold' | 'none';
export interface AttentionRow { section: string; level: AttentionLevel; avgMs: number | null; views: number }

export const HOT_SHARE = 2 / 3;
export const WARM_SHARE = 1 / 3;

export function attentionRows(attention: HeatmapView['attention'], sections: readonly HeatSectionLabel[] | undefined): AttentionRow[] {
  if (attention.length === 0) return [];
  const longest = attention.reduce((m, a) => Math.max(m, a.avgMs), 0);
  const seen: AttentionRow[] = attention.map((a) => {
    const share = longest > 0 ? a.avgMs / longest : 0;
    return { section: a.section, level: share >= HOT_SHARE ? 'hot' : share >= WARM_SHARE ? 'warm' : 'cold', avgMs: a.avgMs, views: a.views };
  });
  const measured = new Set(attention.map((a) => a.section));
  const unseen: AttentionRow[] = (sections ?? [])
    .filter((s) => s.position !== undefined && !measured.has(s.id))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((s) => ({ section: s.id, level: 'none', avgMs: null, views: 0 }));
  return [...seen, ...unseen];
}

/** Chip class per level. The level's name is always printed in the chip, and no
 *  status colour is used: a cold section is not an error. */
export const ATTENTION_CHIP: Record<AttentionLevel, string> = { hot: 'chip chip--accent', warm: 'chip', cold: 'chip chip--muted', none: 'chip chip--muted' };
