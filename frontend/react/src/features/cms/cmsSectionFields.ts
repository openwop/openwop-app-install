/**
 * ADR 1364 D2 — what each section type holds: every field's path, kind and limit. The
 * canvas, the side form, the checks and the assistant read this one list.
 *
 * `buildSectionData` (`cmsService.ts`) stays the judge of what is stored. This file is
 * the same, byte for byte, in the backend and the frontend, and
 * `adr1060-hero-art.test.ts` proves it against the validator both ways: every field
 * here survives at its limit, and every field the validator reads is here.
 *
 * It also holds the address of one field (ADR 1361 D4): keys and list positions inside
 * `Section.data`, such as `heading` or `columns/2/title`.
 */
import { HERO_ART_SPECS, type ArtField, type ArtShape } from './heroArtSpec.js';

/** Kept only while the section's own field (`layout`, `visual`) holds one of these. */
export type When = { readonly [field: string]: readonly string[] };
export type SectionField = (
  | ArtField
  /** Text with paragraphs, lists, bold and links, in the marks `proseBlocks.ts` reads. */
  | { readonly kind: 'rich'; readonly max: number }
  /** A media library token. Its `alt` sibling is required with it. */
  | { readonly kind: 'image'; readonly max: number }
  /** A page, a place on the page, a web address or an email link. */
  | { readonly kind: 'link'; readonly max: number }
  /** A file by address: `site` takes only a path on this site. */
  | { readonly kind: 'media'; readonly site?: true }
  /** An id, a key or a record's name: never words to read or translate. */
  | { readonly kind: 'ref'; readonly max: number }
  | { readonly kind: 'flag' }
  | { readonly kind: 'number'; readonly min: number; readonly max: number; readonly whole?: true }
  | { readonly kind: 'date' }
  /** A film's length, `1:57`. */
  | { readonly kind: 'length' }
  | { readonly kind: 'currency' }
  /** Per-screen settings, with their own editor (ADR 1287). */
  | { readonly kind: 'devices' }
  | { readonly kind: 'object'; readonly shape: SectionShape }
  | { readonly kind: 'list'; readonly cap: number; readonly item: SectionShape }
  /** A list of plain values rather than of objects. */
  | { readonly kind: 'values'; readonly cap: number; readonly of: SectionField }
) & {
  readonly when?: When;
  /** Emptied, the save is refused or the item it belongs to is dropped. */
  readonly needed?: true;
};
export type SectionShape = ArtShape | { readonly [key: string]: SectionField };

const text = (max: number): SectionField => ({ kind: 'text', max });
const rich = (max: number): SectionField => ({ kind: 'rich', max });
const ref = (max: number): SectionField => ({ kind: 'ref', max });
const choice = (...values: string[]): SectionField => ({ kind: 'enum', values });
const list = (cap: number, item: SectionShape): SectionField => ({ kind: 'list', cap, item });
const values = (cap: number, of: SectionField): SectionField => ({ kind: 'values', cap, of });
const object = (shape: SectionShape): SectionField => ({ kind: 'object', shape });
const number = (min: number, max: number): SectionField => ({ kind: 'number', min, max });
const whole = (min: number, max: number): SectionField => ({ kind: 'number', min, max, whole: true });
const when = (w: When, f: SectionField): SectionField => ({ ...f, when: w });
const flag: SectionField = { kind: 'flag' };
const link: SectionField = { kind: 'link', max: 2048 };
const image: SectionField = { kind: 'image', max: 256 };
const media: SectionField = { kind: 'media' };
const must = (f: SectionField): SectionField => ({ ...f, needed: true });
const alt = must(text(200));
const label = text(120);
const icon = ref(40);

const head = { eyebrow: text(80), heading: text(200), lede: text(280) };
const titles = { eyebrow: text(80), heading: text(200) };
const tone = choice('default', 'muted', 'inverse', 'accent');
const band = { tone, head: choice('stacked', 'split'), headSize: choice('sm') };
/** Said on purpose of a picture that tells a visitor nothing: it needs no `alt` then. */
const decorative: SectionField = { kind: 'flag' };
const picture = { imageToken: image, alt, decorative };
const framed = { ...picture, frameUrl: label };
/** Every type but `fields` takes these. */
const shared = { motion: choice('none', 'reveal', 'stagger', 'rise', 'slide-start', 'slide-end', 'zoom'), responsive: { kind: 'devices' } as SectionField };
const status = { status: text(40), tone: choice('ok', 'warn', 'bad', 'muted') };
const queue = object({
  title: must(label), label: text(40), note: text(400),
  rows: list(6, { id: ref(24), title: must(label), meta: label, ...status }),
});
const flowState = choice('idle', 'done', 'waiting');
const count = whole(0, 9_999_999);
const art = Object.fromEntries(Object.entries(HERO_ART_SPECS).map(([k, shape]) => [k, when({ visual: [k] }, object(shape))]));

const only = (layout: string, f: SectionField): SectionField => when({ layout: [layout] }, f);
const columnItem: SectionShape = {
  title: label, text: text(5000), href: link, icon, optional: flag, eyebrow: text(80), progress: { kind: 'fraction' },
  badge: text(40), future: flag, partial: flag, wide: flag, tall: flag, count, countLabel: text(40), unit: text(40),
  tone: choice('inverse', 'mist'), imagePosition: choice('top'), gauge: text(40), art: choice('full-week', 'feed', 'solo'),
  items: list(8, { label: must(label), meta: text(80), aside: text(80) }),
  ...framed, highlight: flag, ctaLabel: label, ctaUrl: link,
  callout: object({ label: text(80), text: must(text(280)) }),
  tags: list(6, { label: must(text(60)), state: choice('now', 'soon') }),
  more: object({ label, text: must(rich(2000)) }),
  status: only('flow', text(40)), state: only('flow', flowState), tag: text(40),
};

const money = number(0, 1_000_000_000);
const points = whole(0, 100);
const dtBand = list(8, { max: number(0, 1_000_000_000_000), points });
const keys = (max: number, ...names: string[]): SectionShape => Object.fromEntries(names.map((n) => [n, text(max)]));
const simKey = ref(40);
const simGroup = list(20, { key: simKey, label: must(label) });
const simKind = choice('selection', 'approval', 'payment', 'response');
const film = {
  title: must(text(160)), description: must(text(1000)), src: media, poster: media, captions: media, youtubeUrl: media,
  length: { kind: 'length' } as SectionField, uploadDate: { kind: 'date' } as SectionField,
};
const days = whole(0, 365);
const weeks = whole(0, 260);

const FIELDS = {
  hero: {
    ...titles, heading: must(text(200)), subheading: text(5000), body: text(5000),
    visual: choice('workflow', 'journey', 'run', 'film', 'image', 'video', 'none', 'plan', 'activity', 'hub', 'flow', 'receipt', 'apps', 'versus', 'fanout', 'phone', 'wall', 'tally', 'log', 'queue', 'form'),
    placement: choice('below', 'band', 'card', 'panel', 'cover'),
    ...picture,
    chips: when({ visual: ['image'] }, list(4, { text: must(text(40)), at: choice('tl', 'tr', 'bl', 'br') })),
    ctaLabel: label, ctaUrl: link, ctaLabel2: label, ctaUrl2: link, ctaIcon2: choice('play'), note: text(200),
    formId: when({ visual: ['form'] }, ref(128)), orgId: when({ visual: ['form'] }, ref(120)), formHeading: when({ visual: ['form'] }, text(200)),
    videoSrc: when({ visual: ['video'] }, { kind: 'media', site: true }), posterSrc: when({ visual: ['video'] }, { kind: 'media', site: true }),
    plan: when({ visual: ['plan'] }, object({
      ...keys(80, 'eyebrow', 'title', 'meta', 'progressNote', 'stepEyebrow', 'stepTitle', 'action', 'note', 'initial', 'bubble'),
      progress: { kind: 'fraction' }, lines: list(3, { label: text(80), text: text(160) }), chips: values(5, text(80)),
    })),
    activity: when({ visual: ['activity'] }, object({
      ...keys(80, 'title', 'result', 'barLabel'), style: choice('checklist'),
      items: list(6, { ...keys(80, 'actor', 'meta', 'status'), action: must(text(160)), state: choice('done', 'waiting', 'approved', 'flagged'), icon }),
    })),
    play: when({ visual: ['activity'] }, choice('still', 'once')),
    loop: when({ visual: ['run'] }, flag),
    hub: when({ visual: ['hub'] }, object({
      center: object({ eyebrow: text(40), label: must(text(40)), ...picture }),
      spokes: list(8, { label: must(text(40)), index: text(8), icon }),
    })),
    flow: when({ visual: ['flow'] }, object({
      label: text(80), numbered: flag, run: flag,
      nodes: list(6, { label: text(40), text: text(120), status: text(40), state: flowState }),
    })),
    queue: when({ visual: ['queue'] }, queue),
    ...art,
    emphasis: choice('accent', 'strike', 'underline', 'highlight'),
    ...shared,
  },
  richText: {
    ...head, text: rich(20_000), ...band,
    visual: choice('chat', 'image', 'card'), side: choice('start'), ...framed, caption: text(240),
    chat: object({
      ...keys(120, 'title', 'subtitle', 'badge', 'placeholder'),
      messages: list(6, { from: choice('person', 'guide'), text: must(text(400)) }),
      proposal: object(keys(120, 'label', 'text', 'accept', 'decline')),
    }),
    card: object({
      ...picture, eyebrow: text(40), title: must(label), body: text(600), note: text(400),
      actions: list(2, { label: must(text(40)), url: link, primary: flag }),
    }),
    quote: text(240), sources: flag, sourceLabels: values(6, label),
    ...shared,
  },
  image: { ...head, token: image, alt, decorative, caption: text(240), frame: choice('browser'), frameUrl: label, tone, ...shared },
  cta: {
    ...titles, subheading: text(5000), label: must(label), url: link, note: text(240), align: choice('center', 'start', 'split'), tone,
    ...picture, videoSrc: { kind: 'media', site: true }, posterSrc: { kind: 'media', site: true }, queue,
    ...shared,
  },
  columns: {
    ...head,
    layout: choice('cards', 'steps', 'stats', 'showcase', 'rows', 'prompts', 'dives', 'ruled', 'progress', 'list', 'tiles', 'panels', 'timeline', 'bento', 'marquee', 'features', 'flow', 'incidents', 'board', 'gallery', 'split', 'logos'),
    columns: list(16, columnItem),
    note: text(280), noteStyle: choice('callout'), ctaLabel: must(label), ctaUrl: link,
    numbers: choice('circle'),
    toggles: object({ title: label, items: list(6, { label: must(label), on: flag }) }),
    diagram: only('rows', object({ caption: text(240), nodes: list(8, { label: must(text(80)), text: label, waiting: flag }) })),
    tagLegend: object(keys(40, 'now', 'soon')),
    filter: flag, cards: only('steps', flag), count: only('stats', flag),
    galleryLayout: only('gallery', choice('lead')), bleed: only('gallery', flag),
    run: only('flow', flag), monochrome: only('logos', flag),
    stat: object({ value: count, label: must(text(40)) }),
    ...framed, shotSide: only('timeline', choice('start')), markers: only('timeline', choice('badge')),
    ...band, ...shared,
  },
  productGrid: { ...titles, productIds: values(24, ref(80)), storeOrgId: ref(120), ...shared },
  form: {
    ...head, formId: ref(128), orgId: ref(120), layout: choice('card'),
    person: only('card', object({ name: label, note: label, ...picture })), note: only('card', text(280)),
    imageToken: only('card', image), alt: only('card', alt), decorative: only('card', decorative), submitLabel: text(40), ...shared,
  },
  pricing: {
    ...titles, blurb: text(5000), tiers: values(4, choice('free', 'pro', 'team', 'enterprise')),
    plans: list(8, { name: must(text(80)), status: text(40), blurb: text(600), ctaLabel: label, ctaUrl: link, highlight: flag }),
    ctaLabel: label, ctaUrl: link, contactUrl: link, ...shared,
  },
  entityList: {
    ...titles, tenantId: ref(120), typeName: ref(120), titleField: ref(80), bodyField: ref(80), limit: whole(1, 24),
    sortKey: ref(80), sortDir: choice('asc', 'desc'), termId: ref(128), filterKey: ref(80), filterValue: ref(200),
    layout: choice('cards', 'rows', 'table'), imageField: ref(80), linkField: ref(80), metaFields: values(3, ref(80)),
    filters: list(3, { key: ref(80), value: ref(200) }), paged: flag, emptyText: text(200), hideEmpty: flag, ...shared,
  },
  entityDetail: { ...titles, tenantId: ref(120), typeName: ref(120), entityId: ref(128), titleField: ref(80), bodyField: ref(80), imageField: ref(80), metaFields: values(3, ref(80)), ...shared },
  comparison: {
    ...head, legend: text(5000), note: text(5000), columns: values(8, label), rows: list(24, { label: must(label), cells: values(8, text(80)) }),
    highlightColumn: whole(0, 7), style: choice('text'), ...shared,
  },
  faq: { ...head, items: list(20, { q: must(text(200)), a: must(text(2000)) }), columns: whole(2, 2), openFirst: flag, ...framed, ...band, ...shared },
  quotes: { ...head, items: list(12, { quote: must(text(600)), name: label, role: label }), style: choice('pull'), tone, ...shared },
  video: {
    ...head, ...film, chipLabel: label, chip: choice('corner'), caption: text(240), note: text(280),
    film2: object({ ...film, chipLabel: label, caption: text(240) }), layout: choice('split'), side: only('split', choice('start')), text: rich(20_000), ctaLabel: must(label), ctaUrl: link,
    ...band, ...shared,
  },
  /** ADR 1365 — a component of the organisation's own, used up to twelve times. Its words
   *  are lists by kind, each entry naming the design's field. */
  component: {
    ...head, ...band, ref: must(ref(120)), version: must(whole(1, 9999)), columns: whole(1, 4),
    items: must(list(12, {
      variant: ref(40),
      texts: list(24, { key: must(ref(40)), text: must(text(5000)) }), prose: list(8, { key: must(ref(40)), text: must(rich(5000)) }),
      links: list(8, { key: must(ref(40)), label, href: must(link) }), images: list(8, { key: must(ref(40)), imageToken: image, alt }),
    })), ...shared,
  },
  /** Free-form named values (ADR 0748): the author picks the keys, so none are listed. */
  fields: {},
  statusTable: {
    ...head, ...band, label, points: values(6, text(160)), columns: values(6, label),
    rows: list(24, { cells: values(6, text(120)), ...status }), ...shared,
  },
  dateCalc: {
    ...head, ...band, ...keys(120, 'needLabel', 'leadLabel', 'floatLabel', 'approveLabel', 'decideLabel', 'orderLabel'), ...keys(400, 'unknownText', 'note'),
    needDate: { kind: 'date' }, leadWeeks: whole(0, 520), floatDays: whole(0, 520), approveDays: whole(0, 520), ...shared,
  },
  conversation: {
    ...head, ...band, title: label, subtitle: label,
    exchanges: list(8, { q: must(text(200)), a: must(text(800)), gate: text(200), refs: values(6, text(40)) }), ...shared,
  },
  featureIndex: {
    ...head, ...band, label, initial: whole(0, 23),
    groups: list(24, { name: must(label), key: text(8), lede: text(400), items: list(16, { label: must(label), id: text(24) }) }), ...shared,
  },
  decisionTree: {
    ...head, ...band,
    trees: list(16, {
      title: must(label), question: text(300), evidence: text(300),
      nodes: list(16, { id: ref(40), text: must(text(300)), options: list(6, { label: must(label), next: ref(40), outcome: text(300) }) }),
    }),
    ...shared,
  },
  scheduleSim: {
    ...head, ...band, startDate: { kind: 'date' }, note: text(400), finishLabel: label, stickySummary: flag, currency: { kind: 'currency' },
    phases: simGroup, categories: simGroup, roles: simGroup,
    milestones: list(40, { id: simKey, label: must(label), startWeek: weeks, weeks: whole(1, 260), floatDays: days, rework: text(300), items: values(8, label) }),
    decisions: list(1500, {
      id: simKey, title: must(label), milestone: simKey, kind: simKind, owner: text(40), decider: text(40), source: text(40), note: text(300),
      element: label, risk: text(400), options: list(4, { label: must(text(40)), delayDays: days }), dependsOn: values(6, simKey), back: flag,
      leadDays: days, leadUnknown: flag, lockWeek: weeks, phase: simKey, category: simKey, role: simKey,
    }),
    presets: list(6, {
      label: must(text(40)), description: text(160),
      rules: list(6, { kind: simKind, decider: text(40), role: simKey, phase: simKey, category: simKey, minLeadDays: days, delayDays: days }),
    }),
    ...shared,
  },
  films: {
    ...head, ...band, filter: choice('useCase', 'shape'), player: choice('dialog'), initialCount: whole(1, 24),
    films: list(24, { ...film, useCase: text(40), shape: choice('16:9', '9:16', '1:1') }),
    ...shared,
  },
  marginCalc: {
    ...head, ...band, ...keys(120, 'costLabel', 'markupLabel', 'targetLabel'), note: text(400),
    cost: money, markup: number(0, 1000), target: number(0, 99), currency: { kind: 'currency' }, ...shared,
  },
  allowanceGap: {
    ...head, ...band, ...keys(120, 'label', 'allowanceLabel', 'specifiedLabel'), note: text(400), currency: { kind: 'currency' },
    lines: list(12, { name: must(label), allowance: money, specified: money }), ...shared,
  },
  partyViews: {
    ...head, ...band, label, initial: whole(1, 3),
    parties: list(4, {
      label: must(label), ...keys(120, 'needsLabel', 'viewTitle', 'viewLabel'), note: text(400), needs: values(6, text(240)),
      rows: list(8, { title: must(text(240)), meta: text(240), ...status }),
    }),
    ...shared,
  },
  stageChart: {
    ...head, ...band, unit: text(40), note: text(400), groups: list(4, { key: ref(24), label: must(label) }),
    stages: list(14, { label: must(label), count: whole(0, 1_000_000), group: ref(24) }), ...shared,
  },
  downtimeCalc: {
    ...head, ...band,
    ...keys(120, 'guessLabel', 'startLabel', 'backLabel', 'continueLabel', 'startOverLabel', 'sizeLabel', 'sizePlaceholder', 'industryLabel', 'industryPlaceholder', 'ordersLabel', 'ordersPlaceholder', 'laborLabel', 'laborPlaceholder', 'hoursLabel', 'hoursPlaceholder', 'durationLabel', 'durationPlaceholder', 'customLabel', 'customDurationLabel', 'customDurationPlaceholder', 'ecomLabel', 'retailLabel', 'wholesaleLabel', 'totalLabel', 'aovLabel', 'actualAovLabel', 'actualAovPlaceholder', 'useActualAovLabel', 'revenueLabel', 'delayedLabel', 'laborCostLabel', 'disruptionLabel', 'aovUsedLabel', 'sensitivityLabel', 'ctaLabel', 'aboutHeading', 'introStepLabel', 'resultsStepLabel'),
    ...keys(400, 'introQuestion', 'introLede', 'introNote', 'operationHeading', 'operationLede', 'ordersHelp', 'laborHelp', 'mixHeading', 'mixLede', 'aovSource', 'aovNoIndustry', 'aovCustomSource', 'actualAovNote', 'resultsHeading', 'resultsLede', 'comparisonText', 'revenueNote', 'levelText', 'sensitivityText', 'aboutText', 'guessError', 'sizeError', 'industryError', 'ordersError', 'laborError', 'hoursError', 'durationError', 'customDurationError', 'mixError', 'aovError'),
    ctaUrl: link, currency: { kind: 'currency' }, allowCustomDuration: flag, guesses: values(6, money),
    laborRate: number(0, 100_000), productivityLoss: { kind: 'fraction' }, recoveryMultiplier: number(0, 100),
    mixEcom: number(0, 100), mixRetail: number(0, 100), mixWholesale: number(0, 100),
    industries: list(24, { label: must(label), ecom: money, retail: money, wholesale: money }),
    sizes: list(12, { label: must(label), points }), hoursOptions: list(12, { label: must(label), hours: number(0, 24), points }),
    durations: list(12, { label: must(label), hours: number(0, 260 * 168) }), supportLevels: list(8, { label: must(label), min: points, max: points }),
    ordersBands: dtBand, laborBands: dtBand, ecomBands: dtBand,
    ...shared,
  },
  embed: { ...head, ...band, src: media, title: must(text(160)), size: choice('short', 'medium', 'tall'), note: text(400), ...shared },
} satisfies Record<string, SectionShape>;
export type DescribedSection = keyof typeof FIELDS;
export const CMS_SECTION_FIELDS: Readonly<Record<DescribedSection, SectionShape>> = FIELDS;

/** Every field a section's data holds, with its value and place. */
function walkFields(type: string, data: unknown, see: (f: SectionField, v: unknown, path: string) => void): void {
  const walk = (f: SectionField, v: unknown, path: string): void => {
    see(f, v, path);
    if (f.kind === 'values' && Array.isArray(v)) v.forEach((x, i) => walk(f.of, x, `${path}/${i}`));
    else if (f.kind === 'list' && Array.isArray(v)) v.forEach((x, i) => shape(f.item, x, `${path}/${i}/`));
    else if (f.kind === 'object') shape(f.shape, v, `${path}/`);
  };
  const shape = (s: SectionShape, v: unknown, at: string): void => {
    if (typeof v !== 'object' || v === null) return;
    for (const [k, f] of Object.entries(s as Record<string, SectionField>)) walk(f, (v as Record<string, unknown>)[k], at + k);
  };
  shape((CMS_SECTION_FIELDS as Readonly<Record<string, SectionShape>>)[type] ?? {}, data, '');
}
export interface HeldText { path: string; value: string; max: number }
/** Every text the section holds, with its limit. */
export function heldTexts(type: string, data: unknown): HeldText[] {
  const out: HeldText[] = [];
  walkFields(type, data, (f, v, path) => { if (typeof v === 'string' && isTranslatable(f)) out.push({ path, value: v, max: f.max }); });
  return out;
}
export const isOverLong = (x: { value: string; max: number }): boolean => x.value.trim().length > x.max;
/** A strip of logos holds more marks than the other layouts hold items. */
export const LOGOS_MAX = 24;
export interface LongList { field: string; count: number; max: number }
/** The lists of a cleaned section that hold more than they may, with their items. The cleaner
 *  has already left out what it never keeps, such as an empty row, so only what would be saved
 *  is counted. `base` is what a translation goes over: it says the layout. */
export function longLists(type: string, cleaned: Readonly<Record<string, unknown>>, base: Readonly<Record<string, unknown>> = {}): Array<LongList & { items: unknown[] }> {
  const out: Array<LongList & { items: unknown[] }> = [];
  const layout = cleaned.layout ?? base.layout;
  walkFields(type, cleaned, (f, v, field) => {
    if ((f.kind !== 'list' && f.kind !== 'values') || !Array.isArray(v)) return;
    const max = type === 'columns' && field === 'columns' && layout === 'logos' ? LOGOS_MAX : f.cap;
    if (v.length > max) out.push({ field, count: v.length, max, items: v });
  });
  return out;
}

/** Choices that pick or order content, or give a visitor a control. */
const NOT_DESIGN: ReadonlySet<string> = new Set(['sortDir', 'filter']);
/** ADR 1365 D5 — the fields of a section that say how it looks, not what it says: every
 *  choice from a set list, the per-screen settings, and three switches. */
export function designKeys(type: string): string[] {
  const shape = (CMS_SECTION_FIELDS as Readonly<Record<string, SectionShape>>)[type] ?? {};
  return Object.entries(shape)
    .filter(([key, f]) => (f.kind === 'enum' && !NOT_DESIGN.has(key)) || f.kind === 'devices' || key === 'bleed' || key === 'monochrome' || (key === 'columns' && f.kind === 'number'))
    .map(([key]) => key);
}
/** The section's words without its look. */
export function withoutDesign(type: string, data: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const design = new Set(designKeys(type));
  return Object.fromEntries(Object.entries(data).filter(([key]) => !design.has(key)));
}

/** One field of one section (ADR 1361 D4). A write by address carries `expected`, the
 *  value its author saw; a different stored value is a conflict, never a write to the
 *  wrong list item. */
export interface FieldAddress { readonly sectionId: string; readonly path: string }

type Step = string | number;
/** Keys and list positions, or null for a path no section can hold. */
export function fieldSteps(path: string): Step[] | null {
  const steps = path.split('/').map((s): Step | null => (/^(0|[1-9]\d{0,4})$/.test(s) ? Number(s) : /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(s) ? s : null));
  return steps.length <= 12 && steps.every((s) => s !== null) ? (steps as Step[]) : null;
}

const child = (at: unknown, step: Step): unknown =>
  (typeof step === 'number' ? (Array.isArray(at) ? at[step] : undefined)
    : typeof at === 'object' && at !== null && !Array.isArray(at) && Object.hasOwn(at, step) ? (at as Record<string, unknown>)[step] : undefined);

/** The value at `path`, or undefined when nothing is there. */
export function getField(data: unknown, path: string): unknown {
  const steps: Step[] = fieldSteps(path) ?? [''];
  return steps.reduce<unknown>(child, data);
}

/** A copy of `data` with `value` at `path`; undefined removes the key. Null when the
 *  path leads through something that is not there: a list is never grown by an address. */
export function setField(data: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> | null {
  const steps = fieldSteps(path);
  if (!steps) return null;
  const put = (at: unknown, i: number): unknown => {
    const step = steps[i]!;
    const last = i === steps.length - 1;
    if (typeof step === 'number') {
      if (!Array.isArray(at) || step >= at.length || (last && value === undefined)) return null;
      const next = last ? value : put(at[step], i + 1);
      return next === null ? null : at.map((x: unknown, n) => (n === step ? next : x));
    }
    if (typeof at !== 'object' || at === null || Array.isArray(at)) return null;
    const { [step]: old, ...rest } = at as Record<string, unknown>;
    if (last && value === undefined) return rest;
    const next = last ? value : put(old, i + 1);
    return next === null ? null : { ...(at as Record<string, unknown>), [step]: next };
  };
  return put(data, 0) as Record<string, unknown> | null;
}

/** What the list above says about `path` in a section of this type. */
export function fieldAt(type: string, path: string): SectionField | undefined {
  const steps = fieldSteps(path);
  if (!steps || !Object.hasOwn(CMS_SECTION_FIELDS, type)) return undefined;
  let at: SectionField | undefined = { kind: 'object', shape: CMS_SECTION_FIELDS[type as DescribedSection] };
  for (const step of steps) {
    if (typeof step === 'number') {
      at = at?.kind === 'list' ? { kind: 'object', shape: at.item } : at?.kind === 'values' ? at.of : undefined;
    } else {
      at = at?.kind === 'object' && Object.hasOwn(at.shape, step) ? (at.shape as Record<string, SectionField>)[step] : undefined;
    }
  }
  return at;
}

/** Words an author writes, so a translation may replace them. Everything else belongs
 *  to the base language. */
export const isTranslatable = (f: SectionField): f is SectionField & { kind: 'text' | 'rich'; max: number } => f.kind === 'text' || f.kind === 'rich';
