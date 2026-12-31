/**
 * The condition of ONE routing rule, for both step views (the list and the flow).
 *
 * A rule may have several parts, and all must hold (backend `funnelRouting.ts`). The
 * main choice sets a rule to one kind of condition; "Also require" adds another part.
 * Every part a rule holds is always shown, so a rule written by an agent or the API is
 * never displayed as something simpler than it is.
 */
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { AnswerConditionFields, answerProblem, firstRule, type AnswerField } from '../forms/AnswerConditionFields.js';
import { controllerKeyOf } from '../forms/FieldWhenEditor.js';
import { STEP_DEVICES, type StepRule } from './funnelsClient.js';

const MAX_ANSWERS = 5;
type When = NonNullable<StepRule['when']>;
type Part = keyof When;
/** What one choice in either select stands for. */
type Choice = 'accepted' | 'declined' | 'utm' | 'answers' | 'device';
const CHOICES: ReadonlyArray<{ choice: Choice; part: Part; label: string }> = [
  { choice: 'accepted', part: 'outcome', label: 'ruleAccepted' },
  { choice: 'declined', part: 'outcome', label: 'ruleDeclined' },
  { choice: 'answers', part: 'answers', label: 'ruleAnswer' },
  { choice: 'device', part: 'device', label: 'ruleDevice' },
  { choice: 'utm', part: 'utm', label: 'ruleUtm' },
];
const PARTS: readonly Part[] = ['outcome', 'answers', 'device', 'utm'];
const partsOf = (rule: StepRule): Part[] => PARTS.filter((p) => rule.when?.[p] !== undefined);

/** A translate function with keys built at run time (the typed `t` widened). */
type LooseT = (k: string, o?: Record<string, unknown>) => string;

/** The rule in a few words, for the link drawn on the flow. */
export function ruleText(rule: StepRule, fields: ReadonlyArray<AnswerField>, t: LooseT): string {
  const when = rule.when ?? {};
  const said: string[] = [];
  if (when.outcome) said.push(t(when.outcome === 'accepted' ? 'ruleAccepted' : 'ruleDeclined'));
  if (when.answers) {
    const asked = [...new Set(when.answers.map((a) => { const key = controllerKeyOf(a); return fields.find((f) => f.key === key)?.label || key; }))];
    said.push(t('flowAnswerLabel', { questions: asked.join(', ') }));
  }
  if (when.device) said.push(when.device.map((d) => t(`device_${d}`)).join(', '));
  if (when.utm) said.push(t('flowUtmLabel', { key: when.utm.key, value: when.utm.value }));
  return said.length > 0 ? said.join(' + ') : t('ruleAlways');
}

/** Whether a rule has an answer condition that is not complete. A question the form does
 *  not ask is left to the server: the step's page may have been changed since the last save. */
export const hasAnswerProblem = (rule: StepRule, fields: ReadonlyArray<AnswerField>): boolean =>
  (rule.when?.answers ?? []).some((a) => { const p = answerProblem(fields, a); return p !== null && p !== 'controller'; });

export function RuleConditionFields({ rule, fields, disabled, conditionLabel, showLabel = false, onChange }: {
  rule: StepRule;
  /** The questions of the step's form as last saved; empty when it has none. */
  fields: ReadonlyArray<AnswerField>;
  disabled: boolean;
  conditionLabel: string;
  /** Draw `conditionLabel` above the choice (the flow panel) or only name it (the list). */
  showLabel?: boolean;
  onChange: (next: StepRule, typing?: boolean) => void;
}): JSX.Element {
  const { t } = useTranslation('funnels');
  const parts = partsOf(rule);
  const several = parts.length > 1;
  const when: When = rule.when ?? {};
  const current = several ? 'several' : when.outcome ?? parts[0] ?? 'always';
  const canAsk = fields.length > 0;

  const put = (next: When, typing = false): void => onChange(Object.keys(next).length > 0 ? { when: next, goto: rule.goto } : { goto: rule.goto }, typing);
  const drop = (part: Part): void => { const { [part]: _gone, ...rest } = when; put(rest); };
  /** The part a choice stands for: what the rule already holds, else a starting value. */
  const partFor = (choice: Choice): When => {
    if (choice === 'accepted' || choice === 'declined') return { outcome: choice };
    if (choice === 'utm') return { utm: when.utm ?? { key: 'source', value: '' } };
    if (choice === 'device') return { device: when.device ?? ['mobile'] };
    if (when.answers) return { answers: when.answers };
    return fields[0] ? { answers: [firstRule(fields[0])] } : {};
  };
  const chosen = (value: string): Choice | undefined => CHOICES.find((c) => c.choice === value)?.choice;
  const unusable = (choice: Choice): boolean => choice === 'answers' && !canAsk && !when.answers;
  const option = ({ choice, label }: (typeof CHOICES)[number]): JSX.Element => (
    <option key={choice} value={choice} disabled={unusable(choice)}>{t(unusable(choice) ? 'ruleAnswerNoForm' : label)}</option>
  );
  const remove = (part: Part, name: string): JSX.Element | null => (several
    ? <Button variant="quiet" size="sm" className="u-hit-target" disabled={disabled} onClick={() => drop(part)} aria-label={t('removeConditionLabel', { name })}>{t('removeCondition')}</Button>
    : null);

  const select = (
    <select
      value={current} disabled={disabled} aria-label={showLabel ? undefined : conditionLabel}
      onChange={(e) => {
        const choice = chosen(e.target.value);
        if (e.target.value === 'always') put({});
        else if (choice) put(partFor(choice));
      }}
    >
      <option value="always">{t('ruleAlways')}</option>
      {CHOICES.map(option)}
      {several ? <option value="several">{t('ruleSeveral')}</option> : null}
    </select>
  );
  const missing = CHOICES.filter((c) => when[c.part] === undefined);

  return (
    <>
      {showLabel ? <label className="u-grid u-gap-1 is-narrow"><span className="u-label-sm">{conditionLabel}</span>{select}</label> : select}
      {several && when.outcome ? (
        <span className="u-flex u-gap-1 u-items-center">
          <span className="u-label-sm">{t(when.outcome === 'accepted' ? 'ruleAccepted' : 'ruleDeclined')}</span>
          {remove('outcome', t(when.outcome === 'accepted' ? 'ruleAccepted' : 'ruleDeclined'))}
        </span>
      ) : null}
      {when.answers ? (
        <div className="u-grid u-gap-1" role="group" aria-label={t('ruleAnswer')}>
          {when.answers.map((a, i) => {
            const n = i + 1;
            const problem = answerProblem(fields, a);
            const answers = when.answers ?? [];
            const set = (next: typeof a | null, typing = false): void => {
              const list = next === null ? answers.filter((_, j) => j !== i) : answers.map((x, j) => (j === i ? next : x));
              put({ ...when, answers: list }, typing);
            };
            return (
              <div key={i} className="u-flex u-gap-1 u-items-center u-wrap">
                <AnswerConditionFields
                  fields={fields} when={a} problem={problem} disabled={disabled} onChange={set}
                  labels={{ question: t('ruleAnswerQuestion', { n }), operator: t('ruleAnswerOperator', { n }), value: t('ruleAnswerValue', { n }) }}
                />
                {answers.length > 1 ? <Button variant="quiet" size="sm" className="u-hit-target" disabled={disabled} onClick={() => set(null)} aria-label={t('removeAnswerLabel', { n })}>{t('removeCondition')}</Button> : null}
                {problem ? <span className="u-label-sm" role="status">{t(problem === 'controller' ? 'ruleAnswerGone' : 'ruleAnswerIncomplete')}</span> : null}
              </div>
            );
          })}
          <span className="action-bar">
            {when.answers.length < MAX_ANSWERS && fields[0] ? (
              <Button variant="quiet" size="sm" className="u-hit-target" disabled={disabled} onClick={() => put({ ...when, answers: [...(when.answers ?? []), firstRule(fields[0]!)] })}>{t('addAnswer')}</Button>
            ) : null}
            {remove('answers', t('ruleAnswer'))}
          </span>
        </div>
      ) : null}
      {when.device ? (
        <div className="u-flex u-gap-2 u-items-center u-wrap" role="group" aria-label={t('ruleDevice')}>
          {STEP_DEVICES.map((d) => {
            const on = when.device?.includes(d) ?? false;
            return (
              <label key={d} className="u-label-sm u-flex u-gap-1 u-items-center u-hit-target">
                {/* The last one stays on: a rule for no device would match nobody. */}
                <input type="checkbox" checked={on} disabled={disabled || (on && when.device?.length === 1)}
                  onChange={() => put({ ...when, device: STEP_DEVICES.filter((x) => (x === d ? !on : when.device?.includes(x))) })} />
                {t(`device_${d}`)}
              </label>
            );
          })}
          {remove('device', t('ruleDevice'))}
        </div>
      ) : null}
      {when.utm ? (
        <>
          <label className="u-grid u-gap-1 is-narrow">
            <span className="u-label-sm">{t('flowUtmKey')}</span>
            <input value={when.utm.key} disabled={disabled} onChange={(e) => put({ ...when, utm: { key: e.target.value, value: when.utm?.value ?? '' } }, true)} />
          </label>
          <label className="u-grid u-gap-1 is-narrow">
            <span className="u-label-sm">{t('flowUtmValue')}</span>
            <input value={when.utm.value} disabled={disabled} onChange={(e) => put({ ...when, utm: { key: when.utm?.key ?? '', value: e.target.value } }, true)} />
          </label>
          {remove('utm', t('ruleUtm'))}
        </>
      ) : null}
      {parts.length > 0 && missing.length > 0 ? (
        <select value="" disabled={disabled} aria-label={t('ruleAlsoLabel', { condition: conditionLabel })} onChange={(e) => { const choice = chosen(e.target.value); if (choice) put({ ...when, ...partFor(choice) }); }}>
          <option value="">{t('ruleAlso')}</option>
          {missing.map(option)}
        </select>
      ) : null}
    </>
  );
}
