/**
 * ADR 0955 D8 — the SMS body rules, in one place for the template store and the journey
 * surface. (The `send-sms` pack node carries its own copy for bodies that never touch the
 * host's template store; it is standalone ESM and cannot import this.)
 */

/** Default GSM-7 alphabet, including all ten extension characters. */
const GSM7 = /^[A-Za-z0-9 \r\n@£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,\-./:;<=>?¡ÄÖÑÜ§¿äöñüà^{}\\[~\]|€\f]*$/;
const GSM7_EXTENSION = '\f^{}\\[~]|€';

export type SmsSegmentCount =
  | { kind: 'counted'; segments: number }
  | { kind: 'unavailable'; reason: 'segmenter_unavailable' | 'grapheme_too_large' };

/** ADR 0955 correction — nominal unchanged-body GSM-7/UTF-16 packing.
 * Native grapheme atoms (ESC/surrogate/combining/ZWJ intact), 160/153 or 70/67.
 * Missing segmentation or an oversized multipart atom is unavailable, not a count.
 * This is not provider billing: sender UDH and Smart Encoding can differ.
 */
export function smsSegments(text: string): SmsSegmentCount {
  if (text.length === 0) return { kind: 'counted', segments: 0 };
  // No scalar-only fallback: native grapheme support is part of this nominal profile.
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') {
    return { kind: 'unavailable', reason: 'segmenter_unavailable' };
  }
  const gsm = GSM7.test(text);
  const atoms: string[] = [];
  for (const { segment } of new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)) {
    // CRLF is two actual encoded units, even though it is one grapheme boundary.
    if (segment === '\r\n') atoms.push('\r', '\n');
    else atoms.push(segment);
  }
  const widths = atoms.map((atom) => gsm
    ? [...atom].reduce((sum, character) => sum + (GSM7_EXTENSION.includes(character) ? 2 : 1), 0)
    : atom.length);
  const units = widths.reduce((sum, width) => sum + width, 0);
  if (units <= (gsm ? 160 : 70)) return { kind: 'counted', segments: 1 };
  const capacity = gsm ? 153 : 67;
  let segments = 1;
  let occupied = 0;
  for (const width of widths) {
    if (width > capacity) return { kind: 'unavailable', reason: 'grapheme_too_large' };
    if (occupied + width > capacity) {
      segments += 1;
      occupied = 0;
    }
    occupied += width;
  }
  return { kind: 'counted', segments };
}

export const MAX_SMS_SEGMENTS = 10;

/** Why a MARKETING SMS body is refused, or null. Every marketing text must say how to opt out. */
export function smsBodyProblem(text: string): string | null {
  if (!text.trim()) return 'The text is empty.';
  // The opt-out keyword is STOP in every language Twilio handles, so the rule is the keyword
  // itself, uppercase, as a word ("Reply STOP", "Responde STOP"; not "stop by our store").
  if (!/\bSTOP\b/.test(text)) return 'A marketing text must tell the person how to opt out, with the word STOP (e.g. "Reply STOP to opt out").';
  const count = smsSegments(text);
  if (count.kind === 'unavailable') {
    return count.reason === 'segmenter_unavailable'
      ? 'SMS segment counting is unavailable in this runtime.'
      : 'This text contains a grapheme that cannot fit in one multipart SMS segment.';
  }
  if (count.segments > MAX_SMS_SEGMENTS) return `The text is ${count.segments} segments; the limit is ${MAX_SMS_SEGMENTS}.`;
  return null;
}
