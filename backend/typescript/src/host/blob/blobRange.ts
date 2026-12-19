/**
 * ADR 1219 D5 (BLOB-7) — the HTTP half of the host-internal ranged read that
 * the `s3` and `gcs` adapters share.
 *
 * `getRange` is NOT a `BlobSurface` operation (that type is the `storage.blob`
 * capability a node sees; a new verb there is a wire change). It is reached only
 * through the host's media accessor, and `guardBlobWrites` strips it from every
 * run bundle.
 *
 * A server may answer a `Range` request with `206` and the range (possibly
 * shorter than asked, at the end of the object), with `200` and the WHOLE body
 * (a proxy or server that ignores `Range`), or with `416` when the range starts
 * at or past the end (an empty object). All three are accepted and give the same
 * bytes; a `200` is read only as far as the range's end, then the body is
 * cancelled, so even a server that ignores `Range` never makes us buffer more
 * than `start + length` bytes.
 */
import type { BlobRangeArgs, BlobRangeResult } from '../inMemorySurfaces.js';

/** Validate a range request. Throws on a negative or non-integer bound. */
export function checkRange(args: BlobRangeArgs): { start: number; length: number } {
  const { start, length } = args;
  if (!Number.isSafeInteger(start) || start < 0) throw new Error(`blob getRange refused: start ${String(start)} is not a non-negative integer`);
  if (!Number.isSafeInteger(length) || length < 0) throw new Error(`blob getRange refused: length ${String(length)} is not a non-negative integer`);
  return { start, length };
}

/** The `Range` header for `[start, start + length)`. Only called with length > 0. */
export function rangeHeader(start: number, length: number): string {
  return `bytes=${start}-${start + length - 1}`;
}

async function cancelBody(res: Response): Promise<void> {
  try { await res.body?.cancel(); } catch { /* already consumed / no body */ }
}

/** Read at most `limit` bytes of a response body, then cancel the rest. */
async function readUpTo(res: Response, limit: number): Promise<Buffer> {
  const body = res.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let have = 0;
  try {
    while (have < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      have += value.byteLength;
    }
  } finally {
    if (have >= limit) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).subarray(0, limit);
}

/**
 * Turn the response to a ranged GET into the bytes of `[start, start + length)`.
 * `notFound` lists the statuses the adapter reports as an absent object.
 * `what` prefixes the error message (`s3 blob`, `gcs blob`).
 */
export async function readRangeResponse(
  res: Response,
  start: number,
  length: number,
  opts: { notFound: readonly number[]; what: string },
): Promise<BlobRangeResult> {
  if (opts.notFound.includes(res.status)) { await cancelBody(res); return { found: false }; }
  if (res.status === 416) { await cancelBody(res); return { found: true, bytes: Buffer.alloc(0) }; }
  if (res.status === 206) return { found: true, bytes: await readUpTo(res, length) };
  if (res.status === 200) {
    const whole = await readUpTo(res, start + length);
    return { found: true, bytes: whole.subarray(Math.min(start, whole.byteLength)) };
  }
  await cancelBody(res);
  throw new Error(`${opts.what} getRange failed: HTTP ${res.status}`);
}
