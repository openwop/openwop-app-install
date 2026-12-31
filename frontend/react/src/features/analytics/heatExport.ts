/**
 * ADR 0951 P5 (BEH-17) — a heat map as a file: the table as CSV and the drawing as PNG,
 * both made in the browser from the read already on screen.
 *
 * Every file says what it was drawn from: page, versions, device, period, source, sample
 * size and date. A withheld map (too few page views) or an empty view has no export, and
 * the builders refuse it themselves, not only the buttons. The picture holds the data and
 * not the page: a browser cannot paint a live page into an image.
 */
import i18n from '../../i18n/index.js';
import { formatNumber } from '../../i18n/format.js';
import type { HeatmapView } from './analyticsClient.js';
import { attentionRows } from './heatAttention.js';
import type { HeatMode } from './heatLink.js';
import { GRID, scrollBands } from './HeatOverlays.js';

export type MetaLine = readonly [label: string, value: string];
type NameOf = (id: string) => string;
/** Colours resolved from the theme: an image has no access to the page's tokens. */
export interface HeatInk { paper: string; ink: string; mark: string }

const pct = (n: number): string => formatNumber(n, { style: 'percent', maximumFractionDigits: 0 });

export function canExport(view: HeatmapView, mode: HeatMode): boolean {
  if (view.sufficient === false) return false;
  if (mode === 'attention') return view.attention.length > 0;
  return mode === 'scroll' ? view.views > 0 && view.scrollReach.length > 0 : view.totalClicks > 0;
}

/** One quoted cell. A value a spreadsheet would run as a formula is kept as text. */
export function csvCell(value: string): string {
  const text = /^\s*[=+\-@]/.test(value) || /^[\t\r]/.test(value) ? `'${value}` : value;
  return `"${text.replace(/"/g, '""')}"`;
}

function square(cell: string): { x: number; y: number } | null {
  const m = /^g(\d+)\.(\d+)$/.exec(cell);
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
}

function table(view: HeatmapView, mode: HeatMode, nameOf: NameOf): string[][] {
  if (mode === 'scroll') {
    return [[i18n.t('analytics:heatColDepth'), i18n.t('analytics:heatColReached')], ...view.scrollReach.map((r, i) => [pct(i / 20), pct(r)])];
  }
  if (mode === 'attention') {
    return [
      [i18n.t('analytics:heatColSection'), i18n.t('analytics:heatColAttention'), i18n.t('analytics:heatColAvgSeconds'), i18n.t('analytics:heatColViews')],
      ...attentionRows(view.attention, view.sections).map((a) => [
        nameOf(a.section), i18n.t(`analytics:heatAttention_${a.level}`),
        a.avgMs === null ? i18n.t('analytics:heatAttentionNoTime') : (Math.round(a.avgMs / 100) / 10).toString(), String(a.views),
      ]),
    ];
  }
  // The squares count each click once; the named rows are the same clicks again, by name.
  const squares = view.clicks.flatMap((c) => { const at = square(c.cell); return at ? [{ ...at, count: c.count }] : []; });
  const named = view.clicks.filter((c) => c.cell.startsWith('s:'));
  const share = (n: number): string => pct(view.totalClicks > 0 ? n / view.totalClicks : 0);
  const row = (label: string, n: number): string[] => [label, String(n), share(n)];
  const head = (label: string): string[] => [label, i18n.t('analytics:heatColClicks'), i18n.t('analytics:heatColShare')];
  const unplaced = view.totalClicks - squares.reduce((n, c) => n + c.count, 0);
  return [
    ...(named.length > 0 ? [head(i18n.t('analytics:heatColElement')), ...named.map((c) => row(nameOf(c.cell.slice(2)), c.count)), []] : []),
    head(i18n.t('analytics:heatColArea')),
    ...squares.map((c) => row(i18n.t('analytics:heatArea', { x: c.x * 2, y: c.y * 2 }), c.count)),
    ...(unplaced > 0 ? [row(i18n.t('analytics:heatExportUnplaced'), unplaced)] : []),
  ];
}

export function heatCsv(view: HeatmapView, mode: HeatMode, meta: readonly MetaLine[], nameOf: NameOf): string | null {
  if (!canExport(view, mode)) return null;
  return [...meta.map((m) => [...m]), [], ...table(view, mode, nameOf)].map((r) => r.map(csvCell).join(',')).join('\r\n');
}

const xml = (s: string): string =>
  // Control characters are not allowed in XML at all, so one in a heading would break the picture.
  s.replace(/[\u0000-\u001f\u007f\ufffe\uffff]/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Break text into lines of at most `max` characters; a longer single word is cut. */
function wrap(text: string, max: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).flatMap((w) => w.match(new RegExp(`.{1,${max}}`, 'gu')) ?? [])) {
    if (line && line.length + word.length + 1 > max) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  return line ? [...lines, line] : lines;
}

const PIC = { width: 760, pad: 24, line: 20, map: { width: 400, height: 667 }, bar: { left: 300, width: 300, step: 32 } } as const;

/** The drawing as a standalone SVG (the PNG is this, rasterised), with its size. */
export function heatPicture(view: HeatmapView, mode: HeatMode, meta: readonly MetaLine[], nameOf: NameOf, ink: HeatInk): { svg: string; width: number; height: number } | null {
  if (!canExport(view, mode)) return null;
  const out: string[] = [];
  const text = (x: number, y: number, s: string, size = 13): void => { out.push(`<text x="${x}" y="${y}" font-size="${size}" fill="${xml(ink.ink)}">${xml(s)}</text>`); };
  const rect = (x: number, y: number, w: number, h: number, opacity: number): void => { out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${xml(ink.mark)}" fill-opacity="${opacity}"/>`); };
  let y = PIC.pad;
  for (const l of meta.flatMap(([label, value]) => wrap(`${label}: ${value}`, 95))) { y += PIC.line; text(PIC.pad, y, l); }
  y += PIC.line;
  if (mode === 'attention') {
    const rows = attentionRows(view.attention, view.sections);
    const longest = rows.reduce((m, r) => Math.max(m, r.avgMs ?? 0), 0);
    for (const r of rows) {
      const name = wrap(nameOf(r.section), 36);
      text(PIC.pad, y + 18, name.length > 1 ? `${name[0]}…` : name[0] ?? '');
      const w = longest > 0 ? (PIC.bar.width * (r.avgMs ?? 0)) / longest : 0;
      rect(PIC.bar.left, y + 4, w, PIC.bar.step - 12, 0.6);
      text(PIC.bar.left + w + 8, y + 18, `${r.avgMs === null ? '' : `${formatNumber(r.avgMs / 1000, { style: 'unit', unit: 'second', maximumFractionDigits: 1 })}, `}${i18n.t(`analytics:heatAttention_${r.level}`)}`);
      y += PIC.bar.step;
    }
  } else {
    const { width, height } = PIC.map;
    if (mode === 'scroll') {
      for (const b of scrollBands(view.scrollReach)) rect(PIC.pad, y + b.depth * height, width, height / 20, 0.65 * b.reach);
      view.scrollReach.forEach((r, i) => { if (i % 2 === 0) text(PIC.pad + width + 12, y + (i / 20) * height + 4, i18n.t('analytics:heatReachedAria', { depth: pct(i / 20), share: pct(r) }), 12); });
    } else {
      const squares = view.clicks.flatMap((c) => { const at = square(c.cell); return at ? [{ ...at, count: c.count }] : []; });
      const max = squares.reduce((m, c) => Math.max(m, c.count), 0);
      for (const c of squares) rect(PIC.pad + (c.x / GRID) * width, y + (c.y / GRID) * height, width / GRID, height / GRID, max > 0 ? 0.15 + 0.85 * (c.count / max) : 0);
    }
    out.push(`<rect x="${PIC.pad}" y="${y}" width="${width}" height="${height}" fill="none" stroke="${xml(ink.ink)}" stroke-opacity="0.4"/>`);
    if (view.fold) {
      const at = y + view.fold.avg * height;
      out.push(`<line x1="${PIC.pad}" x2="${PIC.pad + width}" y1="${at}" y2="${at}" stroke="${xml(ink.ink)}" stroke-width="1.5" stroke-dasharray="6 4"/>`);
    }
    y += height + PIC.line;
    const notes = [...(view.fold ? [i18n.t('analytics:heatFoldLine', { depth: pct(view.fold.avg) })] : []), i18n.t(mode === 'scroll' ? 'analytics:heatScrollFigure' : 'analytics:heatGridCaption')];
    for (const l of wrap(notes.join(' '), 95)) { y += PIC.line; text(PIC.pad, y, l, 12); }
  }
  const height = Math.ceil(y + PIC.pad);
  return {
    width: PIC.width, height,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${PIC.width}" height="${height}" viewBox="0 0 ${PIC.width} ${height}" font-family="system-ui, sans-serif"><rect width="${PIC.width}" height="${height}" fill="${xml(ink.paper)}"/>${out.join('')}</svg>`,
  };
}

export function heatFileName(page: string, mode: HeatMode, ext: 'csv' | 'png', now: Date): string {
  const slug = page.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'home';
  return `heatmap-${mode}-${slug}-${now.toISOString().slice(0, 10)}.${ext}`;
}
