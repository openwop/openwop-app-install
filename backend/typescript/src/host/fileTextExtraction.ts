/**
 * ADR 1195 D3 — the host's file-to-text seam, with the bounds an interactive
 * caller needs. The ONE entry for every caller that is not KB ingest.
 *
 * Folded with ADR 1197 D3: the parser is the host's own
 * (`host/fileText/parseFileText.ts`: PDF text layer, DOCX, XLSX and other office
 * files, CSV and text, image OCR when enabled), and this module calls it
 * directly. What stays KB policy is registered by the KB at boot as DEFAULTS
 * (`registerFileTextDefaults`): the operator's Document AI layout parser and the
 * AI that OCRs (the headless ladder). The host never imports a feature.
 *
 * This module adds what the parser does not have: a byte cap, the ADR 1055 D3
 * zip budget for office and zip formats BEFORE the parser inflates anything, a
 * deadline, an output cap, and a host-wide concurrency bound. Every failure is
 * typed; an empty or partial text is never reported as a clean success.
 *
 * Callers: a chat tool, through `scope.userTurn.readAttachmentText` (ADR 1195
 * D1); a collaborator's attachment (ADR 1197 P3), which passes its own
 * `resolveAi` so OCR spends the outsider credential (ADR 1197 D4), never the
 * KB's; and an adopter, on bytes it has already authorized.
 */
import { openZipWithinBudget, ZipBudgetError } from './zipBudget.js';
import { parseFileText, type FileTextAiResolver, type ParseFileTextOptions } from './fileText/parseFileText.js';

/** The parser this seam calls. Swappable only in tests (`__setFileTextParserForTests`). */
type FileTextParser = (tenantId: string, bytes: Buffer, contentType: string, options: ParseFileTextOptions) => Promise<{ text: string }>;

export type FileTextErrorCode =
  | 'unsupported_type' | 'too_large' | 'zip_budget' | 'extraction_timeout' | 'extraction_busy' | 'extraction_failed' | 'attachment_unavailable' | 'host_capability_missing';

export class FileTextError extends Error {
  constructor(public readonly code: FileTextErrorCode, message: string) { super(message); this.name = 'FileTextError'; }
}

export interface FileTextResult { text: string; truncated: boolean; chars: number }

/** Largest file accepted: above the chat composer's 6 MiB per file, and equal to a
 *  collaborator attachment's 10 MiB cap (ADR 1197 D5), so an accepted upload can be read. */
export const FILE_TEXT_MAX_BYTES = 10 * 1024 * 1024;
/** Default and ceiling of the returned text. */
export const FILE_TEXT_MAX_CHARS = 200_000;
/** Wall-clock bound on one extraction. */
export const FILE_TEXT_DEADLINE_MS = 20_000;
/** Extractions running at once, host-wide. */
export const FILE_TEXT_MAX_CONCURRENT = 4;
/** ADR 1055 D3 — what an office or zip file may inflate to before it is parsed. */
export const FILE_TEXT_ZIP_BUDGET = { maxEntryBytes: 8 * 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024, maxEntries: 5_000 } as const;

/** The types this seam reads. Anything else is `unsupported_type`. */
const SUPPORTED = new Set([
  'text/plain', 'text/markdown', 'text/csv', 'application/json',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
  'application/vnd.openxmlformats-officedocument.presentationml.presentation', // .pptx
  'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.spreadsheet', 'application/vnd.oasis.opendocument.presentation',
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
]);
/** Formats that are zip archives: inflated under the budget first. */
const ZIPPED = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.spreadsheet', 'application/vnd.oasis.opendocument.presentation',
]);

let defaults: ParseFileTextOptions | null = null;
/** The KB feature registers its parsing defaults at boot (idempotent: the last wins).
 *  Until it does, the seam answers `host_capability_missing`. */
export function registerFileTextDefaults(opts: ParseFileTextOptions): void { defaults = opts; }
/** Test-only. */
export function __setFileTextDefaultsForTests(opts: ParseFileTextOptions | null): void { defaults = opts; }

let parser: FileTextParser = parseFileText;
/** Test-only: replace the parser, so the bounds can be tested without real files. */
export function __setFileTextParserForTests(fn: FileTextParser | null): void { parser = fn ?? parseFileText; }

let running = 0;

const baseType = (contentType: string): string => contentType.toLowerCase().split(';')[0]!.trim();

/** Extract the text of one file, within the bounds above. Throws `FileTextError`. */
export async function extractFileText(
  tenantId: string,
  file: { bytes: Buffer; contentType: string },
  opts: {
    maxChars?: number;
    deadlineMs?: number;
    /** Whose AI OCRs an image (ADR 1197 D4). Absent: the registered default. */
    resolveAi?: FileTextAiResolver;
    /** Read an image with that AI even when the KB's OCR switch is off: the caller's
     *  `resolveAi` gates its own spend (ADR 1197 D4). Absent: the registered default. */
    imageOcr?: boolean;
  } = {},
): Promise<FileTextResult> {
  const type = baseType(file.contentType);
  if (!SUPPORTED.has(type)) throw new FileTextError('unsupported_type', `Text cannot be read from a ${type || 'file of unknown type'}.`);
  if (file.bytes.length > FILE_TEXT_MAX_BYTES) throw new FileTextError('too_large', `The file is larger than ${FILE_TEXT_MAX_BYTES / (1024 * 1024)} MiB.`);
  if (!defaults) throw new FileTextError('host_capability_missing', 'File text extraction is not available on this host.');
  if (running >= FILE_TEXT_MAX_CONCURRENT) throw new FileTextError('extraction_busy', 'Too many files are being read right now. Try again shortly.');
  const maxChars = Math.max(1, Math.min(opts.maxChars ?? FILE_TEXT_MAX_CHARS, FILE_TEXT_MAX_CHARS));
  const deadlineMs = Math.max(1, Math.min(opts.deadlineMs ?? FILE_TEXT_DEADLINE_MS, FILE_TEXT_DEADLINE_MS));
  running++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (ZIPPED.has(type)) {
      try {
        const archive = await openZipWithinBudget(file.bytes, FILE_TEXT_ZIP_BUDGET);
        for (const name of Object.keys(archive.zip.files)) await archive.measure(name);
      } catch (err) {
        if (err instanceof ZipBudgetError) throw new FileTextError('zip_budget', 'The file expands past what can be read safely.');
        throw new FileTextError('extraction_failed', 'The file could not be read.');
      }
    }
    const run = parser(tenantId, file.bytes, type, {
      ...defaults,
      ...(opts.resolveAi ? { resolveAi: opts.resolveAi } : {}),
      ...(opts.imageOcr !== undefined ? { imageOcr: opts.imageOcr } : {}),
    });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new FileTextError('extraction_timeout', 'Reading the file took too long.')), deadlineMs);
      timer.unref?.();
    });
    let out: { text: string };
    try {
      out = await Promise.race([run, timeout]);
    } catch (err) {
      if (err instanceof FileTextError) throw err;
      throw new FileTextError('extraction_failed', 'The file could not be read.');
    }
    const text = typeof out?.text === 'string' ? out.text : '';
    if (!text.trim()) throw new FileTextError('extraction_failed', 'No text could be read from the file.');
    const truncated = text.length > maxChars;
    const kept = truncated ? text.slice(0, maxChars) : text;
    return { text: kept, truncated, chars: kept.length };
  } finally {
    if (timer) clearTimeout(timer);
    running--;
  }
}
