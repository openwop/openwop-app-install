/**
 * FRM-10 (ADR-1324) — "Where it shows": author the displays of a form.
 *
 * The server refuses the same problems `displayProblem` names; naming them here says
 * so before a save. The limits that protect visitors are stated, not offered as
 * settings (`site/displayRules.ts`).
 */
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import type { DisplayPageRef, FormDisplay } from './formsClient.js';

export const MAX_DISPLAYS = 5;
const MAX_PAGES = 50;
const MAX_LABEL = 60;
const DEFAULT_EVERY_DAYS = 30;
const KINDS = ['popup', 'slide-in', 'bar'] as const;
const TRIGGERS = ['delay', 'scroll', 'leave', 'button'] as const;

export type DisplayProblem = 'pages' | 'tooManyPages' | 'seconds' | 'percent' | 'label' | 'everyDays';
const within = (n: number, min: number, max: number): boolean => Number.isInteger(n) && n >= min && n <= max;

/** Why this display cannot be saved as it stands, or null. */
export function displayProblem(d: FormDisplay): DisplayProblem | null {
  if ('pageIds' in d.pages) {
    if (d.pages.pageIds.length === 0 && d.enabled) return 'pages';
    if (d.pages.pageIds.length > MAX_PAGES) return 'tooManyPages';
  }
  if (d.trigger.kind === 'delay' && !within(d.trigger.seconds, 5, 120)) return 'seconds';
  if (d.trigger.kind === 'scroll' && !within(d.trigger.percent, 10, 90)) return 'percent';
  if (d.trigger.kind === 'button' && (!d.trigger.label.trim() || d.trigger.label.trim().length > MAX_LABEL)) return 'label';
  return within(d.everyDays, 1, 365) ? null : 'everyDays';
}

/** Ids are made here so a display keeps its id from its first save on: it is what a
 *  visitor's browser remembers. */
const newId = (): string => `d-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
/** An emptied number box is NaN, which `displayProblem` refuses; never a silent 0. */
const num = (v: string): number => (v.trim() === '' ? Number.NaN : Number(v));
const shown = (n: number): number | '' => (Number.isNaN(n) ? '' : n);

function defaultTrigger(kind: (typeof TRIGGERS)[number], label: string): FormDisplay['trigger'] {
  switch (kind) {
    case 'delay': return { kind, seconds: 15 };
    case 'scroll': return { kind, percent: 50 };
    case 'leave': return { kind };
    case 'button': return { kind, label };
  }
}

export function FormDisplaysEditor({ displays, pages, formTitle, onChange }: {
  displays: readonly FormDisplay[];
  /** This org's pages; `null` while loading, `'failed'` when they could not be read. */
  pages: readonly DisplayPageRef[] | null | 'failed';
  formTitle: string;
  onChange: (next: FormDisplay[]) => void;
}): JSX.Element {
  const { t } = useTranslation('forms');
  const set = (i: number, patch: Partial<FormDisplay>): void => onChange(displays.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const add = (): void => onChange([...displays, { displayId: newId(), enabled: false, as: 'popup', pages: { all: true }, trigger: { kind: 'delay', seconds: 15 }, audience: 'everyone', everyDays: DEFAULT_EVERY_DAYS }]);

  return (
    <section className="surface-inset u-grid u-gap-2" aria-labelledby="form-displays-heading" data-testid="form-displays">
      <h3 id="form-displays-heading" className="u-m-0 u-text-sm">{t('displaysHeading')}</h3>
      <p className="u-label-sm muted u-m-0">{t('displaysHelp')}</p>
      <p className="u-label-sm muted u-m-0">{t('displaysReach')}</p>
      {displays.map((d, i) => {
        const n = i + 1;
        const problem = displayProblem(d);
        const chosen = 'pageIds' in d.pages ? d.pages.pageIds : null;
        const list = Array.isArray(pages) ? (pages as readonly DisplayPageRef[]) : null;
        const gone = list && chosen ? chosen.filter((id) => !list.some((p) => p.pageId === id)).length : 0;
        const { trigger } = d;
        return (
          <fieldset key={d.displayId} className="surface-card u-p-2 u-grid u-gap-2 u-m-0" data-testid="form-display">
            <legend className="u-label-sm">{t('displayLegend', { n })}</legend>
            <label className="u-label-sm">
              <input type="checkbox" checked={d.enabled} onChange={(e) => set(i, { enabled: e.target.checked })} />{' '}{t('displayEnabled')}
            </label>
            <label className="u-label-sm">{t('displayAs')}
              <select value={d.as} onChange={(e) => { const as = KINDS.find((k) => k === e.target.value); if (as) set(i, { as }); }}>
                {KINDS.map((k) => <option key={k} value={k}>{t(`displayAs_${k}`)}</option>)}
              </select>
            </label>
            <label className="u-label-sm">{t('displayTrigger')}
              <select value={trigger.kind} onChange={(e) => { const k = TRIGGERS.find((x) => x === e.target.value); if (k) set(i, { trigger: defaultTrigger(k, formTitle.trim().slice(0, MAX_LABEL)), ...(within(d.everyDays, 1, 365) ? {} : { everyDays: DEFAULT_EVERY_DAYS }) }); }}>
                {TRIGGERS.map((k) => <option key={k} value={k}>{t(`displayTrigger_${k}`)}</option>)}
              </select>
            </label>
            {trigger.kind === 'delay' ? (
              <label className="u-label-sm">{t('displaySeconds')}
                <input type="number" min={5} max={120} step={1} value={shown(trigger.seconds)} aria-invalid={problem === 'seconds' || undefined} onChange={(e) => set(i, { trigger: { kind: 'delay', seconds: num(e.target.value) } })} />
              </label>
            ) : trigger.kind === 'scroll' ? (
              <label className="u-label-sm">{t('displayPercent')}
                <input type="number" min={10} max={90} step={1} value={shown(trigger.percent)} aria-invalid={problem === 'percent' || undefined} onChange={(e) => set(i, { trigger: { kind: 'scroll', percent: num(e.target.value) } })} />
              </label>
            ) : trigger.kind === 'button' ? (
              <label className="u-label-sm">{t('displayButtonLabel')}
                <input value={trigger.label} aria-invalid={problem === 'label' || undefined} onChange={(e) => set(i, { trigger: { kind: 'button', label: e.target.value } })} />
              </label>
            ) : <p className="u-label-sm muted u-m-0">{t('displayLeaveHint')}</p>}
            <label className="u-label-sm">{t('displayPages')}
              <select value={chosen ? 'some' : 'all'} onChange={(e) => set(i, { pages: e.target.value === 'all' ? { all: true } : { pageIds: [] } })}>
                <option value="all">{t('displayPagesAll')}</option>
                <option value="some">{t('displayPagesSome')}</option>
              </select>
            </label>
            {chosen ? (
              pages === 'failed' ? <p className="u-label-sm u-m-0" role="alert">{t('displayPagesFailed')}</p>
                : list === null ? <p className="u-label-sm muted u-m-0" role="status">{t('common:loading')}</p>
                  : list.length === 0 ? <p className="u-label-sm muted u-m-0">{t('displayPagesNone')}</p>
                    : (
                      <div role="group" aria-label={t('displayPagesAria', { n })} className="u-grid u-gap-1">
                        {list.map((p) => (
                          <label key={p.pageId} className="u-label-sm">
                            <input
                              type="checkbox" checked={chosen.includes(p.pageId)}
                              onChange={(e) => set(i, { pages: { pageIds: e.target.checked ? [...chosen, p.pageId] : chosen.filter((id) => id !== p.pageId) } })}
                            />{' '}{p.title}
                          </label>
                        ))}
                      </div>
                    )
            ) : null}
            {gone > 0 ? <p className="u-label-sm muted u-m-0">{t('displayPagesGone', { count: gone })}</p> : null}
            <label className="u-label-sm">{t('displayAudience')}
              <select value={d.audience} onChange={(e) => set(i, { audience: e.target.value === 'returning' ? 'returning' : 'everyone' })}>
                <option value="everyone">{t('displayAudience_everyone')}</option>
                <option value="returning">{t('displayAudience_returning')}</option>
              </select>
            </label>
            {d.audience === 'returning' ? <p className="u-label-sm muted u-m-0">{t('displayReturningHint')}</p> : null}
            {trigger.kind === 'button' ? null : (
              <label className="u-label-sm">{t('displayEveryDays')}
                <input type="number" min={1} max={365} step={1} value={shown(d.everyDays)} aria-invalid={problem === 'everyDays' || undefined} onChange={(e) => set(i, { everyDays: num(e.target.value) })} />
              </label>
            )}
            {!d.enabled && chosen?.length === 0 ? <p className="u-label-sm u-m-0" role="status">{t('displayOffNoPage')}</p> : null}
            {problem ? <p className="u-label-sm u-m-0" role="status" data-testid="form-display-problem">{t(`displayProblem_${problem}`)}</p> : null}
            <div className="action-bar">
              <Button size="sm" variant="quiet" aria-label={t('displayRemoveAria', { n })} onClick={() => onChange(displays.filter((_, j) => j !== i))}>{t('displayRemove')}</Button>
            </div>
          </fieldset>
        );
      })}
      <div className="action-bar">
        <Button size="sm" onClick={add} disabled={displays.length >= MAX_DISPLAYS}>{t('displayAdd')}</Button>
        {displays.length >= MAX_DISPLAYS ? <span className="u-label-sm muted">{t('displaysLimit', { max: MAX_DISPLAYS })}</span> : null}
      </div>
    </section>
  );
}
