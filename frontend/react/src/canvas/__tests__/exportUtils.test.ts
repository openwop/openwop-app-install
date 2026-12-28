/**
 * Export helpers (ADR 0333 Phase 8) — the strip contract: classed editor
 * chrome vanishes, class-free renderer content survives, the clone gets
 * standalone sizing. (Rasterization needs real image decode — /manual-tests.)
 *
 * The UX-D1 `currentColor` resolution is asserted only as "the computed colour
 * lands on the root": jsdom's computed value is its default, not a theme colour
 * (CEILING for the theme half — /manual-tests).
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { jpegPagesToPdf, svgElementToCleanString, svgPagesToPdfBlob } from '../exportUtils.js';

function scene(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 400 300');
  svg.setAttribute('class', 'cv-draw-interactive__svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Drawing editor');
  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  rect.setAttribute('x', '10');
  svg.appendChild(rect);
  // Class-free renderer content NESTED in a class-free group survives intact.
  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M0 0L5 7');
  g.appendChild(path);
  svg.appendChild(g);
  const hit = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  hit.setAttribute('class', 'cv-draw-interactive__hit');
  svg.appendChild(hit);
  const guide = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  guide.setAttribute('class', 'cv-draw-interactive__snap-guide');
  svg.appendChild(guide);
  return svg;
}

describe('svgElementToCleanString', () => {
  it('keeps class-free content, strips classed chrome + editor attrs, sizes the root', () => {
    const out = svgElementToCleanString(scene());
    expect(out).toContain('<rect x="10"');
    expect(out).not.toContain('cv-draw-interactive__hit');
    expect(out).not.toContain('snap-guide');
    expect(out).not.toContain('class=');
    expect(out).not.toContain('role=');
    expect(out).not.toContain('aria-label=');
    expect(out).toContain('<g><path d="M0 0L5 7"/></g>');
    // Exact root sizing from the (non-square) viewBox, read off the ROOT tag
    // (not a substring anywhere). NOTE: not re-parsed with DOMParser — under
    // jsdom the output carries `xmlns` TWICE (the serializer's own declaration +
    // the explicit setAttribute), which a strict XML parser rejects. Whether a
    // real browser serializer dedupes it is unverified here; reported to the
    // coordinator as a possible product defect, not pinned.
    const rootTag = /^<svg\b[^>]*>/.exec(out)?.[0] ?? '';
    expect(rootTag).toMatch(/\swidth="400"/);
    expect(rootTag).toMatch(/\sheight="300"/);
    // UX-D1: the live computed text colour is resolved onto the clone's root
    // (jsdom computes its default, which is enough to show the line runs).
    expect(rootTag).toMatch(/\sstyle="color: [^";]+;"/);
    // CEILING (w46g2-ex-xmlns vacuous): XMLSerializer emits the SVG namespace for
    // an SVG-namespaced root on its own, so the explicit setAttribute('xmlns') is
    // a belt-and-braces line this assertion cannot isolate. Kept as a check of the
    // OUTPUT (a standalone file must carry it), not as a witness of that line.
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
  });
});

/** The PDF export (issue 5924). Red when a page is dropped, put on the wrong paper, or the
 *  object table points at the wrong bytes (readers then refuse or silently repair the file). */
describe('PDF export', () => {
  const latin1 = (b: Uint8Array): string => Array.from(b, (c) => String.fromCharCode(c)).join('');
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('one page per frame, each JPEG whole, every object where the table says', () => {
    const jpegs = [new Uint8Array([0xff, 0xd8, 1, 2, 0xff, 0xd9]), new Uint8Array([0xff, 0xd8, 9, 0xff, 0xd9])];
    const pdf = latin1(jpegPagesToPdf([
      { jpeg: jpegs[0]!, pxWidth: 40, pxHeight: 30, paper: { width: 300, height: 225 }, box: { width: 300, height: 225 } },
      { jpeg: jpegs[1]!, pxWidth: 10, pxHeight: 10, paper: { width: 595, height: 842 }, box: { width: 595, height: 595 } },
    ]));
    expect(pdf).toMatch(/^%PDF-1\.4\n/);
    expect(pdf).toContain('/Count 2 /Kids [3 0 R 6 0 R]');
    expect([...pdf.matchAll(/\/MediaBox \[([^\]]+)\]/g)].map((m) => m[1])).toEqual(['0 0 300 225', '0 0 595 842']);
    expect(pdf).toContain('q 595 0 0 595 0 123.5 cm /Im Do Q');
    for (const j of jpegs) expect(pdf).toContain(`/Length ${j.length} >>\nstream\n${latin1(j)}\nendstream`);
    const at = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(pdf)![1]);
    expect(pdf.slice(at, at + 4)).toBe('xref');
    const rows = [...pdf.slice(at).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(rows).toHaveLength(8);
    rows.forEach((o, i) => expect(pdf.slice(o)).toMatch(new RegExp(`^${i + 1} 0 obj\n`)));
  });

  /** jsdom draws nothing, so the browser's image and canvas are stood in for. */
  function stubRaster(fails: (n: number) => boolean = () => false): { sizes: number[][] } {
    const sizes: number[][] = [];
    let n = 0;
    vi.stubGlobal('Image', class { onload?: () => void; set src(_: string) { queueMicrotask(() => this.onload?.()); } });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect: () => {}, drawImage: () => {} } as unknown as null);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, cb: BlobCallback) {
      sizes.push([this.width, this.height]);
      cb(fails(n++) ? null : ({ arrayBuffer: async () => new Uint8Array([0xff, 0xd8]).buffer }) as unknown as Blob);
    });
    return { sizes };
  }

  it('draws at 300 dots per inch, and keeps a huge frame inside what a phone can draw', async () => {
    const { sizes } = stubRaster();
    expect(await svgPagesToPdfBlob([{ svg: '<svg/>', width: 960, height: 480 }, { svg: '<svg/>', width: 40_000, height: 20_000 }])).toBeInstanceOf(Blob);
    expect(sizes[0]).toEqual([3000, 1500]);
    expect(sizes[1]![0]! * sizes[1]![1]!).toBeLessThanOrEqual(16_777_216);
    expect(sizes[1]![0]! / sizes[1]![1]!).toBeCloseTo(2, 2);
  });

  it('gives no file rather than one with a page missing', async () => {
    stubRaster((n) => n === 1);
    const page = { svg: '<svg/>', width: 100, height: 100 };
    expect(await svgPagesToPdfBlob([page, page, page])).toBeNull();
    expect(await svgPagesToPdfBlob([])).toBeNull();
  });

  it('uses the ink it is given, not the theme colour', () => {
    expect(/^<svg\b[^>]*>/.exec(svgElementToCleanString(scene(), 'black'))![0]).toContain('color: black');
  });
});
