/**
 * What a picture on a page says to somebody who cannot see it (ADR 1377 item 27): a description,
 * or, set on purpose, that it is decoration and says nothing (`decorative`; it is drawn with an
 * empty `alt`). One rule for every section with a picture: the validator, the gate in front of
 * readers and the checks all ask here.
 */
import { OpenwopError } from '../../types.js';
import { optionalCleanContent } from './cmsText.js';
import type { Section } from './cmsService.js';

const ALT_MAX = 200;
type Data = Record<string, unknown>;

/** Does this picture owe a reader words? */
const owesWords = (token: unknown): token is string => typeof token === 'string' && token !== '';

/** The words of one picture as they are stored. `refusal`: this section does not hold a picture without. */
export function pictureWords(token: unknown, from: Data, field: string, refusal?: string): { alt?: string; decorative?: true } {
  if (from.decorative === true) return { decorative: true };
  const alt = optionalCleanContent(from.alt, ALT_MAX, field);
  if (!alt && refusal && owesWords(token)) throw new OpenwopError('validation_error', refusal, 400, { field });
  return alt ? { alt } : {};
}

export interface ShownPicture { token: string; alt: string; decorative: boolean }
/** How deep below a section's data a picture is looked for (twin of `cmsA11y.ts`). */
const MAX_DEPTH = 4;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const isRecord = (v: unknown): v is Data => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Every picture a section shows that owes a reader words, in document order. */
export function picturesOf(s: Pick<Section, 'type' | 'data'>, heroVisuals: readonly string[]): ShownPicture[] {
  const out: ShownPicture[] = [];
  const see = (o: Data): void => {
    const token = [o.token, o.imageToken].find(owesWords);
    if (token) out.push({ token, alt: str(o.alt).trim(), decorative: o.decorative === true });
  };
  const below = (value: unknown, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    for (const child of Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : []) {
      if (isRecord(child)) see(child);
      below(child, depth + 1);
    }
  };
  // A component's design is for whoever arranges it, not for readers.
  const { design: _design, ...d } = s.data;
  if (s.type === 'hero') {
    // Only the chosen visual is shown; with none chosen, a picture means `image`.
    const visual = heroVisuals.includes(str(d.visual)) ? str(d.visual) : '';
    if (visual === '' || visual === 'image') see(d);
    const shown = visual && visual !== 'image' ? d[visual] : undefined;
    if (isRecord(shown)) { see(shown); below(shown, 1); }
    return out;
  }
  if (s.type !== 'richText' || d.visual === 'image') see(d);
  below(d, 0);
  return out;
}
/** Neither described nor said to be decoration. */
export const withoutWords = (p: ShownPicture): boolean => !p.alt && !p.decorative;
