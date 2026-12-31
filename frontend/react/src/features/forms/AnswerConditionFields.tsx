/**
 * One condition on a form answer: which question, how it is compared, with what.
 * Shared by a form's endings (Campaign Studio FRM-03) and a funnel's rules by answer
 * (ADR-1326 D1), so both offer the operators the evaluator can meet for a question's type.
 */
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { hasOptions, type FormField } from './formsClient.js';
import { effectiveKey } from './fieldKeys.js';
import { controllerKeyOf, opsFor, takesValue, whenProblem, type FieldWhen, type WhenProblem } from './FieldWhenEditor.js';

export type AnswerField = Pick<FormField, 'key' | 'label' | 'type' | 'options'>;

const optionsOf = (f: AnswerField): string[] => (f.options ?? []).map((o) => o.trim()).filter(Boolean);

/** The condition a newly chosen question starts with. */
export const firstRule = (f: AnswerField): FieldWhen => {
  const op = opsFor(f.type)[0]!;
  return { type: op, left: `fields.${effectiveKey(f)}`, ...(takesValue(op) ? { right: hasOptions(f.type) ? optionsOf(f)[0] ?? '' : '' } : {}) };
};

/** Why `when` can never be met by these questions, or null. It may name any of them, so
 *  it is judged as a field placed after all of them. */
export const answerProblem = (fields: ReadonlyArray<AnswerField>, when: FieldWhen): WhenProblem | null =>
  whenProblem([...fields, { key: '__after__', label: '__after__', type: 'text', when }], fields.length);

export function AnswerConditionFields({ fields, when, onChange, labels, problem, disabled = false }: {
  fields: ReadonlyArray<AnswerField>;
  when: FieldWhen;
  /** `typing`: a keystroke in the value, for a caller that keeps an undo history. */
  onChange: (next: FieldWhen, typing?: boolean) => void;
  labels: { question: string; operator: string; value: string };
  /** A `WhenProblem`, or a caller's own problem that marks none of these controls. */
  problem: string | null;
  disabled?: boolean;
}): JSX.Element {
  const { t } = useTranslation('forms');
  const questions = fields.filter((f) => effectiveKey(f));
  const key = controllerKeyOf(when);
  const q = questions.find((f) => effectiveKey(f) === key);
  const ops = q ? opsFor(q.type) : [];
  const right = typeof when.right === 'string' ? when.right : '';
  return (
    <>
      <select
        value={q ? key : '__missing__'} disabled={disabled}
        onChange={(ev) => { const f = questions.find((x) => effectiveKey(x) === ev.target.value); if (f) onChange(firstRule(f)); }}
        aria-label={labels.question} aria-invalid={problem === 'controller' || undefined} className="u-w-auto u-min-w-0"
      >
        {q ? null : <option value="__missing__">{t('whenControllerMissing', { key })}</option>}
        {questions.map((f) => <option key={effectiveKey(f)} value={effectiveKey(f)}>{f.label || effectiveKey(f)}</option>)}
      </select>
      {q ? (
        <select
          value={when.type} disabled={disabled}
          onChange={(ev) => { const op = [...ops, when.type].find((o) => o === ev.target.value); if (op) onChange({ type: op, left: when.left, ...(takesValue(op) ? { right } : {}) }); }}
          aria-label={labels.operator} aria-invalid={problem === 'operator' || undefined} className="u-w-auto u-min-w-0"
        >
          {[...ops, ...(ops.includes(when.type) ? [] : [when.type])].map((op) => <option key={op} value={op}>{t(q.type === 'checkbox' ? `whenOpCheckbox_${op}` : `whenOp_${op}`)}</option>)}
        </select>
      ) : null}
      {q && takesValue(when.type) && q.type !== 'checkbox' ? (
        hasOptions(q.type) ? (
          <select value={right} disabled={disabled} onChange={(ev) => onChange({ ...when, right: ev.target.value })} aria-label={labels.value} aria-invalid={problem === 'option' || undefined} className="u-w-auto u-min-w-0">
            {optionsOf(q).includes(right) ? null : <option value={right}>{t('whenOptionMissing')}</option>}
            {optionsOf(q).map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        ) : (
          <input value={right} disabled={disabled} onChange={(ev) => onChange({ ...when, right: ev.target.value }, true)} aria-label={labels.value} aria-invalid={problem === 'value' || undefined} className="u-w-auto u-min-w-0" />
        )
      ) : null}
    </>
  );
}
