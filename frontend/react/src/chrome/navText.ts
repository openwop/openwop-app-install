/**
 * The ONE reader of a nav entry's words (ADR 0874 P3). An entry carries a
 * catalog key (`labelKey` / `hintKey`, the `nav` namespace) or, for an adopter's
 * feature with no catalog, an English literal (`label` / `hint`). Every surface
 * that shows a nav entry — rail, admin rail, ⌘K, pinned agents, menu settings,
 * admin overview, breadcrumbs — resolves it here, so dropping a literal never
 * leaves a surface rendering `undefined`. `navCopyRatchet.test.ts` refuses a
 * hand-written `t(item.labelKey…)` elsewhere.
 */
import type { TFunction } from 'i18next';
import i18n from '../i18n/index.js';
import { GROUP_LABEL_KEYS } from './features.js';

/** The `nav`-namespace `t` from `useTranslation('nav')`; defaults to i18next's own. */
type NavT = TFunction<'nav'>;

interface NavWords { label?: string | undefined; labelKey?: string | undefined; hint?: string | undefined; hintKey?: string | undefined }


function words(key: string | undefined, literal: string | undefined, t: NavT): string {
  if (key) return literal === undefined ? t(key) : t(key, { defaultValue: literal });
  return literal ?? '';
}

/** The entry's label in the active language. */
export function navLabel(item: NavWords, t: NavT = i18n.getFixedT(null, 'nav')): string {
  return words(item.labelKey, item.label, t);
}

/** The entry's hint in the active language (`''` when it has none). */
export function navHint(item: NavWords, t: NavT = i18n.getFixedT(null, 'nav')): string {
  return words(item.hintKey, item.hint, t);
}

interface GroupWords { id: string; label: string; custom?: boolean | undefined; labelKey?: string | undefined }

/**
 * A nav GROUP header's title in the active language. A literal from a menu
 * layer (`custom`) wins; then an adopter header key (ADR 1106 D2); then the
 * host's `GROUP_LABEL_KEYS` entry; then the group's English label.
 */
export function navGroupTitle(group: GroupWords, t: NavT = i18n.getFixedT(null, 'nav')): string {
  if (group.custom) return group.label;
  if (group.labelKey) return t(group.labelKey, { defaultValue: group.label });
  return t(GROUP_LABEL_KEYS[group.id] ?? '', { defaultValue: group.label });
}
