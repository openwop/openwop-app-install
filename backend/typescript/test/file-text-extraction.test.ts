/**
 * ADR 1195 D3 — the host's file-text seam and its bounds.
 *
 *  1. an unsupported type, an oversize file, and a host with no registered
 *     defaults are typed refusals before anything is parsed;
 *  2. a zip-format file is inflated under the budget first: one that expands
 *     past it is `zip_budget`, and the parser never runs;
 *  3. a parser that hangs is `extraction_timeout` at the deadline;
 *  4. a fifth concurrent call is `extraction_busy`;
 *  5. the output is capped (`truncated`), a caller can lower the cap but not
 *     raise it, and empty text is `extraction_failed`, never a clean success;
 *  6. with the real host parser and the KB's defaults, text and CSV come back
 *     verbatim;
 *  7. (ADR 1197 D4, the fold) a caller's own `resolveAi` reaches the parser in
 *     place of the registered default, and the default's other options (the
 *     layout parser) are kept; without one, the default is used.
 *
 * Sabotage notes: dropping the zip pre-check reds 2 (the parser runs); dropping
 * the deadline race reds 3 (it hangs to the test timeout); dropping the running
 * count check reds 4; returning `''` as success reds 5's empty case; passing
 * `defaults` unchanged (ignoring `opts.resolveAi`) reds 7.
 */
import { afterEach, describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import {
  extractFileText, FileTextError, __setFileTextDefaultsForTests, __setFileTextParserForTests, FILE_TEXT_MAX_BYTES, FILE_TEXT_MAX_CHARS,
} from '../src/host/fileTextExtraction.js';
import type { ParseFileTextOptions } from '../src/host/fileText/parseFileText.js';
import { KB_FILE_TEXT } from '../src/features/kb/kbService.js';

const T = 't-1195';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const NO_AI: ParseFileTextOptions = { resolveAi: async () => null };
/** Register stub defaults and a fake parser, so the bounds are tested alone. */
const useParser = (fn: (tenantId: string, bytes: Buffer, contentType: string, options: ParseFileTextOptions) => Promise<{ text: string }>): void => {
  __setFileTextDefaultsForTests(NO_AI);
  __setFileTextParserForTests(fn);
};
afterEach(() => { __setFileTextDefaultsForTests(null); __setFileTextParserForTests(null); });

const code = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'resolved'; } catch (err) { return err instanceof FileTextError ? err.code : `other:${String(err)}`; }
};

describe('ADR 1195 D3 — the file-text seam', () => {
  it('1. refuses before parsing: unsupported type, too large, no defaults', async () => {
    let calls = 0;
    useParser(async () => { calls++; return { text: 'x' }; });
    expect(await code(extractFileText(T, { bytes: Buffer.from('x'), contentType: 'application/x-msdownload' }))).toBe('unsupported_type');
    expect(await code(extractFileText(T, { bytes: Buffer.alloc(FILE_TEXT_MAX_BYTES + 1), contentType: 'text/plain' }))).toBe('too_large');
    expect(calls).toBe(0);
    __setFileTextDefaultsForTests(null);
    expect(await code(extractFileText(T, { bytes: Buffer.from('x'), contentType: 'text/plain' }))).toBe('host_capability_missing');
  });

  it('2. a zip-format file over the budget never reaches the parser', async () => {
    let calls = 0;
    useParser(async () => { calls++; return { text: 'x' }; });
    const zip = new JSZip();
    zip.file('xl/worksheets/sheet1.xml', Buffer.alloc(9 * 1024 * 1024, 0x41)); // inflates past 8 MiB per entry
    const bomb = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    expect(bomb.length).toBeLessThan(FILE_TEXT_MAX_BYTES);
    expect(await code(extractFileText(T, { bytes: bomb, contentType: XLSX }))).toBe('zip_budget');
    expect(calls).toBe(0);
    const small = new JSZip(); small.file('xl/worksheets/sheet1.xml', '<x/>');
    expect(await code(extractFileText(T, { bytes: await small.generateAsync({ type: 'nodebuffer' }), contentType: XLSX }))).toBe('resolved');
    expect(calls).toBe(1);
  });

  it('3. a hanging parser times out at the deadline', async () => {
    useParser(() => new Promise(() => {}));
    expect(await code(extractFileText(T, { bytes: Buffer.from('x'), contentType: 'text/plain' }, { deadlineMs: 30 }))).toBe('extraction_timeout');
  });

  it('4. a fifth concurrent call is busy, not queued', async () => {
    const release: Array<() => void> = [];
    useParser(() => new Promise((r) => { release.push(() => r({ text: 'ok' })); }));
    const held = [1, 2, 3, 4].map(() => extractFileText(T, { bytes: Buffer.from('x'), contentType: 'text/plain' }));
    await new Promise((r) => setTimeout(r, 0));
    expect(await code(extractFileText(T, { bytes: Buffer.from('x'), contentType: 'text/plain' }))).toBe('extraction_busy');
    release.forEach((r) => r());
    await Promise.all(held);
    useParser(async () => ({ text: 'ok' })); // the held parser would hang the next call
    expect(await code(extractFileText(T, { bytes: Buffer.from('x'), contentType: 'text/plain' }))).toBe('resolved');
  });

  it('5. caps the output, refuses empty text', async () => {
    useParser(async () => ({ text: 'a'.repeat(FILE_TEXT_MAX_CHARS + 10) }));
    const capped = await extractFileText(T, { bytes: Buffer.from('x'), contentType: 'text/plain' });
    expect(capped).toMatchObject({ truncated: true, chars: FILE_TEXT_MAX_CHARS });
    const lowered = await extractFileText(T, { bytes: Buffer.from('x'), contentType: 'text/plain' }, { maxChars: 10 });
    expect(lowered).toMatchObject({ truncated: true, chars: 10 });
    const notRaised = await extractFileText(T, { bytes: Buffer.from('x'), contentType: 'text/plain' }, { maxChars: FILE_TEXT_MAX_CHARS * 5 });
    expect(notRaised.chars).toBe(FILE_TEXT_MAX_CHARS);
    useParser(async () => ({ text: '   ' }));
    expect(await code(extractFileText(T, { bytes: Buffer.from('x'), contentType: 'text/plain' }))).toBe('extraction_failed');
  });

  it('6. the real parser, with the KB defaults, reads text and CSV verbatim', async () => {
    __setFileTextDefaultsForTests(KB_FILE_TEXT);
    const csv = 'Milestone,Date\nFoundation,2026-12-01\nFraming,2027-01-15\n';
    const out = await extractFileText(T, { bytes: Buffer.from(csv), contentType: 'text/csv' });
    expect(out.text).toContain('Foundation,2026-12-01');
    expect(out.truncated).toBe(false);
    expect((await extractFileText(T, { bytes: Buffer.from('plain words'), contentType: 'text/plain' })).text).toContain('plain words');
  });

  it("7. a caller's resolveAi replaces the default, and keeps the layout parser", async () => {
    const seen: ParseFileTextOptions[] = [];
    const layoutParser = { configured: () => false, parse: async () => ({ kind: 'skipped' as const, reason: 'off' }) };
    const kbAi: ParseFileTextOptions['resolveAi'] = async () => null;
    const outsiderAi: ParseFileTextOptions['resolveAi'] = async () => null;
    __setFileTextDefaultsForTests({ resolveAi: kbAi, layoutParser });
    __setFileTextParserForTests(async (_t, _b, _c, options) => { seen.push(options); return { text: 'ok' }; });
    await extractFileText(T, { bytes: Buffer.from('x'), contentType: 'image/png' }, { resolveAi: outsiderAi });
    await extractFileText(T, { bytes: Buffer.from('x'), contentType: 'image/png' });
    expect(seen[0]!.resolveAi).toBe(outsiderAi);
    expect(seen[0]!.layoutParser).toBe(layoutParser);
    expect(seen[1]!.resolveAi).toBe(kbAi);
  });
});
