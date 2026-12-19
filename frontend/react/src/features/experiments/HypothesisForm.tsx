/**
 * Campaign Studio EXP-01 — what a test expects and why: the hypothesis, the evidence
 * behind it, the change being tested, the audience and the expected effect.
 *
 * The server refuses to lock a plan until the first four are written
 * (`hypothesis_incomplete`), so the page asks for them here, above the plan, and the
 * Lock button waits for them. Once the plan is locked they are frozen with it and shown
 * as text. An experiment from before this shows whatever it has.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import type { Experiment, ExperimentRationale } from './experimentsClient.js';

export type HypothesisField = 'hypothesis' | 'evidence' | 'change' | 'audience';
const REQUIRED: readonly HypothesisField[] = ['hypothesis', 'evidence', 'change', 'audience'];
const ALL = [...REQUIRED, 'expectedEffect'] as const;
type AnyField = typeof ALL[number];
export const HYPOTHESIS_MAX = 1000;

const valueOf = (e: Pick<Experiment, 'hypothesis' | 'rationale'>, k: AnyField): string =>
  (k === 'hypothesis' ? e.hypothesis : e.rationale?.[k]) ?? '';

/** The required fields the SAVED experiment still lacks, in form order. Mirrors the
 *  server's `missingHypothesisFields`; the server stays the authority. */
export function missingHypothesis(e: Pick<Experiment, 'hypothesis' | 'rationale'>): HypothesisField[] {
  return REQUIRED.filter((k) => !valueOf(e, k).trim());
}

interface Props {
  experiment: Experiment;
  editable: boolean;
  busy: boolean;
  onSave: (hypothesis: string, rationale: ExperimentRationale) => void;
}

export function HypothesisForm({ experiment, editable, busy, onSave }: Props): JSX.Element | null {
  const { t } = useTranslation('experiments');
  const [form, setForm] = useState<Record<AnyField, string>>(() => Object.fromEntries(ALL.map((k) => [k, valueOf(experiment, k)])) as Record<AnyField, string>);
  const dirty = ALL.some((k) => form[k].trim() !== valueOf(experiment, k).trim());

  if (!editable) {
    const shown = ALL.filter((k) => valueOf(experiment, k).trim());
    if (shown.length === 0) return null;
    return (
      <div className="surface-card u-p-4 u-grid u-gap-2" data-testid="hypothesis-locked">
        <h2 className="u-m-0">{t('hypothesisTitle')}</h2>
        <dl className="u-grid u-gap-2 u-m-0">
          {shown.map((k) => (
            <div key={k}>
              <dt className="u-label-sm muted">{t(`hypothesisField_${k}`)}</dt>
              <dd className="u-m-0">{valueOf(experiment, k)}</dd>
            </div>
          ))}
        </dl>
      </div>
    );
  }

  const save = (): void => {
    const expectedEffect = form.expectedEffect.trim();
    onSave(form.hypothesis.trim(), {
      evidence: form.evidence.trim(), change: form.change.trim(), audience: form.audience.trim(),
      ...(expectedEffect ? { expectedEffect } : {}),
    });
  };

  return (
    <form className="surface-card u-p-4 surface-form" aria-label={t('hypothesisTitle')} onSubmit={(e) => { e.preventDefault(); save(); }}>
      <h2 className="u-m-0">{t('hypothesisTitle')}</h2>
      <p className="u-label-sm muted u-m-0">{t('hypothesisLede')}</p>
      {ALL.map((k) => (
        <label key={k} className="u-grid u-gap-1">
          <span className="u-label-sm">{t(`hypothesisField_${k}`)}{k === 'expectedEffect' ? ` (${t('hypothesisOptional')})` : ''}</span>
          <textarea rows={2} maxLength={HYPOTHESIS_MAX} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} aria-required={k !== 'expectedEffect'} />
          <span className="u-label-sm muted">{t(`hypothesisHelp_${k}`)}</span>
        </label>
      ))}
      <span className="action-bar">
        <Button type="submit" variant="secondary" disabled={busy || !dirty}>{t('hypothesisSave')}</Button>
      </span>
    </form>
  );
}
