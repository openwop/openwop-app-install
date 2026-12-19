/**
 * Campaign Studio CRV-01 — the visual brief's palette and exact-size fields, as the
 * editor types them. Pure, so the rules are tested without the page.
 */

/** The server's limits (creativeBriefsService `MAX.palette`, `SIZE_PX`, 40 chars a colour). */
export const PALETTE_MAX = 8;
export const SIZE_PX = { min: 16, max: 16384 } as const;

/** The render reads a palette entry as a colour only when it is a hex value
 *  (renderCreative `HEX_COLOR_RE`); anything else is a note to the designer. */
const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/** "<hex>, a colour name" → ['<hex>', 'a colour name']: comma or line separated, trimmed, empties
 *  and repeats dropped, capped like the server caps it. */
export function parsePalette(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[,\n]/)) {
    const c = raw.trim().slice(0, 40);
    if (c && !out.includes(c)) out.push(c);
  }
  return out.slice(0, PALETTE_MAX);
}

/** How many entries were typed beyond the cap (they would be dropped on save). */
export function paletteOverflow(text: string): number {
  const all = new Set(text.split(/[,\n]/).map((c) => c.trim().slice(0, 40)).filter(Boolean));
  return Math.max(0, all.size - PALETTE_MAX);
}

/** The entries the render cannot use as a colour. */
export function nonHexEntries(palette: readonly string[]): string[] {
  return palette.filter((c) => !HEX_RE.test(c));
}

export type SizeInput =
  | { ok: true; size?: { widthPx: number; heightPx: number } }
  | { ok: false };

/** Both boxes empty is "no exact size". Otherwise both must be whole pixels in range. */
export function parseSize(width: string, height: string): SizeInput {
  const w = width.trim(); const h = height.trim();
  if (!w && !h) return { ok: true };
  const px = (s: string): number | null => {
    if (!/^\d{1,5}$/.test(s)) return null;
    const n = Number(s);
    return n >= SIZE_PX.min && n <= SIZE_PX.max ? n : null;
  };
  const widthPx = px(w); const heightPx = px(h);
  if (widthPx === null || heightPx === null) return { ok: false };
  return { ok: true, size: { widthPx, heightPx } };
}
