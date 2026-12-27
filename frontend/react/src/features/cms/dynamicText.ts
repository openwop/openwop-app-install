/**
 * ADR 1351 (Campaign Studio PAG-10) — dynamic text: a token in page text that a
 * visitor's campaign link fills, with the author's default otherwise.
 *
 *   {{utm_term|Running shoes}}
 *
 * The name is one of the five UTM parameters; the default is required (a token
 * without one is not a token and shows as written, which the editor flags). A
 * value is shown only if it is plain words (user decision 2026-12-22): letters,
 * numbers, spaces and - ' . , &, at most 40 characters, no web or email address.
 * Anything else shows the default. Values are always inserted as TEXT.
 *
 * Dependency-free: the site runtime (`site-runtime/main.ts`) imports it on
 * customer pages. The server's half (`backend/.../publishing/dynamicText.ts`)
 * holds the same grammar; `backend/typescript/test/adr0384-prerender-routes.test.ts` pins the two together.
 */

/** The parameters a token may name. */
export const DYNAMIC_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;
export type DynamicParam = (typeof DYNAMIC_PARAMS)[number];

/** A token: a known name, a `|`, and a default of 1–80 characters with no `{`, `}` or `|`. */
export const DYNAMIC_TOKEN_SOURCE = String.raw`\{\{(utm_source|utm_medium|utm_campaign|utm_term|utm_content)\|([^{}|]{1,80})\}\}`;
/** Anything shaped like a token, valid or not, for the editor's check. */
const TOKEN_LIKE = /\{\{\s*([A-Za-z_][\w-]*)\s*(?:\|([^{}]*))?\}\}/g;

/** The longest value shown. */
export const DYNAMIC_VALUE_MAX = 40;
/** Plain words only: letters, numbers, spaces and - ' . , & */
export const DYNAMIC_VALUE_SOURCE = String.raw`^[\p{L}\p{N} \-'.,&]+$`;
const VALUE_RE = new RegExp(DYNAMIC_VALUE_SOURCE, 'u');
/** A web or email address, however written: a scheme, `www.`, an `@`, or a dot
 *  directly followed by two or more letters or digits (`example.com`, `paypal.c0m`,
 *  `10.0.0.1`). "St. Louis" passes; a decimal such as "2.50" is refused too. */
export const DYNAMIC_ADDRESS_SOURCE = String.raw`://|www\.|@|\.[\p{L}\p{N}]{2,}|\p{N}\.\p{N}+\.\p{N}`;
const ADDRESS_RE = new RegExp(DYNAMIC_ADDRESS_SOURCE, 'iu');

export type DynamicValues = Partial<Record<DynamicParam, string>>;

/** A visitor-supplied value, cleaned, or null when it may not be shown. */
export function safeDynamicValue(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!v || v.length > DYNAMIC_VALUE_MAX) return null;
  if (!VALUE_RE.test(v) || ADDRESS_RE.test(v)) return null;
  return v;
}

/** The safe values a query string carries (`location.search`). */
export function dynamicValuesFrom(search: string): DynamicValues {
  const params = new URLSearchParams(search);
  const out: DynamicValues = {};
  for (const name of DYNAMIC_PARAMS) {
    const v = safeDynamicValue(params.get(name));
    if (v) out[name] = v;
  }
  return out;
}

/** Replace every token in `text` with its value, or its default. */
export function fillDynamicText(text: string, values: DynamicValues): string {
  if (!text.includes('{{')) return text;
  return text.replace(new RegExp(DYNAMIC_TOKEN_SOURCE, 'g'), (_m, name: DynamicParam, fallback: string) => values[name] ?? fallback);
}

/** The fields whose strings are shown to visitors as text. Only these are filled:
 *  any other field (an address, an id, a setting such as `target` or `size`) keeps
 *  its token as written, which the editor flags. So a link can never choose a
 *  video, an image, a link target or an id, and a new field is safe until listed. */
const TEXT_KEYS = new Set([
  'title', 'subtitle', 'heading', 'subheading', 'headline', 'tagline', 'eyebrow', 'lede', 'head',
  'text', 'body', 'blurb', 'callout', 'quote', 'caption', 'description', 'note', 'gloss', 'legend',
  'label', 'name', 'badge', 'highlight', 'stat', 'alt', 'chipLabel', 'ctaLabel', 'submitLabel',
  'formHeading', 'tagLegend', 'allowanceLabel', 'specifiedLabel',
  // Lists of plain strings, which take their parent's key.
  'items', 'lines', 'points', 'cells', 'chips',
]);
export function isDynamicTextKey(key: string): boolean { return TEXT_KEYS.has(key); }

/** Every display-text string inside `value` filled. Objects and arrays are copied
 *  only where a token changed something, so a page without tokens keeps its data. */
export function fillDynamicDeep<T>(value: T, values: DynamicValues, key = ''): T {
  if (typeof value === 'string') return (isDynamicTextKey(key) ? fillDynamicText(value, values) : value) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => { const f = fillDynamicDeep(v, values, key); if (f !== v) changed = true; return f; });
    return (changed ? out : value) as T;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const f = fillDynamicDeep(v, values, k);
      if (f !== v) changed = true;
      out[k] = f;
    }
    return (changed ? out : value) as T;
  }
  return value;
}

/** What the editor checks: the parameters a page uses, and token-shaped text that
 *  is not a valid token (an unknown name, or no default) and would show as written. */
export function scanDynamicText(value: unknown): { used: DynamicParam[]; invalid: string[] } {
  const used = new Set<DynamicParam>();
  const invalid = new Set<string>();
  const whole = new RegExp(`^${DYNAMIC_TOKEN_SOURCE}$`);
  const visit = (v: unknown, key: string): void => {
    if (typeof v === 'string') {
      if (!v.includes('{{')) return;
      for (const m of v.matchAll(TOKEN_LIKE)) {
        const valid = whole.exec(m[0]);
        // A valid token in an address or id field is not filled there: flag it.
        if (valid && isDynamicTextKey(key)) used.add(valid[1] as DynamicParam);
        else invalid.add(m[0]);
      }
    } else if (Array.isArray(v)) v.forEach((x) => visit(x, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) visit(x, k);
  };
  visit(value, '');
  return { used: DYNAMIC_PARAMS.filter((p) => used.has(p)), invalid: [...invalid] };
}

/** Fill the server-rendered spans (`<span data-owp-dt="utm_term">default</span>`)
 *  on a customer page from the visitor's link. Text only. */
export function fillDynamicSpans(root: ParentNode, values: DynamicValues): number {
  let n = 0;
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('span[data-owp-dt]'))) {
    const v = values[el.dataset.owpDt as DynamicParam];
    if (v) { el.textContent = v; n += 1; }
  }
  return n;
}

/** The site runtime's one call (lazy chunk): fill this document's spans from this
 *  visit's link. Kept here so the runtime's eager entry stays inside its budget. */
export function fillFromLocation(): number {
  return fillDynamicSpans(document, dynamicValuesFrom(location.search));
}
