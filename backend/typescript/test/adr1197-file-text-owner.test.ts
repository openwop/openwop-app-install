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
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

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
