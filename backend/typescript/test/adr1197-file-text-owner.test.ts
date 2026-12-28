/**
 * ADR 1197 D3 / P1 — file bytes → text has ONE owner, `src/host/fileText/`.
 *
 * The extractor was lifted out of `features/kb` so ADR 1197's collaborator
 * attachments (and any adopter) reuse it instead of writing a second one. A
 * second owner would drift from the guards this one carries: the patched pdf.js
 * seam (H61, `kb-vendored-pdfjs.test.ts`) and the office byte sniff (Dependabot
 * #104, `kb-office-bytes-guard.test.ts`).
 *
 * The census: outside `src/host/fileText/`, no source file loads a parser library,
 * except the listed ones, each with its reason.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import { describe, expect, it } from 'vitest';
import { loadUnpdf } from '../src/host/fileText/parseFileText.js';
import { inPdfThread, pdfCanvasModule, pdfStandardFontDataUrl, pdfWasmUrl } from '../src/host/fileText/pdfRuntime.js';

const BACKEND = join(__dirname, '..');
const OWNER = 'src/host/fileText/';
const PARSERS = ['mammoth', 'officeparser', 'unpdf', 'pdfjs-dist'];

/** A parser load outside the owner that is NOT file-to-text extraction. */
const ALLOWED: Record<string, string> = {
  // DOCX → HTML for the rich-text editor's import, not text for a model or an index.
  'src/features/document-editor/routes.ts': 'mammoth',
};

describe('ADR 1197 P1 — one file-to-text owner', () => {
  it('no source file outside host/fileText loads a parser library (bar the listed ones)', () => {
    const spec = `['"](${PARSERS.join('|')})(/[^'"]*)?['"]`;
    // --untracked so a new, not-yet-added file is seen too.
    const out = execFileSync('git', ['grep', '-nE', '--untracked', spec, '--', 'src'], { cwd: BACKEND, encoding: 'utf8' });
    const offenders = out.split('\n').filter(Boolean)
      // `typeof import('…')` is a type and loads nothing.
      .filter((h) => new RegExp(spec).test(h.replace(/typeof import\('[^']+'\)/g, '')))
      .map((h) => h.split(':')[0]!)
      .filter((file) => !file.startsWith(OWNER))
      .filter((file) => !(file in ALLOWED));
    expect(offenders, 'parse file bytes through host/fileText/parseFileText.ts instead').toEqual([]);
  });

  it('every allowed exception still loads its parser (a stale entry is removed, not kept)', () => {
    for (const [file, lib] of Object.entries(ALLOWED)) {
      const out = execFileSync('git', ['grep', '-c', '--untracked', `'${lib}'`, '--', file], { cwd: BACKEND, encoding: 'utf8' });
      expect(Number(out.trim().split(':').pop()), `${file} no longer loads ${lib}; drop it from ALLOWED`).toBeGreaterThan(0);
    }
  });

  it('OCR spends the AI the caller resolves, and refuses when there is none (D4)', async () => {
    const { parseFileText } = await import('../src/host/fileText/parseFileText.js');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const prior = process.env.OPENWOP_KB_OCR_ENABLED;
    process.env.OPENWOP_KB_OCR_ENABLED = 'true';
    try {
      const asked: string[] = [];
      const got = await parseFileText('t1', png, 'image/png', {
        resolveAi: async (tenantId, kind) => { asked.push(`${tenantId}:${kind}`); return async () => 'read from the scan'; },
      });
      expect(got.text).toBe('read from the scan');
      expect(asked).toEqual(['t1:image']);
      await expect(parseFileText('t1', png, 'image/png', { resolveAi: async () => null }))
        .rejects.toMatchObject({ code: 'validation_error', httpStatus: 422 });
    } finally {
      if (prior === undefined) delete process.env.OPENWOP_KB_OCR_ENABLED; else process.env.OPENWOP_KB_OCR_ENABLED = prior;
    }
  });

  it('features/kb keeps no in-process parser of its own', () => {
    // Document AI stays: it is a remote layout service with the KB's own page budget,
    // passed to the extractor as a `layoutParser`.
    for (const moved of ['docx.ts', 'pdfPages.ts']) {
      expect(existsSync(join(BACKEND, 'src', 'features', 'kb', 'parsers', moved)), `features/kb/parsers/${moved} is back`).toBe(false);
    }
  });
});

// Issue 7225 — what a module that renders or reads a PDF PAGE needs from pdf.js,
// handed out by the owner so no feature names the parser package.
describe('host/fileText/pdfRuntime — the page-rendering seam', () => {
  const pdfWith = (text: string): Promise<Buffer> => new Promise((resolve, reject) => {
    const doc = new PDFDocument();
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
    doc.text(text);
    doc.end();
  });

  it('hands out pdf.js\'s own canvas, fonts and picture decoders', () => {
    const canvas = pdfCanvasModule().createCanvas(4, 4);
    expect(canvas.toBuffer('image/png').subarray(1, 4).toString('latin1')).toBe('PNG');
    for (const [dir, holds] of [[pdfStandardFontDataUrl(), /\.(pfb|ttf)$/], [pdfWasmUrl(), /\.wasm$/]] as const) {
      expect(dir.endsWith('/'), dir).toBe(true);
      expect(readdirSync(dir).some((f) => holds.test(f)), dir).toBe(true);
    }
  });

  it('reads a page in its own thread, through the patched pdf.js (H61)', async () => {
    const pdf = await pdfWith('Sheet A-101');
    const { getDocumentProxy, extractText } = await loadUnpdf();
    let handled = 0;
    const read = await inPdfThread(async (worker) => {
      (worker.port as unknown as { on(e: 'message', f: () => void): void }).on('message', () => { handled += 1; });
      const proxy = await getDocumentProxy(new Uint8Array(pdf), { isEvalSupported: false, worker });
      return (await extractText(proxy, { mergePages: true })).text;
    });
    expect(read).toContain('Sheet A-101');
    expect(handled, 'the thread answered, so the parse did not run here').toBeGreaterThan(0);
  }, 30_000);

  it('stops a read that takes too long, and one whose thread dies', async () => {
    const never = (): Promise<never> => new Promise(() => undefined);
    await expect(inPdfThread(never, 200)).rejects.toThrow('took too long');
    await expect(inPdfThread((worker) => {
      // A message pdf.js's worker cannot read ends its thread.
      (worker.port as unknown as { postMessage(m: unknown): void }).postMessage(null);
      return never();
    }, 20_000)).rejects.toThrow(/^(?!.*took too long)/);
  }, 30_000);
});
