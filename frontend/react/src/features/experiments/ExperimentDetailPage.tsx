/**
 * One experiment (ADR 0949 P2b), at its own URL (`/experiments/:id?org=`).
 *
 *   draft     → the plan builder (live sample size from the power calculator),
 *               save, and LOCK (a confirm: after it nothing in the plan moves);
 *   locked    → launch (a confirm: it changes what visitors see) or delete;
 *   running   → stop / abandon, and the results;
 *   stopped   → abandon, and the results.
 *
 * Results use Decide vocabulary only: a verdict, an always-valid range per arm
 * and the gates that must be met before any call. There is no "significant"
 * flag anywhere. A legacy test is read-only here and links to where it lives.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { SkeletonRows } from '../../ui/Skeleton.js';
import { confirm } from '../../ui/confirm.js';
import { toast } from '../../ui/toast.js';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { useFormat } from '../../i18n/useFormat.js';
import { listPages, listVersions } from '../cms/cmsClient.js';
import {
  ExperimentsRequestError, deleteExperiment, feasibilityEstimate, getExperiment, getGates, getResults, lockPlan, measuredTraffic, powerCalc, reallocate, transition, updateExperiment,
  type DecideResults, type Experiment, type ExperimentRationale, type Feasibility, type MeasuredTraffic, type OptimizeConfig, type OptimizeResults, type PlanGuardrail, type PlanInput,
} from './experimentsClient.js';
import { armOutcome, isLoss, relativeLift, winnerFigures } from './resultReading.js';
import { ExperimentStatusChip } from './ExperimentStatusChip.js';
import { OptimizeConfigForm, OptimizeResultsPanel } from './OptimizePanel.js';
import { GoalField } from './GoalField.js';
import { HypothesisForm, missingHypothesis } from './HypothesisForm.js';
import { GateChecklist, type GateReport } from './GateChecklist.js';

/** The plan form holds percentages as the user types them. */
interface PlanForm { metric: string; baselinePct: string; mdePts: string; alpha: string; power: string; fdrQ: string; minDays: string; maxDays: string }

const DEFAULT_FORM: PlanForm = { metric: 'conversion', baselinePct: '10', mdePts: '2', alpha: '0.05', power: '0.8', fdrQ: '0.05', minDays: '7', maxDays: '30' };

/** A rate as an editable percentage, rounded off float noise (0.1 → 10, not 10.000000000000002). */
const asPct = (r: number): number => Math.round(r * 1e6) / 1e4;

function formFromPlan(p: PlanInput | undefined): PlanForm {
  if (!p) return DEFAULT_FORM;
  return {
    metric: p.primaryMetric.name, baselinePct: String(asPct(p.baselineRate)), mdePts: String(asPct(p.mde)),
    alpha: String(p.alpha), power: String(p.power), fdrQ: String(p.fdrQ), minDays: String(p.minDays), maxDays: String(p.maxDays),
  };
}

/** The form can remove a guardrail but not add or edit one, so the plan's own are passed
 *  through: a save replaces the whole plan, and leaving them out erases limits set by the API. */
function planFromForm(f: PlanForm, guardrails: PlanGuardrail[]): PlanInput {
  return {
    primaryMetric: { kind: 'conversion', name: f.metric.trim() || 'conversion' }, guardrails,
    baselineRate: Number(f.baselinePct) / 100, mde: Number(f.mdePts) / 100,
    alpha: Number(f.alpha), power: Number(f.power), fdrQ: Number(f.fdrQ),
    minDays: Number(f.minDays), maxDays: Number(f.maxDays),
  };
}

export function ExperimentDetailPage(): JSX.Element {
  const { t } = useTranslation('experiments');
  const { t: tc } = useTranslation('common');
  const fmt = useFormat();
  const { experimentId = '' } = useParams();
  const [searchParams] = useSearchParams();
  const orgId = searchParams.get('org') ?? '';
  const access = useFeatureAccess('experiments');

  const [exp, setExp] = useState<Experiment | null | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [allResults, setResults] = useState<DecideResults | OptimizeResults | null>(null);
  // Decide and Optimize results never share a view (ADR 0949 D2).
  const results = allResults && allResults.mode === 'decide' ? allResults : null;
  const optimizeResults = allResults && allResults.mode === 'optimize' ? allResults : null;
  const [resultsError, setResultsError] = useState<string | null>(null);
  /** ADR 0950 P0 — the promotion gates (Decide only); `failed` when unreadable. */
  const [gates, setGates] = useState<GateReport | 'failed' | null>(null);
  const [form, setForm] = useState<PlanForm>(DEFAULT_FORM);
  /** The plan's guardrails less the ones the person removed; like the fields, not stored until a save or a lock. */
  const [guardrails, setGuardrails] = useState<PlanGuardrail[]>([]);
  /** Guardrail metrics the server refused because this page or step cannot count them. */
  const [refused, setRefused] = useState<readonly string[]>([]);
  const guardrailsRef = useRef<HTMLDivElement>(null);
  /** The live sample size: a number, `invalid` (the server refused the inputs) or `failed` (it could not be reached). */
  const [sample, setSample] = useState<number | 'invalid' | 'failed' | null>(null);
  const [busy, setBusy] = useState(false);
  /** What each arm's `ref` shows, in words (a version or a page title); a ref
   *  the lookup could not name falls back to the id. */
  const [refLabels, setRefLabels] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    if (!orgId || !experimentId) { setExp(null); return; }
    setLoadFailed(false);
    try {
      const e = await getExperiment(orgId, experimentId);
      setExp(e);
      setForm(formFromPlan(e.plan ?? e.planDraft));
      setGuardrails((e.plan ?? e.planDraft)?.guardrails ?? []);
      setRefused([]);
      if (e.startedAt && !e.legacy) {
        try { setResults(await getResults(orgId, experimentId)); setResultsError(null); }
        catch (err) { setResultsError(err instanceof Error ? err.message : t('resultsFailed')); }
        if (e.mode === 'decide') setGates(await getGates(orgId, experimentId).catch((): 'failed' => 'failed'));
      }
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404) setExp(null); else { setExp(undefined); setLoadFailed(true); }
    }
  }, [orgId, experimentId, t]);
  useEffect(() => { if (access.enabled) void load(); }, [access.enabled, load]);
  const kind = exp?.surface.kind;
  const target = exp?.surface.ref;
  useEffect(() => {
    if (!kind || !target || !orgId) return;
    const name = (pairs: Array<[string, string]>): void => setRefLabels(Object.fromEntries(pairs));
    if (kind === 'cms.page') {
      void listVersions(orgId, target).then((vs) => name(vs.map((v) => [v.versionId, t('versionOption', { n: fmt.number(v.version), title: v.snapshot.title })])), () => undefined);
    } else {
      void listPages(orgId).then((ps) => name(ps.map((p) => [p.pageId, p.title])), () => undefined);
    }
  }, [kind, target, orgId, t, fmt]);

  // Live sample size while the plan is being edited (a pure server calculation).
  const isOptimize = exp?.mode === 'optimize';
  const editable = !!exp && !exp.legacy && !isOptimize && exp.status === 'draft' && !exp.plan;
  const armCount = exp?.arms.length ?? 0;
  const storedGuardrails = (exp?.plan ?? exp?.planDraft)?.guardrails ?? [];
  const blocking = guardrails.map((g) => g.metric.name).filter((m) => refused.includes(m));
  const blockedText = blocking.length > 0 ? t('guardrailsRefused', { metrics: blocking.join(', ') }) : '';
  const hypothesisMissing = exp ? missingHypothesis(exp) : [];
  useEffect(() => {
    if (!editable || !orgId) return;
    const p = planFromForm(form, []); // only the numbers are read
    const timer = setTimeout(() => {
      void powerCalc(orgId, { baselineRate: p.baselineRate, mde: p.mde, alpha: p.alpha, power: p.power, fdrQ: p.fdrQ, arms: armCount })
        .then(setSample, (err: unknown) => setSample(err instanceof ExperimentsRequestError && err.status === 400 ? 'invalid' : 'failed'));
    }, 300);
    return () => clearTimeout(timer);
  }, [editable, orgId, form, armCount]);

  // EXP-15 — with a daily visitor figure, how long the plan would take. The figure is a
  // planning aid: it is not saved with the plan, and nothing here blocks the lock.
  const [daily, setDaily] = useState('');
  const [feasibility, setFeasibility] = useState<Feasibility | 'failed' | null>(null);
  const dailyUnits = /^\d+(\.\d+)?$/.test(daily.trim()) && Number(daily) > 0 ? Number(daily) : null;
  useEffect(() => {
    if (!editable || !orgId || dailyUnits === null) { setFeasibility(null); return; }
    const p = planFromForm(form, []); // only the numbers are read
    let live = true;
    const timer = setTimeout(() => {
      void feasibilityEstimate(orgId, { baselineRate: p.baselineRate, mde: p.mde, alpha: p.alpha, power: p.power, fdrQ: p.fdrQ, arms: armCount, dailyUnits })
        .then((f) => { if (live) setFeasibility(f); }, (err: unknown) => { if (live) setFeasibility(err instanceof ExperimentsRequestError && err.status === 400 ? null : 'failed'); });
    }, 300);
    return () => { live = false; clearTimeout(timer); };
  }, [editable, orgId, form, armCount, dailyUnits]);

  // EXP-05 — the page's own measured traffic, offered as that figure. A reading only:
  // a failed read, an older host, or a workspace without Analytics offers nothing, and
  // the field above still takes a typed figure.
  const [traffic, setTraffic] = useState<MeasuredTraffic | null>(null);
  useEffect(() => {
    if (!editable || !orgId || !experimentId) { setTraffic(null); return; }
    let live = true;
    void measuredTraffic(orgId, experimentId).then((m) => { if (live) setTraffic(m); }, () => { if (live) setTraffic(null); });
    return () => { live = false; };
  }, [editable, orgId, experimentId]);

  const act = useCallback(async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast.success(ok); await load(); }
    catch (e) {
      // Said beside the limits, where it can be acted on, and kept until it is.
      if (e instanceof ExperimentsRequestError && e.reason === 'unsupported_metric' && e.metrics.length > 0) setRefused(e.metrics);
      else toast.error(e instanceof Error ? e.message : t('actionFailed'));
    } finally { setBusy(false); }
  }, [load, t]);

  const saveConfig = (config: OptimizeConfig): void => { void act(() => updateExperiment(orgId, experimentId, { optimize: config }), t('configSaved')); };
  const reallocateNow = async (): Promise<void> => {
    setBusy(true);
    try {
      const r = await reallocate(orgId, experimentId);
      toast.success(r.outcome === 'appended' ? t('reallocated', { epoch: fmt.number(r.epoch) }) : r.outcome === 'too_soon' ? t('reallocateTooSoon') : t('reallocateExisting'));
      await load();
    } catch (e) { toast.error(e instanceof Error ? e.message : t('actionFailed')); }
    finally { setBusy(false); }
  };
  const saveHypothesis = (hypothesis: string, rationale: ExperimentRationale): void => { void act(() => updateExperiment(orgId, experimentId, { hypothesis, rationale }), t('hypothesisSaved')); };
  const savePlan = (): void => { void act(() => updateExperiment(orgId, experimentId, { plan: planFromForm(form, guardrails) }), t('planSaved')); };
  const removeGuardrail = async (name: string): Promise<void> => {
    if (!(await confirm({ title: t('guardrailRemoveTitle', { metric: name }), body: t('guardrailRemoveBody'), confirmLabel: t('guardrailRemove') }))) return;
    setGuardrails((gs) => gs.filter((g) => g.metric.name !== name));
    guardrailsRef.current?.focus(); // its button is gone
  };
  const lock = async (): Promise<void> => {
    if (!(await confirm({ title: t('lockConfirmTitle'), body: t('lockConfirmBody'), confirmLabel: t('lockPlan') }))) return;
    void act(() => lockPlan(orgId, experimentId, planFromForm(form, guardrails)), t('planLocked'));
  };
  const launch = async (): Promise<void> => {
    if (!(await confirm({ title: t('launchConfirmTitle'), body: t('launchConfirmBody'), confirmLabel: t('launch') }))) return;
    void act(() => transition(orgId, experimentId, 'launch'), t('launched'));
  };
  const stopIt = async (): Promise<void> => {
    if (!(await confirm({ title: t('stopConfirmTitle'), body: t('stopConfirmBody'), confirmLabel: t('stop') }))) return;
    void act(() => transition(orgId, experimentId, 'stop'), t('stopped'));
  };
  const abandonIt = async (): Promise<void> => {
    if (!(await confirm({ title: t('abandonConfirmTitle'), body: t('abandonConfirmBody'), confirmLabel: t('abandon'), danger: true }))) return;
    void act(() => transition(orgId, experimentId, 'abandon'), t('abandoned'));
  };
  const remove = async (): Promise<void> => {
    if (!(await confirm({ title: t('deleteConfirmTitle'), confirmLabel: t('delete'), danger: true }))) return;
    setBusy(true);
    try { await deleteExperiment(orgId, experimentId); toast.success(t('deleted')); setExp(null); }
    catch (e) { toast.error(e instanceof Error ? e.message : t('actionFailed')); }
    finally { setBusy(false); }
  };

  const back = <Link to={`/experiments${orgId ? `?org=${encodeURIComponent(orgId)}` : ''}`}>{t('backToList')}</Link>;
  const pct = useCallback((r: number) => fmt.percent(r, { maximumFractionDigits: 2 }), [fmt]);
  const pts = useCallback((d: number) => `${d >= 0 ? '+' : ''}${fmt.number(d * 100, { maximumFractionDigits: 2 })}`, [fmt]);
  const rel = useCallback((d: number) => `${d > 0 ? '+' : ''}${fmt.percent(d, { maximumFractionDigits: 1 })}`, [fmt]);
  const verdictText = useMemo(() => {
    if (!results) return '';
    const v = results.verdict;
    // EXP-08 — the original winning is a loss for the test, and is said so.
    if (v.kind === 'winner') return isLoss(results) ? t('verdict_loss', { arm: v.arm }) : t('verdict_winner', { arm: v.arm });
    if (v.kind === 'insufficient_data') return t(`verdict_insufficient_${v.reason ?? 'no_units'}`);
    return t(`verdict_${v.kind}`);
  }, [results, t]);

  if (access.loading || exp === undefined && !loadFailed) {
    return <section className="u-grid u-gap-4"><PageHeader eyebrow={t('eyebrow')} title={t('loading')} /><SkeletonRows rows={4} columns={['40%', '20%', '20%', '20%']} /></section>;
  }
  if (!access.enabled) {
    return <section className="u-grid u-gap-4"><PageHeader eyebrow={t('eyebrow')} title={t('title')} /><StateCard title={t('notEnabledTitle')} body={t('notEnabledBody')} /></section>;
  }
  if (loadFailed) {
    return <section className="u-grid u-gap-4">{back}<StateCard announce title={tc('loadFailedTitle')} body={tc('loadFailedBody')} action={<Button variant="secondary" onClick={() => void load()}>{tc('retry')}</Button>} /></section>;
  }
  if (exp === null || exp === undefined) {
    return <section className="u-grid u-gap-4">{back}<StateCard title={t('notFoundTitle')} body={t('notFoundBody')} /></section>;
  }

  const field = (k: keyof PlanForm, label: string, help?: string): JSX.Element => (
    <label className="u-grid u-gap-1">
      <span className="u-label-sm">{label}</span>
      <input inputMode="decimal" value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} disabled={!editable} />
      {help ? <span className="u-label-sm muted">{help}</span> : null}
    </label>
  );

  // The board leads a finished test with its answer; a running or draft test keeps
  // its plan first and its numbers last.
  const finished = (['stopped', 'concluded', 'promoting', 'promoted', 'rolled_back'] as const).some((s) => s === exp.status);
  const figures = results ? winnerFigures(results) : null;
  const resultsCard = results ? (
        <div className="surface-card u-p-4 u-grid u-gap-2">
          <span className="action-bar">
            <h2 className="u-m-0">{t('resultsTitle')}</h2>
            <Button variant="quiet" disabled={busy} onClick={() => void load()}>{t('refreshResults')}</Button>
          </span>
          {/* EXP-06 — the plan or the split was changed after it was locked, outside
              this screen. The verdict below was computed against the changed plan. */}
          {results.planIntegrity === 'changed' ? <div data-testid="plan-changed"><Notice variant="error">{t('planChangedNotice')}</Notice></div> : null}
          {results.verdict.kind === 'srm_halt' ? <Notice variant="warning">{t('srmHaltNotice')}</Notice> : null}
          {results.coverage.status === 'partial' ? <Notice variant="warning">{t('coverageNotice')}</Notice> : null}
          <p className="u-m-0"><strong>{t('verdictLabel')}</strong> {verdictText}</p>
          {figures ? (
            <p className="u-m-0" data-testid="verdict-figures">
              {figures.range
                ? t('verdictFiguresRange', { rate: pct(figures.rate), control: pct(figures.controlRate), lo: pts(figures.range[0]), hi: pts(figures.range[1]) })
                : t('verdictFigures', { rate: pct(figures.rate), control: pct(figures.controlRate) })}
            </p>
          ) : null}
          <p className="u-label-sm muted u-m-0">
            {t('gatesLine', { days: fmt.number(results.gates.daysElapsed), minDays: fmt.number(results.gates.minDays), smallest: fmt.number(results.gates.smallestArm), minSample: fmt.number(results.gates.minSamplePerArm) })}
          </p>
          <table className="data-table">
            <caption>{t('captionResults')}</caption>
            <thead><tr>
              <th scope="col">{t('colArm')}</th><th scope="col">{t('colVisitors')}</th><th scope="col">{t('colConversions')}</th>
              <th scope="col">{t('colRate')}</th><th scope="col">{t('colLift')}</th><th scope="col">{t('colRelative')}</th><th scope="col">{t('colRange')}</th>
              {results.verdict.kind === 'winner' ? <th scope="col">{t('colOutcome')}</th> : null}
            </tr></thead>
            <tbody>{results.arms.map((a, i) => (
              <tr key={a.key}>
                <td>{a.key}{i === 0 ? ` (${t('control')})` : ''}</td>
                <td>{fmt.number(a.units)}</td>
                <td>{fmt.number(a.conversions)}</td>
                <td>{pct(a.rate)}</td>
                <td>{a.delta !== undefined ? t('liftPts', { v: pts(a.delta) }) : '—'}</td>
                <td>{(() => { const lift = relativeLift(a, results.arms[0]); return lift === null ? '—' : rel(lift); })()}</td>
                <td>{a.confidenceSequence && Number.isFinite(a.confidenceSequence[0]) ? t('rangePts', { lo: pts(a.confidenceSequence[0]), hi: pts(a.confidenceSequence[1]) }) : '—'}</td>
                {results.verdict.kind === 'winner' ? <td>{(() => {
                  const outcome = armOutcome(results, i);
                  if (outcome === 'winner') return <span className="chip chip--success">{t('outcomeWinner')}</span>;
                  return outcome === 'lost' ? <span className="chip chip--danger">{t('outcomeLost')}</span> : '—';
                })()}</td> : null}
              </tr>
            ))}</tbody>
          </table>
          <p className="u-label-sm muted u-m-0">{t('rangeHelp', { level: fmt.percent(1 - (exp.plan?.alpha ?? 0.05)) })}</p>
          <p className="u-label-sm muted u-m-0">{t('relativeHelp')}</p>
          <p className="u-label-sm muted u-m-0">{t('computedAt', { when: fmt.dateTime(results.computedAt) })}</p>
        </div>
  ) : null;

  // ADR 1377 — a rollback that waits for a draft, or that a change to the page has overtaken.
  const held = exp.promotion?.rollbackHeld;
  const heldNote = held ? (
    <span data-testid="experiment-rollback-held">
      {t(held.changed ? 'rollbackHeldChanged' : 'rollbackHeld', { when: fmt.dateTime(held.at) })}{' '}
      <Link to={`/cms/p/${encodeURIComponent(exp.orgId)}/${encodeURIComponent(held.pageId)}`}>{t(held.changed ? 'rollbackHeldPageLink' : 'rollbackHeldLink')}</Link>
    </span>
  ) : null;

  return (
    <section className="u-grid u-gap-4">
      {back}
      <PageHeader eyebrow={t('eyebrow')} title={exp.name} lede={exp.hypothesis || undefined} />
      <div className="action-bar">
        <ExperimentStatusChip experiment={exp} />
        <span className="chip">{t(exp.surface.kind === 'funnel.step' ? 'surfaceFunnelStep' : 'surfaceCmsPage')}</span>
      </div>

      {exp.legacy ? <Notice variant="info">{t('legacyNotice')}</Notice> : null}
      {held && !held.changed ? <Notice variant="warning">{heldNote}</Notice> : null}
      {held?.changed ? <Notice variant="warning" dismissLabel={t('rollbackHeldDismiss')} onDismiss={() => { if (!busy) void act(() => transition(orgId, experimentId, 'dismiss-rollback-note'), t('rollbackHeldDismissed')); }}>{heldNote}</Notice> : null}

      {finished ? resultsCard : null}

      <div className="surface-card u-p-4 u-grid u-gap-2">
        <h2 className="u-m-0">{t('armsTitle')}</h2>
        <table className="data-table">
          <caption className="sr-only">{t('armsTitle')}</caption>
          <thead><tr><th scope="col">{t('colArm')}</th><th scope="col">{t('colContent')}</th><th scope="col">{t('colWeight')}</th></tr></thead>
          <tbody>{exp.arms.map((a, i) => (
            <tr key={a.key}><td>{a.key}{i === 0 ? ` (${t('control')})` : ''}</td><td>{a.ref ? (refLabels[a.ref] ?? <code>{a.ref}</code>) : t('liveContent')}</td><td>{fmt.percent(a.weight / 100)}</td></tr>
          ))}</tbody>
        </table>
      </div>

      {/* Remount on every server change, so the form never shows stale settings. */}
      {!exp.legacy && isOptimize ? <OptimizeConfigForm key={exp.updatedAt} experiment={exp} busy={busy} onSaveConfig={saveConfig} /> : null}

      {/* EXP-01 — remounted on every server change, like the config form above. */}
      {!exp.legacy && !isOptimize ? <HypothesisForm key={`h:${exp.updatedAt}`} experiment={exp} editable={editable} busy={busy} onSave={saveHypothesis} /> : null}

      {!exp.legacy && !isOptimize ? (
        <form className="surface-card u-p-4 surface-form" aria-label={t('planTitle')} onSubmit={(e) => { e.preventDefault(); savePlan(); }}>
          <h2 className="u-m-0">{t('planTitle')}</h2>
          {exp.plan ? <p className="u-label-sm muted u-m-0">{t('planLockedAt', { when: fmt.dateTime(exp.plan.lockedAt) })}</p> : <p className="u-label-sm muted u-m-0">{t('planLede')}</p>}
          <GoalField label={t('fieldMetric')} value={form.metric} onChange={(metric) => setForm({ ...form, metric })} disabled={!editable} surfaceKind={exp.surface.kind} />
          {field('baselinePct', t('fieldBaseline'), t('fieldBaselineHelp'))}
          {field('mdePts', t('fieldMde'), t('fieldMdeHelp'))}
          {field('alpha', t('fieldAlpha'))}
          {field('power', t('fieldPower'))}
          {field('fdrQ', t('fieldFdr'), t('fieldFdrHelp'))}
          {field('minDays', t('fieldMinDays'), t('fieldMinDaysHelp'))}
          {field('maxDays', t('fieldMaxDays'))}
          {storedGuardrails.length > 0 ? (
            <div ref={guardrailsRef} tabIndex={-1} className="u-grid u-gap-1" role="group" aria-label={t('guardrailsTitle')} data-testid="plan-guardrails">
              <h3 className="u-label-sm u-m-0">{t('guardrailsTitle')}</h3>
              {guardrails.length > 0 ? (
                <ul className="u-m-0 list-plain u-grid u-gap-1">
                  {guardrails.map((g) => (
                    <li key={g.metric.name} className="u-flex u-items-center u-gap-2 u-wrap">
                      <span>{t(g.direction === 'up_is_bad' ? 'guardrailUp' : 'guardrailDown', { metric: g.metric.name, points: fmt.number(asPct(g.niMargin)) })}</span>
                      {editable ? <Button type="button" variant="quiet" disabled={busy} aria-label={t('guardrailRemoveNamed', { metric: g.metric.name })} onClick={() => void removeGuardrail(g.metric.name)}>{t('guardrailRemove')}</Button> : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {editable ? <p className="u-label-sm muted u-m-0">{t(guardrails.length < storedGuardrails.length ? 'guardrailsRemovedPending' : 'guardrailsReadOnly')}</p> : null}
              {blockedText ? <Notice variant="error" announce={blockedText}>{blockedText}</Notice> : null}
            </div>
          ) : null}
          <p className="u-m-0" aria-live="polite">
            {exp.plan
              ? t('sampleLocked', { n: fmt.number(exp.plan.minSamplePerArm) })
              : typeof sample === 'number' ? t('sampleNeeded', { n: fmt.number(sample) }) : sample === 'failed' ? t('sampleFailed') : sample === 'invalid' ? t('sampleInvalid') : ''}
          </p>
          {editable ? (
            <label className="u-grid u-gap-1">
              <span className="u-label-sm">{t('fieldDailyVisitors')}</span>
              <input inputMode="decimal" value={daily} onChange={(e) => setDaily(e.target.value)} />
              <span className="u-label-sm muted">{t('fieldDailyVisitorsHelp')}</span>
            </label>
          ) : null}
          {editable && traffic?.available ? (
            <div className="u-flex u-flex-col u-gap-1" data-testid="measured-traffic">
              <p className="u-m-0">{t('measuredTraffic', { count: traffic.days, daily: fmt.number(traffic.dailyUnits), units: fmt.number(traffic.units) })}</p>
              <p className="u-m-0 u-label-sm muted">{t('measuredTrafficNote')}</p>
              <span className="action-bar">
                <Button type="button" variant="secondary" disabled={daily.trim() === String(traffic.dailyUnits)} onClick={() => setDaily(String(traffic.dailyUnits))}>{t('useMeasuredTraffic')}</Button>
              </span>
            </div>
          ) : null}
          {editable && traffic && !traffic.available && traffic.reason === 'no_visitors' ? (
            <p className="u-m-0 u-label-sm muted" data-testid="measured-traffic-none">{t('measuredTrafficNone')}</p>
          ) : null}
          {editable && feasibility === 'failed' ? <p className="u-m-0 muted" data-testid="feasibility-failed">{t('feasibilityFailed')}</p> : null}
          {editable && feasibility && feasibility !== 'failed' ? (
            <div data-testid="feasibility" data-verdict={feasibility.verdict}>
              <Notice variant={feasibility.verdict === 'feasible' ? 'info' : 'warning'}>
                {t(`feasibility_${feasibility.advice}`, { count: feasibility.days, daily: fmt.number(feasibility.dailyUnits), needed: fmt.number(feasibility.needed) })}
              </Notice>
            </div>
          ) : null}
          {editable ? (
            <span className="action-bar">
              <Button type="submit" variant="secondary" disabled={busy}>{t('savePlan')}</Button>
              <Button type="button" variant="primary" disabled={busy || typeof sample !== 'number' || hypothesisMissing.length > 0} onClick={() => void lock()}>{t('lockPlan')}</Button>
            </span>
          ) : null}
          {editable && hypothesisMissing.length > 0 ? (
            <p className="u-label-sm muted u-m-0" data-testid="lock-needs-hypothesis">{t('lockNeedsHypothesis', { fields: hypothesisMissing.map((k) => t(`hypothesisField_${k}`)).join(', ') })}</p>
          ) : null}
        </form>
      ) : null}

      {!exp.legacy ? (
        <span className="action-bar">
          {exp.status === 'draft' && (exp.plan || (isOptimize && exp.optimize)) ? <Button variant="primary" disabled={busy} onClick={() => void launch()}>{t('launch')}</Button> : null}
          {exp.status === 'draft' && !exp.startedAt ? <Button variant="quiet" disabled={busy} onClick={() => void remove()}>{t('delete')}</Button> : null}
          {exp.status === 'running' ? <Button variant="secondary" disabled={busy} onClick={() => void stopIt()}>{t('stop')}</Button> : null}
          {exp.status === 'running' || exp.status === 'stopped' ? <Button variant="quiet" disabled={busy} onClick={() => void abandonIt()}>{t('abandon')}</Button> : null}
        </span>
      ) : null}

      {/* EXP-09 — say that the split watch stopped this test, when, and on what
          counts, so nobody reads "Stopped" as a person's decision. */}
      {exp.autoStop ? (
        <Notice variant="warning">
          <span data-testid="experiment-auto-stop">
            {t('autoStopNotice', { when: fmt.dateTime(exp.autoStop.at), counts: exp.arms.map((a) => t('autoStopArm', { arm: a.key, units: fmt.number(exp.autoStop?.units[a.key] ?? 0), weight: fmt.number(a.weight) })).join(', ') })}
          </span>
        </Notice>
      ) : null}
      {/* EXP-09 — the split was found broken and the client chose to be told only. */}
      {exp.splitNotice && exp.status === 'running' ? (
        <Notice variant="warning">
          <span data-testid="experiment-split-notice">
            {t('splitNoticeRunning', { when: fmt.dateTime(exp.splitNotice.at), counts: exp.arms.map((a) => t('autoStopArm', { arm: a.key, units: fmt.number(exp.splitNotice?.units[a.key] ?? 0), weight: fmt.number(a.weight) })).join(', ') })}
          </span>
        </Notice>
      ) : null}
      {resultsError ? <Notice variant="error" announce={resultsError}>{resultsError}</Notice> : null}
      {!isOptimize && gates ? (
        <div className="surface-card u-p-4 u-grid u-gap-2">
          <span className="action-bar">
            <h2 className="u-m-0">{t('gatesTitle')}</h2>
            <Button variant="quiet" disabled={busy} onClick={() => void load()}>{t('refreshGates')}</Button>
          </span>
          <p className="u-label-sm muted u-m-0">{t('gatesLede')}</p>
          {gates === 'failed' ? <Notice variant="error" announce={t('gatesFailed')}>{t('gatesFailed')}</Notice> : <GateChecklist report={gates} />}
        </div>
      ) : null}
      {isOptimize ? <OptimizeResultsPanel experiment={exp} results={optimizeResults} busy={busy} onReallocate={() => void reallocateNow()} onRefresh={() => void load()} /> : null}
      {!finished ? resultsCard : null}
    </section>
  );
}
