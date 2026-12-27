/**
 * ADR 1080, then ADR 1364 D5 — a section's content as JSON, under "Advanced" in its form.
 * Each valid edit replaces the data; the server validates it on save like any other
 * section. Invalid text is kept on screen and never saved.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

/** The heading fields have their own inputs, so they are left alone here. */
const HEAD_KEYS = ['eyebrow', 'heading'];

export function DesignJsonFields({ data, onChange }: { data: Record<string, unknown>; onChange: (data: Record<string, unknown>) => void }): JSX.Element {
  const { t } = useTranslation('cms');
  const split = (head: boolean): Record<string, unknown> => Object.fromEntries(Object.entries(data).filter(([k]) => HEAD_KEYS.includes(k) === head));
  const [text, setText] = useState(() => JSON.stringify(split(false), null, 2));
  const [valid, setValid] = useState(true);
  const edit = (value: string): void => {
    setText(value);
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { setValid(false); return; }
      setValid(true);
      onChange({ ...split(true), ...parsed });
    } catch {
      setValid(false);
    }
  };
  return (
    <div className="u-grid u-gap-1">
      <label className="u-grid u-gap-1">
        <span className="u-label-sm">{t('designJsonLabel')}</span>
        <textarea rows={14} spellCheck={false} className="u-mono" value={text} onChange={(e) => edit(e.target.value)} aria-invalid={!valid} />
      </label>
      {valid ? null : <span className="u-label-sm" role="status">{t('designJsonInvalid')}</span>}
    </div>
  );
}
