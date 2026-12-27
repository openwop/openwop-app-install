/**
 * ADR 1323 D5 (Campaign Studio FRM-05) — which answer fills what on a NEW contact.
 *
 * Rows of "question → contact field". With no rows the old rule applies (the first
 * email question, the questions keyed `name` and `company`), and the hint says so.
 * Only targets a question can fill are offered; the server checks the same rules and
 * the contact fields again at save. An existing contact is never written by a form:
 * the hint says where those details go instead.
 */
import { useId, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { PlusIcon, TrashIcon } from '../../ui/icons/index.js';
import type { ContactFieldOption, ContactMapRow } from './formsClient.js';

export const MAX_CONTACT_MAP = 20;
const ATTRIBUTES = ['name', 'email', 'phone', 'company'] as const;
/** The question kinds each contact attribute takes. A link-filled question takes none. */
const ATTRIBUTE_KINDS: Record<(typeof ATTRIBUTES)[number], readonly string[]> = {
  name: ['text', 'select'], email: ['email', 'text'], phone: ['tel', 'text'], company: ['text', 'select'],
};
/** The question kinds a contact field of each type takes. */
const CUSTOM_KINDS: Record<string, readonly string[]> = {
  string: ['text', 'email', 'tel', 'textarea', 'select', 'multiselect', 'date', 'hidden'],
  number: ['number'], boolean: ['checkbox'], date: ['date'], enum: ['select'],
};

interface Question { key: string; label: string; type: string }

/** The targets a question can fill. */
export function targetsFor(q: Question | undefined, custom: readonly ContactFieldOption[]): string[] {
  if (!q) return [];
  return [
    ...ATTRIBUTES.filter((a) => ATTRIBUTE_KINDS[a].includes(q.type)),
    ...custom.filter((c) => (CUSTOM_KINDS[c.type] ?? []).includes(q.type)).map((c) => `custom:${c.key}`),
  ];
}

/** Rows ready to save: complete, naming a question that still exists, one per target. */
export function contactMapForSave(rows: readonly ContactMapRow[], questions: readonly Question[]): ContactMapRow[] | null {
  const keys = new Set(questions.map((q) => q.key));
  const seen = new Set<string>();
  const out: ContactMapRow[] = [];
  for (const r of rows) {
    if (!r.field || !r.to || !keys.has(r.field) || seen.has(r.to)) continue;
    seen.add(r.to);
    out.push({ field: r.field, to: r.to });
  }
  return out.length ? out : null;
}

export function ContactMapEditor({ questions, rows, custom, customFailed = false, onChange }: {
  questions: readonly Question[];
  rows: readonly ContactMapRow[];
  custom: readonly ContactFieldOption[];
  /** The contact fields could not be read, so a field not in `custom` is not known to be gone. */
  customFailed?: boolean;
  onChange: (rows: ContactMapRow[]) => void;
}): JSX.Element {
  const { t } = useTranslation('forms');
  const id = useId();
  const byKey = new Map(questions.map((q) => [q.key, q]));
  const labelOf = (to: string): string => {
    if (!to.startsWith('custom:')) return t(`contactMapTarget_${to}`);
    const key = to.slice('custom:'.length);
    return custom.find((c) => c.key === key)?.label ?? (customFailed ? key : t('contactMapMissingField', { key }));
  };
  const set = (i: number, row: ContactMapRow): void => onChange(rows.map((r, j) => (j === i ? row : r)));
  return (
    <fieldset className="u-grid u-gap-2" aria-describedby={`${id}-hint`}>
      <legend className="u-label-sm u-fw-600">{t('contactMapTitle')}</legend>
      <p id={`${id}-hint`} className="u-label-sm muted u-m-0">{rows.length ? t('contactMapHint') : t('contactMapDefaultHint')}</p>
      {customFailed ? <p className="u-label-sm u-m-0" role="status">{t('contactMapFieldsFailed')}</p> : null}
      {rows.map((r, i) => {
        const targets = targetsFor(byKey.get(r.field), custom);
        const taken = new Set(rows.filter((_, j) => j !== i).map((x) => x.to));
        return (
          <div key={i} className="action-bar" data-testid="contact-map-row">
            <select aria-label={t('contactMapQuestion', { n: i + 1 })} value={r.field} className="u-w-auto"
              onChange={(e) => { const q = byKey.get(e.target.value); set(i, { field: e.target.value, to: targetsFor(q, custom).includes(r.to) ? r.to : '' }); }}>
              <option value="">{t('contactMapPickQuestion')}</option>
              {questions.map((q) => <option key={q.key} value={q.key}>{q.label || q.key}</option>)}
              {r.field && !byKey.has(r.field) ? <option value={r.field}>{t('contactMapMissingQuestion', { key: r.field })}</option> : null}
            </select>
            <span aria-hidden="true">→</span>
            <select aria-label={t('contactMapTarget', { n: i + 1 })} value={r.to} className="u-w-auto" disabled={!r.field}
              onChange={(e) => set(i, { ...r, to: e.target.value })}>
              <option value="">{t('contactMapPickTarget')}</option>
              {targets.filter((to) => to === r.to || !taken.has(to)).map((to) => <option key={to} value={to}>{labelOf(to)}</option>)}
              {r.to && !targets.includes(r.to) ? <option value={r.to}>{labelOf(r.to)}</option> : null}
            </select>
            <Button variant="quiet" size="sm" aria-label={t('contactMapRemove', { n: i + 1 })} onClick={() => onChange(rows.filter((_, j) => j !== i))}><TrashIcon /></Button>
          </div>
        );
      })}
      {rows.length < MAX_CONTACT_MAP ? (
        <span>
          <Button variant="quiet" size="sm" onClick={() => onChange([...rows, { field: '', to: '' }])}><PlusIcon /> {t('contactMapAdd')}</Button>
        </span>
      ) : null}
    </fieldset>
  );
}
