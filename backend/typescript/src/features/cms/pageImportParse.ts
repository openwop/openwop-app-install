/**
 * ADR-1320 D2 — a stranger's HTML as ordered text blocks and picture addresses.
 *
 * A streaming parser, never a browser: no script runs and no stylesheet is read. Script,
 * style, frames, forms, menus and anything marked hidden are dropped here, before a model
 * or a person sees the text. What was dropped is counted, so the screen can say so.
 *
 * A page nested deeper than `depth` is refused, not trimmed: the parser's work per tag
 * grows with the depth, and parsing cannot be interrupted by a timeout.
 *
 * Limit: text hidden only by a stylesheet cannot be told apart from visible text, so it
 * is shown to the person like the rest.
 */
import { Parser } from 'htmlparser2';
import { findCredentialShape } from '../../host/redactSecrets.js';
import { refuseRead } from './pageImportRead.js';

export const IMPORT_PARSE_LIMITS = { textChars: 300_000, blocks: 2_000, /** Below what one text section holds, with room for a list or heading mark. */ blockChars: 19_900, pictures: 20, depth: 512, examples: 5, exampleChars: 160, buttonChars: 120, priceChars: 40 } as const;

export type BlockKind = 'heading' | 'question' | 'text' | 'item' | 'button';
export interface SourceBlock { kind: BlockKind; text: string }
/** `before` is the index of the block the picture comes just before. */
export interface SourcePicture { url: string; alt: string; before: number }

export const LEFT_OUT_KINDS = ['form', 'price', 'testimonial', 'menu', 'embed', 'picture', 'secret', 'unused'] as const;
export type LeftOutKind = (typeof LEFT_OUT_KINDS)[number];
export interface LeftOut { kind: LeftOutKind; count: number; examples: string[] }

export interface ParsedPage { title: string; blocks: SourceBlock[]; pictures: SourcePicture[]; leftOut: LeftOut[]; tooMuchText: boolean }

/** Counts what an import does not bring in, with a few short examples of each kind. */
export class LeftOutTally {
  private readonly rows = new Map<LeftOutKind, LeftOut>();
  add(kind: LeftOutKind, example = '', count = 1): void {
    const row = this.rows.get(kind) ?? { kind, count: 0, examples: [] };
    row.count += count;
    const text = example.slice(0, IMPORT_PARSE_LIMITS.exampleChars);
    if (text && row.examples.length < IMPORT_PARSE_LIMITS.examples && !row.examples.includes(text)) row.examples.push(text);
    this.rows.set(kind, row);
  }
  entries(): LeftOut[] {
    return LEFT_OUT_KINDS.flatMap((k) => this.rows.get(k) ?? []);
  }
}

/** Elements whose content never reaches the page text. */
const DROPPED = new Set(['script', 'style', 'noscript', 'template', 'svg', 'math', 'canvas', 'object', 'embed', 'iframe', 'frame', 'frameset', 'video', 'audio', 'select', 'textarea', 'input', 'datalist', 'nav', 'footer', 'dialog', 'form']);
const EMBEDS = new Set(['iframe', 'frame', 'object', 'embed', 'video', 'audio']);
const MENUS = new Set(['nav', 'footer']);
const FIELDS = new Set(['input', 'select', 'textarea']);
/** Elements that end the line of text before and after them. */
const BREAKS = new Set(['address', 'article', 'aside', 'blockquote', 'body', 'caption', 'dd', 'details', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'header', 'hr', 'main', 'ol', 'p', 'pre', 'section', 'table', 'td', 'th', 'tr', 'ul']);

/** Control characters, and the zero-width and direction marks used to hide text. The two
 *  joiners stay: scripts and emoji need them. */
const INVISIBLE = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const fold = (s: string): string => s.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();

/** A short line that IS a price ("$49 / month", "From 20 €"), not a sentence that has one. */
const CURRENCY = /[$€£¥₹]\s?\d|\d\s?[€£¥₹]|\b(?:usd|eur|gbp|cad|aud)\s?\d|\d\s?(?:usd|eur|gbp|cad|aud)\b/i;
const isPrice = (s: string): boolean => s.length <= IMPORT_PARSE_LIMITS.priceChars && CURRENCY.test(s);

function isHidden(a: Record<string, string>): boolean {
  if ('hidden' in a || a['aria-hidden']?.toLowerCase() === 'true') return true;
  const style = (a.style ?? '').toLowerCase().replace(/\s+/g, '');
  return /display:none|visibility:(?:hidden|collapse)|(?:^|;)opacity:0(?:\.0+)?(?:;|!|$)|(?:^|;)font-size:0(?:[a-z%]*)(?:;|!|$)/.test(style);
}

function kindOf(name: string, a: Record<string, string>): BlockKind | undefined {
  if (/^h[1-6]$/.test(name)) return 'heading';
  if (name === 'summary' || name === 'dt') return 'question';
  if (name === 'li') return 'item';
  if (name === 'button' || (name === 'a' && (a.role?.toLowerCase() === 'button' || /(?:^|[\s_-])(?:btn|button|cta)(?:$|[\s_-])/i.test(a.class ?? '')))) return 'button';
  return undefined;
}

/** A text no single section holds, in parts that one does: cut after a sentence, else between words. */
export function inParts(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const head = rest.slice(0, max);
    const sentence = Math.max(...['. ', '! ', '? ', '。', '！', '？'].map((end) => head.lastIndexOf(end) + 1));
    const at = sentence > max / 2 ? sentence : head.lastIndexOf(' ') > 0 ? head.lastIndexOf(' ') : max;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  return rest ? [...out, rest] : out;
}

interface Open { name: string; kind?: BlockKind; breaks: boolean }

export function parseSourcePage(html: string, pageUrl: URL): ParsedPage {
  const blocks: SourceBlock[] = [];
  const pictures: SourcePicture[] = [];
  const seen = new Set<string>();
  const leftOut = new LeftOutTally();
  const open: Open[] = [];
  /** Stack height at which a dropped element or a testimonial began; 0 when in neither. */
  let droppedAt = 0;
  let quoteAt = 0;
  let formAt = 0;
  let inTitle = false;
  let titleTag = '';
  let firstHeading = '';
  let line: string[] = [];
  let chars = 0;
  let tooMuchText = false;
  let base = pageUrl;

  const flush = (): void => {
    if (line.length === 0) return;
    const text = fold(line.join(''));
    line = [];
    if (!text) return;
    if (chars + text.length > IMPORT_PARSE_LIMITS.textChars || blocks.length >= IMPORT_PARSE_LIMITS.blocks) { tooMuchText = true; return; }
    if (findCredentialShape(text)) { leftOut.add('secret'); return; } // never repeated back
    if (quoteAt) { leftOut.add('testimonial', text); return; }
    if (isPrice(text)) { leftOut.add('price', text); return; }
    let kind: BlockKind = 'text';
    for (let i = open.length - 1; i >= 0; i -= 1) {
      const k = open[i]?.kind;
      if (k) { kind = k; break; }
    }
    if (kind === 'button' && text.length > IMPORT_PARSE_LIMITS.buttonChars) kind = 'text';
    chars += text.length;
    for (const part of inParts(text, IMPORT_PARSE_LIMITS.blockChars)) blocks.push({ kind, text: part });
    if (kind === 'heading' && !firstHeading) firstHeading = text;
  };

  const picture = (a: Record<string, string>): void => {
    const src = (a.src && !a.src.startsWith('data:') ? a.src : a['data-src'] ?? '').trim();
    if (!src || Number(a.width ?? 99) <= 2 || Number(a.height ?? 99) <= 2) return; // nothing, or a tracking pixel
    if (!URL.canParse(src, String(base))) return;
    const url = new URL(src, base);
    url.hash = '';
    if (seen.has(url.href)) return;
    seen.add(url.href);
    const alt = fold(a.alt ?? '');
    if (url.protocol !== 'https:' || /\.svgz?$/i.test(url.pathname) || pictures.length >= IMPORT_PARSE_LIMITS.pictures) { leftOut.add('picture', alt || url.pathname.split('/').pop()); return; }
    // Not a break: a picture inside a sentence leaves the sentence whole.
    pictures.push({ url: url.href, alt, before: blocks.length });
  };

  const parser = new Parser({
    onopentag(name, a) {
      const el: Open = { name, breaks: BREAKS.has(name) };
      open.push(el);
      // Thrown through the parser, so no later tag is read. Counted inside dropped elements too.
      if (open.length > IMPORT_PARSE_LIMITS.depth) throw refuseRead('too_deep', 'The page is nested too deeply to read.', { limit: IMPORT_PARSE_LIMITS.depth });
      if (droppedAt) {
        if (formAt && FIELDS.has(name) && !['hidden', 'submit', 'button', 'image', 'reset'].includes((a.type ?? '').toLowerCase())) leftOut.add('form', fold(a['aria-label'] ?? a.placeholder ?? a.name ?? ''));
        return;
      }
      if (name === 'title') { inTitle = true; return; }
      if (name === 'base' && a.href && URL.canParse(a.href, pageUrl.href)) { base = new URL(a.href, pageUrl); return; }
      if (DROPPED.has(name) || isHidden(a)) {
        flush();
        droppedAt = open.length;
        if (EMBEDS.has(name)) leftOut.add('embed', fold(a.title ?? ''));
        else if (MENUS.has(name)) leftOut.add('menu', fold(a['aria-label'] ?? ''));
        else if (name === 'form' && !isHidden(a)) formAt = open.length;
        return;
      }
      if (name === 'img') { picture(a); return; }
      if (name === 'br') { line.push(' '); return; }
      const kind = kindOf(name, a);
      if (kind) el.kind = kind;
      if (kind || el.breaks) flush();
      if (!quoteAt && (name === 'blockquote' || /testimonial/i.test(a.class ?? ''))) { flush(); quoteAt = open.length; }
    },
    ontext(text) {
      if (inTitle) titleTag += text;
      else if (!droppedAt) line.push(text);
    },
    onclosetag(name) {
      // Our own stack, so an unusual close can never leave us inside a dropped element.
      let at = open.length - 1;
      while (at >= 0 && open[at]?.name !== name) at -= 1;
      if (at < 0) return;
      const el = open[at];
      if (!droppedAt && (el?.kind || el?.breaks || quoteAt > at)) flush();
      open.length = at;
      if (name === 'title') inTitle = false;
      if (droppedAt > at) droppedAt = 0;
      if (formAt > at) formAt = 0;
      if (quoteAt > at) quoteAt = 0;
    },
  }, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true });
  parser.write(html);
  parser.end();
  flush();
  return { title: fold(titleTag) || firstHeading, blocks, pictures, leftOut: leftOut.entries(), tooMuchText };
}
