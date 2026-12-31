/**
 * ADR 1377 items 3 and 7 — a page downloads only the design it uses. `site.css` stays one
 * source, in the order it is read; the build cuts it into three cached files:
 *
 *  - `base`: every page. A page in the first design needs nothing else.
 *  - `current`: page design 2, which is every rule that can match only under
 *    `[data-owp-site="2"]`.
 *  - `extra`: its section kinds few pages have. The manifest names the marks they stand on
 *    (`EXTRA_MARKS`), and the prerender links the file for a page that holds one.
 *
 * It also leaves out the design tokens no rule reads: the token sheet is the whole app's.
 * Works on the minified sheet, so there are no comments to step over.
 */
export interface SiteSheets { base: string; current: string; extra: string }

/** What a rule in `extra` stands on, as the prerender writes it. */
export const EXTRA_MARKS: readonly string[] = [
  'data-owp-plans', 'data-owp-section="pricing"', 'data-owp-price', 'data-owp-activity', 'data-owp-play', 'data-owp-bar', 'data-owp-fill',
  'data-owp-tally', 'data-owp-person', 'data-owp-status', 'data-owp-result', 'data-owp-icon2', 'data-owp-callout', 'data-owp-emphasis',
  'data-owp-window', 'data-owp-numbers', 'data-owp-quotes',
];

/** Tokens the page itself, or a script on it, reads and no rule here does. A test keeps it true. */
export const KEPT_TOKENS: readonly string[] = [];

interface Block { head: string; body: string }

/** The end of the string or bracket that opens at `at`. */
function closing(css: string, at: number): number {
  const open = css[at]!;
  if (open === '"' || open === "'") {
    let i = at + 1;
    while (i < css.length && css[i] !== open) i += css[i] === '\\' ? 2 : 1;
    return i;
  }
  const close = open === '{' ? '}' : open === '(' ? ')' : ']';
  for (let i = at + 1; i < css.length; i++) {
    const c = css[i]!;
    if (c === close) return i;
    if (c === '\\') i++;
    else if ('{(["\''.includes(c)) i = closing(css, i);
  }
  throw new Error(`site sheet: nothing closes the ${open} at ${at}`);
}

export function blocksOf(css: string): Block[] {
  const out: Block[] = [];
  let from = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i]!;
    if (c === ';') { if (css.slice(from, i).trim()) throw new Error(`site sheet: a statement the build does not expect: ${css.slice(from, i)}`); from = i + 1; }
    else if (c === '{') { const end = closing(css, i); out.push({ head: css.slice(from, i).trim(), body: css.slice(i + 1, end) }); i = end; from = end + 1; }
    else if ('(["\''.includes(c)) i = closing(css, i);
  }
  return out;
}

/** Cut at the commas (or `;`) that stand in no bracket and no string. */
function cut(text: string, at: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === at) { out.push(text.slice(from, i)); from = i + 1; }
    else if ('{(["\''.includes(text[i]!)) i = closing(text, i);
  }
  return [...out, text.slice(from)].filter((x) => x.trim() !== '');
}

/** Can the selector match only where `mark` is? A `:not()` proves nothing, an `:is()` only when each of its choices does. */
export function standsOn(selector: string, marks: readonly string[]): boolean {
  let plain = '';
  for (let i = 0; i < selector.length; i++) {
    const loose = /^:(not|is|where)\(/.exec(selector.slice(i));
    if (!loose) { plain += selector[i]; continue; }
    const open = i + loose[0].length - 1;
    i = closing(selector, open);
    if (loose[1] !== 'not' && cut(selector.slice(open + 1, i), ',').every((s) => standsOn(s, marks))) return true;
  }
  return marks.some((m) => plain.includes(m));
}

const isExtra = (selector: string): boolean => standsOn(selector, EXTRA_MARKS);
/** Its own mark, or a drawn picture (`site-art.css`), which came with it. */
const CURRENT = ['[data-owp-site="2"]', '#art:'];
type Part = keyof SiteSheets;
const partOf = (selectors: string[]): Part | null =>
  !selectors.every((s) => standsOn(s, CURRENT)) ? 'base' : selectors.every(isExtra) ? 'extra' : selectors.some(isExtra) ? null : 'current';

function split(blocks: readonly Block[], out: SiteSheets, wrap: (rules: string) => string, frames: Block[]): void {
  const mine: SiteSheets = { base: '', current: '', extra: '' };
  const flush = (): void => { for (const k of ['base', 'current', 'extra'] as const) { if (mine[k]) out[k] += wrap(mine[k]); mine[k] = ''; } };
  for (const b of blocks) {
    if (b.head.startsWith('@media') || b.head.startsWith('@supports')) {
      flush();
      split(blocksOf(b.body), out, (r) => wrap(`${b.head}{${r}}`), frames);
    } else if (/^@(?:-webkit-)?keyframes/.test(b.head)) frames.push(b);
    else if (b.head.startsWith('@')) mine.base += `${b.head}{${b.body}}`;
    else {
      const selectors = cut(b.head, ',');
      const part = partOf(selectors);
      if (part) mine[part] += `${b.head}{${b.body}}`;
      else {
        mine.current += `${selectors.filter((s) => !isExtra(s)).join(',')}{${b.body}}`;
        mine.extra += `${selectors.filter(isExtra).join(',')}{${b.body}}`;
      }
    }
  }
  flush();
}

/** The names of the tokens `css` reads, through the tokens those are made of. */
function read(css: string, values: ReadonlyMap<string, string>, keep: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const add = (text: string): void => {
    for (const [name] of text.matchAll(/--[\w-]+/g)) if (values.has(name) && !seen.has(name)) { seen.add(name); add(values.get(name)!); }
  };
  add(css);
  keep.forEach(add);
  return seen;
}

/** Leave out what `:root` declares and nothing reads. */
export function withoutUnreadTokens(css: string, alsoRead = '', keep: readonly string[] = KEPT_TOKENS): string {
  const values = new Map<string, string>();
  let rest = alsoRead;
  const walk = (blocks: Block[], each: (b: Block) => string): string => blocks.map((b) =>
    (b.head.startsWith('@media') || b.head.startsWith('@supports') ? `${b.head}{${walk(blocksOf(b.body), each)}}` : each(b))).join('');
  const isRoot = (b: Block): boolean => cut(b.head, ',').every((s) => s.trim().startsWith(':root') && !/[ >+~]/.test(s.trim()));
  walk(blocksOf(css), (b) => {
    if (!isRoot(b)) { rest += `${b.body};`; return ''; }
    for (const d of cut(b.body, ';')) {
      const [name] = d.split(':', 1) as [string];
      if (name.startsWith('--')) values.set(name, `${values.get(name) ?? ''} ${d.slice(name.length)}`);
      else rest += `${d};`;
    }
    return '';
  });
  const used = read(rest, values, keep);
  return walk(blocksOf(css), (b) => {
    if (!isRoot(b)) return `${b.head}{${b.body}}`;
    const body = cut(b.body, ';').filter((d) => !d.startsWith('--') || used.has(d.split(':', 1)[0]!)).join(';');
    return body ? `${b.head}{${body}}` : '';
  }).replace(/@media[^{}]*\{\}/g, '');
}

/** The `:root` rules of `all`, holding only what `base` does not declare there. */
function tokensOf(all: string, base: string): string {
  const have = new Set(base.match(/--[\w-]+(?=:)/g) ?? []);
  const only = (blocks: Block[]): string => blocks.map((b) => {
    if (b.head.startsWith('@media') || b.head.startsWith('@supports')) { const inner = only(blocksOf(b.body)); return inner && `${b.head}{${inner}}`; }
    if (!b.head.startsWith(':root')) return '';
    const body = cut(b.body, ';').filter((d) => d.startsWith('--') && !have.has(d.split(':', 1)[0]!)).join(';');
    return body && `${b.head}{${body}}`;
  }).join('');
  return only(blocksOf(all));
}

export function siteSheets(css: string): SiteSheets {
  const out: SiteSheets = { base: '', current: '', extra: '' };
  const frames: Block[] = [];
  split(blocksOf(css.trim()), out, (r) => r, frames);
  for (const f of frames) {
    const name = f.head.split(/\s+/)[1]!;
    const uses = (k: Part): boolean => new RegExp(`animation(?:-name)?:[^;}]*\\b${name}\\b`).test(out[k]);
    out[uses('base') ? 'base' : uses('current') ? 'current' : 'extra'] += `${f.head}{${f.body}}`;
  }
  // A token only page design 2 reads goes with it.
  const all = withoutUnreadTokens(out.base, `${out.current}${out.extra}`);
  out.base = withoutUnreadTokens(all);
  out.current = `${tokensOf(all, out.base)}${out.current}`;
  return out;
}
