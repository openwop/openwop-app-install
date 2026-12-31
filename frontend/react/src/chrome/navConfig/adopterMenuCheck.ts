/**
 * ADR 1106 D2 — the closed-world check of an adopter's `src/adopter/menu.ts`.
 *
 * NOT in the entry chunk: the loader (`adopterMenu.ts`) is first-paint code, so it
 * refuses nothing at runtime (the ADR 0916 D3 posture, as `withFeatureNavGroups`).
 * This check runs as a TEST over the real file (`adopterMenu.test.ts` globs it), so
 * in an adopter repo a missing `ADOPTER_MENU` export, a wrong type, an unknown field
 * (a stored-only `tier`), a `superadminOnly` other than `true` or a duplicate
 * header id reds the adopter's own suite instead of being silently ignored.
 */
import type { FeatureTier } from '../featureTypes.js';
import { EMPTY_ADOPTER_MENU, type AdopterHeaderDef, type AdopterItemOverride, type AdopterMenuConfig } from './types.js';

const ITEM_STRING_FIELDS = ['group', 'label', 'labelKey', 'hint', 'hintKey'] as const;
const ITEM_PATH_FIELDS = ['activeFor', 'notUnder'] as const;
const ITEM_FIELDS: ReadonlySet<string> = new Set([...ITEM_STRING_FIELDS, ...ITEM_PATH_FIELDS, 'order', 'hidden', 'superadminOnly']);
const HEADER_FIELDS: ReadonlySet<string> = new Set(['id', 'tier', 'label', 'labelKey', 'order', 'custom']);
const TIERS: readonly FeatureTier[] = ['workspace', 'admin', 'site', 'public'];
const isTier = (v: unknown): v is FeatureTier => TIERS.some((t) => t === v);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(msg: string): never {
  throw new Error(`adopter menu (src/adopter/menu.ts): ${msg} (ADR 1106 D2)`);
}

function unknownKeys(v: Record<string, unknown>, allowed: ReadonlySet<string>, where: string): void {
  const extra = Object.keys(v).filter((k) => !allowed.has(k));
  if (extra.length > 0) fail(`${where} has unknown field(s): ${extra.join(', ')}`);
}

function readItem(path: string, raw: unknown): AdopterItemOverride {
  if (!isRecord(raw)) fail(`items["${path}"] must be an object`);
  unknownKeys(raw, ITEM_FIELDS, `items["${path}"]`);
  const out: AdopterItemOverride = {};
  for (const f of ITEM_STRING_FIELDS) {
    const v = raw[f];
    if (v === undefined) continue;
    if (typeof v !== 'string' || v === '') fail(`items["${path}"].${f} must be a non-empty string`);
    out[f] = v;
  }
  if (raw.order !== undefined) {
    if (typeof raw.order !== 'number' || !Number.isFinite(raw.order)) fail(`items["${path}"].order must be a finite number`);
    out.order = raw.order;
  }
  if (raw.hidden !== undefined) {
    if (typeof raw.hidden !== 'boolean') fail(`items["${path}"].hidden must be a boolean`);
    out.hidden = raw.hidden;
  }
  if (raw.superadminOnly !== undefined) {
    if (raw.superadminOnly !== true) fail(`items["${path}"].superadminOnly can only be true: it narrows who sees an entry and never widens it`);
    out.superadminOnly = true;
  }
  for (const f of ITEM_PATH_FIELDS) {
    const v = raw[f];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.length === 0 || !v.every((p): p is string => typeof p === 'string' && /^\/.*[^/]$/.test(p))) {
      fail(`items["${path}"].${f} must be a non-empty list of paths like "/projects" (no trailing slash)`);
    }
    out[f] = [...v];
  }
  return out;
}

function readHeader(raw: unknown, i: number): AdopterHeaderDef {
  if (!isRecord(raw)) fail(`headers[${i}] must be an object`);
  unknownKeys(raw, HEADER_FIELDS, `headers[${i}]`);
  const { id, tier, label, labelKey, order, custom } = raw;
  if (typeof id !== 'string' || id === '') fail(`headers[${i}].id must be a non-empty string`);
  // `hdr_*` ids are minted by Menu settings for the STORED layers; an adopter
  // header under one would be merged into a workspace's or person's own header.
  if (id.startsWith('hdr_')) fail(`headers["${id}"].id: the hdr_ prefix belongs to headers made in Menu settings`);
  if (!isTier(tier)) fail(`headers["${id}"].tier must be one of ${TIERS.join(', ')}`);
  const out: AdopterHeaderDef = { id, tier };
  if (label !== undefined) {
    if (typeof label !== 'string' || label === '') fail(`headers["${id}"].label must be a non-empty string`);
    out.label = label;
  }
  if (labelKey !== undefined) {
    if (typeof labelKey !== 'string' || labelKey === '') fail(`headers["${id}"].labelKey must be a non-empty string`);
    out.labelKey = labelKey;
  }
  if (order !== undefined) {
    if (typeof order !== 'number' || !Number.isFinite(order)) fail(`headers["${id}"].order must be a finite number`);
    out.order = order;
  }
  if (custom !== undefined) {
    if (typeof custom !== 'boolean') fail(`headers["${id}"].custom must be a boolean`);
    out.custom = custom;
  }
  return out;
}

/**
 * Check the glob's `{ path → module }` map. No module → `EMPTY_ADOPTER_MENU`. A
 * module without `ADOPTER_MENU`, or one that is not a closed-world
 * `AdopterMenuConfig`, throws. Returns the checked copy.
 */
export function checkAdopterMenu(modules: Readonly<Record<string, unknown>>): AdopterMenuConfig {
  const paths = Object.keys(modules);
  if (paths.length === 0) return EMPTY_ADOPTER_MENU;
  const mod = modules[paths[0]!];
  const raw = isRecord(mod) ? mod.ADOPTER_MENU : undefined;
  if (!isRecord(raw)) fail('must export ADOPTER_MENU: { items, headers }');
  unknownKeys(raw, new Set(['items', 'headers']), 'ADOPTER_MENU');
  // Both are required: the loader uses the object as-is, and the resolver reads both.
  const rawItems = raw.items;
  const rawHeaders = raw.headers;
  if (!isRecord(rawItems)) fail('ADOPTER_MENU.items must be an object keyed by route path');
  if (!Array.isArray(rawHeaders)) fail('ADOPTER_MENU.headers must be an array');
  const items: Record<string, AdopterItemOverride> = {};
  for (const [path, ov] of Object.entries(rawItems)) items[path] = readItem(path, ov);
  const headers = rawHeaders.map(readHeader);
  const seen = new Set<string>();
  // Header ids are one namespace across tiers, as in the stored layers.
  for (const h of headers) {
    if (seen.has(h.id)) fail(`duplicate header "${h.id}"`);
    seen.add(h.id);
  }
  return { items, headers };
}
