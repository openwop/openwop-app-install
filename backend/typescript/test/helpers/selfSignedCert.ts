/** A minimal self-signed X.509 certificate (DER by hand; node has no issuer), for
 *  tests of code that PARSES a provider's certificate. RSA-SHA256, one CN. */
import { createSign, type KeyObject } from 'node:crypto';

function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
}
const seq = (...p: Buffer[]): Buffer => tlv(0x30, ...p);
const RSA_SHA256 = seq(tlv(0x06, Buffer.from('2a864886f70d01010b', 'hex')), tlv(0x05));
const utcTime = (d: Date): Buffer => tlv(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`));

export function selfSignedCert(keys: { publicKey: KeyObject; privateKey: KeyObject }, opts: { cn?: string; notAfter?: Date } = {}): string {
  const name = seq(tlv(0x31, seq(tlv(0x06, Buffer.from('550403', 'hex')), tlv(0x0c, Buffer.from(opts.cn ?? 'idp.test')))));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, Buffer.from([1])),
    RSA_SHA256,
    name,
    seq(utcTime(new Date(Date.now() - 2 * 86_400_000)), utcTime(opts.notAfter ?? new Date(Date.now() + 365 * 86_400_000))),
    name,
    keys.publicKey.export({ type: 'spki', format: 'der' }),
  );
  const sig = createSign('sha256').update(tbs).sign(keys.privateKey);
  const der = seq(tbs, RSA_SHA256, tlv(0x03, Buffer.from([0]), sig));
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
}
