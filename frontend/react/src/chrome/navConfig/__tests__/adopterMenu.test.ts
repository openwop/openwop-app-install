/**
 * ADR 1106 D2 — the adopter menu loader and its closed-world check.
 *
 * The loader (`collectAdopterMenu`, entry chunk) takes the glob of
 * `src/adopter/menu.ts`: no file → the empty layer (the stock install). It refuses
 * nothing at runtime (ADR 0916 D3); the check (`checkAdopterMenu`) runs HERE over
 * the real file, so in an adopter repo a missing `ADOPTER_MENU` export, a wrong
 * type, an unknown field (a stored-only `tier`, or `superadminOnly`, which this
 * layer does not honour until ADR 1236 PR 2) or a duplicate header id reds the
 * adopter's suite. Vacuous upstream (no file), real downstream. The same test
 * also holds the file to the app: every `items` key is a real route path and
 * every `labelKey`/`hintKey` exists in the `nav` catalog, so a typo fails the
 * adopter's suite instead of silently doing nothing (or rendering a raw key).
 * An adopter must keep this file in its suite: the loader checks nothing.
 *
 * Sabotage, each red: return the module's object as-is from the check (no copy)
 * → "copies only the declared fields" and every throw case; drop the
 * `unknownKeys` call on items → the unknown-field cases; return `{}` for an
 * absent file instead of `EMPTY_ADOPTER_MENU` → the empty cases; drop the
 * `hdr_` refusal → the hdr_ case; make `menuProblems` skip paths or keys → its
 * fixture cases.
 */
import { describe, expect, it } from 'vitest';
import { collectAdopterMenu, ADOPTER_MENU_LAYER } from '../adopterMenu.js';
import { checkAdopterMenu } from '../adopterMenuCheck.js';
import { EMPTY_ADOPTER_MENU, type AdopterMenuConfig } from '../types.js';
import { FEATURES } from '../../features.js';
import i18n from '../../../i18n/index.js';

/** Where an adopter menu points at nothing: an unknown route path, or a copy key
 *  the composed English `nav` catalog does not have. */
function menuProblems(menu: AdopterMenuConfig, paths: ReadonlySet<string>, hasKey: (k: string) => boolean): string[] {
  const out: string[] = [];
  for (const [path, ov] of Object.entries(menu.items)) {
    if (!paths.has(path)) out.push(`items["${path}"]: no such route`);
    for (const k of [ov.labelKey, ov.hintKey]) if (k && !hasKey(k)) out.push(`items["${path}"]: no nav key ${k}`);
  }
  for (const h of menu.headers) if (h.labelKey && !hasKey(h.labelKey)) out.push(`headers["${h.id}"]: no nav key ${h.labelKey}`);
  return out;
}
const NAV_PATHS: ReadonlySet<string> = new Set(FEATURES.map((f) => f.path));
const navHasKey = (k: string): boolean => {
  const v: unknown = i18n.getResource('en', 'nav', k);
  return typeof v === 'string' && v.trim() !== '';
};

describe('collectAdopterMenu (the loader)', () => {
  it('no adopter file is the empty layer', () => {
    expect(collectAdopterMenu({})).toBe(EMPTY_ADOPTER_MENU);
  });

  it('takes the file\'s ADOPTER_MENU', () => {
    const menu = { items: { '/x': { hidden: true } }, headers: [] };
    expect(collectAdopterMenu({ '/src/adopter/menu.ts': { ADOPTER_MENU: menu } })).toBe(menu);
  });
});

describe('the shipped adopter menu', () => {
  it('passes the closed-world check, and is what the loader loaded', () => {
    const modules = import.meta.glob('/src/adopter/menu.ts', { eager: true });
    expect(checkAdopterMenu(modules)).toEqual(ADOPTER_MENU_LAYER);
  });

  it('names only real routes and existing nav keys', () => {
    expect(menuProblems(ADOPTER_MENU_LAYER, NAV_PATHS, navHasKey)).toEqual([]);
  });

  it('the route and key check catches a typo (fixture)', () => {
    const typo: AdopterMenuConfig = {
      items: { '/buidler': { group: 'Pinned' }, '/builder': { labelKey: 'workflowsLable', hintKey: 'workflowsHint' } },
      headers: [{ id: 'Pipeline', tier: 'workspace', labelKey: 'nope.groupPipeline' }],
    };
    expect(menuProblems(typo, NAV_PATHS, navHasKey)).toEqual([
      'items["/buidler"]: no such route',
      'items["/builder"]: no nav key workflowsLable',
      'headers["Pipeline"]: no nav key nope.groupPipeline',
    ]);
  });
});

const at = (ADOPTER_MENU: unknown): Record<string, unknown> => ({ '/src/adopter/menu.ts': { ADOPTER_MENU } });

describe('checkAdopterMenu', () => {
  it('no adopter file is the empty layer', () => {
    expect(checkAdopterMenu({})).toBe(EMPTY_ADOPTER_MENU);
  });

  it('copies only the declared fields of a valid menu', () => {
    const menu = checkAdopterMenu(at({
      items: {
        '/dashboard': { group: 'Pinned', order: 10, label: 'Home', labelKey: 'casavoga-dashboards.homeLabel', hint: 'h', hintKey: 'k' },
        '/work-patterns': { hidden: true },
      },
      headers: [{ id: 'Pipeline', tier: 'workspace', labelKey: 'casavoga-intake.groupPipeline', order: 1 }],
    }));
    expect(menu).toEqual({
      items: {
        '/dashboard': { group: 'Pinned', order: 10, label: 'Home', labelKey: 'casavoga-dashboards.homeLabel', hint: 'h', hintKey: 'k' },
        '/work-patterns': { hidden: true },
      },
      headers: [{ id: 'Pipeline', tier: 'workspace', labelKey: 'casavoga-intake.groupPipeline', order: 1 }],
    });
  });


  it.each([
    ['a menu without items (the loader would hand the resolver undefined)', at({ headers: [] }), /items must be an object/],
    ['a module without ADOPTER_MENU', { '/src/adopter/menu.ts': { menu: {} } }, /must export ADOPTER_MENU/],
    ['an unknown item field (superadminOnly is ADR 1236 PR 2)', at({ items: { '/x': { superadminOnly: true } }, headers: [] }), /unknown field\(s\): superadminOnly/],
    ['a stored-only item field (tier)', at({ items: { '/x': { tier: 'admin' } }, headers: [] }), /unknown field\(s\): tier/],
    ['an unknown top-level field', at({ items: {}, headers: [], menus: [] }), /unknown field\(s\): menus/],
    ['a non-boolean hidden', at({ items: { '/x': { hidden: 'yes' } }, headers: [] }), /hidden must be a boolean/],
    ['an empty label', at({ items: { '/x': { label: '' } }, headers: [] }), /label must be a non-empty string/],
    ['a header with an unknown tier', at({ items: {}, headers: [{ id: 'G', tier: 'sidebar' }] }), /tier must be one of/],
    ['a duplicate header id', at({ items: {}, headers: [{ id: 'G', tier: 'workspace' }, { id: 'G', tier: 'admin' }] }), /duplicate header "G"/],
    ['an adopter header under the hdr_ prefix (Menu settings mints those)', at({ items: {}, headers: [{ id: 'hdr_1', tier: 'workspace' }] }), /hdr_ prefix belongs/],
    ['headers that are not an array', at({ items: {}, headers: {} }), /headers must be an array/],
  ])('throws on %s', (_name, modules, message) => {
    expect(() => checkAdopterMenu(modules)).toThrow(message);
  });
});
