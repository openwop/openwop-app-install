/**
 * ADR 1377 item 27 — the words of a page are kept whole or refused, never cut. The shared
 * content lane (`host/boundedStrings.ts`) cuts at a limit; for a page that lost the end of
 * an introduction in the middle of a word and still said it was saved.
 *
 * Every write that builds a section goes through here: the editor, the API, an import, an
 * agent and a translation. What a limit is newer than stays as it is:
 *  - a stored row is read whole (`asStored`), and so are the words of a seed, which must
 *    never stop a start (`asSeed`, `createPage`'s `longText: 'keep'`);
 *  - a save may hold an over-long text or list that is already stored in that field (`keeping`);
 *  - a translation may be as long as a source that is itself over the limit (`translating`).
 * A list with more items than it holds is refused in the same way (`listsFit`). Where a refusal
 * would lose a whole page (a seed, a run's draft), what fits is kept and the rest is counted.
 */
import { cleanContent as clean, contentUrl as cleanUrl } from '../../host/boundedStrings.js';
import { OpenwopError } from '../../types.js';
import { heldTexts, isOverLong, type LongList } from './cmsSectionFields.js';

/** A text that is longer than its field holds. */
export interface LongText { field: string; length: number; max: number; /** It is a list, and `length` counts its items. */ items?: true }
/** What a list had to leave out: it was given `count` items and holds `max`. */
export interface LeftOut extends LongList { sectionId?: string }
/** `'fits'`: a list keeps what it holds and no more. */
type Stay = boolean | 'fits';
type Rule = (x: LongText, text: string) => Stay;
/** May this over-long text or list stay? Set only for the length of one synchronous read. */
let allows: Rule | null = null;
function under<T>(rule: Rule, read: () => T): T {
  const was = allows;
  allows = (x, text) => rule(x, text) || (was?.(x, text) ?? false);
  try { return read(); } finally { allows = was; }
}

/** Read what is stored: every text and every list stays whole. */
export const asStored = <T>(read: () => T): T => under(() => true, read);
/** Read a seed or a run's draft: a text stays whole, a list keeps what fits. */
export const asSeed = <T>(read: () => T): T => under((x) => (x.items ? 'fits' : true), read);

/** Every over-long text `read` comes across, with its words. */
function longIn(read: () => unknown): Array<LongText & { text: string }> {
  const out: Array<LongText & { text: string }> = [];
  // A check may read one field twice, as a picture's description is.
  const same = (a: LongText, b: LongText): boolean => a.field === b.field && a.max === b.max;
  under((x, text) => { if (!out.some((y) => same(x, y) && y.text === text)) out.push({ ...x, text }); return true; }, read);
  return out;
}
/** The same without the words, for a log line or an answer. */
export const longTexts = (read: () => unknown): LongText[] => longIn(read).filter((x) => !x.items).map(({ field, length, max }) => ({ field, length, max }));
/** The lists `read` cuts, where it keeps what fits. */
export const leftOut = (read: () => unknown): LeftOut[] => longIn(read).filter((x) => x.items).map(({ field, length, max }) => ({ field, count: length, max }));

/** Read new content; an over-long text or list passes when `before` holds the same in the same field. */
export function keeping<T>(before: () => unknown, read: () => T): T {
  const at = (x: LongText, text: string): string => `${x.field}\n${x.max}\n${text}`;
  let held: Set<string> | undefined; // read only when something is over its limit
  return under((x, text) => (held ??= new Set(longIn(before).map((y) => at(y, y.text)))).has(at(x, text)), read);
}
/** Read a translation of `source`; a field may be over its limit when the source's is. */
export function translating<T>(source: () => unknown, read: () => T): T {
  let held: Set<string> | undefined;
  return under((x) => (held ??= new Set(longIn(source).map((y) => y.field))).has(x.field), read);
}

function fits(raw: unknown, max: number, field: string): number {
  const text = String(raw ?? '').trim();
  const length = text.length;
  if (length <= max) return max;
  if (allows?.({ field, length, max }, text)) return length;
  throw new OpenwopError('validation_error', `\`${field}\` is ${length} characters long and holds at most ${max}. Shorten it by ${length - max}. Nothing was cut and nothing was saved.`, 400, { field, reason: 'too_long', length, max });
}
/** Refuse a list that holds too much. One that is already stored stays whole; where this read
 *  keeps what fits, the rest is cut off the end of `items`. */
export function listsFit(found: ReadonlyArray<LongList & { items: unknown[] }>): void {
  for (const { field, count, max, items } of found) {
    const stay = allows?.({ field, length: count, max, items: true }, JSON.stringify(items));
    if (stay === 'fits') items.length = max;
    if (stay) continue;
    throw new OpenwopError('validation_error', `\`${field}\` has ${count} items and holds at most ${max}. Take ${count - max} out. Nothing was left out and nothing was saved.`, 400, { field, reason: 'too_many', count, max });
  }
}
export const cleanContent = (raw: unknown, max: number, field: string, fallback = ''): string => clean(raw, fits(raw, max, field), field, fallback);
export const optionalCleanContent = (raw: unknown, max: number, field: string): string | undefined => cleanContent(raw, max, field) || undefined;
export const contentUrl = (raw: unknown, max: number, field: string): string => cleanUrl(raw, fits(raw, max, field), field);
/** Read one language of a section, so that a refusal says which one it is about. */
export function inLanguage<T>(locale: string, read: () => T): T {
  try { return read(); } catch (err) {
    throw err instanceof OpenwopError && tooLongIn(err) !== null ? new OpenwopError(err.code, err.message, err.httpStatus, { ...err.details, locale }) : err;
  }
}
/** Is this one of the refusals above? A model's reply that is too long gets one more try. */
export const tooLongIn = (err: unknown): string | null => (err instanceof OpenwopError && (err.details?.reason === 'too_long' || err.details?.reason === 'too_many') ? err.message : null);
/** The same refusal saying where: `sections[1].columns[2].title`, the section's name and its language. */
export function tooLongAt(err: unknown, at: string, s: { type: string; data?: unknown; localizations?: Record<string, unknown> | undefined; name: string }): unknown {
  if (!(err instanceof OpenwopError) || tooLongIn(err) === null) return err;
  const { field, length, max, locale: said } = err.details as { field: string; length?: number; max: number; locale?: string };
  // A cleaner knows a text by its key alone; the text itself says which item it stands in.
  const layers: Array<[string | undefined, unknown]> = [[undefined, s.data], ...Object.entries(s.localizations ?? {})];
  const found = layers.filter(([locale]) => said === undefined || locale === said).flatMap(([locale, words]) => heldTexts(s.type, words).filter((x) => isOverLong(x) && x.value.trim().length === length && x.max === max).map((x) => ({ locale, path: x.path })))[0];
  const path = found?.path ?? field;
  const full = [at, path.replace(/\/(\d+)/g, '[$1]').replaceAll('/', '.')].filter(Boolean).join('.');
  return new OpenwopError(err.code, err.message.replace(`\`${field}\``, `\`${full}\``), err.httpStatus, { ...err.details, field: full, path, section: s.name, ...(found?.locale ? { locale: found.locale } : {}) });
}
