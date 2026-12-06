/**
 * ADR 1197 D3 / P1 — file bytes → text: the host's ONE parser.
 *
 * Two layers, one owner each (the fold of ADR 1195 D3 and ADR 1197 D3):
 * - THIS module parses, with no size, deadline or concurrency bound of its own.
 *   KB ingest calls it directly, because KB ingest has its own, larger limits
 *   (32 MiB documents, 200 MiB audio, a 10-minute transcription deadline).
 * - `host/fileTextExtraction.ts` `extractFileText` is the BOUNDED entry for
 *   interactive callers (a chat tool, a collaborator's attachment, an adopter):
 *   byte cap, zip budget, deadline, output cap, concurrency, typed errors. It
 *   calls this parser. Any caller that is not KB ingest goes through it.
 *
 * Lifted from `features/kb/kbService.ts` with no behaviour change, so a second
 * consumer (ADR 1197's collaborator attachments) and any adopter import the host
 * module, never `features/kb`. The KB is a caller like any other.
 *
 * text/* + json/xml/markdown decode as UTF-8; PDF via `unpdf` (per page); DOCX via
 * `mammoth` (as markdown); PowerPoint / Excel / OpenDocument / RTF via `officeparser`
 * — all lazy-imported so the parsers stay off the boot path. Image OCR and audio
 * transcription go to the AI the CALLER resolves (`resolveAi`, ADR 1197 D4): the KB
 * passes the headless ladder, an outsider's turn will pass the outsider credential.
 * Anything with no extractable text throws 415; a corrupt-but-right-type file throws
 * 422 (that one ingest fails; callers isolate it).
 *
 * An optional `layoutParser` (the KB's Document AI, ADR 0904 P6) is tried first for
 * PDF and PPTX; any skip falls back to the in-process parsers.
 */
import { OpenwopError } from '../../types.js';
import type { HeadlessDispatch } from '../headlessAi.js';
import type { ChatMessage, ContentPart } from '../../providers/dispatch.js';
import { checkMediaBudget, recordMediaUsage } from '../../aiProviders/mediaBudget.js';
import { AUDIO_TRANSCRIPTION_SYSTEM_PROMPT, AUDIO_TRANSCRIPTION_USER_PROMPT } from '../../aiProviders/mediaTranscriptionPrompts.js';
import { extractDocxMarkdown } from './docx.js';
import { extractPdfPages } from './pdfPages.js';

/** Text-like MIME types decoded as UTF-8. */
const TEXT_MIME = /^(text\/|application\/(json|xml|x-ndjson|markdown)$)/i;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

/** Transcription output budget (ADR 0111 review) — a long recording needs the model's full
 *  output window (~64k tokens ≈ several hours of speech); the 8k OCR default truncated it. */
const AUDIO_MAX_OUTPUT_TOKENS = 65536;
/** Transcription deadline (ADR 0111 review) — File-API upload + ACTIVE poll + a multi-minute
 *  generate exceeds the 120s dispatch default; give long audio room to finish. */
const AUDIO_DISPATCH_TIMEOUT_MS = 10 * 60 * 1000;

/** Image types OCR'd via the caller's vision model when OPENWOP_KB_OCR_ENABLED=true. */
const OCR_MIME = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/bmp', 'image/tiff', 'image/gif']);
/** AUDIO types transcribed via the caller's audio model when OPENWOP_KB_TRANSCRIBE_ENABLED=true.
 *  Gemini-accepted inline formats (dispatch.ts). Video is NOT here — it 415s (extract the
 *  audio track first), since `dispatch` has no inline-video path. */
export const AUDIO_MIME: ReadonlySet<string> = new Set(['audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/flac', 'audio/aac', 'audio/aiff']);

/** Formats routed to `officeparser` (lazy-imported) — PowerPoint, Excel, the
 *  OpenDocument trio, and RTF. PDF/DOCX keep their proven `unpdf`/`mammoth` paths. */
const OFFICE_MIME = new Set([
  'application/vnd.openxmlformats-officedocument.presentationml.presentation', // .pptx
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',          // .xlsx
  'application/vnd.oasis.opendocument.text',                                    // .odt
  'application/vnd.oasis.opendocument.presentation',                            // .odp
  'application/vnd.oasis.opendocument.spreadsheet',                             // .ods
  'application/rtf', 'text/rtf',                                                // .rtf
]);

/** Extracted text plus, for a PDF, where each page starts in it (ADR 0904 P2). */
export interface ExtractedText { text: string; pageOffsets?: number[] }

/** Resolves the AI that OCRs an image or transcribes audio for `tenantId`, or null
 *  when none is capable. The caller decides whose credential this spends (ADR 1197 D4). */
export type FileTextAiResolver = (tenantId: string, kind: 'image' | 'audio') => Promise<HeadlessDispatch | null>;

export type LayoutParseResult =
  | { kind: 'parsed'; text: string; pageOffsets: number[] }
  | { kind: 'skipped'; reason: string };

/** An out-of-process layout parser tried first for PDF and PPTX (the KB's Document AI). */
export interface LayoutParser {
  configured(): boolean;
  parse(tenantId: string, buffer: Buffer, mime: string, pages: number): Promise<LayoutParseResult>;
}

export interface ParseFileTextOptions {
  resolveAi: FileTextAiResolver;
  layoutParser?: LayoutParser;
  /** Whether images are OCR'd. Absent ⇒ `OPENWOP_KB_OCR_ENABLED` (the KB's switch). A
   *  caller whose `resolveAi` gates its own spend (ADR 1197 D4) passes `true`. */
  imageOcr?: boolean;
}

/**
 * The bytes an office MIME is allowed to START with (Dependabot #104, CVE-2026-16633).
 * `officeparser` does not trust the declared type: `parseOffice(buffer)` SNIFFS the
 * format from the bytes, so a PDF uploaded as `.pptx` reached its bundled pdf.js with
 * JavaScript evaluation at its default (ON) — the path H61 closed for real PDFs
 * (`isEvalSupported: false` on the `unpdf` lane) reopened one door over. A positive
 * allowlist, not a `%PDF-` denylist, so any other smuggled format is refused too:
 * every OOXML / OpenDocument file is a ZIP container, and RTF opens with `{\rtf`.
 */
function officeBytesMatchMime(mime: string, buffer: Buffer): boolean {
  if (mime === 'application/rtf' || mime === 'text/rtf') return buffer.subarray(0, 5).toString('latin1') === '{\\rtf';
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04; // "PK\x03\x04"
}

/**
 * H61 — unpdf BUNDLES pdf.js (unpdf 1.6.2 → 5.6.205; latest 1.8.1 → 6.1.200),
 * inside GHSA-hq66-cqwq-w95j (>=5.6.83 <6.2.108), and `npm audit` cannot see
 * that copy. No unpdf release bundles a fixed pdf.js, so the host hands unpdf
 * the patched `pdfjs-dist` (a direct, exact dependency) through its own seam
 * before the first parse; the vendored copy is then never loaded. The legacy
 * build is the one that runs in Node. Pinned by `kb-vendored-pdfjs.test.ts`,
 * which reads the version unpdf actually resolved.
 */
let unpdfReady: Promise<typeof import('unpdf')> | undefined;
export function loadUnpdf(): Promise<typeof import('unpdf')> {
  unpdfReady ??= (async () => {
    const unpdf = await import('unpdf');
    await unpdf.definePDFJSModule(() => import('pdfjs-dist/legacy/build/pdf.mjs'));
    return unpdf;
  })().catch((err: unknown) => { unpdfReady = undefined; throw err; });
  return unpdfReady;
}

/** Extract text from `buffer` by its declared `contentType`. See the file header. */
export async function parseFileText(tenantId: string, buffer: Buffer, contentType: string, options: ParseFileTextOptions): Promise<ExtractedText> {
  // ADR 0904 P6 — the operator's layout parser, when configured, for PDF and PPTX. Its own
  // layout blocks give headings/tables/pages, and a SCANNED PDF (no text layer) only yields
  // text this way. The page count is read first so the parser's daily page cap is checked
  // before anything is sent; any skip or failure is the in-process parser.
  const mime = contentType.toLowerCase().split(';')[0]!.trim();
  const layout = options.layoutParser;
  if ((mime === 'application/pdf' || mime === PPTX_MIME) && layout?.configured()) {
    const pages = await pageCountOf(buffer, mime).catch(() => 0);
    const r = await layout.parse(tenantId, buffer, mime, pages);
    if (r.kind === 'parsed') return { text: r.text, ...(r.pageOffsets.length > 0 ? { pageOffsets: r.pageOffsets } : {}) };
  }
  return extractStructured(tenantId, buffer, contentType, options.resolveAi, options.imageOcr ?? process.env.OPENWOP_KB_OCR_ENABLED === 'true');
}

/** The file's real page count, read before any layout-parser call: pdf.js (patched, eval
 *  off) for a PDF; the slide entries for a PPTX (its ZIP is checked to BE a ZIP first). */
async function pageCountOf(buffer: Buffer, mime: string): Promise<number> {
  if (mime === 'application/pdf') {
    const { getDocumentProxy } = await loadUnpdf();
    const document = await getDocumentProxy(new Uint8Array(buffer), { isEvalSupported: false });
    try { return document.numPages; } finally { await document.loadingTask.destroy(); }
  }
  if (!officeBytesMatchMime(mime, buffer)) return 0;
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(buffer);
  return Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).length;
}

async function extractStructured(tenantId: string, buffer: Buffer, contentType: string, resolveAi: FileTextAiResolver, imageOcr: boolean): Promise<ExtractedText> {
  const plain = (text: string): ExtractedText => ({ text });
  const mime = contentType.toLowerCase().split(';')[0]!.trim();
  // RTF arrives as text/rtf but is NOT plain text — route it to officeparser FIRST,
  // before the text/* catch-all below.
  if (OFFICE_MIME.has(mime)) {
    // Refused BEFORE officeparser is even imported — see officeBytesMatchMime. 422, the
    // same answer a corrupt file of the right type gets: the bytes are not the declared
    // type, so there is nothing this ingest can extract.
    if (!officeBytesMatchMime(mime, buffer)) {
      throw new OpenwopError(
        'validation_error',
        `The file's contents are not a \`${contentType}\` document.`,
        422,
        { contentType, reason: 'content_type_mismatch' },
      );
    }
    try {
      const { parseOffice } = await import('officeparser');
      const parsed = await parseOffice(buffer);
      return plain(parsed.toText());
    } catch (err) {
      throw new OpenwopError(
        'validation_error',
        `Could not extract text from the \`${contentType}\` file — it may be corrupt or password-protected.`,
        422,
        { contentType, reason: err instanceof Error ? err.message : String(err) },
      );
    }
  }
  if (TEXT_MIME.test(mime)) return plain(buffer.toString('utf8'));
  if (mime === 'application/pdf') {
    // ADR 0904 P2 — PER PAGE, so chunks carry a real `pageNumber`. The proxy still comes
    // from `loadUnpdf()` (H61: the patched pdf.js) with eval off — see `extractPdfPages`.
    // H61 — `isEvalSupported` defaults to TRUE in pdf.js, i.e. the parser may
    // evaluate strings as JavaScript "to improve performance of PDF functions"
    // (unpdf's own typings say so). The bytes here are an authenticated user's
    // UPLOAD, and GHSA-hq66-cqwq-w95j is precisely "arbitrary JavaScript
    // execution upon opening a malicious PDF" (CWE-79). Text extraction does
    // not need eval, so it stays off even on the patched pdf.js (loadUnpdf).
    // The officeparser PDF path is a second copy (pinned by its override).
    return extractPdfPages(await loadUnpdf(), buffer);
  }
  if (mime === DOCX_MIME) {
    // ADR 0904 P2 — headings, tables and lists survive as markdown (was extractRawText).
    return plain(await extractDocxMarkdown(buffer));
  }
  // Image OCR + audio transcription via the caller's multimodal AI (ADR 0108, ADR 1197 D4)
  // — each OFF by default behind its own env flag (they bill provider tokens). Off ⇒ 415
  // like any un-tokenizable type. See `mediaToTextViaLLM` for the replay-safety contract.
  if (OCR_MIME.has(mime)) {
    if (!imageOcr) {
      throw new OpenwopError('validation_error', `Image OCR is not enabled on this host (\`${contentType}\`).`, 415, { contentType });
    }
    return plain(await mediaToTextViaLLM(tenantId, buffer, mime, 'image', resolveAi));
  }
  if (AUDIO_MIME.has(mime)) {
    if (process.env.OPENWOP_KB_TRANSCRIBE_ENABLED !== 'true') {
      throw new OpenwopError('validation_error', `Audio transcription is not enabled on this host (\`${contentType}\`).`, 415, { contentType });
    }
    // Pre-flight the per-org STT byte budget (ADR 0106) BEFORE the paid call; record after
    // a successful transcription. This byte budget is the PRIMARY audio cost control — the
    // resolver (ADR 0110) may route to a BYOK provider that has no managed daily token cap.
    // `buffer.length` IS the decoded byte count. On failure `mediaToTextViaLLM` throws, so
    // `recordMediaUsage` below never runs — no budget is consumed for a failed transcription.
    const budget = await checkMediaBudget(tenantId, 'stt', buffer.length);
    if (budget.exceeded) {
      throw new OpenwopError('rate_limited', `Daily transcription budget reached (${budget.cap} bytes; ${budget.used} used). Resets at 00:00 UTC.`, 429, { kind: 'stt', cap: budget.cap, used: budget.used });
    }
    const text = await mediaToTextViaLLM(tenantId, buffer, mime, 'audio', resolveAi);
    await recordMediaUsage(tenantId, 'stt', buffer.length);
    return plain(text);
  }
  throw new OpenwopError(
    'validation_error',
    `Cannot extract text from \`${contentType}\` — supported: text/*, PDF, Word, PowerPoint, Excel, OpenDocument, RTF, and (when enabled) images (vision) + audio (transcription). Video transcription (extract the audio track first) and archives are not supported.`,
    415,
    { contentType },
  );
}

/**
 * Turn a media file into text by asking the caller's multimodal model — IMAGE → vision
 * OCR, AUDIO → speech transcription — in-service (the `cms/translate.ts` pattern), so it
 * composes the provider + its governance + daily usage cap (no local engine). The text is
 * fenced as untrusted later (ADR 0027).
 *
 * REPLAY-UNSAFE BY DESIGN: a live provider call is non-deterministic on `:fork`. This is
 * only sound because every caller of `parseFileText` is a NON-recorded service op
 * (KB routes + the knowledge-sync runner) — NOT a recorded workflow run. The ctx
 * workflow-surface ingest ops STRUCTURALLY reject media `contentBase64` (see
 * `notebooksService.ingestSource`), so media only ever reaches here off a service path;
 * recorded-run transcription stays on the notebooks `transcribe-source` node (`ctx.callAI`).
 */
async function mediaToTextViaLLM(tenantId: string, buffer: Buffer, mime: string, kind: 'image' | 'audio', resolveAi: FileTextAiResolver): Promise<string> {
  // Audio prompt is shared with callTranscriber (RFC 0106 §B) via the core constant so
  // the two managed-transcription paths can't drift; the OCR/image prompt stays local
  // (only file extraction does OCR).
  const system = kind === 'image'
    ? 'You are an OCR engine. Transcribe ALL text visible in the image verbatim, preserving reading order and line/table structure. Output ONLY the transcribed text — no commentary. If there is no text, output nothing.'
    : AUDIO_TRANSCRIPTION_SYSTEM_PROMPT;
  const part: ContentPart = kind === 'image'
    ? { type: 'image', mimeType: mime, dataBase64: buffer.toString('base64') }
    : { type: 'audio', mimeType: mime, dataBase64: buffer.toString('base64') };
  const messages: ChatMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: [{ type: 'text', text: kind === 'image' ? 'Transcribe the text in this image.' : AUDIO_TRANSCRIPTION_USER_PROMPT }, part] },
  ];
  // The caller's resolver picks the credential (ADR 1197 D4). For the KB that is ADR 0110's
  // capability-aware ladder (managed-if-capable → tenant BYOK default → null); if none is
  // capable, 422 honestly.
  const cap = kind === 'image' ? 'vision' : 'audio';
  const dispatch = await resolveAi(tenantId, kind);
  if (!dispatch) {
    throw new OpenwopError('validation_error', `No ${cap}-capable AI provider is available for \`${mime}\`. Configure a default AI provider (with a ${cap}-capable model) in BYOK settings.`, 422, { contentType: mime });
  }
  try {
    // ADR 0111 review fix: a transcript can be FAR longer than OCR'd image text. An image's
    // text fits in 8k tokens; a long recording needs the model's full output budget (~64k) or
    // it truncates mid-transcript. Audio also runs through the File API (upload + ≤60s poll +
    // a multi-minute generate), so it needs a generous deadline well past the 120s dispatch
    // default — else it aborts before finishing.
    const opts = kind === 'audio'
      ? { maxTokens: AUDIO_MAX_OUTPUT_TOKENS, timeoutMs: AUDIO_DISPATCH_TIMEOUT_MS }
      : { maxTokens: 8192 };
    return await dispatch(messages, opts);
  } catch (err) {
    throw new OpenwopError('validation_error', `Could not ${kind === 'image' ? 'OCR' : 'transcribe'} the \`${mime}\` file.`, 422, { contentType: mime, reason: err instanceof Error ? err.message : String(err) });
  }
}
