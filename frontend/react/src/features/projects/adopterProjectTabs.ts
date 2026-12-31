/**
 * ADR 1090 P2 (issue 5793) — an adopter shapes the project page's tab bar.
 *
 * A white-label downstream declares it in `src/adopter/projectTabs.ts`, a path
 * openwop-app never writes (ADR 1031):
 *
 *   export const ADOPTER_PROJECT_TABS: AdopterProjectTabs = {
 *     hidden: ['memory', 'knowledge', 'workflows', 'schedules'],
 *     order: ['studio-home', 'overview', 'files'],
 *   };
 *
 * Keys are the `?tab=` values, the host's or a feature's. It is presentation only:
 * a hidden tab grants and removes no access, and a link that names one (`?tab=memory`)
 * still opens it, with its tab shown while it is open. Which tab a project opens on is
 * the contributed tab's own `isHome` (`features/registry.ts`).
 *
 * `scripts/hostOnlyBuild.mjs` points this glob literal away in an adopter's host-only
 * budget build. This loader checks nothing. Make the value `{}` under the test runner
 * (`import.meta.env.MODE === 'test'`), as for the menu, since the stock tests pin the
 * stock tabs, and check the real value in your own test with `projectTabsProblems`.
 */
export interface AdopterProjectTabs {
  /** Tabs left out of the bar. */
  hidden?: readonly string[];
  /** Tabs to put first, in this order. The rest keep their usual order after them. */
  order?: readonly string[];
}

const NONE: AdopterProjectTabs = {};

export function collectAdopterProjectTabs(modules: Readonly<Record<string, { ADOPTER_PROJECT_TABS?: AdopterProjectTabs }>>): AdopterProjectTabs {
  return Object.values(modules)[0]?.ADOPTER_PROJECT_TABS ?? NONE;
}

export const ADOPTER_PROJECT_TABS_LAYER: AdopterProjectTabs = collectAdopterProjectTabs(
  import.meta.glob<{ ADOPTER_PROJECT_TABS?: AdopterProjectTabs }>('/src/adopter/projectTabs.ts', { eager: true }),
);

/** The bar's tabs: `keys` in the adopter's order, without its hidden ones. `open` is the
 *  tab a link named: it stays even when hidden. */
export function shapeProjectTabs(keys: readonly string[], shape: AdopterProjectTabs, open: string | null): string[] {
  const first = (shape.order ?? []).filter((k, i, all) => keys.includes(k) && all.indexOf(k) === i);
  return [...first, ...keys.filter((k) => !first.includes(k))].filter((k) => k === open || !shape.hidden?.includes(k));
}

/** What is wrong with an adopter's value, for its own test: `known` is every tab key
 *  (`HOST_TAB_KEYS` plus the contributed ones). Empty when it is fine. */
export function projectTabsProblems(shape: AdopterProjectTabs, known: readonly string[]): string[] {
  const out = Object.keys(shape).filter((k) => k !== 'hidden' && k !== 'order').map((k) => `unknown field ${k}`);
  for (const field of ['hidden', 'order'] as const) {
    const list: readonly string[] = shape[field] ?? [];
    for (const [i, key] of list.entries()) {
      if (!known.includes(key)) out.push(`${field}: no project tab "${key}"`);
      if (list.indexOf(key) !== i) out.push(`${field}: "${key}" is listed twice`);
    }
  }
  for (const key of shape.order ?? []) if (shape.hidden?.includes(key)) out.push(`"${key}" is both hidden and ordered`);
  if (known.length > 0 && known.every((k) => shape.hidden?.includes(k))) out.push('every tab is hidden');
  return out;
}
