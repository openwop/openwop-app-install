/**
 * The `*emphasis*` marks in a CMS heading, as data. The syntax is described in
 * `features/cms/headingEmphasis.tsx`, which renders them. Kept here because the heat
 * map shows a section's heading as plain text and must not import the cms package
 * (ADR 1106 D4).
 */
export type HeadingPart = { text: string; em: boolean };

/** `*run*` — no adjacent `*` either side, no edge whitespace inside. */
const EMPHASIS = /(?<!\*)\*(?!\s)([^*]+?)(?<!\s)\*(?!\*)/g;

/** Split a heading into plain and emphasized runs. */
export function parseHeadingEmphasis(text: string): HeadingPart[] {
  const parts: HeadingPart[] = [];
  let last = 0;
  for (const m of text.matchAll(EMPHASIS)) {
    const at = m.index ?? 0;
    if (at > last) parts.push({ text: text.slice(last, at), em: false });
    parts.push({ text: m[1] ?? '', em: true });
    last = at + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), em: false });
  return parts;
}

/** The heading as plain text, matched markers removed (ids, aria-labels). */
export function stripHeadingEmphasis(text: string): string {
  return parseHeadingEmphasis(text).map((p) => p.text).join('');
}
