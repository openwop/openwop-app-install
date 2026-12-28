/**
 * Canvas export helpers (ADR 0333 Phase 8) — type-agnostic core utilities.
 * The ONE-render-path rule holds by serializing a CLONE of the LIVE scene
 * SVG rather than re-rendering the doc through a second serializer: every
 * editor overlay (hit layers, selection, guides, grid, live ink) carries a
 * `cv-*` class, while the safe renderer's content elements are class-free —
 * stripping classed elements yields exactly the document's rendering.
 *
 * The export UI lives with the type that owns the scene element (drawings
 * today); a chassis export-menu seam is the recorded follow-up once a second
 * consumer (CAD) appears.
 */
import { canonicalAssetPath } from '../client/assetServePath.js';

/** Serialize a cleaned standalone copy of a live scene SVG: classed elements
 *  (editor chrome) removed, explicit pixel width/height set from the viewBox
 *  so standalone viewers size it, the editor class dropped from the root. `ink`
 *  replaces the theme's text colour, for white paper: a dark theme's is near white. */
export function svgElementToCleanString(svg: SVGSVGElement, ink?: string): string {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.querySelectorAll('[class]').forEach((el) => el.remove());
  // ADR 0333 grade pass UX-D1 — the classed root carries the theme text color;
  // stripping the class strands every `currentColor` default (ink, lines,
  // QuickShape fits) → black-on-transparent, invisible for a dark-theme
  // author. Resolve the LIVE computed color onto the clone so the export shows
  // what the editor showed. (Explicit colors are unaffected — they're inline.)
  try {
    const resolved = ink ?? (typeof getComputedStyle === 'function' ? getComputedStyle(svg).color : '');
    if (resolved) clone.style.color = resolved;
  } catch { /* jsdom / no layout — the inline colors still export correctly */ }
  clone.removeAttribute('class');
  clone.removeAttribute('role');
  clone.removeAttribute('aria-label');
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const vb = clone.getAttribute('viewBox')?.split(/\s+/).map(Number) ?? [];
  if (vb.length === 4 && vb.every((n) => Number.isFinite(n))) {
    clone.setAttribute('width', String(vb[2]));
    clone.setAttribute('height', String(vb[3]));
  }
  return new XMLSerializer().serializeToString(clone);
}

/** Draw an SVG string on an offscreen canvas and encode it (Image + canvas — no new
 *  dependency). `background` paints behind it; without one the page stays transparent.
 *  Guarded for jsdom (no Image decode) — resolves null there and on any failure. */
function rasterizeSvg(svgText: string, pxWidth: number, pxHeight: number, type: 'image/png' | 'image/jpeg', background?: string): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      const url = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' }));
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = pxWidth;
          canvas.height = pxHeight;
          const ctx = canvas.getContext('2d');
          if (!ctx) { URL.revokeObjectURL(url); resolve(null); return; }
          if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, pxWidth, pxHeight); }
          ctx.drawImage(img, 0, 0, pxWidth, pxHeight);
          URL.revokeObjectURL(url);
          canvas.toBlob((b) => resolve(b), type, type === 'image/jpeg' ? 0.92 : undefined);
        } catch {
          URL.revokeObjectURL(url);
          resolve(null);
        }
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    } catch {
      resolve(null);
    }
  });
}

/** Rasterize an SVG string to a PNG blob; `scale` multiplies the viewBox size for crisp exports. */
export function svgStringToPngBlob(svgText: string, width: number, height: number, scale = 2): Promise<Blob | null> {
  return rasterizeSvg(svgText, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), 'image/png');
}

/** A PDF is paper: white with dark ink in every theme. */
const PAPER = 'white';
export const PAPER_INK = 'black';

/** One PDF page. `width`/`height` are the frame's own CSS pixels. The paper is that size
 *  (96 px to the inch) unless `paperPt` names one, in points (A4 is 595 × 842); the frame
 *  is then centred on it and scaled to fit, never cropped or stretched. */
export interface PdfPageInput {
  svg: string;
  width: number;
  height: number;
  paperPt?: { width: number; height: number };
}

/** A PDF reader refuses a page side beyond this many points. */
const MAX_PAGE_PT = 14_400;
/** iOS Safari returns a blank canvas above this many pixels. */
const MAX_RASTER_PX = 16_777_216;

/** A PDF with one page per entry, each a picture at `dpi` on white paper. Text in it cannot
 *  be selected: the picture is the same rendering as the PNG export, so the two never differ.
 *  Resolves null when ANY page cannot be drawn; a file with a page missing is never returned.
 *
 *  What a page shows is the caller's choice. For someone outside the workspace, pass pages
 *  drawn from the share link's filtered state, not from the editor's document. Host images
 *  must be inlined first (`inlineSvgImageHrefs`). */
export async function svgPagesToPdfBlob(pages: readonly PdfPageInput[], dpi = 300): Promise<Blob | null> {
  if (pages.length === 0) return null;
  const drawn: PdfJpegPage[] = [];
  // One at a time: a print-size page can be 60 MB of pixels while it is encoded.
  for (const p of pages) {
    if (!(p.width > 0 && p.height > 0)) return null;
    const natural = { width: p.width * 0.75, height: p.height * 0.75 };
    const cap = Math.min(1, MAX_PAGE_PT / Math.max(natural.width, natural.height));
    const paper = p.paperPt ?? { width: natural.width * cap, height: natural.height * cap };
    const fit = Math.min(paper.width / p.width, paper.height / p.height);
    const box = { width: p.width * fit, height: p.height * fit };
    const wanted = dpi / 72;
    const scale = Math.min(wanted, Math.sqrt(MAX_RASTER_PX / (box.width * box.height)));
    const pxWidth = Math.max(1, Math.floor(box.width * scale));
    const pxHeight = Math.max(1, Math.floor(box.height * scale));
    const blob = await rasterizeSvg(p.svg, pxWidth, pxHeight, 'image/jpeg', PAPER);
    if (!blob) return null;
    drawn.push({ jpeg: new Uint8Array(await blob.arrayBuffer()), pxWidth, pxHeight, paper, box });
  }
  return new Blob([jpegPagesToPdf(drawn)], { type: 'application/pdf' });
}

export interface PdfJpegPage {
  jpeg: Uint8Array;
  pxWidth: number;
  pxHeight: number;
  paper: { width: number; height: number };
  box: { width: number; height: number };
}

/** The PDF file itself: a catalog, a page tree and, per page, the page, its drawing
 *  instruction and its JPEG, then the table of where each object starts. */
export function jpegPagesToPdf(pages: readonly PdfJpegPage[]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (chunk: string | Uint8Array): void => {
    const bytes = typeof chunk === 'string' ? enc.encode(chunk) : chunk;
    parts.push(bytes);
    size += bytes.length;
  };
  const object = (body: string, stream?: string | Uint8Array): void => {
    offsets.push(size);
    push(`${offsets.length} 0 obj\n${body}\n`);
    if (stream !== undefined) { push('stream\n'); push(stream); push('\nendstream\n'); }
    push('endobj\n');
  };
  const n = (v: number): string => String(Math.round(v * 1000) / 1000);

  push('%PDF-1.4\n');
  object('<< /Type /Catalog /Pages 2 0 R >>');
  object(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] >>`);
  pages.forEach((p, i) => {
    const id = 3 + i * 3;
    object(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(p.paper.width)} ${n(p.paper.height)}] /Resources << /XObject << /Im ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`);
    const draw = `q ${n(p.box.width)} 0 0 ${n(p.box.height)} ${n((p.paper.width - p.box.width) / 2)} ${n((p.paper.height - p.box.height) / 2)} cm /Im Do Q`;
    object(`<< /Length ${draw.length} >>`, draw);
    object(`<< /Type /XObject /Subtype /Image /Width ${p.pxWidth} /Height ${p.pxHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>`, p.jpeg);
  });
  const xref = size;
  push(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const o of offsets) push(`${String(o).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/** Trigger a browser download for a blob. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Defer revoke — a synchronous revoke after click() races the download in
  // some browsers (Firefox). (ADR 0333 grade pass CODE-D19.)
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Copy a PNG blob to the clipboard (guarded — Safari/insecure contexts may
 *  lack ClipboardItem). Returns false when unsupported/failed. */
export async function copyPngToClipboard(blob: Blob): Promise<boolean> {
  try {
    const G = globalThis as { ClipboardItem?: new (items: Record<string, Blob>) => ClipboardItem };
    if (!G.ClipboardItem || !navigator.clipboard?.write) return false;
    await navigator.clipboard.write([new G.ClipboardItem({ 'image/png': blob })]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Inline every host-asset `<image href="/host/openwop-app/assets/…">` in an
 * SVG string as a data: URI (ADR 0401 follow-through — the drawings `image`
 * kind). SVG-as-image rasterization (svgStringToPngBlob) forbids external
 * resource loads — even same-origin — so a PNG export would silently drop
 * placed images without this pass; an exported .svg FILE also becomes
 * self-contained. Host paths only (the validator already guarantees that);
 * a fetch failure leaves that href untouched (the export still succeeds,
 * minus that image).
 */
export async function inlineSvgImageHrefs(svgText: string): Promise<{ text: string; unresolved: number }> {
  const HREF_RE = /(<image\b[^>]*\bhref=")((?:\/v[0-9]+)?\/host\/openwop-app\/assets\/[A-Za-z0-9_-]{1,512})(")/g;
  const hrefs = [...new Set([...svgText.matchAll(HREF_RE)].map((m) => m[2]).filter((h): h is string => !!h))];
  if (hrefs.length === 0) return { text: svgText, unresolved: 0 };
  const dataUris = new Map<string, string>();
  await Promise.all(hrefs.map(async (href) => {
    try {
      const res = await fetch(canonicalAssetPath(href));
      if (!res.ok) return;
      // arrayBuffer + btoa (not FileReader) — realm-independent, so the same
      // code path runs in the browser and under test.
      const bytes = new Uint8Array(await res.arrayBuffer());
      let binary = '';
      const CHUNK = 8192;
      for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
      }
      const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png';
      dataUris.set(href, `data:${mime};base64,${btoa(binary)}`);
    } catch { /* leave this href as-is — export degrades, never fails */ }
  }));
  // DRAW-G3 — degrading is right; degrading SILENTLY is not. An href left as-is
  // renders as NOTHING in a rasterized PNG (SVG-as-image forbids resource loads
  // — the very reason this function exists) and leaves an .svg pointing at a
  // host path that resolves nowhere else. Report the count so the caller can say
  // the export is incomplete instead of handing over a file with a hole in it.
  const text = svgText.replace(HREF_RE, (whole, pre: string, href: string, post: string) => {
    const inlined = dataUris.get(href);
    return inlined ? `${pre}${inlined}${post}` : whole;
  });
  return { text, unresolved: hrefs.filter((h) => !dataUris.has(h)).length };
}
