/**
 * ADR 1364 D7 — which field each element of the customer document shows, so the editor
 * can take typing on it. Only the editor's own preview asks for this; a visitor's page is
 * never drawn through here.
 *
 * No section type has code for it. Each field's text is wrapped in characters no page may
 * hold, the section is drawn as usual, and the wrapping then says where every field
 * landed. The result counts only when, with the marks taken out, it is the very markup a
 * visitor gets. A section where it is not keeps its form as the way to edit it.
 */
import { CMS_SECTION_FIELDS, setField, type SectionField, type SectionShape } from '../cms/cmsSectionFields.js';
import type { Section } from '../cms/cmsService.js';
import { escapeHtml } from './sectionHtml.js';

/** Section id → field address → the value drawn there. */
export type DrawnFields = Record<string, Record<string, string>>;

// Private-use characters: an opening and a closing one, each followed by the field's
// number in ten more. `escapeHtml` and the inline marks leave them alone.
const OPEN = '\uE000';
const CLOSE = '\uE001';
const RESERVED = /[\uE000-\uE00B]/;
const code = (n: number): string => [...String(n)].map((d) => String.fromCharCode(0xe002 + Number(d))).join('');
const numberOf = (s: string): number => Number([...s].map((c) => c.charCodeAt(0) - 0xe002).join(''));
const EDGE = '[\\uE000\\uE001][\\uE002-\\uE00B]+';

function wordsAndPictures(data: Record<string, unknown>, shape: SectionShape): Array<{ path: string; kind: 'text' | 'rich' | 'image'; value: string }> {
  const out: Array<{ path: string; kind: 'text' | 'rich' | 'image'; value: string }> = [];
  const visit = (value: unknown, f: SectionField, path: string): void => {
    if (f.kind === 'text' || f.kind === 'rich' || f.kind === 'image') {
      if (typeof value === 'string' && value.trim()) out.push({ path, kind: f.kind, value });
    } else if (f.kind === 'object') walk(value, f.shape, `${path}/`);
    else if (f.kind === 'list' && Array.isArray(value)) value.forEach((item, i) => walk(item, f.item, `${path}/${i}/`));
    else if (f.kind === 'values' && Array.isArray(value)) value.forEach((item, i) => visit(item, f.of, `${path}/${i}`));
  };
  const walk = (at: unknown, s: SectionShape, prefix: string): void => {
    if (typeof at !== 'object' || at === null || Array.isArray(at)) return;
    for (const [key, f] of Object.entries(s as Record<string, SectionField>)) visit((at as Record<string, unknown>)[key], f, `${prefix}${key}`);
  };
  walk(data, shape, '');
  return out;
}

const withoutSpace = (s: string): string => s.replace(/\s+/g, '');

/** The drawn section with its fields marked, or null when it cannot be told where they are. */
export function markedSection(section: Section, draw: (s: Section) => string | null): { html: string; fields: Record<string, string> } | null {
  const plain = draw(section);
  const shape = (CMS_SECTION_FIELDS as Readonly<Record<string, SectionShape>>)[section.type];
  if (plain === null || !shape) return null;
  const all = wordsAndPictures(section.data as Record<string, unknown>, shape);
  if (all.some((f) => RESERVED.test(f.value))) return null;
  let data = section.data as Record<string, unknown>;
  all.forEach((f, n) => {
    if (f.kind === 'image') return;
    // Formatted text is split on empty lines, so its edges are paragraphs of their own.
    const gap = f.kind === 'rich' ? '\n\n' : '';
    data = setField(data, f.path, `${OPEN}${code(n)}${gap}${f.value}${gap}${CLOSE}${code(n)}`) ?? data;
  });
  const drawn = draw({ ...section, data } as Section);
  if (drawn === null) return null;

  // Inside a tag (an alt text, an anchor id) there is nothing to type on.
  const outsideTags = drawn.replace(/<[^>]*>/g, (tag) => tag.replace(new RegExp(`\\s*${EDGE}\\s*`, 'g'), ''));
  const bare = outsideTags.replace(new RegExp(`<p>\\s*${EDGE}\\s*</p>`, 'g'), '').replace(new RegExp(EDGE, 'g'), '');
  if (withoutSpace(bare) !== withoutSpace(plain)) return null;

  const fields: Record<string, string> = {};
  const attr = (n: number): string => {
    fields[all[n]!.path] = all[n]!.value;
    return ` data-cms-field="${escapeHtml(all[n]!.path)}"`;
  };
  const digits = '[\\uE002-\\uE00B]+';
  let html = outsideTags
    // Paragraphs, lists and quotes from one field: a block around them all.
    .replace(new RegExp(`<p>${OPEN}(${digits})</p>([\\s\\S]*?)<p>${CLOSE}\\1</p>`, 'g'), (_m, n: string, inner: string) => `<div${attr(numberOf(n))}>${inner.trim()}</div>`)
    // An element that shows one field and nothing else is that field.
    .replace(new RegExp(`<([a-z][a-z0-9]*)((?:\\s[^<>]*)?)>${OPEN}(${digits})([^\\uE000\\uE001]*)${CLOSE}\\3</\\1>`, 'g'), (_m, tag: string, attrs: string, n: string, inner: string) => `<${tag}${attrs}${attr(numberOf(n))}>${inner.trim()}</${tag}>`)
    // Words beside others get an element of their own, when it would not cross a tag.
    .replace(new RegExp(`${OPEN}(${digits})([^\\uE000\\uE001]*)${CLOSE}\\1`, 'g'), (_m, n: string, inner: string) => (balanced(inner) ? `<span${attr(numberOf(n))}>${inner.trim()}</span>` : inner))
    .replace(new RegExp(`<p>\\s*${EDGE}\\s*</p>`, 'g'), '')
    .replace(new RegExp(EDGE, 'g'), '');
  // A picture is known by its file, so only one that is in the section once can be told.
  for (const f of all) {
    if (f.kind !== 'image' || all.filter((x) => x.kind === 'image' && x.value === f.value).length > 1) continue;
    const src = `/${f.value}"`;
    html = html.replace(/<img [^>]*>/g, (tag) => {
      if (!tag.includes(src)) return tag;
      fields[f.path] = f.value;
      return `<img data-cms-field="${escapeHtml(f.path)}"${tag.slice(4)}`;
    });
  }
  return { html: html.replace(/^<[a-z][a-z0-9]*/, (tag) => `${tag} data-cms-section="${escapeHtml(section.sectionId)}"`), fields };
}

/** Every tag opened in `html` is closed in it, in order. */
function balanced(html: string): boolean {
  const open: string[] = [];
  for (const [, slash, tag] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)[^>]*>/g)) {
    if (!slash) { if (tag !== 'br' && tag !== 'img') open.push(tag!); } else if (open.pop() !== tag) return false;
  }
  return open.length === 0;
}
