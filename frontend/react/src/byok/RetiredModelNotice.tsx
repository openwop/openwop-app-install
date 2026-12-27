/**
 * Says that a SAVED model left the catalog, and offers the listed ones.
 * The text says only that: whether the provider still serves it was not checked.
 *
 * It never changes anything by itself: the saved choice stays, and is still what gets
 * called, until a person picks. Renders nothing for a current model or an id the user
 * typed. `onPick` absent (a member who may not change the setting) shows the notice alone.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/Button.js';
import { SelectField } from '../ui/Field.js';
import { Notice } from '../ui/index.js';
import { findProvider, getDefaultModel, retiredModelOf } from './lib/providers.js';

interface Props {
  provider: string;
  model: string;
  onPick?: (model: string) => void;
  /** The pick button's text: "Use this model" where it saves, other words where it only fills a field. */
  pickLabel?: string;
  busy?: boolean;
}

export function RetiredModelNotice({ provider, model, onPick, pickLabel, busy = false }: Props): JSX.Element | null {
  const { t } = useTranslation('byok');
  const [choice, setChoice] = useState<string | null>(null);
  const retired = retiredModelOf(provider, model);
  const config = findProvider(provider);
  if (!retired || !config) return null;
  // A choice held from another provider must not be offered as this one's.
  const selected = config.models.find((m) => m.id === choice)?.id ?? getDefaultModel(provider)?.id ?? '';
  return (
    <Notice variant="warning" title={t('retiredModelTitle', { model: retired.label })}>
      <p className="u-m-0">{t('retiredModelBody', { id: retired.id })}</p>
      {onPick && selected ? (
        <div className="u-flex u-gap-2 u-items-end u-flex-wrap u-mt-2">
          <SelectField label={t('retiredModelChoose')} value={selected} disabled={busy} onChange={(e) => setChoice(e.target.value)}>
            {config.models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </SelectField>
          <Button variant="secondary" disabled={busy} onClick={() => onPick(selected)}>{pickLabel ?? t('retiredModelUse')}</Button>
        </div>
      ) : null}
    </Notice>
  );
}
