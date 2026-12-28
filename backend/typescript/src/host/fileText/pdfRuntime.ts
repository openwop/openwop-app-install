/**
 * ADR 1197 — the pdf.js runtime's own files, for a module that RENDERS or READS a
 * PDF page rather than extracting its text.
 *
 * `loadUnpdf` (parseFileText.ts) hands out the patched pdf.js. A page renderer also
 * needs files that pdf.js owns: its Node canvas binding (`@napi-rs/canvas`, a
 * dependency of pdfjs-dist that npm installs under pdfjs-dist, not at the top
 * level), its standard fonts, so drawn text on a sheet renders, and its picture
 * decoders. Resolving them names the pdf.js package. That keeps the name inside
 * host/fileText, the one owner of parser libraries, so no feature loads one directly.
 *
 * Nothing in the stock app renders a page yet: this is a seam an adopter uses
 * (issue 7225, contributed by CasaVoga). H61 still holds: get the document proxy from
 * `loadUnpdf()`, with `isEvalSupported: false`.
 */
// The bundle's esbuild ESM banner emits its own top-level `import { createRequire } from 'module'`, and esbuild
// renames local identifiers BEFORE the raw banner text is prepended — so an unaliased `createRequire` import
// kills the container boot ("Identifier 'createRequire' has already been declared"). Aliased, as in
// host/contractProvenance.ts and host/workflowChainPackLoader.ts.
import { createRequire as nodeCreateRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';

let requireFromPdf: NodeJS.Require | undefined;
const fromPdf = (): NodeJS.Require => (requireFromPdf ??= nodeCreateRequire(nodeCreateRequire(import.meta.url).resolve('pdfjs-dist/package.json')));

/** The Node canvas binding pdf.js renders with: the binary for this platform, as pdfjs-dist installed it. */
export interface PdfCanvasModule {
  createCanvas(width: number, height: number): { getContext(kind: '2d'): { drawImage(image: unknown, x: number, y: number, w: number, h: number): void }; toBuffer(format: 'image/png'): Buffer };
  loadImage(bytes: Buffer): Promise<unknown>;
}
/**
 * The same binding, typed by the caller as the slice of `@napi-rs/canvas` it draws with, for a renderer that uses
 * more of the 2D context than `PdfCanvasModule` names. `require` is untyped, so the caller's type is the claim;
 * keep it to methods the binding has.
 */
export function pdfCanvasAs<T>(): T {
  return fromPdf()('@napi-rs/canvas');
}
export function pdfCanvasModule(): PdfCanvasModule {
  return fromPdf()('@napi-rs/canvas') as PdfCanvasModule;
}

/**
 * pdf.js's picture decoders, as the `wasmUrl` its document loader takes (a directory, with its trailing slash).
 * Without it pdf.js 6 decodes no CCITT fax, JBIG2 or JPEG 2000 picture, the formats most scanners write, and
 * leaves each one out of the page with only a warning.
 */
export function pdfWasmUrl(): string {
  return fromPdf().resolve('pdfjs-dist/package.json').replace(/package\.json$/, 'wasm/');
}

/** pdf.js's standard fonts, as the `standardFontDataUrl` its document loader takes (a directory, with its trailing slash). */
export function pdfStandardFontDataUrl(): string {
  return fromPdf().resolve('pdfjs-dist/package.json').replace(/package\.json$/, 'standard_fonts/');
}

/** A pdf.js worker, as unpdf's document loader takes it (its copy of the type; the class is the patched pdf.js's). */
export type PdfWorker = NonNullable<NonNullable<Parameters<(typeof import('unpdf'))['getDocumentProxy']>[1]>['worker']>;

/** Runs pdf.js's parser (and its picture decoders) in the thread, on the port it is given. */
const PDF_THREAD = `const { workerData } = require('node:worker_threads');
import(workerData.code).then(({ WorkerMessageHandler }) => { WorkerMessageHandler.initializeFromPort(workerData.port); workerData.port.start(); });`;
/** The longest a page may take. A file made to keep pdf.js busy is stopped here. */
const PDF_THREAD_MAX_MS = 120_000;

/**
 * Parse a PDF outside the server's own thread. In Node pdf.js runs its "worker" in the calling thread, so one large
 * scan held every other request for seconds. `read` gets a pdf.js worker to pass as the document loader's `worker`.
 * The thread has none of the server's environment, and ends with `read`. If it dies or takes too long, this rejects.
 */
export async function inPdfThread<T>(read: (worker: PdfWorker) => Promise<T>, maxMs = PDF_THREAD_MAX_MS): Promise<T> {
  // The same module loadUnpdf gives unpdf: pdf.js takes only a PDFWorker of its own.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { port1, port2 } = new MessageChannel();
  const thread = new Worker(PDF_THREAD, { eval: true, env: {}, workerData: { port: port2, code: pathToFileURL(fromPdf().resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href }, transferList: [port2] });
  const worker = pdfjs.PDFWorker.create({ port: port1 as never }) as unknown as PdfWorker;
  port1.start();
  let timer: NodeJS.Timeout | undefined;
  const stopped = new Promise<never>((_, reject) => {
    thread.once('error', reject);
    thread.once('exit', () => reject(new Error('The PDF thread stopped.')));
    timer = setTimeout(() => reject(new Error('The PDF page took too long.')), maxMs);
  });
  try {
    return await Promise.race([read(worker), stopped]);
  } finally {
    clearTimeout(timer);
    worker.destroy();
    port1.close();
    await thread.terminate();
  }
}
