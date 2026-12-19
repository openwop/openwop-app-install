/**
 * Display-headline emphasis for CMS section headings.
 *
 * openwop.dev sets one word or phrase of each display headline in clay italic
 * (`Open-source orchestration for multi-agent <em>workflows.</em>`). A CMS
 * heading is a plain string, so it marks that span with SINGLE asterisks:
 *
 *   `Build workflows you can watch, pause, and *rewind.*`
 *
 * That is the whole syntax. No other markdown, no HTML, and the output is
 * React elements (never `dangerouslySetInnerHTML`, ADR 0009). A run is matched
 * only when it is non-empty, does not start or end with whitespace, and is not
 * part of a `**double**` run, so `**bold**`, `2 * 3`, and a lone `*` all render
 * literally. Matched markers never reach the DOM: the heading's text content
 * (what prerender, aria and the docs TOC read) is the text without them.
 */
import type { ReactNode } from 'react';
import { parseHeadingEmphasis } from '../../lib/headingEmphasis.js';

export { parseHeadingEmphasis, stripHeadingEmphasis, type HeadingPart } from '../../lib/headingEmphasis.js';

/** Render a heading string, emphasized runs as `<em>`. With `struck` (a hero
 *  whose emphasis style is `strike`, ADR 1038 D2) the run is `<em><s>…</s></em>`,
 *  so assistive tech, crawlers and an unstyled page read the words as struck, the
 *  same meaning a sighted reader gets, not their opposite. */
export function HeadingText({ text, struck = false }: { text: string; struck?: boolean }): JSX.Element {
  const nodes: ReactNode[] = parseHeadingEmphasis(text).map((p, i) =>
    p.em ? <em key={i} className="fp-em">{struck ? <s>{p.text}</s> : p.text}</em> : p.text,
  );
  return <>{nodes}</>;
}
