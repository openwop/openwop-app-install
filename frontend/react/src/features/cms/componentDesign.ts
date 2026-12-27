/**
 * ADR 1365 D1 — a component arranged on screen: a small tree of known parts, the fields
 * an editor fills in, and the approved looks.
 *
 * The same file, byte for byte, in the backend and the frontend. `componentParts` turns a
 * design and one item's words into plain parts; the public page writes them as HTML and
 * the app as React, so the two cannot disagree on what a component shows. A design holds
 * no words, addresses, styles or markup of its own: only names from the lists below.
 */

/** Each part and its choices. The first of each list is the default. */
export const PART_LOOKS = {
  stack: { direction: ['column', 'row'], space: ['m', 'none', 's', 'l'], align: ['start', 'center', 'end'] },
  grid: { columns: ['2', '3', '4'], space: ['m', 'none', 's', 'l'] },
  box: { tone: ['default', 'muted', 'inverse', 'accent'], pad: ['m', 'none', 's', 'l'], edge: ['none', 'line', 'shadow'], corner: ['none', 'soft', 'round'] },
  heading: { size: ['m', 's', 'l'], align: ['start', 'center', 'end'] },
  text: { size: ['m', 's'], tone: ['normal', 'quiet'], align: ['start', 'center', 'end'] },
  image: { shape: ['wide', 'square', 'tall', 'natural'], corner: ['none', 'soft', 'round'] },
  button: { style: ['solid', 'outline', 'plain'] },
  list: { style: ['bullets', 'checks', 'plain'] },
} as const satisfies Record<string, Record<string, readonly [string, ...string[]]>>;
export type PartKind = keyof typeof PART_LOOKS;
export const PART_KINDS = Object.keys(PART_LOOKS) as PartKind[];
export const HOLDS_PARTS: ReadonlySet<PartKind> = new Set<PartKind>(['stack', 'grid', 'box']);

export const FIELD_KINDS = ['text', 'rich', 'lines', 'link', 'image'] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];
/** What each content part can show. */
export const PART_FIELDS: Readonly<Record<string, readonly FieldKind[]>> = {
  heading: ['text'], text: ['text', 'rich'], image: ['image'], button: ['link'], list: ['lines'],
};
export const COMPONENT_MAX = { nodes: 60, depth: 6, texts: 24, prose: 8, links: 8, images: 8, variants: 8, label: 80, sample: 280, words: 5000 } as const;

export interface ComponentNode { id: string; part: PartKind; look?: Record<string, string>; field?: string; children?: ComponentNode[] }
export interface ComponentField { key: string; label: string; kind: FieldKind; max?: number; needed?: true; sample?: string }
export interface ComponentVariant { id: string; label: string; set: Record<string, Record<string, string>> }
export interface ComponentDesign { tree: ComponentNode; fields: ComponentField[]; variants: ComponentVariant[] }

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Raw) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const KEY = /^[a-z][A-Za-z0-9_-]{0,39}$/;
/** The list of an item that holds a field of this kind. */
export type ItemList = 'texts' | 'prose' | 'links' | 'images';
export const bucketOf = (kind: FieldKind): ItemList => (kind === 'link' ? 'links' : kind === 'image' ? 'images' : kind === 'rich' ? 'prose' : 'texts');

/** A design as it is stored, or what is wrong with it and where. Unknown keys are dropped;
 *  a value outside its list is refused, never replaced. */
export function cleanDesign(input: unknown): { design: ComponentDesign } | { problem: string; at: string } {
  const raw = obj(input);
  const bad = (at: string, problem: string): never => { throw { at, problem }; };
  const looks = (part: PartKind, v: unknown, at: string): Record<string, string> => Object.fromEntries(Object.entries(obj(v)).flatMap(([k, val]) => {
    const allowed: readonly string[] | undefined = (PART_LOOKS[part] as Record<string, readonly string[]>)[k];
    if (!allowed || !allowed.includes(String(val))) return bad(`${at}/look/${k}`, `must be one of: ${allowed?.join(', ') ?? 'no such choice'}`);
    return val === allowed[0] ? [] : [[k, String(val)]];
  }));
  try {
    const fields = arr(raw.fields).map((v, i): ComponentField => {
      const f = obj(v);
      const at = `fields/${i}`;
      const key = str(f.key);
      const kind = f.kind as FieldKind;
      if (!KEY.test(key)) bad(`${at}/key`, 'must start with a small letter and hold letters, digits, - or _');
      if (!FIELD_KINDS.includes(kind)) bad(`${at}/kind`, `must be one of: ${FIELD_KINDS.join(', ')}`);
      const words = kind !== 'link' && kind !== 'image';
      const max = Number.isInteger(f.max) ? Math.min(Math.max(f.max as number, 1), COMPONENT_MAX.words) : undefined;
      const sample = str(f.sample).slice(0, COMPONENT_MAX.sample);
      return {
        key, kind, label: str(f.label).slice(0, COMPONENT_MAX.label) || key,
        ...(words && max !== undefined ? { max } : {}), ...(f.needed === true ? { needed: true as const } : {}), ...(sample && kind !== 'image' ? { sample } : {}),
      };
    });
    const kinds = new Map(fields.map((f) => [f.key, f.kind]));
    if (kinds.size < fields.length) bad('fields', 'two fields have the same key');
    for (const bucket of ['texts', 'prose', 'links', 'images'] as const) {
      if (fields.filter((f) => bucketOf(f.kind) === bucket).length > COMPONENT_MAX[bucket]) bad('fields', `at most ${COMPONENT_MAX[bucket]} ${bucket}`);
    }
    const parts = new Map<string, PartKind>();
    const shown = new Set<string>();
    const node = (v: unknown, at: string, depth: number): ComponentNode => {
      const n = obj(v);
      const part = n.part as PartKind;
      const id = str(n.id);
      if (!PART_KINDS.includes(part)) bad(`${at}/part`, `must be one of: ${PART_KINDS.join(', ')}`);
      if (!KEY.test(id) || parts.has(id)) bad(`${at}/id`, 'must be unique in the component');
      if (depth > COMPONENT_MAX.depth) bad(at, `at most ${COMPONENT_MAX.depth} deep`);
      parts.set(id, part);
      if (parts.size > COMPONENT_MAX.nodes) bad(at, `at most ${COMPONENT_MAX.nodes} parts`);
      const look = looks(part, n.look, at);
      const own = { id, part, ...(Object.keys(look).length > 0 ? { look } : {}) };
      if (HOLDS_PARTS.has(part)) return { ...own, children: arr(n.children).map((c, i) => node(c, `${at}/children/${i}`, depth + 1)) };
      const field = str(n.field);
      const kind = kinds.get(field);
      if (!kind || !PART_FIELDS[part]!.includes(kind)) bad(`${at}/field`, `a ${part} shows a field of kind ${PART_FIELDS[part]!.join(' or ')}`);
      shown.add(field);
      return { ...own, field };
    };
    const tree = node(raw.tree, 'tree', 1);
    if (!HOLDS_PARTS.has(tree.part)) bad('tree/part', 'the outside part must be a stack, grid or box');
    const unused = fields.find((f) => !shown.has(f.key));
    if (shown.size === 0 || unused) bad('fields', unused ? `nothing shows the field "${unused.label}"` : 'add a part that shows words or a picture');
    const variants = arr(raw.variants).map((v, i): ComponentVariant => {
      const at = `variants/${i}`;
      const id = str(obj(v).id);
      if (!KEY.test(id)) bad(`${at}/id`, 'must start with a small letter and hold letters, digits, - or _');
      const set = Object.fromEntries(Object.entries(obj(obj(v).set)).flatMap(([nodeId, look]) => {
        const part = parts.get(nodeId);
        // A part removed since is dropped with its looks. Every value is kept, the default
        // too: a variant may set a part back to it.
        return part ? [[nodeId, Object.fromEntries(Object.entries(obj(look)).map(([k, val]) => { looks(part, { [k]: val }, `${at}/set/${nodeId}`); return [k, String(val)]; }))]] : [];
      }));
      return { id, label: str(obj(v).label).slice(0, COMPONENT_MAX.label) || id, set };
    });
    if (variants.length > COMPONENT_MAX.variants) bad('variants', `at most ${COMPONENT_MAX.variants} variants`);
    if (new Set(variants.map((v) => v.id)).size < variants.length) bad('variants', 'two variants have the same id');
    return { design: { tree, fields, variants } };
  } catch (e) {
    if (typeof e === 'object' && e !== null && 'problem' in e && 'at' in e) return { problem: String(e.problem), at: String(e.at) };
    throw e;
  }
}

/** One use of a component, as the `component` section stores it: lists by kind, so
 *  translation, link checks and picture permissions treat them like any section's. */
export interface ComponentItem {
  variant?: string;
  texts?: Array<{ key: string; text: string }>;
  prose?: Array<{ key: string; text: string }>;
  links?: Array<{ key: string; label?: string; href: string }>;
  images?: Array<{ key: string; imageToken: string; alt: string }>;
}
/** A part with its words in place. `path` is the field's address in the item. */
export interface ComponentPart {
  part: PartKind; look: Record<string, string>; path?: string;
  text?: string; rich?: true; lines?: string[]; href?: string; imageToken?: string; alt?: string;
  children?: ComponentPart[];
}

/** What one item shows. A part with no words is left out, and so is a box with no parts. */
export function componentParts(design: ComponentDesign, item: ComponentItem): ComponentPart | null {
  const set = design.variants.find((v) => v.id === item.variant)?.set ?? {};
  const kinds = new Map(design.fields.map((f) => [f.key, f.kind]));
  const find = <T extends { key: string }>(list: readonly T[] | undefined, key: string): [T, number] | null => {
    const i = (list ?? []).findIndex((x) => x.key === key);
    return i < 0 ? null : [list![i]!, i];
  };
  const draw = (n: ComponentNode): ComponentPart | null => {
    const look = Object.fromEntries(Object.entries(PART_LOOKS[n.part]).map(([k, allowed]) => [k, set[n.id]?.[k] ?? n.look?.[k] ?? (allowed as readonly string[])[0]!]));
    const own = { part: n.part, look };
    if (HOLDS_PARTS.has(n.part)) {
      const children = (n.children ?? []).map(draw).filter((c): c is ComponentPart => c !== null);
      return children.length > 0 ? { ...own, children } : null;
    }
    const key = n.field ?? '';
    if (n.part === 'image') {
      const at = find(item.images, key);
      return at?.[0].imageToken ? { ...own, imageToken: at[0].imageToken, alt: at[0].alt, path: `images/${at[1]}/imageToken` } : null;
    }
    if (n.part === 'button') {
      const at = find(item.links, key);
      return at?.[0].href && at[0].label ? { ...own, text: at[0].label, href: at[0].href, path: `links/${at[1]}/label` } : null;
    }
    const list = kinds.get(key) === 'rich' ? 'prose' : 'texts';
    const at = find(item[list], key);
    if (!at?.[0].text.trim()) return null;
    const { text } = at[0];
    const path = `${list}/${at[1]}/text`;
    if (n.part === 'list') return { ...own, path, lines: text.split('\n').map((l) => l.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean) };
    return { ...own, path, text, ...(list === 'prose' ? { rich: true as const } : {}) };
  };
  return draw(design.tree);
}

/** What a renderer writes on a part's element: its name, and each choice that is not the default. */
export function partAttrs(p: ComponentPart): Record<string, string> {
  const looks = Object.entries(PART_LOOKS[p.part]).flatMap(([k, allowed]) => (p.look[k] && p.look[k] !== allowed[0] ? [[`data-cp-${k}`, p.look[k]] as const] : []));
  return { 'data-cp': p.part, ...Object.fromEntries(looks) };
}

/** The items of a stored `component` section with its design in place (`design` is added at
 *  delivery). An item with nothing to show is left out; `at` is its place in the list. */
export function componentItems(data: Readonly<Record<string, unknown>>): Array<{ at: number; part: ComponentPart }> {
  const design = data.design as ComponentDesign | undefined;
  if (!design || !Array.isArray(data.items)) return [];
  return (data.items as ComponentItem[]).flatMap((item, at) => {
    const part = componentParts(design, item);
    return part ? [{ at, part }] : [];
  });
}

/** Stands for a picture where there is none to show: the component editor's own preview. */
export const PREVIEW_PICTURE = 'preview:picture';

/** A new item with the design's sample words. */
export function sampleItem(design: ComponentDesign): ComponentItem {
  const of = (list: ItemList): Array<{ key: string; text: string }> => design.fields.flatMap((f) => (bucketOf(f.kind) === list && f.sample ? [{ key: f.key, text: f.sample }] : []));
  const [texts, prose, links] = [of('texts'), of('prose'), of('links')];
  return {
    ...(texts.length > 0 ? { texts } : {}), ...(prose.length > 0 ? { prose } : {}),
    ...(links.length > 0 ? { links: links.map(({ key, text }) => ({ key, label: text, href: '/' })) } : {}),
  };
}

/** The fields whose words a page loses by moving from one design to another. */
export function lostFields(from: ComponentDesign, to: ComponentDesign): ComponentField[] {
  return from.fields.filter((f) => {
    const next = to.fields.find((x) => x.key === f.key);
    return !next || bucketOf(next.kind) !== bucketOf(f.kind);
  });
}
