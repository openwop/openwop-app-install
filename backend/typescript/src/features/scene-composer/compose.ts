/**
 * ADR 1383 — put several cut-out pictures into one scene. Pure: the same bytes and layout
 * give the same picture. A cut-out's own pixels are only scaled; the one thing drawn is a
 * soft shadow on the scene, under each piece that stands on the floor.
 */
import { Resvg } from '@resvg/resvg-js';
import { rasteriseFull, imageSize } from '../../host/creativeFidelity/index.js';

/** Where a piece goes. `floor`: stands on the floor. `wall`: hangs on the wall. `tabletop`:
 *  stands on the floor piece listed just before it. */
export const PLACES = ['floor', 'wall', 'tabletop'] as const;
export type Place = (typeof PLACES)[number];

export interface ScenePiece {
  mime: string;
  base64: string;
  place: Place;
  /** The piece's width as a share of the picture's width. */
  scale?: number;
  /** The piece's centre, 0 (left) to 1 (right). */
  x?: number;
}
export interface Picture { mime: string; base64: string }
/** A box as shares of the picture, 0–1. */
export interface PlacedBox { x: number; y: number; w: number; h: number }

const GRID = 512;
/** The share of a picture that must be see-through for it to count as a cut-out. */
const MIN_CLEAR = 0.02;

/** Where the visible pixels of a cut-out are, as shares of it; null when it has a
 *  background, or nothing visible. */
export function cutoutBounds(p: Picture): PlacedBox | null {
  const { data } = rasteriseFull(p.mime, p.base64, GRID);
  let clear = 0; let x0 = GRID; let y0 = GRID; let x1 = -1; let y1 = -1;
  for (let y = 0; y < GRID; y += 1) {
    for (let x = 0; x < GRID; x += 1) {
      if ((data[(y * GRID + x) * 4 + 3] ?? 0) < 16) { clear += 1; continue; }
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
  }
  if (x1 < 0 || clear < GRID * GRID * MIN_CLEAR) return null;
  // One cell of slack, so a thin edge between samples is not cut off.
  x0 = Math.max(0, x0 - 1); y0 = Math.max(0, y0 - 1); x1 = Math.min(GRID - 1, x1 + 1); y1 = Math.min(GRID - 1, y1 + 1);
  return { x: x0 / GRID, y: y0 / GRID, w: (x1 - x0 + 1) / GRID, h: (y1 - y0 + 1) / GRID };
}

const FLOOR_LINE = 0.93;
const WALL_CENTRE = 0.3;
const TALLEST: Record<Place, number> = { floor: 0.62, wall: 0.42, tabletop: 0.3 };
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** Lay the pieces out. `aspect` is width over height of each piece's visible part, and
 *  `sceneAspect` the scene's. Every box stays inside the picture. */
export function layoutPieces(pieces: ReadonlyArray<{ place: Place; aspect: number; scale?: number; x?: number }>, sceneAspect: number): PlacedBox[] {
  const count = (place: Place): number => pieces.filter((p) => p.place === place).length;
  const seen: Record<Place, number> = { floor: 0, wall: 0, tabletop: 0 };
  let support: PlacedBox | null = null;
  return pieces.map((p) => {
    const n = count(p.place); const i = seen[p.place]; seen[p.place] += 1;
    const standsOn = p.place === 'tabletop' ? support : null;
    const usual = p.place === 'floor' ? Math.min(0.42, 0.86 / n) : p.place === 'wall' ? Math.min(0.24, 0.8 / n) : standsOn ? standsOn.w * 0.4 : 0.12;
    let w = clamp(p.scale ?? usual, 0.03, 1);
    let h = (w / p.aspect) * sceneAspect;
    const room = standsOn ? Math.min(TALLEST.tabletop, standsOn.y) : TALLEST[p.place];
    if (h > room) { w *= room / h; h = room; }
    const centre = p.x ?? (standsOn ? standsOn.x + standsOn.w / 2 : (i + 0.5) / n);
    const foot = standsOn ? standsOn.y : FLOOR_LINE;
    const box = { x: clamp(centre - w / 2, 0, 1 - w), y: p.place === 'wall' ? WALL_CENTRE - h / 2 : foot - h, w, h };
    if (p.place === 'floor') support = box;
    return box;
  });
}

const ORDER: Record<Place, number> = { wall: 0, floor: 1, tabletop: 2 };

export interface ComposedScene { png: Buffer; width: number; height: number; placed: PlacedBox[] }

/** `bounds` are the pieces' {@link cutoutBounds}. Null when a size cannot be read. */
export function composeScene(scene: Picture, pieces: readonly ScenePiece[], bounds: readonly PlacedBox[]): ComposedScene | null {
  const sceneSize = imageSize(Buffer.from(scene.base64, 'base64'));
  const sizes = pieces.map((p) => imageSize(Buffer.from(p.base64, 'base64')));
  if (!sceneSize || sceneSize.w < 1 || sceneSize.h < 1 || sizes.some((s) => !s)) return null;
  const width = Math.round(clamp(sceneSize.w, 1024, 2048));
  const height = Math.round(clamp((width * sceneSize.h) / sceneSize.w, 256, 4096));
  const placed = layoutPieces(pieces.map((p, i) => ({
    place: p.place, aspect: (bounds[i]!.w * sizes[i]!.w) / (bounds[i]!.h * sizes[i]!.h),
    ...(p.scale !== undefined ? { scale: p.scale } : {}), ...(p.x !== undefined ? { x: p.x } : {}),
  })), width / height);

  const px = (v: number): string => v.toFixed(2);
  const draw = pieces.map((_, i) => i).sort((a, b) => ORDER[pieces[a]!.place] - ORDER[pieces[b]!.place] || a - b).map((i) => {
    const p = pieces[i]!; const b = placed[i]!; const s = sizes[i]!; const v = bounds[i]!;
    const shadow = p.place === 'floor'
      ? `<ellipse cx="${px((b.x + b.w / 2) * width)}" cy="${px((b.y + b.h) * height)}" rx="${px(b.w * width * 0.54)}" ry="${px(Math.min(b.w * width * 0.06, height * 0.03))}" fill="url(#shadow)"/>`
      : '';
    return `${shadow}<svg x="${px(b.x * width)}" y="${px(b.y * height)}" width="${px(b.w * width)}" height="${px(b.h * height)}" viewBox="${v.x * s.w} ${v.y * s.h} ${v.w * s.w} ${v.h * s.h}" preserveAspectRatio="none"><image width="${s.w}" height="${s.h}" href="data:${p.mime};base64,${p.base64}"/></svg>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><radialGradient id="shadow"><stop offset="0" stop-color="#000000" stop-opacity="0.45"/><stop offset="1" stop-color="#000000" stop-opacity="0"/></radialGradient></defs><image width="${width}" height="${height}" preserveAspectRatio="none" href="data:${scene.mime};base64,${scene.base64}"/>${draw}</svg>`;
  return { png: Buffer.from(new Resvg(svg, { font: { loadSystemFonts: false } }).render().asPng()), width, height, placed };
}
