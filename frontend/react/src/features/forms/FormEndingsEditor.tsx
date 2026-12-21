/**
 * Campaign Studio FRM-03 — author a form's endings: what a visitor sees after
 * submitting, chosen by one of their answers.
 *
 * An ending is a condition on ANY question of the form (the same rules the
 * field-visibility editor offers, typed by the question), a message, and an
 * optional https link the visitor may follow. The first ending that matches
 * wins; with no match the form's own submit message is shown.
 *
 * The server refuses an ending on a missing question, an empty message and a
 * link that is not https. `endingProblem` names the same problems before a save,
 * and adds the ones the server cannot see (a rule its question can never meet).
 */
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import type { FormEnding, FormField } from './formsClient.js';
import { effectiveKey } from './fieldKeys.js';
import { controllerKeyOf, opsFor, takesValue, whenProblem, type FieldWhen } from './FieldWhenEditor.js';

export const MAX_ENDINGS = 10;
export const ENDING_MESSAGE_MAX = 2_000;
type EditorField = Pick<FormField, 'key' | 'label' | 'type' | 'options'>;

/** A link a public form may show: https, with no user name or password. */
export function endingLinkOk(raw: string | undefined): boolean {
  const s = (raw ?? '').trim();
  if (!s) return true;
  try { const u = new URL(s); return u.protocol === 'https:' && !u.username && !u.password && s.length <= 2_000; } catch { return false; }
}

export type EndingProblem = 'controller' | 'operator' | 'option' | 'value' | 'message' | 'link' | 'redirect';
/** Why this ending cannot be saved as it stands, or null. */
export function endingProblem(fields: ReadonlyArray<EditorField>, ending: FormEnding): EndingProblem | null {
  // An ending may depend on any question, so it is judged as a field placed after all of them.
  const rule = whenProblem([...fields, { key: '__ending__', label: '__ending__', type: 'text', when: ending.when }], fields.length);
  if (rule) return rule;
  if (!ending.message.trim() || ending.message.length > ENDING_MESSAGE_MAX) return 'message';
  if (!endingLinkOk(ending.linkUrl)) return 'link';
  return ending.redirect && !ending.linkUrl?.trim() ? 'redirect' : null;
}

/** Endings as the server stores them: trimmed, with an empty link left out. */
export function endingsForSave(endings: ReadonlyArray<FormEnding>): FormEnding[] {
  return endings.map((e) => ({ when: e.when, message: e.message.trim(), ...(e.linkUrl?.trim() ? { linkUrl: e.linkUrl.trim() } : {}), ...(e.redirect && e.linkUrl?.trim() ? { redirect: true } : {}) }));
}

/** Endings after a question's key changed from `oldKey` to `newKey`. */
export function followRename(endings: ReadonlyArray<FormEnding>, oldKey: string, newKey: string): FormEnding[] {
  return endings.map((e) => (controllerKeyOf(e.when) === oldKey ? { ...e, when: { ...e.when, left: `fields.${newKey}` } } : e));
}

const optionsOf = (f: EditorField): string[] => (f.options ?? []).map((o) => o.trim()).filter(Boolean);
const firstRule = (f: EditorField): FieldWhen => {
  const op = opsFor(f.type)[0]!;
  return { type: op, left: `fields.${effectiveKey(f)}`, ...(takesValue(op) ? { right: f.type === 'select' ? optionsOf(f)[0] ?? '' : '' } : {}) };
};

export function FormEndingsEditor({ fields, endings, onChange }: {
  fields: ReadonlyArray<EditorField>;
  endings: ReadonlyArray<FormEnding>;
  onChange: (next: FormEnding[]) => void;
}): JSX.Element {
  const { t } = useTranslation('forms');
  const questions = fields.filter((f) => effectiveKey(f));
  const set = (i: number, patch: Partial<FormEnding>): void => onChange(endings.map((e, j) => (j === i ? { ...e, ...patch } : e)));
  const add = (): void => { const q = questions[0]; if (q) onChange([...endings, { when: firstRule(q), message: '' }]); };

  return (
    <section className="surface-inset u-grid u-gap-2" aria-labelledby="form-endings-heading" data-testid="form-endings">
      <h3 id="form-endings-heading" className="u-m-0 u-text-sm">{t('endingsHeading')}</h3>
      <p className="u-label-sm muted u-m-0">{t('endingsHelp')}</p>
      {endings.map((e, i) => {
        const key = controllerKeyOf(e.when);
        const q = questions.find((f) => effectiveKey(f) === key);
        const ops = q ? opsFor(q.type) : [];
        const problem = endingProblem(fields, e);
        const n = i + 1;
        const right = typeof e.when.right === 'string' ? e.when.right : '';
        return (
          <div key={i} className="surface-card u-p-2 u-grid u-gap-1" data-testid="form-ending">
            <div className="u-flex u-gap-1 u-items-center u-wrap">
              <span className="u-label-sm">{t('endingWhen', { n })}</span>
              <select
                value={q ? key : '__missing__'}
                onChange={(ev) => { const f = questions.find((x) => effectiveKey(x) === ev.target.value); if (f) set(i, { when: firstRule(f) }); }}
                aria-label={t('endingQuestionAria', { n })} aria-invalid={problem === 'controller' || undefined} className="u-w-auto u-min-w-0"
              >
                {q ? null : <option value="__missing__">{t('whenControllerMissing', { key })}</option>}
                {questions.map((f) => <option key={effectiveKey(f)} value={effectiveKey(f)}>{f.label || effectiveKey(f)}</option>)}
              </select>
              {q ? (
                <select
                  value={e.when.type}
                  onChange={(ev) => { const op = ev.target.value as FieldWhen['type']; set(i, { when: { type: op, left: e.when.left, ...(takesValue(op) ? { right } : {}) } }); }}
                  aria-label={t('endingOperatorAria', { n })} aria-invalid={problem === 'operator' || undefined} className="u-w-auto u-min-w-0"
                >
                  {[...ops, ...(ops.includes(e.when.type) ? [] : [e.when.type])].map((op) => <option key={op} value={op}>{t(q.type === 'checkbox' ? `whenOpCheckbox_${op}` : `whenOp_${op}`)}</option>)}
                </select>
              ) : null}
              {q && takesValue(e.when.type) && q.type !== 'checkbox' ? (
                q.type === 'select' ? (
                  <select value={right} onChange={(ev) => set(i, { when: { ...e.when, right: ev.target.value } })} aria-label={t('endingValueAria', { n })} aria-invalid={problem === 'option' || undefined} className="u-w-auto u-min-w-0">
                    {optionsOf(q).includes(right) ? null : <option value={right}>{t('whenOptionMissing')}</option>}
                    {optionsOf(q).map((o) => <option key={o} value={o}>{o}</option>)}
                  </select>
                ) : (
                  <input value={right} onChange={(ev) => set(i, { when: { ...e.when, right: ev.target.value } })} aria-label={t('endingValueAria', { n })} aria-invalid={problem === 'value' || undefined} className="u-w-auto u-min-w-0" />
                )
              ) : null}
              <Button size="sm" variant="quiet" onClick={() => onChange(endings.filter((_, j) => j !== i))} aria-label={t('endingRemoveAria', { n })}>{t('endingRemove')}</Button>
            </div>
            <label className="u-label-sm">{t('endingMessageLabel')}
              <input value={e.message} onChange={(ev) => set(i, { message: ev.target.value })} aria-invalid={problem === 'message' || undefined} />
            </label>
            <label className="u-label-sm">{t('endingLinkLabel')}
              <input type="url" inputMode="url" value={e.linkUrl ?? ''} onChange={(ev) => set(i, { linkUrl: ev.target.value })} placeholder="https://" aria-invalid={problem === 'link' || undefined} />
            </label>
            <label className="u-label-sm">
              <input type="checkbox" checked={e.redirect === true} onChange={(ev) => set(i, { redirect: ev.target.checked })} aria-describedby={`form-ending-redirect-hint-${i}`} data-testid="form-ending-redirect" />
              {' '}{t('endingRedirectLabel')}
            </label>
            <p className="u-label-sm muted u-m-0" id={`form-ending-redirect-hint-${i}`}>{t('endingRedirectHint')}</p>
            {problem ? <p className="u-label-sm u-m-0" role="status" data-testid="form-ending-problem">{t(`endingProblem_${problem}`)}</p> : null}
          </div>
        );
      })}
      <div className="action-bar">
        <Button size="sm" onClick={add} disabled={questions.length === 0 || endings.length >= MAX_ENDINGS}>{t('endingAdd')}</Button>
        {endings.length >= MAX_ENDINGS ? <span className="u-label-sm muted">{t('endingsLimit', { max: MAX_ENDINGS })}</span> : null}
      </div>
    </section>
  );
}
