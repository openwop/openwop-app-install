/** ADR 1364 D5 — what the editor calls a field, from its key in `cmsSectionFields.ts`. */
import type { TFunction } from 'i18next';

const PART = /^(.+?)(Label|Placeholder|Help|Error|Heading|Text|Note|Lede|Source|Question)$/;

/** `t` from any namespace; the names live in `cms-fields`. */
export function fieldName(t: TFunction, key: string): string {
  const own = t(`cms-fields:f_${key}`, { defaultValue: '' });
  if (own) return own;
  const [, stem = '', part = ''] = PART.exec(key) ?? [];
  const name = stem ? t(`cms-fields:f_${stem}`, { defaultValue: '' }) : '';
  return name ? t(`cms-fields:part_${part}`, { name }) : key;
}

/** The field a path names: `rows/0/title` is a `title`, `cells/2` one of the `cells`. */
export const lastKey = (path: string): string => path.split('/').filter((p) => !/^\d+$/.test(p)).at(-1) ?? path;
