/**
 * ADR-1313 D1 (the parser ADR 1051 D4 describes) — how long an MP4 plays, how big it
 * is on screen and which tracks it has, read from the file's own headers. No decoder,
 * no dependency, no binary.
 *
 * THE FILE IS HOSTILE. Every size, count and offset in it is a claim:
 *  - a box may not end past its parent, so a size field can only end the walk;
 *  - nothing is allocated from a size field. Bytes arrive in windows of at most
 *    {@link WINDOW_BYTES}, at most {@link MAX_READS} of them, and the sample tables
 *    and the picture data are stepped over, never read;
 *  - only `moov` > `trak` > `mdia` are entered, each from one level, so depth is fixed
 *    at 4 with no recursion, and {@link MAX_BOXES} bounds the walk.
 *
 * What it cannot read is `unmeasured` with a reason, never a guess and never 0. The
 * numbers are what the headers say, not a decode: a file can still lie about itself.
 */

export const VIDEO_PROBE_VERSION = 'mp4-1';
export const WINDOW_BYTES = 64 * 1024;
export const MAX_READS = 64;
export const MAX_BOXES = 10_000;

export interface VideoMeasurement {
  /** Seconds the picture track plays, to the millisecond. */
  durationSec?: number;
  /** Displayed pixels: a 90° or 270° rotation is applied. */
  width?: number;
  height?: number;
  hasAudioTrack?: boolean;
  hasTextTrack?: boolean;
  unmeasured?: 'fragmented' | 'not_mp4' | 'malformed';
}

/** Random access to a file. `read` returns exactly `length` bytes, or throws: a failed
 *  read is the store's fault, not the file's, and must not be recorded as a fact. */
export interface ByteSource {
  size: number;
  read(start: number, length: number): Promise<Buffer>;
}

export const bufferSource = (b: Buffer): ByteSource => ({ size: b.length, read: async (start, length) => b.subarray(start, start + length) });

class Unmeasured extends Error {
  constructor(readonly reason: NonNullable<VideoMeasurement['unmeasured']>) { super(reason); }
}
const malformed = (): Unmeasured => new Unmeasured('malformed');

interface Box { type: string; body: number; end: number }

class Walker {
  private at = 0;
  private window: Buffer = Buffer.alloc(0);
  private reads = 0;
  private boxes = 0;
  constructor(private readonly src: ByteSource) {}

  /** `n` bytes at `at`, all before `end`. `n` is always one of this file's constants. */
  async bytes(at: number, n: number, end: number): Promise<Buffer> {
    if (at + n > end) throw malformed();
    if (at < this.at || at + n > this.at + this.window.length) {
      this.reads += 1;
      if (this.reads > MAX_READS) throw malformed();
      this.window = await this.src.read(at, Math.min(WINDOW_BYTES, this.src.size - at));
      this.at = at;
      if (this.window.length < n) throw new Error('video probe: short read');
    }
    return this.window.subarray(at - this.at, at - this.at + n);
  }

  async box(at: number, end: number, topLevel = false): Promise<Box> {
    this.boxes += 1;
    if (this.boxes > MAX_BOXES) throw malformed();
    const head = await this.bytes(at, 8, end);
    const type = head.toString('latin1', 4, 8);
    let size = head.readUInt32BE(0);
    let body = at + 8;
    if (size === 1) {
      const large = (await this.bytes(at + 8, 8, end)).readBigUInt64BE(0);
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) throw malformed();
      size = Number(large);
      body = at + 16;
    } else if (size === 0 && topLevel) size = end - at; // "to the end of the file"
    if (size < body - at || at + size > end) throw malformed();
    return { type, body, end: at + size };
  }

  async *children(parent: Box): AsyncGenerator<Box> {
    for (let at = parent.body; at < parent.end;) {
      const b = await this.box(at, parent.end);
      yield b;
      at = b.end;
    }
  }

  /** A versioned box's fixed fields: `v0` bytes in version 0, `v1` in version 1. */
  async fields(b: Box, v0: number, v1: number): Promise<{ v: 0 | 1; b: Buffer }> {
    const v = (await this.bytes(b.body, 1, b.end))[0];
    if (v !== 0 && v !== 1) throw malformed();
    return { v, b: await this.bytes(b.body, v === 0 ? v0 : v1, b.end) };
  }
}

/** A duration field. All ones means "unknown", and 0 is no duration: both undefined. */
function ticks(b: Buffer, at: number, v: 0 | 1): number | undefined {
  const n = v === 0 ? b.readUInt32BE(at) : b.readBigUInt64BE(at);
  return n === 0 || n === 0n || n === 0xffff_ffff || n === 0xffff_ffff_ffff_ffffn ? undefined : Number(n);
}
async function timescale(w: Walker, b: Box): Promise<{ perSec: number; duration: number | undefined }> {
  const f = await w.fields(b, 20, 32); // mvhd and mdhd share this layout
  const perSec = f.b.readUInt32BE(f.v === 0 ? 12 : 20);
  if (perSec === 0) throw malformed();
  return { perSec, duration: ticks(f.b, f.v === 0 ? 16 : 24, f.v) };
}

interface Track { handler: string; enabled: boolean; edited: boolean; shown: number | undefined; mediaSec: number | undefined; size: { width: number; height: number } | undefined }

/** The displayed size: `tkhd`'s 16.16 width and height through a matrix that only turns
 *  or mirrors by right angles. Any other matrix gives no size rather than a wrong one. */
function displayed(b: Buffer, matrixAt: number): Track['size'] {
  const [a, bb, c, d] = [0, 4, 12, 16].map((o) => Math.abs(b.readInt32BE(matrixAt + o))) as [number, number, number, number];
  const width = Math.round(b.readUInt32BE(matrixAt + 36) / 65_536);
  const height = Math.round(b.readUInt32BE(matrixAt + 40) / 65_536);
  if (width < 1 || height < 1) return undefined;
  const ONE = 65_536;
  if (a === ONE && d === ONE && bb === 0 && c === 0) return { width, height };
  if (bb === ONE && c === ONE && a === 0 && d === 0) return { width: height, height: width };
  return undefined;
}

async function readTrack(w: Walker, trak: Box): Promise<Track> {
  const t: Track = { handler: '', enabled: false, edited: false, shown: undefined, mediaSec: undefined, size: undefined };
  for await (const b of w.children(trak)) {
    if (b.type === 'edts') t.edited = true;
    if (b.type === 'tkhd') {
      const f = await w.fields(b, 84, 96);
      t.enabled = (f.b[3]! & 1) === 1;
      t.shown = ticks(f.b, f.v === 0 ? 20 : 28, f.v);
      t.size = displayed(f.b, f.v === 0 ? 40 : 52);
    }
    if (b.type !== 'mdia') continue;
    for await (const m of w.children(b)) {
      if (m.type === 'hdlr') t.handler = (await w.bytes(m.body, 12, m.end)).toString('latin1', 8, 12);
      if (m.type === 'mdhd') { const s = await timescale(w, m); t.mediaSec = s.duration === undefined ? undefined : s.duration / s.perSec; }
    }
  }
  return t;
}

const TEXT_HANDLERS = new Set(['text', 'sbtl', 'subt', 'clcp']);

async function measure(src: ByteSource): Promise<VideoMeasurement> {
  const w = new Walker(src);
  if (src.size < 8 || (await w.bytes(0, 8, src.size)).toString('latin1', 4, 8) !== 'ftyp') throw new Unmeasured('not_mp4');
  let moov: Box | undefined;
  let fragment = false;
  for (let at = 0; src.size - at >= 8;) {
    const b = await w.box(at, src.size, true);
    if (b.type === 'moof') fragment = true;
    if (b.type === 'moov') {
      if (moov) throw malformed(); // two answers: which one plays depends on the player
      moov = b;
    }
    at = b.end;
  }
  if (!moov) throw fragment ? new Unmeasured('fragmented') : malformed();

  let movie: number | undefined;
  const tracks: Track[] = [];
  for await (const b of w.children(moov)) {
    if (b.type === 'mvex') fragment = true;
    if (b.type === 'mvhd') movie = (await timescale(w, b)).perSec;
    if (b.type === 'trak') tracks.push(await readTrack(w, b));
  }
  if (fragment) throw new Unmeasured('fragmented'); // the header holds only part of the length
  if (movie === undefined) throw malformed();

  const pictures = tracks.filter((t) => t.handler === 'vide');
  const picture = pictures.find((t) => t.enabled) ?? pictures[0];
  if (!picture) throw malformed(); // nothing to look at
  // An edit list trims the track, and `tkhd` then holds the trimmed length.
  const sec = picture.edited && picture.shown !== undefined ? picture.shown / movie : picture.mediaSec;
  const durationSec = sec === undefined ? 0 : Math.round(sec * 1000) / 1000;
  if (!(durationSec > 0)) throw malformed();
  return {
    durationSec,
    ...(picture.size ?? {}),
    hasAudioTrack: tracks.some((t) => t.handler === 'soun'),
    hasTextTrack: tracks.some((t) => TEXT_HANDLERS.has(t.handler)),
  };
}

/** Measure an MP4. Never throws for what the FILE holds; a failed read rejects. */
export async function probeMp4(src: ByteSource): Promise<VideoMeasurement> {
  try { return await measure(src); } catch (err) {
    if (err instanceof Unmeasured) return { unmeasured: err.reason };
    throw err;
  }
}
