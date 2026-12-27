/**
 * ADR 1365 P2 — what the component editor does to a design. In the editor a part that shows
 * content owns the field that fills it: adding the part adds the field, removing it removes
 * both. So nobody has to connect the two by hand.
 */
import { COMPONENT_MAX, HOLDS_PARTS, PART_LOOKS, type ComponentDesign, type ComponentField, type ComponentNode, type FieldKind, type PartKind } from './componentDesign.js';

const FIRST_KIND: Partial<Record<PartKind, FieldKind>> = { heading: 'text', text: 'text', image: 'image', button: 'link', list: 'lines' };

export function nodesOf(tree: ComponentNode, depth = 1, parent: ComponentNode | null = null): Array<{ node: ComponentNode; depth: number; parent: ComponentNode | null }> {
  return [{ node: tree, depth, parent }, ...(tree.children ?? []).flatMap((c) => nodesOf(c, depth + 1, tree))];
}
export const findNode = (d: ComponentDesign, id: string): ComponentNode | undefined => nodesOf(d.tree).find((x) => x.node.id === id)?.node;

function mapNode(n: ComponentNode, id: string, change: (n: ComponentNode) => ComponentNode): ComponentNode {
  if (n.id === id) return change(n);
  return n.children ? { ...n, children: n.children.map((c) => mapNode(c, id, change)) } : n;
}
function freeName(stem: string, taken: ReadonlySet<string>): string {
  let n = 1;
  while (taken.has(n === 1 ? stem : `${stem}${n}`)) n += 1;
  return n === 1 ? stem : `${stem}${n}`;
}

/** Where a new part goes: into the chosen part when it holds others, else after it. */
export function canAdd(d: ComponentDesign, at: string, part: PartKind): boolean {
  const all = nodesOf(d.tree);
  const here = all.find((x) => x.node.id === at);
  if (!here || all.length >= COMPONENT_MAX.nodes) return false;
  return (HOLDS_PARTS.has(here.node.part) ? here.depth + 1 : here.depth) <= COMPONENT_MAX.depth && (FIRST_KIND[part] === undefined || d.fields.length < COMPONENT_MAX.texts);
}
export function addPart(d: ComponentDesign, at: string, part: PartKind, label: string): { design: ComponentDesign; id: string } {
  const all = nodesOf(d.tree);
  const id = freeName(part, new Set(all.map((x) => x.node.id)));
  const kind = FIRST_KIND[part];
  const key = kind ? freeName(part, new Set(d.fields.map((f) => f.key))) : undefined;
  const made: ComponentNode = { id, part, ...(key ? { field: key } : { children: [] }) };
  const here = all.find((x) => x.node.id === at) ?? all[0]!;
  const tree = HOLDS_PARTS.has(here.node.part)
    ? mapNode(d.tree, here.node.id, (n) => ({ ...n, children: [...(n.children ?? []), made] }))
    : mapNode(d.tree, here.parent!.id, (n) => ({ ...n, children: (n.children ?? []).flatMap((c) => (c.id === at ? [c, made] : [c])) }));
  return { id, design: { ...d, tree, fields: key && kind ? [...d.fields, { key, kind, label }] : d.fields } };
}
export function removePart(d: ComponentDesign, id: string): ComponentDesign {
  const gone = findNode(d, id);
  if (!gone || gone === d.tree) return d;
  const drop = (n: ComponentNode): ComponentNode => (n.children ? { ...n, children: n.children.filter((c) => c.id !== id).map(drop) } : n);
  const tree = drop(d.tree);
  const left = nodesOf(tree).map((x) => x.node);
  const [ids, keys] = [new Set(left.map((n) => n.id)), new Set(left.map((n) => n.field))];
  return {
    tree, fields: d.fields.filter((f) => keys.has(f.key)),
    variants: d.variants.map((v) => ({ ...v, set: Object.fromEntries(Object.entries(v.set).filter(([n]) => ids.has(n))) })),
  };
}
/** One place up or down among its neighbours, or null at the end. */
export function movePart(d: ComponentDesign, id: string, by: -1 | 1): ComponentDesign | null {
  const parent = nodesOf(d.tree).find((x) => x.node.id === id)?.parent;
  const i = parent?.children?.findIndex((c) => c.id === id) ?? -1;
  if (!parent?.children || i < 0 || i + by < 0 || i + by >= parent.children.length) return null;
  const children = [...parent.children];
  [children[i], children[i + by]] = [children[i + by]!, children[i]!];
  return { ...d, tree: mapNode(d.tree, parent.id, (n) => ({ ...n, children })) };
}
/** A choice of look, on the design itself or on one of its variants. */
export function setLook(d: ComponentDesign, variant: string, id: string, key: string, value: string): ComponentDesign {
  if (variant) return { ...d, variants: d.variants.map((v) => (v.id === variant ? { ...v, set: { ...v.set, [id]: { ...v.set[id], [key]: value } } } : v)) };
  return { ...d, tree: mapNode(d.tree, id, (n) => ({ ...n, look: { ...n.look, [key]: value } })) };
}
export function lookOf(d: ComponentDesign, variant: string, n: ComponentNode, key: string): string {
  const allowed = (PART_LOOKS[n.part] as Record<string, readonly string[]>)[key]!;
  return (variant ? d.variants.find((v) => v.id === variant)?.set[n.id]?.[key] : undefined) ?? n.look?.[key] ?? allowed[0]!;
}
export const setField = (d: ComponentDesign, key: string, patch: Partial<Omit<ComponentField, 'needed'>> & { needed?: boolean }): ComponentDesign => ({
  ...d, fields: d.fields.map((f) => {
    if (f.key !== key) return f;
    const { needed = f.needed, ...rest } = patch;
    const { needed: _was, sample: _sample, ...next } = { ...f, ...rest };
    const sample = rest.sample ?? f.sample;
    return { ...next, ...(sample ? { sample } : {}), ...(needed ? { needed: true as const } : {}) };
  }),
});
export function addVariant(d: ComponentDesign, label: string): { design: ComponentDesign; id: string } {
  const id = freeName('look', new Set(d.variants.map((v) => v.id)));
  return { id, design: { ...d, variants: [...d.variants, { id, label, set: {} }] } };
}

/** What a new component starts from. `w` gives the words, in the editor's language. */
export const STARTERS = ['card', 'person', 'quote', 'blank'] as const;
export type Starter = (typeof STARTERS)[number];
export function starterDesign(kind: Starter, w: (key: string) => string): ComponentDesign {
  const text = (key: string, k: FieldKind = 'text'): ComponentField => ({ key, kind: k, label: w(`componentField_${key}`), sample: w(`componentSample_${key}`) });
  const box = (children: ComponentNode[], look: Record<string, string> = { edge: 'line', corner: 'round' }): ComponentNode => ({ id: 'box', part: 'box', look, children });
  const dark = { id: 'dark', label: w('componentLookDark'), set: { box: { tone: 'inverse', edge: 'none' } } };
  const show = (part: PartKind, field: string, look?: Record<string, string>): ComponentNode => ({ id: field, part, field, ...(look ? { look } : {}) });
  const picture: ComponentField = { key: 'picture', kind: 'image', label: w('componentField_picture') };
  switch (kind) {
    case 'card': return { tree: box([show('image', 'picture', { corner: 'soft' }), show('heading', 'title'), show('text', 'text'), show('button', 'link', { style: 'outline' })]), fields: [picture, { ...text('title'), needed: true }, text('text'), text('link', 'link')], variants: [dark] };
    case 'person': return { tree: box([show('image', 'picture', { shape: 'square', corner: 'round' }), show('heading', 'name', { align: 'center' }), show('text', 'role', { tone: 'quiet', align: 'center' })], { pad: 's' }), fields: [picture, { ...text('name'), needed: true }, text('role')], variants: [dark] };
    case 'quote': return { tree: box([show('text', 'quote'), show('heading', 'name', { size: 's' }), show('text', 'role', { size: 's', tone: 'quiet' })], { tone: 'muted', corner: 'round' }), fields: [{ ...text('quote'), needed: true }, text('name'), text('role')], variants: [dark] };
    case 'blank': return { tree: { id: 'box', part: 'box', children: [show('heading', 'title')] }, fields: [text('title')], variants: [] };
  }
}
