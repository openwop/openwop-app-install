/**
 * ADR 0352 D7 (Campaign Studio MED-01) — an SVG logo enters the library as a PNG.
 *
 * `image/svg+xml` is not an allowed upload type: an SVG served from this origin is
 * stored script. So the browser draws the file through an `<img>` (where an SVG's
 * script and external loads do not run), onto a canvas, and only the PNG goes up.
 * The long edge is 2048 px and the background stays transparent.
 *
 * Firefox draws an SVG onto a canvas only when its root carries a width and height,
 * so the size is read from the file (width/height, else viewBox) and written onto
 * the root before drawing.
 */

export const SVG_LONG_EDGE = 2048;

export function isSvgFile(file: { name: string; type: string }): boolean {
  return file.type === 'image/svg+xml' || /\.svg$/i.test(file.name);
}

const ROOT = /<svg\b[^>]*>/i;

/** The drawing's own size, from the root's width/height (plain or px), else its
 *  viewBox. Null when neither gives a positive size. */
export function svgIntrinsicSize(text: string): { w: number; h: number } | null {
  const root = ROOT.exec(text)?.[0];
  if (!root) return null;
  const attr = (name: string): number | null => {
    const m = new RegExp(`\\s${name}\\s*=\\s*["']\\s*([0-9.]+)\\s*(px)?\\s*["']`, 'i').exec(root);
    const n = m ? Number(m[1]) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const w = attr('width');
  const h = attr('height');
  if (w && h) return { w, h };
  const vb = /\sviewBox\s*=\s*["']\s*[-0-9.]+[\s,]+[-0-9.]+[\s,]+([0-9.]+)[\s,]+([0-9.]+)\s*["']/i.exec(root);
  const vw = vb ? Number(vb[1]) : NaN;
  const vh = vb ? Number(vb[2]) : NaN;
  if (Number.isFinite(vw) && Number.isFinite(vh) && vw > 0 && vh > 0) {
    // One side given: keep the viewBox's proportions.
    if (w) return { w, h: (w * vh) / vw };
    if (h) return { w: (h * vw) / vh, h };
    return { w: vw, h: vh };
  }
  return null;
}

/** Scale so the long edge is `long` px, keeping the proportions (at least 1 px). */
export function scaledSize(w: number, h: number, long = SVG_LONG_EDGE): { w: number; h: number } {
  const k = long / Math.max(w, h);
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

/** The root tag with its width/height replaced by the given size. */
export function withRootSize(text: string, size: { w: number; h: number }): string {
  return text.replace(ROOT, (root) => root
    .replace(/\s(width|height)\s*=\s*("[^"]*"|'[^']*')/gi, '')
    .replace(/^<svg\b/i, `<svg width="${size.w}" height="${size.h}"`));
}

export class SvgConvertError extends Error {}

/** The PNG to upload in place of this SVG. Throws `SvgConvertError` when the file
 *  has no size, cannot be drawn, or the browser refuses to export it (an SVG with
 *  embedded HTML can taint the canvas). */
export async function svgToPng(file: File): Promise<File> {
  const text = await file.text();
  const own = svgIntrinsicSize(text);
  if (!own) throw new SvgConvertError('svg_no_size');
  const size = scaledSize(own.w, own.h);
  const url = URL.createObjectURL(new Blob([withRootSize(text, size)], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new SvgConvertError('svg_unreadable'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = size.w;
    canvas.height = size.h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new SvgConvertError('svg_no_canvas');
    ctx.drawImage(img, 0, 0, size.w, size.h);
    const blob = await new Promise<Blob | null>((resolve) => {
      try { canvas.toBlob(resolve, 'image/png'); } catch { resolve(null); }
    });
    if (!blob) throw new SvgConvertError('svg_export_refused');
    return new File([blob], `${file.name.replace(/\.svg$/i, '') || 'logo'}.png`, { type: 'image/png' });
  } finally {
    URL.revokeObjectURL(url);
  }
}
