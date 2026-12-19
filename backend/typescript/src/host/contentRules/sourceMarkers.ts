/**
 * Source markers: the `[src_N]` citations a generated draft carries so a
 * reviewer can see which knowledge-base chunk backs a claim (ADR 0157, ADR 0355).
 *
 * They belong in the draft and review views and must never reach the public, so
 * every exit strips them through `stripSourceMarkers`: the campaign publish nodes
 * (page, email, ads, documents, creative briefs) when they hand content over, and
 * the host's own exits (published CMS pages, email and SMS send, ad and social
 * publish) for content stored before the nodes did.
 *
 * `[src_N]` is the one form an exit matches, and what the channel prompt asks for.
 * A model may also write `[src 1]`, `[SRC-1]`, or the `[N]` that `kb.rag` numbers its
 * context with. Those can be ordinary text (`buf[src0]` in a docs page, `[1]` in a
 * message), so an exit leaves them alone: `canonicalizeSourceMarkers` rewrites them
 * to `[src_N]` at generation, where the text is known to be the model's own draft.
 *
 * Packs read a generated copy (`scripts/gen-content-rules.mjs` transpiles this
 * file). Keep it import-free and pure.
 */

// Every pattern here runs on whole published pages, so none may rescan a long run from each of
// its characters: the link address is bounded, and a run is matched from its first character.
// `[src_1]`, the list `[src_1, src_2]` or `[src_1, 2]`, and the linked form `[src_1](https://…)`.
const MARKER = String.raw`\[src_\d+(?:,\s*(?:src_)?\d+)*\](?:\(https?:[^)\s]{0,2000}\))?`;
/** The spellings a model uses for the same thing, read only in its own draft. */
const LOOSE_MARKER = /\[\s*src[_ -]?\d+(?:\s*[,;]\s*(?:src[_ -]?)?\d+)*\s*\]/gi;
const WORD = /[\p{L}\p{N}]/u;
const markers = (): RegExp => new RegExp(MARKER, 'g');

/** The source markers in a text, in order. */
export function sourceMarkersIn(text: string): string[] {
  return text.match(markers()) ?? [];
}

/** The source numbers one marker names: 1 for `[src_1]`, 1 and 2 for `[src_1, 2]`. */
export function sourceNumbersOf(marker: string): number[] {
  return (marker.slice(0, marker.indexOf(']')).match(/\d+/g) ?? []).map(Number);
}

/** A text without its source markers. Other bracketed text is left alone. */
export function stripSourceMarkers(text: string): string {
  if (!text.includes('[src_')) return text;
  return text.replace(new RegExp(`(?<![ \\t])([ \\t]*)(?:${MARKER})(?:[ \\t]*${MARKER})*([ \\t]*)`, 'g'), (match: string, before: string, after: string, at: number) => {
    const prev = text.slice(0, at).slice(-1);
    const next = text.slice(at + match.length, at + match.length + 1);
    if (prev === '' || next === '' || /\s/.test(prev) || /[\s.,;:!?)\]}]/.test(next)) return '';
    if (before && !after) return WORD.test(next) ? ' ' : '';
    return before || after || (WORD.test(prev) && WORD.test(next)) ? ' ' : '';
  });
}

/** A marker written after the full stop ("Up 40%. [src_1]") moved before it, so
 *  splitting into sentences keeps a citation with the sentence it supports. For
 *  analysis only; the stored text is not rewritten. */
export function citeBeforeStop(text: string): string {
  return text.replace(new RegExp(`(?<![.!?])([.!?]+)\\s*((?:${MARKER}\\s*)+)`, 'g'), (_m: string, stop: string, cites: string) => ` ${cites.trim()}${stop} `);
}

/** Every string inside a JSON value, rewritten. An unchanged branch keeps its
 *  identity, so a value with nothing to rewrite is returned as it came. */
export function mapStringsDeep<T>(value: T, fn: (s: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return fn(v);
    if (Array.isArray(v)) {
      const out = v.map(walk);
      return out.some((x, i) => x !== v[i]) ? out : v;
    }
    if (!v || typeof v !== 'object') return v;
    const entries = Object.entries(v);
    const out = entries.map(([k, x]): [string, unknown] => [k, walk(x)]);
    return out.some(([, x], i) => x !== entries[i][1]) ? Object.fromEntries(out) : v;
  };
  return walk(value) as T;
}

/** `stripSourceMarkers` over every string of a JSON value (a page, a section list, ad copy). */
export function stripSourceMarkersDeep<T>(value: T): T {
  return mapStringsDeep(value, stripSourceMarkers);
}

/** A model's draft with every marker written `[src_N]`. `[src 1]`, `[SRC-1]` and lists
 *  always are markers there. `[N]` and `[N, M]` are only when every number names one of
 *  the `sourceCount` retrieved sources. Anything else in brackets is left alone. */
export function canonicalizeSourceMarkers(text: string, sourceCount: number): string {
  const named = text.replace(LOOSE_MARKER, (marker) => sourceNumbersOf(marker).map((n) => `[src_${n}]`).join(''));
  if (sourceCount < 1) return named;
  return named.replace(/\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\](?!\()/g, (match: string, list: string) => {
    const ns = list.split(',').map((n) => Number(n.trim()));
    return ns.every((n) => n >= 1 && n <= sourceCount) ? ns.map((n) => `[src_${n}]`).join('') : match;
  });
}
