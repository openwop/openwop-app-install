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

/** ADR 0951 P5 (BEH-14) — where on the page the time goes. No name from eye tracking is
 *  used: this measures sections held in view, not where people look. */
export type ReadingPattern = 'top_heavy' | 'even' | 'skips_ahead' | 'unclear';
export const PATTERN_MIN_VIEWS = 100;
export const PATTERN_MIN_SECTIONS = 5;
/** Share of all time that must fall in the first third of the sections. */
export const TOP_HEAVY_SHARE = 0.6;
/** "Even": the section held longest got at most this many times the shortest. */
export const EVEN_RATIO = 2;
/** "Skips ahead": a section got more time than at least this many sections above it. */
export const SKIPPED_SECTIONS = 2;

/**
 * The pattern, or null when there is too little to say (under 100 page views, or under
 * five sections whose place on the page is known).
 *
 * A section's time is its TOTAL (average × the page views that held it), so a section
 * few people reached counts for little. A section on the page with no row counts as
 * zero, but is never called skipped: it may be hidden on the device looked at (ADR 1287),
 * which the read does not say. The first third is rounded up: two sections of five.
 */
export function readingPattern(attention: HeatmapView['attention'], sections: readonly HeatSectionLabel[] | undefined, views: number): ReadingPattern | null {
  const placed = (sections ?? []).filter((s) => s.position !== undefined).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  if (views < PATTERN_MIN_VIEWS || placed.length < PATTERN_MIN_SECTIONS) return null;
  const time = new Map(attention.map((a) => [a.section, a.avgMs * a.views]));
  const held = placed.map((s) => time.get(s.id) ?? 0);
  const total = held.reduce((n, x) => n + x, 0);
  if (total <= 0) return 'unclear';
  const top = held.slice(0, Math.ceil(held.length / 3)).reduce((n, x) => n + x, 0);
  if (top / total >= TOP_HEAVY_SHARE) return 'top_heavy';
  const least = Math.min(...held);
  if (least > 0 && Math.max(...held) <= least * EVEN_RATIO) return 'even';
  if (held.some((x, i) => held.slice(0, i).filter((above) => above > 0 && above < x).length >= SKIPPED_SECTIONS)) return 'skips_ahead';
  return 'unclear';
}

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
