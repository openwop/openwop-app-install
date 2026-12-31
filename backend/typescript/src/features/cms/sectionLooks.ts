/**
 * ADR 1377 item 3 — the ready looks of the sections most pages are made of: at least three
 * for each. A look is only settings the section types already have (which layout, where the
 * picture sits, which band), with no words, so the section picker and the page templates
 * draw from one list and any look can be put on any words.
 *
 * `each` gives an item in the section's list its own settings, by turns.
 *
 * The frontend and backend copies of this file must be the same, byte for byte
 * (`adr1060-hero-art.test.ts` compares them).
 */
import { artToken, type SiteArt } from './siteArt.js';

export interface SectionLook {
  readonly type: 'hero' | 'columns' | 'richText' | 'quotes' | 'faq' | 'cta' | 'pricing' | 'form' | 'comparison';
  readonly data: Readonly<Record<string, unknown>>;
  readonly each?: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

const pictures = (...names: SiteArt[]): Array<{ imageToken: string }> => names.map((n) => ({ imageToken: artToken(n) }));
const onTop = (...names: SiteArt[]): Array<{ imageToken: string; imagePosition: string }> => pictures(...names).map((p) => ({ ...p, imagePosition: 'top' }));
const hero = (placement: string, art: SiteArt): SectionLook => ({ type: 'hero', data: { visual: 'image', placement, imageToken: artToken(art) } });
const middle = [{}, { highlight: true }, {}];
const work = pictures('pick-project');

export const SECTION_LOOKS = {
  hero: {
    beside: hero('card', 'arches'),
    cover: hero('cover', 'sunrise'),
    wide: hero('below', 'blocks'),
    panel: hero('panel', 'ridge'),
  },
  features: {
    pictures: { type: 'columns', data: { layout: 'bento' }, each: onTop('waves', 'arches', 'weave', 'bloom', 'ridge', 'blocks') },
    rows: { type: 'columns', data: { layout: 'split' }, each: pictures('bloom', 'orbit', 'weave', 'waves') },
    ruled: { type: 'columns', data: { layout: 'ruled' } },
  },
  steps: {
    numbered: { type: 'columns', data: { layout: 'steps' } },
    cards: { type: 'columns', data: { layout: 'steps', cards: true, tone: 'muted' } },
    path: { type: 'columns', data: { layout: 'timeline', markers: 'badge', shotSide: 'start', imageToken: artToken('pillars') } },
  },
  text: {
    pictureEnd: { type: 'richText', data: { visual: 'image', imageToken: artToken('sheets') } },
    pictureStart: { type: 'richText', data: { visual: 'image', side: 'start', tone: 'muted', imageToken: artToken('bloom') } },
    headline: { type: 'richText', data: { head: 'split' } },
  },
  quote: {
    center: { type: 'quotes', data: { style: 'center' } },
    pull: { type: 'quotes', data: { style: 'pull' } },
    cards: { type: 'quotes', data: { tone: 'muted' } },
  },
  faq: {
    list: { type: 'faq', data: { head: 'split', openFirst: true } },
    columns: { type: 'faq', data: { columns: 2, tone: 'muted' } },
    picture: { type: 'faq', data: { head: 'split', imageToken: artToken('orbit') } },
  },
  cta: {
    band: { type: 'cta', data: { align: 'center', tone: 'inverse' } },
    split: { type: 'cta', data: { align: 'split', tone: 'muted' } },
    picture: { type: 'cta', data: { align: 'center', tone: 'inverse', imageToken: artToken('weave') } },
  },
  pricing: {
    plans: { type: 'pricing', data: {}, each: middle },
    included: { type: 'columns', data: { layout: 'list' }, each: middle },
    menu: { type: 'columns', data: { layout: 'rows', head: 'split' } },
    compare: { type: 'comparison', data: { style: 'text', highlightColumn: 1 } },
  },
  form: {
    picture: { type: 'form', data: { layout: 'card', imageToken: artToken('sheets') } },
    center: { type: 'form', data: { layout: 'card', style: 'center' } },
    band: { type: 'form', data: { layout: 'card', style: 'band' } },
  },
  gallery: {
    grid: { type: 'columns', data: { layout: 'gallery' }, each: work },
    lead: { type: 'columns', data: { layout: 'gallery', galleryLayout: 'lead' }, each: work },
    edge: { type: 'columns', data: { layout: 'gallery', bleed: true }, each: work },
    people: { type: 'columns', data: { layout: 'gallery', galleryLayout: 'people' }, each: pictures('pick-portrait') },
  },
  stats: {
    band: { type: 'columns', data: { layout: 'stats', tone: 'inverse' } },
    cards: { type: 'columns', data: { layout: 'stats', cards: true, tone: 'muted' } },
    split: { type: 'columns', data: { layout: 'stats', head: 'split' } },
  },
  facts: {
    agenda: { type: 'columns', data: { layout: 'incidents' } },
    hours: { type: 'columns', data: { layout: 'list', tone: 'muted' } },
    included: { type: 'columns', data: { layout: 'list' }, each: [{}, { future: true }] },
  },
  proof: {
    words: { type: 'richText', data: { visual: 'image', side: 'start', tone: 'muted', imageToken: artToken('pick-portrait') } },
    logos: { type: 'columns', data: { layout: 'logos', monochrome: true }, each: pictures('pick-logo') },
    work: { type: 'richText', data: { visual: 'image', imageToken: artToken('pick-project') } },
  },
} as const satisfies Record<string, Record<string, SectionLook>>;

export type LookGroup = keyof typeof SECTION_LOOKS;

/** The list inside a section of this type, if it has one. */
const LIST_KEY: Partial<Record<SectionLook['type'], string>> = { columns: 'columns', pricing: 'plans' };

/** A look with words put in it. The words win where both name a field (a different picture). */
export function dressed(look: SectionLook, words: Readonly<Record<string, unknown>>): { type: SectionLook['type']; data: Record<string, unknown> } {
  const data: Record<string, unknown> = { ...look.data, ...words };
  const key = LIST_KEY[look.type];
  const items = key ? data[key] : undefined;
  if (key && look.each && Array.isArray(items)) {
    const each = look.each;
    data[key] = (items as Record<string, unknown>[]).map((item, i) => ({ ...each[i % each.length], ...item }));
  }
  return { type: look.type, data };
}
