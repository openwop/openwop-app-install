/**
 * ADR-1313 — a small, well-formed MP4 built in code: real box headers and real track
 * fields around a stand-in picture payload, so a test states the exact answer.
 */
export function box(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}
/** The same box with its length in the 64-bit field. */
export function largeBox(type: string, body: Buffer, claimed = BigInt(16 + body.length)): Buffer {
  const head = Buffer.alloc(16);
  head.writeUInt32BE(1, 0);
  head.write(type, 4, 'latin1');
  head.writeBigUInt64BE(claimed, 8);
  return Buffer.concat([head, body]);
}

/** a, b, c, d of the display matrix. */
export const TURNED = { 0: [1, 0, 0, 1], 90: [0, 1, -1, 0], 180: [-1, 0, 0, -1], 270: [0, -1, 1, 0] } as const;

/** mvhd and mdhd: the fields both versions share, padded to the box's real length. */
export function header(type: 'mvhd' | 'mdhd', timescale: number, duration: number | bigint, version: 0 | 1 = 0): Buffer {
  const b = Buffer.alloc((type === 'mvhd' ? 100 : 24) + version * 12);
  b[0] = version;
  b.writeUInt32BE(timescale, version ? 20 : 12);
  if (version) b.writeBigUInt64BE(BigInt(duration), 24); else b.writeUInt32BE(Number(duration), 16);
  return box(type, b);
}
export interface TrackSpec { handler?: string; timescale?: number; duration?: number | bigint; version?: 0 | 1; width?: number; height?: number; matrix?: readonly number[]; enabled?: boolean; edited?: number; media?: Buffer }
export function track(t: TrackSpec = {}): Buffer {
  const v = t.version ?? 0;
  const b = Buffer.alloc(84 + v * 12);
  b[0] = v;
  b[3] = t.enabled === false ? 0 : 1;
  if (v) b.writeBigUInt64BE(BigInt(t.edited ?? 0), 28); else b.writeUInt32BE(t.edited ?? 0, 20);
  const at = v ? 52 : 40;
  (t.matrix ?? TURNED[0]).forEach((n, i) => b.writeInt32BE(n * 65_536, at + [0, 4, 12, 16][i]!));
  b.writeUInt32BE((t.width ?? 0) * 65_536, at + 36);
  b.writeUInt32BE((t.height ?? 0) * 65_536, at + 40);
  const hdlr = Buffer.alloc(25);
  hdlr.write(t.handler ?? 'vide', 8, 'latin1');
  return box('trak', box('tkhd', b), ...(t.edited !== undefined ? [box('edts', box('elst', Buffer.alloc(20)))] : []),
    box('mdia', header('mdhd', t.timescale ?? 1000, t.duration ?? 1000, v), box('hdlr', hdlr), box('minf', t.media ?? Buffer.alloc(16))));
}
export const FTYP = box('ftyp', Buffer.from('isom\0\0\0\0isommp42', 'latin1'));
export function mp4(tracks: Buffer[], opts: { movie?: Buffer; extra?: Buffer[]; mdat?: Buffer; indexFirst?: boolean } = {}): Buffer {
  const moov = box('moov', opts.movie ?? header('mvhd', 600, 6000), ...tracks, ...(opts.extra ?? []));
  const mdat = opts.mdat ?? box('mdat', Buffer.alloc(64, 7));
  return Buffer.concat(opts.indexFirst ? [FTYP, moov, mdat] : [FTYP, mdat, moov]);
}
