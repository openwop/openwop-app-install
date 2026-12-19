/** ADR 0955 — actual SPA, host and standalone-node counters share nominal packing.
 * No helper is mocked; each row has an independent expected result. Provider billing,
 * ICU-version universality and real delivery are outside this pure contract.
 */
import { describe, expect, it } from 'vitest';
import { smsSegments as frontendCount, type SmsSegmentCount } from '../emailClient.js';
import { smsSegments as backendCount } from '../../../../../../backend/typescript/src/host/smsText.js';

// A relative specifier, like the backend import above: under the browser-like test environment
// `import.meta.url` is http://, which Node's ESM loader refuses as a module URL.
// @ts-expect-error -- the vendored pack ships no type declarations
const packModule: unknown = await import('../../../../../../packs/feature.campaign-journeys.nodes/index.mjs');
if (!packModule || typeof packModule !== 'object' || !('smsSegments' in packModule) || typeof packModule.smsSegments !== 'function') {
  throw new Error('The actual journey pack must export smsSegments');
}
const packCount = packModule.smsSegments;
const counters = [
  { name: 'frontend', count: (text: string): unknown => frontendCount(text) },
  { name: 'backend', count: (text: string): unknown => backendCount(text) },
  { name: 'standalone pack', count: (text: string): unknown => packCount(text) },
];
const counted = (segments: number): SmsSegmentCount => ({ kind: 'counted', segments });
// Numeric compatibility is ONLY for a frozen original-entry causal arm.
// The following strict union equality still rejects a legacy result on fixed qualification.
function numericResult(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object' && 'kind' in value && value.kind === 'counted'
    && 'segments' in value && typeof value.segments === 'number') return value.segments;
  return undefined;
}
const basicAlphabet = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const extensionAlphabet = ['\f', '^', '{', '}', '\\', '[', '~', ']', '|', '€'];

describe('ADR 0955 nominal SMS packing — three real helpers', () => {
  it.each([...basicAlphabet].map((character) => ({ label: `U+${character.charCodeAt(0).toString(16)}`, character })))('basic $label consumes one septet', ({ character }) => {
    for (const counter of counters) {
      expect(counter.count(character.repeat(160)), counter.name).toEqual(counted(1));
      expect(counter.count(character.repeat(161)), counter.name).toEqual(counted(2));
    }
  });

  it.each(extensionAlphabet.map((character) => ({ label: `U+${character.charCodeAt(0).toString(16)}`, character })))('extension $label consumes an intact escape pair', ({ character }) => {
    for (const counter of counters) {
      expect(counter.count(character.repeat(80)), counter.name).toEqual(counted(1));
      expect(counter.count(character.repeat(81)), counter.name).toEqual(counted(2));
      // 306 total septets do not fit two odd-sized parts without splitting ESC.
      expect(counter.count(character.repeat(153)), counter.name).toEqual(counted(3));
    }
  });

  const boundaries = [
    { title: 'P1a mixed extensions160 septets', text: '^{}€'.repeat(20), expected: counted(1) },
    { title: 'P1b mixed extensions168 septets', text: '^{}€'.repeat(21), expected: counted(2) },
    { title: 'P2a basic306 septets', text: 'A'.repeat(306), expected: counted(2) },
    { title: 'P2b basic307 septets', text: 'A'.repeat(307), expected: counted(3) },
    { title: 'P3a Han134 units', text: '漢'.repeat(134), expected: counted(2) },
    { title: 'P3b Han135 units', text: '漢'.repeat(135), expected: counted(3) },
    { title: 'P4a astral70 units', text: '😎'.repeat(35), expected: counted(1) },
    { title: 'P4b astral72 units', text: '😎'.repeat(36), expected: counted(2) },
    { title: 'P5a composed GSM', text: 'é'.repeat(71), expected: counted(1) },
    { title: 'P5b unnormalized combining Unicode', text: 'e\u0301'.repeat(71), expected: counted(3) },
    { title: 'P6a mixed basic and ESC160', text: 'A'.repeat(158) + '^', expected: counted(1) },
    { title: 'P6b mixed basic and ESC161', text: 'A'.repeat(159) + '^', expected: counted(2) },
    { title: 'empty is known zero', text: '', expected: counted(0) },
    { title: 'whitespace is encoded data', text: ' ', expected: counted(1) },
    { title: 'CRLF counts two original units', text: '\r\n'.repeat(80), expected: counted(1) },
    { title: 'CRLF stays separate at the153 boundary', text: '\r\n'.repeat(153), expected: counted(2) },
    { title: 'surrogates cannot split at67', text: '😎'.repeat(67), expected: counted(3) },
    { title: 'combining graphemes cannot split at67', text: 'e\u0301'.repeat(67), expected: counted(3) },
    { title: 'ZWJ graphemes conserve boundary space', text: '👩‍💻'.repeat(26) + 'AAAA', expected: counted(3) },
    { title: 'GSM extensions use UTF16 units in Unicode mode', text: '漢' + '^'.repeat(69), expected: counted(1) },
    { title: 'single68-unit grapheme still fits70', text: 'e' + '\u0301'.repeat(67), expected: counted(1) },
    { title: 'single70-unit grapheme still fits70', text: 'e' + '\u0301'.repeat(69), expected: counted(1) },
    { title: 'oversize atom cannot enter multipart', text: 'e' + '\u0301'.repeat(67) + 'AAA', expected: { kind: 'unavailable', reason: 'grapheme_too_large' } satisfies SmsSegmentCount },
    { title: 'single71-unit grapheme is unavailable', text: 'e' + '\u0301'.repeat(70), expected: { kind: 'unavailable', reason: 'grapheme_too_large' } satisfies SmsSegmentCount },
    { title: '67-unit atom can enter multipart', text: 'e' + '\u0301'.repeat(66) + 'AAAA', expected: counted(2) },
  ];
  it.each(boundaries)('$title', ({ text, expected }) => {
    for (const counter of counters) {
      const actual = counter.count(text);
      if (expected.kind === 'counted') expect(numericResult(actual), counter.name).toBe(expected.segments);
      expect(actual, counter.name).toEqual(expected);
    }
  });

  it('missing native segmentation is unavailable, while the empty body remains known zero', () => {
    const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
    if (!descriptor) throw new Error('Qualification runtime must have the native positive capability');
    Object.defineProperty(Intl, 'Segmenter', { ...descriptor, value: undefined });
    try {
      for (const counter of counters) {
        expect(counter.count('STOP hello'), counter.name).toEqual({ kind: 'unavailable', reason: 'segmenter_unavailable' });
        expect(counter.count(''), counter.name).toEqual(counted(0));
      }
    } finally { Object.defineProperty(Intl, 'Segmenter', descriptor); }
    for (const counter of counters) expect(counter.count('STOP hello'), counter.name).toEqual(counted(1));
  });
});
