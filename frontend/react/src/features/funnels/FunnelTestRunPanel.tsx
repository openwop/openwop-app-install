/**
 * Campaign Studio FUN-12 — "Test run": describe one visitor (their link tags, and how
 * each deciding step ends for them) and see the path they would take through the
 * funnel AS SAVED. The server walks it with the live router; this panel only asks and
 * shows. Nothing is recorded, so a Viewer may use it too.
 *
 * Only steps that have an outcome rule get an outcome choice: on any other step the
 * outcome changes nothing, and a control that does nothing is a lie.
 */
import { useCallback, useEffect, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { testRunFunnel, type Funnel, type TestRunResult } from './funnelsClient.js';
import { funnelsErrorText } from './funnelsErrors.js';

type Outcome = 'accepted' | 'declined';
const TAGS = [['source', 'testRunSource'], ['medium', 'testRunMedium'], ['campaign', 'testRunCampaign']] as const;

export function FunnelTestRunPanel({ orgId, funnel }: { orgId: string; funnel: Funnel }): JSX.Element {
  const { t } = useTranslation('funnels');
  const [utm, setUtm] = useState<Record<string, string>>({});
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [result, setResult] = useState<TestRunResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // A saved change makes the shown path a claim about a funnel that no longer exists.
  useEffect(() => { setResult(null); setError(''); }, [funnel.funnelId, funnel.updatedAt]);

  const label = useCallback((stepId: string): string => {
    const step = funnel.steps.find((s) => s.stepId === stepId);
    return step ? step.name || t(`kind_${step.kind}`) : stepId;
  }, [funnel.steps, t]);

  const deciding = funnel.steps.filter((s) => (s.routing ?? []).some((r) => r.when?.outcome !== undefined));

  const run = useCallback(async (): Promise<void> => {
    setBusy(true); setError('');
    try {
      // An outcome chosen for a step that has since lost its rule (or left) is dropped.
      const live = Object.fromEntries(Object.entries(outcomes).filter(([stepId]) => deciding.some((s) => s.stepId === stepId)));
      setResult(await testRunFunnel(orgId, funnel.funnelId, { utm, outcomes: live }));
    } catch (e) {
      setResult(null);
      setError(funnelsErrorText(e, t, 'testRunFailed', 'read'));
    } finally { setBusy(false); }
  }, [orgId, funnel.funnelId, utm, outcomes, deciding, t]);

  const loopStop = result?.end === 'loop' ? result.path.find((p) => p.stepId === result.loopStepId) : undefined;

  return (
    <section className="u-grid u-gap-2">
      <h3 className="u-m-0">{t('testRunHeading')}</h3>
      <p className="u-label-sm muted u-m-0">{t('testRunLede')}</p>
      <div className="u-flex u-gap-2 u-wrap u-items-end">
        {TAGS.map(([key, labelKey]) => (
          <label key={key} className="u-label-sm u-flex-1">{t(labelKey)}
            <input value={utm[key] ?? ''} maxLength={200} onChange={(e) => setUtm((prev) => ({ ...prev, [key]: e.target.value }))} />
          </label>
        ))}
        {deciding.map((s) => (
          <label key={s.stepId} className="u-label-sm u-flex-1">{t('testRunOutcomeFor', { step: label(s.stepId) })}
            <select
              value={outcomes[s.stepId] ?? ''}
              onChange={(e) => setOutcomes((prev) => {
                const { [s.stepId]: _was, ...rest } = prev;
                return e.target.value === 'accepted' || e.target.value === 'declined' ? { ...rest, [s.stepId]: e.target.value } : rest;
              })}
            >
              <option value="">{t('testRunOutcomeNone')}</option>
              <option value="accepted">{t('testRunOutcomeAccepted')}</option>
              <option value="declined">{t('testRunOutcomeDeclined')}</option>
            </select>
          </label>
        ))}
        <Button variant="secondary" disabled={busy} loading={busy} onClick={() => void run()}>{t('testRunRun')}</Button>
      </div>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {result ? (
        <div className="u-grid u-gap-1" role="status">
          {result.path.length > 0 ? (
            <ol className="u-m-0" aria-label={t('testRunPathLabel')}>
              {result.path.map((stop) => (
                <li key={stop.stepId}>
                  {t('testRunStop', { position: stop.position, step: label(stop.stepId) })}
                  {' — '}
                  {stop.arrivedBy === 'rule' ? t('testRunByRule', { rule: stop.rule }) : stop.arrivedBy === 'order' ? t('testRunByOrder') : t('testRunByStart')}
                  {stop.outcome ? `; ${t(`testRunSaid_${stop.outcome}`)}` : ''}
                  {stop.untestedRules ? <span className="muted"> {t('testRunUntested')}</span> : null}
                </li>
              ))}
            </ol>
          ) : null}
          <p className="u-m-0">
            {result.end === 'loop'
              ? t('testRunEnd_loop', { position: loopStop?.position ?? '?', step: label(result.loopStepId ?? '') })
              : t(`testRunEnd_${result.end}`)}
          </p>
        </div>
      ) : null}
    </section>
  );
}
