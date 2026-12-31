/**
 * Funnel detail — `/funnels/:funnelId` (ADR 0522).
 *
 * The step editor (each step bound to a CMS page; "Edit page" deep-links the CMS
 * Page Builder — no editor fork), the routing rules, per-step analytics with
 * rebuild, per-step A/B experiments with honest results, the live URLs, and
 * Delete. All of it used to stack UNDER the funnels table behind a `?funnel=`
 * mirror; §4.5 rule 12 gives a full-page detail a path route (ADR 0519 is the
 * reference, `docs/steward/COLLECTION-CANON-SWEEP.md` the sweep).
 *
 * The page loads its OWN funnel by id rather than reading a list the table
 * happened to fetch — it is reachable by bookmark, shared link, or reload with
 * no list in memory. `?org=` rides in from the table cell; absent it the first
 * workspace is used, and a funnel that is not in the resolved workspace renders
 * the designed not-found state instead of an empty editor.
 *
 * Lifecycle (publish / unpublish / archive) deliberately STAYS on the table row
 * as well: those are operate-surface actions you take while scanning, and the
 * `<DataTable>` exception in rule 11 is exactly that surface. Only DELETE moved
 * — rule 12 is about destructive actions, and it is here, beside the name that
 * says which funnel is about to go.
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type JSX, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { Notice } from '../../ui/Notice.js';
import { Tabs, TabPanel, useUrlTab } from '../../ui/Tabs.js';
import { StateCard } from '../../ui/StateCard.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { OrgSelectionState } from '../../ui/OrgSelectionState.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { confirm } from '../../ui/confirm.js';
import { toast } from '../../ui/toast.js';
import { copyToClipboard } from '../../ui/copyToClipboard.js';
import { CopyIcon, ArrowDownIcon, ArrowUpIcon, TrashIcon, CheckIcon } from '../../ui/icons/index.js';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { useFormat } from '../../i18n/useFormat.js';
import { listPages, type Page } from '../cms/cmsClient.js';
import { listWebinarEvents, type MarketingEvent } from '../webinars/webinarsClient.js';
import { listForms, type FormDef } from '../forms/formsClient.js';
import type { AnswerField } from '../forms/AnswerConditionFields.js';
import { RuleConditionFields, hasAnswerProblem } from './RuleConditionFields.js';
import { listDomains } from '../custom-domains/domainsClient.js';
import {
  listOrgs, getFunnel, updateFunnel, deleteFunnel,
  getFunnelStats, rebuildFunnelStats, FUNNEL_STATS_PERIODS, type FunnelStatsPeriod,
  setStepExperiment, stopStepExperiment, getExperimentResults, funnelViewerUrl, publicFunnelUrl,
  FUNNEL_STEP_KINDS,
  type Funnel, type FunnelStep, type FunnelStepKind, type StepRule,
  type FunnelStats, type ExperimentResults, type Org,
} from './funnelsClient.js';
import { funnelsErrorText, isForbidden, isNotFound, isStaleEdit } from './funnelsErrors.js';
import { useFunnelsOrgAccess } from './useFunnelsOrgAccess.js';
import { FunnelTestRunPanel } from './FunnelTestRunPanel.js';
import { FunnelSplitPanel } from './FunnelSplitPanel.js';
import { linesUpWithNewSplit } from './stepSplitGroups.js';
import { useHistoryState } from '../../ui/useHistoryState.js';

// ADR 1281 (FUN-01) — the flow view is its own chunk: the list editor stays light.
const FunnelFlowCanvas = lazy(() => import('./FunnelFlowCanvas.js').then((m) => ({ default: m.FunnelFlowCanvas })));
/** A step id minted here, so a new step can be linked before its first save. */
const newStepId = (): string => globalThis.crypto.randomUUID();

interface EditStep { stepId?: string; kind: FunnelStepKind; pageId: string; name?: string; position?: { x: number; y: number } | null; routing?: StepRule[]; webinar?: { marketingEventId: string } | null; application?: { formId: string } | null; whenUnavailable?: string | null }
/** Kinds that wait for their page unless a fallback is named (backend `NEVER_SKIPPED_STEP_KINDS`);
 *  a checkout takes no fallback at all. */
const NEVER_SKIPPED: readonly FunnelStepKind[] = ['checkout', 'upsell', 'downsell', 'application'];
const NO_FIELDS: Readonly<Record<string, AnswerField[]>> = {};

const statusChip = (status: Funnel['status']): string =>
  status === 'published' ? 'chip chip--success' : status === 'archived' ? 'chip chip--muted' : 'chip chip--warning';

const DETAIL_TABS = ['flow', 'results'] as const;

export function FunnelDetailPage(): JSX.Element {
  const { t } = useTranslation('funnels');
  const { t: tc } = useTranslation('common');
  const fmt = useFormat();
  // `useFeatureAccess` returns an OBJECT, so `const enabled = …` + `if (!enabled)`
  // was ALWAYS truthy: the "not enabled" branch below was dead and this page
  // rendered regardless of its toggle — and the org effect's `if (!enabled …)`
  // guard was dead the same way, so a disabled feature still hit the network.
  const access = useFeatureAccess('funnels');
  const comments = useFeatureAccess('comments'); // ADR-1307 D1
  const { funnelId = '' } = useParams<{ funnelId: string }>();
  const navigate = useNavigate();

  const [searchParams] = useSearchParams();
  // HG-4 — this page hand-rolled the org read and shipped the defect the shared
  // seam exists to remove. It resolved the workspace ONLY when `?org=` was
  // absent, kept its own `orgsFailed` flag, and had NO zero-organization branch
  // at all: with none, `orgId` stayed '', the funnel effect returned on
  // `if (!orgId)`, `funnel` never left `null`, and the render fell through to
  // the `!funnel` skeleton — a loading state with no terminal condition, on a
  // page whose sibling list had this exact bug fixed in the same commit range.
  // `useOrgSelection` keeps `orgs` null on failure, hands over the third state,
  // and honours the `?org=` deep link when the read confirms it exists.
  const { orgs, orgId, orgsFailed, retry: retryOrgs } =
    useOrgSelection<Org>(listOrgs, access.enabled, searchParams.get('org') ?? '');
  /** CCDATA-1 — when the link carried no `?org=` the hook GUESSED the first
   *  workspace. A not-found then has two very different meanings (deleted vs.
   *  looked in the wrong place), and only this can tell them apart, so the copy
   *  names the workspace actually checked instead of hedging. */
  // ADR 1023 — a Viewer (no `workspace:write`) is not offered write controls the
  // server can only refuse with a 403.
  const orgAccess = useFunnelsOrgAccess(orgId);
  const guessedOrgName = searchParams.get('org')
    ? ''
    : (orgs?.find((o) => o.orgId === orgId)?.name ?? '');

  const [funnel, setFunnel] = useState<Funnel | null>(null);
  /** The read resolved and found nothing — a deleted funnel or a stale link.
   *  Distinct from `null` (still loading), which must not render "not found". */
  const [notFound, setNotFound] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  /** The read was REFUSED (403): retrying cannot help, so no Retry is offered. */
  const [loadForbidden, setLoadForbidden] = useState(false);
  const [pages, setPages] = useState<Page[]>([]);
  /** The CMS page read FAILED — the picker says so rather than reading as "this
   *  workspace has no pages", which is a claim the failed read did not earn. */
  const [pagesFailed, setPagesFailed] = useState(false);
  // ADR 0948 D4 — what a webinar / application step can bind; read only when such a step exists.
  const [webinarEvents, setWebinarEvents] = useState<MarketingEvent[] | null>(null);
  const [forms, setForms] = useState<FormDef[] | null>(null);
  const [bindingsFailed, setBindingsFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // ADR 1281 — the steps under edit carry an undo history shared by both views.
  // A structural change is one entry; typing replaces in place (one entry per word
  // would bury the structure); a reload resets the history.
  const stepsHistory = useHistoryState<EditStep[]>([]);
  const editSteps = stepsHistory.state;
  const stepsRef = useRef(editSteps);
  stepsRef.current = editSteps;
  const { set: pushSteps, replace: replaceSteps, reset: resetSteps } = stepsHistory;
  const setEditSteps = useCallback((u: SetStateAction<EditStep[]>) => {
    const next = typeof u === 'function' ? u(stepsRef.current) : u;
    stepsRef.current = next;
    pushSteps(next);
  }, [pushSteps]);
  const typeSteps = useCallback((u: (prev: EditStep[]) => EditStep[]) => {
    const next = u(stepsRef.current);
    stepsRef.current = next;
    replaceSteps(next);
  }, [replaceSteps]);
  const [stepsView, setStepsView] = useState<'list' | 'flow'>('list');
  // The board splits the editor in two: building the flow, and reading how it does.
  const [tab, setTab] = useUrlTab('tab', DETAIL_TABS, 'flow');
  const [stats, setStats] = useState<FunnelStats | null>(null);
  const [expStepId, setExpStepId] = useState('');
  const [expChallenger, setExpChallenger] = useState('');
  // EXP-04 — the step whose split the new one shares its visitor groups with ('' = none).
  const [expSameAs, setExpSameAs] = useState('');
  const [expResults, setExpResults] = useState<ExperimentResults | null>(null);
  const [expResultsFailed, setExpResultsFailed] = useState(false);

  // FN-B-3 — a failed stats read is NOT "no analytics yet" (and neither is
  // the in-flight fetch). Distinct states + a retry-able loader.
  const [statsFailed, setStatsFailed] = useState(false);
  const [statsLoading, setStatsLoading] = useState(true);
  // FUN-07 — the period the analytics cover; null is every day there is.
  // The period is read through a ref so that `loadStats` keeps its identity: the
  // page's load effect depends on it, and a period change must re-read the stats
  // only, never the funnel (which would discard unsaved step edits).
  const [statsPeriod, setStatsPeriod] = useState<FunnelStatsPeriod>(null);
  const statsPeriodRef = useRef<FunnelStatsPeriod>(null);
  const loadStats = useCallback(async (): Promise<void> => {
    if (!orgId || !funnelId) return;
    const period = statsPeriodRef.current;
    setStatsLoading(true);
    try {
      const next = period === null ? await getFunnelStats(orgId, funnelId) : await getFunnelStats(orgId, funnelId, period);
      if (statsPeriodRef.current !== period) return; // a later choice owns the screen
      setStats(next); setStatsFailed(false);
    } catch { if (statsPeriodRef.current === period) { setStats(null); setStatsFailed(true); } }
    finally { if (statsPeriodRef.current === period) setStatsLoading(false); }
  }, [orgId, funnelId]);
  const chooseStatsPeriod = useCallback((period: FunnelStatsPeriod): void => {
    statsPeriodRef.current = period;
    setStatsPeriod(period);
    void loadStats();
  }, [loadStats]);

  // R2R F3 — the completion-CTA edit state, seeded from the loaded funnel.
  const [ctaLabel, setCtaLabel] = useState('');
  const [ctaUrl, setCtaUrl] = useState('');
  // ADR 0948 P6a — the funnel's primary domain: one of this org's LIVE custom domains.
  const [liveDomains, setLiveDomains] = useState<string[] | null>(null);
  // A failed domain read is its own state: never "this org has no live domains".
  const [domainsFailed, setDomainsFailed] = useState(false);
  const [primaryHost, setPrimaryHost] = useState('');
  const reload = useCallback(async (): Promise<void> => {
    if (!orgId || !funnelId) return;
    try {
      const f = await getFunnel(orgId, funnelId);
      setFunnel(f);
      resetSteps(f.steps.map((s) => ({ stepId: s.stepId, kind: s.kind, pageId: s.pageId, ...(s.name ? { name: s.name } : {}), ...(s.position ? { position: s.position } : {}), ...(s.routing ? { routing: s.routing } : {}), ...(s.webinar ? { webinar: s.webinar } : {}), ...(s.application ? { application: s.application } : {}), ...(s.whenUnavailable ? { whenUnavailable: s.whenUnavailable } : {}) })));
      setCtaLabel(f.completionCta?.label ?? '');
      setPrimaryHost(f.primaryHostname ?? '');
      setCtaUrl(f.completionCta?.url ?? '');
    } catch (e) {
      // A 404 IS the answer ("no such funnel here"), not a failure to read. ADR 1023:
      // decided on the typed status — the old `/\b404\b/` test read the MESSAGE,
      // which is "Funnel not found.", so this branch could never be reached.
      if (isNotFound(e)) setNotFound(true);
      else { setError(funnelsErrorText(e, t, 'loadFailed', 'read')); setLoadForbidden(isForbidden(e)); setLoadFailed(true); }
    }
  }, [orgId, funnelId, t, resetSteps]);

  const saveCta = useCallback(async () => {
    if (!funnel) return;
    setBusy(true);
    try {
      const clearing = !ctaLabel.trim() && !ctaUrl.trim();
      await updateFunnel(orgId, funnel.funnelId, { completionCta: clearing ? null : { label: ctaLabel.trim(), url: ctaUrl.trim() }, expectedUpdatedAt: funnel.updatedAt });
      toast.success(t(clearing ? 'completionCtaCleared' : 'completionCtaSaved'));
      await reload();
    } catch (e) {
      toast.error(funnelsErrorText(e, t, 'updateFailed'));
      // ADR 1023 D8 — another tab or person saved first: show their version.
      if (isStaleEdit(e)) await reload();
    }
    finally { setBusy(false); }
  }, [funnel, orgId, ctaLabel, ctaUrl, reload, t]);

  // ADR 0559 — the per-funnel resume-link opt-in (off by default), saved on change.
  const saveResumeLinks = useCallback(async (on: boolean) => {
    if (!funnel) return;
    setBusy(true);
    try {
      await updateFunnel(orgId, funnel.funnelId, { resumeLinks: on, expectedUpdatedAt: funnel.updatedAt });
      toast.success(t(on ? 'resumeLinksOnSaved' : 'resumeLinksOffSaved'));
      await reload();
    } catch (e) {
      toast.error(funnelsErrorText(e, t, 'updateFailed'));
      if (isStaleEdit(e)) await reload();
    }
    finally { setBusy(false); }
  }, [funnel, orgId, reload, t]);


  useEffect(() => {
    // The toggle gates this read too, and the render branch alone does NOT cover
    // it: with `?org=` in the URL `orgId` is set on the very first render, so a
    // disabled feature hit three endpoints (funnel, pages, stats) underneath the
    // "not enabled" card. Same dead `if (!enabled …)` as the org resolver above.
    if (!access.enabled || !orgId || !funnelId) return;
    setFunnel(null); setNotFound(false); setLoadFailed(false); setStats(null);
    void reload();
    void listPages(orgId)
      .then((p) => { setPages(p); setPagesFailed(false); })
      .catch(() => { setPages([]); setPagesFailed(true); });
    void loadStats();
  }, [access.enabled, orgId, funnelId, reload, loadStats]);

  useEffect(() => {
    if (!orgId || liveDomains !== null) return;
    void listDomains(orgId).then((ds) => setLiveDomains(ds.filter((d) => d.status === 'live').map((d) => d.hostname))).catch(() => { setDomainsFailed(true); setLiveDomains([]); });
  }, [orgId, liveDomains]);
  const savePrimaryHost = useCallback(async () => {
    if (!funnel || !orgId) return;
    setBusy(true);
    try {
      await updateFunnel(orgId, funnel.funnelId, { primaryHostname: primaryHost || null, expectedUpdatedAt: funnel.updatedAt });
      toast.success(t('primaryDomainSaved'));
      await reload();
    } catch (e) {
      toast.error(funnelsErrorText(e, t, 'updateFailed'));
      // ADR 1023 D8 — another tab or person saved first: show their version.
      if (isStaleEdit(e)) await reload();
    }
    finally { setBusy(false); }
  }, [funnel, orgId, primaryHost, reload, t]);

  const needsWebinars = editSteps.some((s) => s.kind === 'webinar');
  const needsForms = editSteps.some((s) => s.kind === 'application');
  useEffect(() => {
    if (!orgId || !needsWebinars || webinarEvents !== null) return;
    void listWebinarEvents(orgId).then(setWebinarEvents).catch(() => { setWebinarEvents([]); setBindingsFailed(true); });
  }, [orgId, needsWebinars, webinarEvents]);
  useEffect(() => {
    if (!orgId || !needsForms || forms !== null) return;
    void listForms(orgId).then(setForms).catch(() => { setForms([]); setBindingsFailed(true); });
  }, [orgId, needsForms, forms]);

  const expStep = useMemo(
    () => funnel?.steps.find((s) => s.stepId === expStepId) ?? null,
    [funnel, expStepId],
  );
  // EXP-04 — the other steps whose running split lines up with the one this form
  // starts (control/b at 50/50): only those can share their visitor groups. The form
  // shows only for a step with no split, so the step itself is never among them.
  const sameAsOptions = useMemo(
    () => (funnel?.steps ?? []).map((st, ix) => ({ st, ix })).filter(({ st }) => linesUpWithNewSplit(st.experiment)),
    [funnel],
  );
  useEffect(() => { setExpSameAs(''); }, [expStepId]);
  const sameAs = sameAsOptions.some(({ st }) => st.stepId === expSameAs) ? expSameAs : '';
  const numberedStep = useCallback((stepId: string): string => {
    const ix = funnel?.steps.findIndex((s) => s.stepId === stepId) ?? -1;
    const st = ix === -1 ? null : funnel!.steps[ix]!;
    return st ? `${ix + 1}. ${st.name ?? t(`kind_${st.kind}`)}` : t('sameVisitorsStepGone');
  }, [funnel, t]);

  useEffect(() => {
    setExpResults(null);
    setExpResultsFailed(false); // R2R F6 — a stale flag showed the failure note on a step with no experiment
    if (!funnel || !expStepId) return;
    const step = funnel.steps.find((s) => s.stepId === expStepId);
    if (step?.experiment) {
      void getExperimentResults(orgId, funnel.funnelId, expStepId)
        .then((r) => { setExpResults(r); setExpResultsFailed(false); })
        // FN-B-4 — a failed read must not masquerade as "no results yet".
        .catch(() => { setExpResults(null); setExpResultsFailed(true); });
    }
  }, [funnel, expStepId, orgId]);

  const remove = useCallback(async () => {
    if (!funnel) return;
    if (!(await confirm({
      title: t('deleteConfirm', { name: funnel.name }),
      // FN-B-5 — a PUBLISHED funnel's delete takes a live public URL down;
      // the confirm says so instead of a generic "cannot be undone".
      body: funnel.status === 'published' ? t('deleteLiveBody') : t('deleteDraftBody'),
      danger: true, confirmLabel: t('common:delete'),
    }))) return;
    try {
      await deleteFunnel(orgId, funnel.funnelId);
      toast.success(t('funnelDeleted'));
      navigate(orgId ? `/funnels?org=${encodeURIComponent(orgId)}` : '/funnels');
    } catch (e) { toast.error(funnelsErrorText(e, t, 'deleteFailed')); }
  }, [funnel, orgId, navigate, t]);

  // The questions of each step's form AS SAVED: a page changed here is known after a save.
  const answerFields = funnel?.answerFields ?? NO_FIELDS;
  const fieldsOf = useCallback((stepId: string | undefined): AnswerField[] => (stepId ? answerFields[stepId] : undefined) ?? [], [answerFields]);

  const saveSteps = useCallback(async () => {
    if (!funnel) return;
    // FN-B-7 — name the two rejections the server would 400 raw: an unset
    // routing target, and (on remove flows) a rule pointing at a gone step.
    const unset = editSteps.find((s) => (s.routing ?? []).some((r) => !r.goto));
    if (unset) { toast.error(t('ruleTargetUnset', { step: unset.name || t(`kind_${unset.kind}`) })); return; }
    const ids = new Set(editSteps.map((s) => s.stepId));
    const unmet = editSteps.find((s) => (s.routing ?? []).some((r) => hasAnswerProblem(r, fieldsOf(s.stepId))));
    if (unmet) { toast.error(t('ruleAnswerUnmet', { step: unmet.name || t(`kind_${unmet.kind}`) })); return; }
    const noFallback = editSteps.find((s) => s.whenUnavailable && !ids.has(s.whenUnavailable));
    if (noFallback) { toast.error(t('fallbackGone', { step: noFallback.name || t(`kind_${noFallback.kind}`) })); return; }
    const dangling = editSteps.find((s) => (s.routing ?? []).some((r) => r.goto && !ids.has(r.goto)));
    if (dangling) { toast.error(t('ruleTargetGone', { step: dangling.name || t(`kind_${dangling.kind}`) })); return; }
    setBusy(true);
    try {
      await updateFunnel(orgId, funnel.funnelId, { steps: editSteps, expectedUpdatedAt: funnel.updatedAt });
      toast.success(t('stepsSaved'));
      await reload();
    } catch (e) {
      toast.error(funnelsErrorText(e, t, 'updateFailed'));
      // ADR 1023 D8 — another tab or person saved first: show their version.
      if (isStaleEdit(e)) await reload();
    }
    finally { setBusy(false); }
  }, [funnel, orgId, editSteps, fieldsOf, reload, t]);

  const startExperiment = useCallback(async () => {
    if (!funnel || !expStepId || !expChallenger) return;
    setBusy(true);
    try {
      await setStepExperiment(orgId, funnel.funnelId, expStepId, [
        { key: 'control', pageId: null, weight: 50 },
        { key: 'b', pageId: expChallenger, weight: 50 },
      ], sameAs || undefined);
      toast.success(t('experimentStarted'));
      await reload();
    } catch (e) { toast.error(funnelsErrorText(e, t, 'updateFailed')); }
    finally { setBusy(false); }
  }, [funnel, orgId, expStepId, expChallenger, sameAs, reload, t]);

  const stopExperiment = useCallback(async () => {
    if (!funnel || !expStepId) return;
    try {
      await stopStepExperiment(orgId, funnel.funnelId, expStepId);
      toast.success(t('experimentStopped'));
      await reload();
    } catch (e) { toast.error(funnelsErrorText(e, t, 'updateFailed')); }
  }, [funnel, orgId, expStepId, reload, t]);

  const [rebuilding, setRebuilding] = useState(false);
  const rebuild = useCallback(async () => {
    if (!funnel || rebuilding) return; // a double-click double-ran a full recompute
    setRebuilding(true);
    try {
      await rebuildFunnelStats(orgId, funnel.funnelId);
      await loadStats(); // R2R F7 — clears statsFailed; fresh stats were hidden behind the failure card
      toast.success(t('statsRebuilt'));
    } catch (e) { toast.error(funnelsErrorText(e, t, 'updateFailed')); }
    finally { setRebuilding(false); }
  }, [funnel, orgId, rebuilding, loadStats, t]);

  const pageTitle = useCallback((pageId: string): string => pages.find((p) => p.pageId === pageId)?.title ?? pageId, [pages]);

  // FNL-UX-2 — the visual routing-rule editor mutates editSteps[i].routing;
  // rules ship with Save steps (the same PATCH the API path uses).
  const setRule = useCallback((stepIx: number, ruleIx: number, next: StepRule | null | ((prev: StepRule) => StepRule), typing = false) => {
    (typing ? typeSteps : setEditSteps)((prev) => prev.map((step, i) => {
      if (i !== stepIx) return step;
      const rules = (step.routing ?? []).slice();
      if (next === null) rules.splice(ruleIx, 1);
      else if (typeof next === 'function') rules[ruleIx] = next(rules[ruleIx] ?? { goto: '' });
      else if (ruleIx >= rules.length) rules.push(next);
      else rules[ruleIx] = next;
      return rules.length ? { ...step, routing: rules } : (() => { const { routing: _drop, ...rest } = step; return rest; })();
    }));
  }, [setEditSteps, typeSteps]);

  // FN-B-2 — the currency doctrine: a single-code sum keeps its symbol; a
  // MIXED sum renders unlabelled (the number is not a quantity of any one
  // currency) with the note below the table naming why.
  const renderRevenue = useCallback((s: FunnelStats['steps'][number]): string => {
    const codes = Object.keys(s.revenueByCurrency ?? {});
    if (codes.length === 1) return fmt.currency(s.revenue, codes[0]!);
    return fmt.number(s.revenue);
  }, [fmt]);
  const unattributedTotal = useMemo(
    () => (stats?.steps ?? []).reduce((sum, s) => sum + (s.unattributed ?? 0), 0),
    [stats],
  );
  const revenueMixed = useMemo(
    () => (stats?.steps ?? []).some((s) => Object.keys(s.revenueByCurrency ?? {}).length > 1),
    [stats],
  );
  // FN-G6 — the drop-off report: % of the PREVIOUS step's visitors lost before
  // this one (the largest-drop diagnostic), honest only now that the counts
  // are distinct-visitor (VP-R2-1).
  const statRows = useMemo(() => {
    const rows = stats?.steps ?? [];
    return rows.map((s, i) => {
      const prev = i > 0 ? rows[i - 1] : undefined;
      // R2R F10 — a later step OUT-viewing its predecessor (deep links; window
      // aging) is not a 0% drop: show the honest dash rather than a clamp.
      const raw = prev && prev.views > 0 && s.kind !== 'removed'
        ? Math.round((1 - s.views / prev.views) * 100) : null;
      const dropOff = raw !== null && raw > 0 ? raw : null;
      return { ...s, dropOff };
    });
  }, [stats]);
  // The board's "Biggest loss": the step change that loses the most people,
  // from the same distinct-visitor counts as the drop-off column.
  const biggestLoss = useMemo(() => {
    let best: { lost: number; pct: number; from: string; to: string } | null = null;
    statRows.forEach((s, i) => {
      const prev = i > 0 ? statRows[i - 1] : undefined;
      if (!prev || s.dropOff === null) return;
      const lost = prev.views - s.views;
      if (lost > 0 && (!best || lost > best.lost)) {
        best = { lost, pct: s.dropOff, from: prev.name ?? t(`kind_${prev.kind}`), to: s.name ?? t(`kind_${s.kind}`) };
      }
    });
    return best as { lost: number; pct: number; from: string; to: string } | null;
  }, [statRows, t]);
  const statColumns = useMemo<DataColumn<(typeof statRows)[number]>[]>(() => [
    { key: 'step', header: t('colStep'), render: (s) => s.name ?? t(`kind_${s.kind}`) },
    { key: 'views', header: t('colViews'), render: (s) => fmt.number(s.views), sortValue: (s) => s.views },
    { key: 'dropoff', header: t('colDropOff'), render: (s) => s.dropOff === null ? '—' : `−${s.dropOff}%`, sortValue: (s) => s.dropOff ?? null },
    { key: 'completions', header: t('colCompletions'), render: (s) => fmt.number(s.completions), sortValue: (s) => s.completions },
    { key: 'conversion', header: t('colConversion'), render: (s) => s.conversion === null ? '—' : `${Math.round(s.conversion * 100)}%` },
    // ANL-04 — the typical time from a visitor's first view to completing the step,
    // as a range. Not measured (older data) and too few to tell are said, never 0.
    {
      key: 'time', header: t('colTypicalTime'),
      render: (s) => !s.typicalTime ? '—'
        : s.typicalTime.bucket === null ? <span className="muted">{s.typicalTime.timed > 0 ? t('stepTimeTooFew') : '—'}</span>
        : <span title={t('stepTimeBasis', { count: s.typicalTime.timed })}>{t(`stepTimeRange_${s.typicalTime.bucket}`)}</span>,
      sortValue: (s) => s.typicalTime?.bucket ?? null,
    },
    { key: 'orders', header: t('colOrders'), render: (s) => fmt.number(s.orders), sortValue: (s) => s.orders },
    { key: 'revenue', header: t('colRevenue'), render: renderRevenue, sortValue: (s) => s.revenue },
  ], [t, fmt, renderRevenue]);

  // FN-B-1 — steps whose bound page is not currently published (their public
  // read 404s). Computed only from a SUCCESSFUL pages read.
  const structureProblems = funnel?.structureProblems ?? [];
  const stepLabel = (stepId: string): string => {
    const step = funnel?.steps.find((s) => s.stepId === stepId);
    return step ? step.name || t(`kind_${step.kind}`) : stepId;
  };
  const deadSteps = useMemo(() => {
    if (!funnel || pagesFailed) return [] as string[];
    const byId = new Map(pages.map((p) => [p.pageId, p]));
    return funnel.steps
      .filter((s) => byId.get(s.pageId)?.status !== 'published')
      .map((s) => s.name || t(`kind_${s.kind}`));
  }, [funnel, pages, pagesFailed, t]);

  const locked = !funnel || funnel.status === 'archived' || !orgAccess.canWrite;
  const backLink = <Link to={orgId ? `/funnels?org=${encodeURIComponent(orgId)}` : '/funnels'} className="btn-ghost">{t('backToFunnels')}</Link>;

  // Toggle unresolved — the header stays and the body is a shape-matched
  // skeleton (the corpus majority), not a title-only `StateCard` that would read
  // as a terminal answer about a question nobody has answered yet.
  if (access.loading) {
    return (
      <section className="u-grid u-gap-4">
        <PageHeader eyebrow={t('eyebrow')} title={t('title')} actions={backLink} />
        <Skeleton />
      </section>
    );
  }
  if (!access.enabled) return <StateCard title={t('notEnabledTitle')} body={t('notEnabledBody')} />;

  // HG-4 — the org states' ORDER (failed → zero-organizations → children) and
  // the noun are `OrgSelectionState`'s, not this page's. The zero-org branch is
  // the one that was missing entirely: `orgId` stays '' there, so `reload()`
  // returns on its `if (!orgId)` guard, `funnel` never leaves `null`, and the
  // `!funnel` skeleton below had no terminal condition. Every other branch of
  // this page is a CHILD, which is what makes that ordering unskippable — the
  // page cannot render its editor, or its own failure cards, above the guard.
  return (
    <OrgSelectionState orgs={orgs} orgsFailed={orgsFailed} retry={retryOrgs}
      emptyBody={t('orgsEmptyClause')} failedBody={t('detailOrgsFailedClause')}>
    {notFound ? (
      <section className="u-grid u-gap-4">
        <PageHeader eyebrow={t('eyebrow')} title={t('funnelNotFoundTitle')} actions={backLink} />
        {/* A way out at the point of failure — the workspace picker that can
            fix a wrong-workspace link lives back on the table. */}
        <StateCard announce title={t('funnelNotFoundTitle')} body={guessedOrgName ? t('funnelNotFoundGuessedBody', { workspace: guessedOrgName }) : t('funnelNotFoundBody')}
          action={<Link to={orgId ? `/funnels?org=${encodeURIComponent(orgId)}` : '/funnels'} className="btn-accent-solid">{t('backToFunnels')}</Link>} />
      </section>
    ) : loadFailed ? (
      <section className="u-grid u-gap-4">
        <PageHeader eyebrow={t('eyebrow')} title={tc('loadFailedTitle')} actions={backLink} />
        {error ? <Notice variant="error">{error}</Notice> : null}
        {/* The retry the previous hand-rolled failure branch never offered: this
            read is gated on `orgId` + `funnelId`, both still in hand, so there
            is nothing to navigate away and back for. */}
        <StateCard announce title={tc('loadFailedTitle')} body={tc('loadFailedBody')}
          action={loadForbidden
            ? <Link to={orgId ? `/funnels?org=${encodeURIComponent(orgId)}` : '/funnels'} className="btn-accent-solid">{t('backToFunnels')}</Link>
            : <Button variant="secondary" onClick={() => { setLoadFailed(false); setError(null); void reload(); }}>{tc('retry')}</Button>} />
      </section>
    ) : !funnel ? (
      <section className="u-grid u-gap-4">
        <PageHeader eyebrow={t('eyebrow')} title={t('loadingFunnel')} actions={backLink} />
        <Skeleton />
      </section>
    ) : (
    <section className="u-grid u-gap-4" data-walkthrough="funnels.detail">
      <PageHeader
        eyebrow={t('eyebrow')}
        title={funnel.name}
        lede={t('detailLede')}
        actions={
          <>
            {backLink}
            {comments.enabled ? <Link className="btn secondary" to={`/comments?${new URLSearchParams({ orgId, resourceType: 'funnels.funnel', resourceId: funnel.funnelId }).toString()}`}>{t('openComments')}</Link> : null}
            <span className={statusChip(funnel.status)}>{t(`status_${funnel.status}`)}</span>
            {orgAccess.canWrite ? <Button variant="danger" onClick={() => void remove()}><TrashIcon size={14} /> {t('common:delete')}</Button> : null}
          </>
        }
      />
      {error ? <Notice variant="error">{error}</Notice> : null}
      {orgAccess.known && !orgAccess.canWrite ? <Notice variant="info">{t('readOnlyNotice')}</Notice> : null}
      {orgAccess.failed ? (
        <Notice variant="warning" announce={t('accessCheckFailed')}>
          {t('accessCheckFailed')}{' '}
          <Button variant="quiet" size="sm" onClick={orgAccess.retry}>{tc('retry')}</Button>
        </Notice>
      ) : null}
      {/* FN-B-1 — a Published funnel whose bound page is UNPUBLISHED is
          silently dead: the live link 404s for every visitor while this page
          shows Published + share URLs. Warn loudly, naming the steps. Never
          claimed over a failed pages read. */}
      {funnel.status === 'published' && !pagesFailed && deadSteps.length > 0 ? (
        <Notice variant="error">
          {t('deadStepsWarning', { n: deadSteps.length, steps: deadSteps.join(', ') })}
        </Notice>
      ) : null}

      {/* FUN-06 — routing mistakes in the funnel AS SAVED, named before anyone presses
          Publish. The server decides which ones refuse a publish. */}
      {funnel.status !== 'archived' && structureProblems.length > 0 ? (
        <Notice variant={structureProblems.some((p) => p.blocksPublish) ? 'error' : 'warning'}>
          <p className="u-m-0">{t(structureProblems.some((p) => p.blocksPublish) ? (funnel.status === 'published' ? 'structureBlockingLive' : 'structureBlocking') : 'structureWarning')}</p>
          <ul className="u-m-0">
            {structureProblems.map((p) => (
              <li key={`${p.kind}:${p.stepId}:${p.rule ?? 0}`}>{t(`structure_${p.kind}`, { position: p.position, step: stepLabel(p.stepId), rule: p.rule })}</li>
            ))}
          </ul>
        </Notice>
      ) : null}

      <Tabs idBase="funnel-detail" label={t('detailTabsLabel')} value={tab} onChange={setTab} items={DETAIL_TABS.map((k) => ({ id: k, label: t(`detailTab_${k}`) }))} />
      <TabPanel idBase="funnel-detail" tabId={tab}>
      <div className="surface-card u-p-4 u-grid u-gap-4">
      {tab === 'flow' ? (<>
      {/* The board's "Path check": the server's routing check of the funnel as
          saved, shown when it passes too. Nothing when the server sent no check
          (an older backend) or the funnel is archived. */}
      {funnel.status !== 'archived' && Array.isArray(funnel.structureProblems) ? (
        <section className="surface-inset u-p-3 u-grid u-gap-1" aria-labelledby="funnel-path-check">
          <h3 id="funnel-path-check" className="u-m-0">{t('pathCheckHeading')}</h3>
          {structureProblems.length > 0 ? (
            <p className="u-m-0">{t('pathCheckProblems', { count: structureProblems.length })}</p>
          ) : (
            <ul className="u-m-0 u-p-0 u-grid u-gap-1" role="list">
              <li className="u-flex u-gap-1 u-items-center"><CheckIcon size={16} aria-hidden="true" /> {t('pathCheckReachable')}</li>
              <li className="u-flex u-gap-1 u-items-center"><CheckIcon size={16} aria-hidden="true" /> {t('pathCheckNoLoops')}</li>
            </ul>
          )}
        </section>
      ) : null}
      {funnel.status === 'published' ? (
        <div className="u-grid u-gap-1">
          <p className="u-m-0 u-flex u-gap-1 u-items-center u-wrap">
            {t('viewerUrlLabel')}{' '}
            <a href={funnelViewerUrl(orgId, funnel.slug)} target="_blank" rel="noreferrer"><code>{funnelViewerUrl(orgId, funnel.slug)}</code></a>
            <Button variant="quiet" size="sm" aria-label={t('copyViewerUrl')} onClick={() => void copyToClipboard(funnelViewerUrl(orgId, funnel.slug))}><CopyIcon size={14} /></Button>
          </p>
          <p className="u-m-0">
            {t('publicUrlLabel')}{' '}
            <a href={publicFunnelUrl(orgId, funnel.slug)} target="_blank" rel="noreferrer"><code>{publicFunnelUrl(orgId, funnel.slug)}</code></a>
          </p>
        </div>
      ) : null}

      <section className="u-grid u-gap-2">
        <h3 className="u-m-0">{t('stepsHeading')}</h3>
        {/* ADR 1281 (FUN-01) — two views of the same steps and the same undo history. */}
        <span className="action-bar" role="group" aria-label={t('stepsViewLabel')}>
          <Button variant={stepsView === 'list' ? 'secondary' : 'quiet'} size="sm" aria-pressed={stepsView === 'list'} onClick={() => setStepsView('list')}>{t('stepsViewList')}</Button>
          <Button variant={stepsView === 'flow' ? 'secondary' : 'quiet'} size="sm" aria-pressed={stepsView === 'flow'} onClick={() => setStepsView('flow')}>{t('stepsViewFlow')}</Button>
        </span>
        {stepsView === 'flow' ? (
          <Suspense fallback={<Skeleton />}>
            <FunnelFlowCanvas
              steps={editSteps}
              pageTitle={pageTitle}
              answerFields={answerFields}
              readOnly={locked}
              onChange={setEditSteps}
              onReplace={(next) => typeSteps(() => next)}
              onUndo={stepsHistory.undo}
              onRedo={stepsHistory.redo}
              canUndo={stepsHistory.canUndo}
              canRedo={stepsHistory.canRedo}
              newStepId={newStepId}
              onOpenStep={(stepId) => {
                setStepsView('list');
                // After the list renders: bring that step's card into view and focus it.
                requestAnimationFrame(() => {
                  const card = document.getElementById(`funnel-step-${stepId}`);
                  card?.scrollIntoView?.({ block: 'center' });
                  card?.querySelector<HTMLElement>('select, input')?.focus();
                });
              }}
            />
          </Suspense>
        ) : <>
        {editSteps.length === 0 ? <p className="u-m-0">{t('noStepsBody')}</p> : null}
        {editSteps.map((s, ix) => (
          <div key={s.stepId ?? `new-${ix}`} id={s.stepId ? `funnel-step-${s.stepId}` : undefined} className="surface-form u-items-end">
            <label className="u-grid u-gap-1 is-narrow">
              <span className="u-label-sm">{t('fieldKind')}</span>
              <select value={s.kind} onChange={(e) => { const kind = e.target.value as FunnelStepKind; setEditSteps((prev) => prev.map((p, i) => {
                if (i !== ix) return p;
                // A binding belongs to its own kind only; switching kind drops it (the server refuses a mismatch).
                const { webinar: _w, application: _a, ...rest } = p;
                return { ...rest, kind, ...(kind === 'webinar' && p.webinar ? { webinar: p.webinar } : {}), ...(kind === 'application' && p.application ? { application: p.application } : {}), ...(kind === 'checkout' && p.whenUnavailable ? { whenUnavailable: null } : {}) };
              })); }} disabled={locked}>
                {FUNNEL_STEP_KINDS.map((k) => <option key={k} value={k}>{t(`kind_${k}`)}</option>)}
              </select>
              {/* ADR 0332 — an opt-in step captures via a `form` section on its
                  bound page; advisory only (never a lock). */}
              {s.kind === 'optin' ? (
                <span className="u-label-sm muted">
                  {t('optinFormHint')} <Link to="/forms">{t('optinFormHintLink')}</Link>
                </span>
              ) : null}
            </label>
            <label className="u-grid u-gap-1">
              {/* FN-B-8 (round 3) — the step-rename surface the R2 deferral
                  named. The server side has been correct all along (sanitize
                  bounds to MAX.stepName=120, absent clears); only the editor
                  was missing. Empty input ⇒ `name` omitted from the payload ⇒
                  the step falls back to its kind label everywhere (stats
                  table, routing pickers, viewer stage label). */}
              <span className="u-label-sm">{t('fieldStepName')}</span>
              <input
                value={s.name ?? ''}
                maxLength={120}
                placeholder={t(`kind_${s.kind}`)}
                aria-label={t('fieldStepNameAria', { index: ix + 1 })}
                disabled={locked}
                onChange={(e) => {
                  const v = e.target.value;
                  typeSteps((prev) => prev.map((p, i) => i === ix ? (v.trim() ? { ...p, name: v } : (({ name: _drop, ...rest }) => rest)(p)) : p));
                }}
              />
            </label>
            <label className="u-grid u-gap-1">
              <span className="u-label-sm">{t('fieldPage')}</span>
              <select value={s.pageId} onChange={(e) => setEditSteps((prev) => prev.map((p, i) => i === ix ? { ...p, pageId: e.target.value } : p))} disabled={locked}>
                <option value="">{t('pickPage')}</option>
                {pages.map((p) => <option key={p.pageId} value={p.pageId}>{p.title}{p.status !== 'published' ? ` (${t('pageUnpublished')})` : ''}</option>)}
              </select>
              {/* Without this the picker is indistinguishable from "this workspace
                  has no CMS pages", which is a claim we cannot make when the read
                  failed. Non-blocking: the step is still editable. */}
              {pagesFailed ? <span className="muted u-fs-13">{tc('loadFailed')}</span> : null}
            </label>
            {s.kind === 'webinar' ? (
              <label className="u-grid u-gap-1">
                <span className="u-label-sm">{t('fieldWebinar')}</span>
                <select value={s.webinar?.marketingEventId ?? ''} disabled={locked}
                  onChange={(e) => { const v = e.target.value; setEditSteps((prev) => prev.map((p, i) => i === ix ? { ...p, webinar: v ? { marketingEventId: v } : null } : p)); }}>
                  <option value="">{t('pickWebinar')}</option>
                  {(webinarEvents ?? []).map((ev) => <option key={ev.eventId} value={ev.eventId}>{ev.title}</option>)}
                </select>
                {bindingsFailed ? <span className="muted u-fs-13">{tc('loadFailed')}</span> : <span className="u-label-sm muted">{t('webinarStepHint')}</span>}
              </label>
            ) : null}
            {s.kind === 'application' ? (
              <label className="u-grid u-gap-1">
                <span className="u-label-sm">{t('fieldApplicationForm')}</span>
                <select value={s.application?.formId ?? ''} disabled={locked}
                  onChange={(e) => { const v = e.target.value; setEditSteps((prev) => prev.map((p, i) => i === ix ? { ...p, application: v ? { formId: v } : null } : p)); }}>
                  <option value="">{t('pickApplicationForm')}</option>
                  {(forms ?? []).map((f) => <option key={f.formId} value={f.formId}>{f.title}</option>)}
                </select>
                {bindingsFailed ? <span className="muted u-fs-13">{tc('loadFailed')}</span> : <span className="u-label-sm muted">{t('applicationStepHint')}</span>}
              </label>
            ) : null}
            <div className="u-grid u-gap-1">
              {(s.routing ?? []).map((rule, rIx) => (
                <div key={rIx} className="action-bar">
                  <RuleConditionFields rule={rule} fields={fieldsOf(s.stepId)} disabled={locked} conditionLabel={t('ruleConditionLabel', { ix: rIx + 1 })} onChange={(next, typing) => setRule(ix, rIx, next, typing)} />
                  <span>→</span>
                  <select value={rule.goto} onChange={(e) => setRule(ix, rIx, (prev) => ({ ...prev, goto: e.target.value }))} aria-label={t('ruleGotoLabel', { ix: rIx + 1 })} disabled={locked}>
                    <option value="">{t('pickStep')}</option>
                    {editSteps.filter((_, i2) => i2 !== ix).map((st2, i2) => <option key={st2.stepId ?? i2} value={st2.stepId ?? ''}>{st2.name ?? t(`kind_${st2.kind}`)}</option>)}
                  </select>
                  <Button variant="quiet" onClick={() => setRule(ix, rIx, null)} disabled={locked} aria-label={t('removeRuleLabel', { ix: rIx + 1 })}>{t('common:delete')}</Button>
                </div>
              ))}
              <span className="action-bar">
                <Button variant="quiet" onClick={() => setRule(ix, (s.routing ?? []).length, { goto: '' })} disabled={locked || !s.stepId}>{t('addRule')}</Button>
              </span>
              {/* ADR-1326 D1 — where visitors go while this step's page is not published.
                  Visitors enter at the first step, so there is nowhere to divert them from. */}
              {s.kind !== 'checkout' && (ix > 0 || s.whenUnavailable) ? (
                <label className="u-grid u-gap-1">
                  <span className="u-label-sm">{t('fieldWhenUnavailable')}</span>
                  <select value={s.whenUnavailable ?? ''} disabled={locked}
                    onChange={(e) => { const v = e.target.value; setEditSteps((prev) => prev.map((p, i) => (i === ix ? { ...p, whenUnavailable: v || null } : p))); }}>
                    <option value="">{t(NEVER_SKIPPED.includes(s.kind) ? 'unavailableStop' : 'unavailableNext')}</option>
                    {editSteps.filter((o) => o.stepId && o.stepId !== s.stepId && (ix > 0 || o.stepId === s.whenUnavailable)).map((o) => <option key={o.stepId} value={o.stepId}>{o.name ?? t(`kind_${o.kind}`)}</option>)}
                    {s.whenUnavailable && !editSteps.some((o) => o.stepId === s.whenUnavailable) ? <option value={s.whenUnavailable}>{t('unavailableRemoved')}</option> : null}
                  </select>
                </label>
              ) : null}
            </div>
            <span className="action-bar">
              <Button variant="quiet" onClick={() => setEditSteps((prev) => { const next = prev.slice(); [next[ix - 1], next[ix]] = [next[ix]!, next[ix - 1]!]; return next; })} disabled={ix === 0 || locked} aria-label={t('moveStepUpLabel', { ix: ix + 1 })}><ArrowUpIcon /></Button>
              <Button variant="quiet" onClick={() => setEditSteps((prev) => { const next = prev.slice(); [next[ix], next[ix + 1]] = [next[ix + 1]!, next[ix]!]; return next; })} disabled={ix === editSteps.length - 1 || locked} aria-label={t('moveStepDownLabel', { ix: ix + 1 })}><ArrowDownIcon /></Button>
              {s.pageId ? <Link className="btn-ghost" to={`/cms/p/${encodeURIComponent(orgId)}/${encodeURIComponent(s.pageId)}`}>{t('editPage')}</Link> : null}
              <Button variant="quiet" onClick={() => setEditSteps((prev) => prev.filter((_, i) => i !== ix))} disabled={locked} aria-label={t('removeStepLabel', { ix: ix + 1 })}>{t('common:delete')}</Button>
            </span>
          </div>
        ))}
        </>}
        <span className="action-bar">
          <Button variant="quiet" onClick={() => setEditSteps((prev) => [...prev, { stepId: newStepId(), kind: 'landing', pageId: '' }])} disabled={locked}>{t('addStep')}</Button>
          <Button variant="primary" onClick={() => void saveSteps()} disabled={busy || locked || editSteps.some((s) => !s.pageId)}>{t('saveSteps')}</Button>
        </span>
      </section>

      {/* R2R F3 — FN-G5's CTA was servable and renderable but NOT authorable
          (the built-but-unreachable class). Label + URL, saved together; both
          empty clears. */}
      <section className="u-grid u-gap-2">
        <h3 className="u-m-0">{t('completionHeading')}</h3>
        <p className="u-label-sm muted u-m-0">{t('completionLede')}</p>
        <div className="u-flex u-gap-2 u-wrap u-items-end">
          <label className="u-label-sm u-flex-1">{t('completionCtaLabel')}
            <input value={ctaLabel} maxLength={80} onChange={(e) => setCtaLabel(e.target.value)} placeholder={t('completionCtaLabelPlaceholder')} disabled={locked} />
          </label>
          <label className="u-label-sm u-flex-1">{t('completionCtaUrl')}
            <input value={ctaUrl} onChange={(e) => setCtaUrl(e.target.value)} placeholder={t('completionCtaUrlPlaceholder')} disabled={locked} />
          </label>
          <Button variant="secondary" disabled={busy || locked || (Boolean(ctaLabel.trim()) !== Boolean(ctaUrl.trim()))} onClick={() => void saveCta()}>{t('saveCompletionCta')}</Button>
        </div>
      </section>

      {/* ADR 0559 (A1) — opt this funnel in to the visitor's "copy a link to
          continue on another device" button. Off by default. */}
      <section className="u-grid u-gap-2">
        <h3 className="u-m-0">{t('resumeLinksHeading')}</h3>
        <label className="u-flex u-gap-2 u-items-center">
          <input
            type="checkbox" data-testid="funnel-resume-links-toggle"
            checked={funnel.resumeLinks === true}
            disabled={busy || locked}
            onChange={(e) => void saveResumeLinks(e.target.checked)}
          />
          {t('resumeLinksLabel')}
        </label>
        <p className="u-label-sm muted u-m-0">{t('resumeLinksLede')}</p>
      </section>

      {/* ADR 0948 P6a — the primary domain. Since P6b (D13) the funnel's links use
          it; the lede says which steps stay on the platform address. */}
      {domainsFailed && funnel.primaryHostname ? (
        <p className="u-label-sm muted u-m-0">{t('primaryDomainHeading')}: {funnel.primaryHostname} · {tc('loadFailed')}</p>
      ) : null}
      {liveDomains && liveDomains.length > 0 ? (
        <section className="u-grid u-gap-2">
          <h3 className="u-m-0">{t('primaryDomainHeading')}</h3>
          <p className="u-label-sm muted u-m-0">{t('primaryDomainLede')}</p>
          <div className="u-flex u-gap-2 u-wrap u-items-end">
            <label className="u-label-sm u-flex-1">{t('primaryDomainField')}
              <select value={primaryHost} onChange={(e) => setPrimaryHost(e.target.value)} disabled={locked}>
                <option value="">{t('primaryDomainNone')}</option>
                {liveDomains.map((h) => <option key={h} value={h}>{h}</option>)}
              </select>
            </label>
            <Button variant="secondary" disabled={busy || locked || primaryHost === (funnel.primaryHostname ?? '')} onClick={() => void savePrimaryHost()}>{t('primaryDomainSave')}</Button>
          </div>
        </section>
      ) : null}

      <FunnelTestRunPanel orgId={orgId} funnel={funnel} />
      </>) : (<>

      <section className="u-grid u-gap-2">
        <header className="u-flex u-items-center u-gap-2">
          <h3 className="u-m-0">{t('statsHeading')}</h3>
          {orgAccess.canWrite ? <Button variant="quiet" disabled={rebuilding} loading={rebuilding} onClick={() => void rebuild()}>{t('rebuildStats')}</Button> : null}
          <label className="u-flex u-items-center u-gap-1 u-ml-auto">
            <span className="u-label-sm">{t('statsPeriodLabel')}</span>
            <select value={statsPeriod ?? ''} onChange={(e) => chooseStatsPeriod(e.target.value ? (Number(e.target.value) as FunnelStatsPeriod) : null)}>
              <option value="">{t('statsPeriodAll')}</option>
              {FUNNEL_STATS_PERIODS.map((d) => <option key={d} value={d}>{t('statsPeriodDays', { count: d })}</option>)}
            </select>
          </label>
        </header>
        {statsLoading ? <Skeleton /> : statsFailed ? (
          <div role="alert" className="u-grid u-gap-1 u-justify-start">
            <p className="u-m-0">{t('statsLoadFailed')}</p>
            <Button variant="quiet" size="sm" className="u-w-auto" onClick={() => void loadStats()}>{tc('retry')}</Button>
          </div>
        ) : stats === null ? <p className="u-m-0">{t('noStatsBody')}</p> : (
          <>
            {biggestLoss ? (
              <section className="surface-inset u-p-3 u-grid u-gap-1" aria-labelledby="funnel-biggest-loss">
                <h4 id="funnel-biggest-loss" className="u-m-0">{t('biggestLossHeading')}</h4>
                <p className="u-m-0">{t('biggestLossBody', { count: biggestLoss.lost, n: fmt.number(biggestLoss.lost), pct: biggestLoss.pct, from: biggestLoss.from, to: biggestLoss.to })}</p>
              </section>
            ) : null}
            <DataTable caption={t('captionStats')} columns={statColumns} rows={statRows} rowKey={(s) => s.stepId} />
            {revenueMixed ? <p className="u-label-sm muted u-m-0">{t('revenueMixedNote')}</p> : null}
            {/* ADR 1023 D5 — completions no tracked visitor viewed (an unconsented
                form submission, a view older than the window): counted, but never
                inside a conversion rate, so a rate cannot pass 100%. */}
            {unattributedTotal > 0 ? <p className="u-label-sm muted u-m-0">{t('unattributedNote', { count: unattributedTotal })}</p> : null}
            {/* FUN-07 — what a period counts: visitors by the day they FIRST reached a
                step, so a returning visitor is not counted again in a later period. */}
            {stats.period?.since ? <p className="u-label-sm muted u-m-0" data-testid="stats-period-note">{t('statsPeriodNote', { since: fmt.date(`${stats.period.since}T12:00:00Z`) })}</p> : null}
            {/* FN-B-6 — the freshness the payload always carried: when the
                rollup last ran, and that views/completions age out of the
                event window while revenue joins all orders. */}
            <p className="u-label-sm muted u-m-0">
              {stats.rebuiltAt ? t('statsFreshness', { at: fmt.dateTime(stats.rebuiltAt) }) : t('statsNeverRebuilt')}{' '}
              {t('statsWindowNote', { n: fmt.number(stats.eventWindow) })}
            </p>
            {orgId && funnelId ? <FunnelSplitPanel orgId={orgId} funnelId={funnelId} period={statsPeriod} reloadKey={stats.rebuiltAt} /> : null}
            {stats.days.length > 0 ? (
              <details>
                <summary>{t('dailyTrend', { days: stats.days.length })}</summary>
                <table className="u-w-full">
                  <caption className="u-text-left">{t('captionDaily')}</caption>
                  <thead>
                    <tr><th scope="col" className="u-text-left">{t('colDay')}</th><th scope="col" className="u-text-right">{t('colViews')}</th><th scope="col" className="u-text-right">{t('colCompletions')}</th><th scope="col" className="u-text-left">{t('colConversion')}</th></tr>
                  </thead>
                  <tbody>
                    {stats.days.map((d) => {
                      const views = Object.values(d.steps).reduce((sum, c) => sum + c.views, 0);
                      const completions = Object.values(d.steps).reduce((sum, c) => sum + c.completions, 0);
                      return (
                        <tr key={d.day}>
                          <td>{d.day}</td>
                          <td className="u-text-right">{fmt.number(views)}</td>
                          <td className="u-text-right">{fmt.number(completions)}</td>
                          <td><progress max={Math.max(views, 1)} value={completions} aria-label={t('dayConversionLabel', { day: d.day })} /> {views > 0 ? `${Math.round((completions / views) * 100)}%` : '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </details>
            ) : null}
          </>
        )}
      </section>

      <section className="u-grid u-gap-2">
        <h3 className="u-m-0">{t('experimentHeading')}</h3>
        <div className="surface-form u-items-end">
          <label className="u-grid u-gap-1">
            <span className="u-label-sm">{t('fieldExpStep')}</span>
            <select value={expStepId} onChange={(e) => setExpStepId(e.target.value)}>
              <option value="">{t('pickStep')}</option>
              {funnel.steps.map((st: FunnelStep, ix) => <option key={st.stepId} value={st.stepId}>{ix + 1}. {st.name ?? t(`kind_${st.kind}`)}</option>)}
            </select>
          </label>
          {expStep && !expStep.experiment ? (
            <>
              <label className="u-grid u-gap-1">
                <span className="u-label-sm">{t('fieldChallenger')}</span>
                <select value={expChallenger} onChange={(e) => setExpChallenger(e.target.value)}>
                  <option value="">{t('pickPage')}</option>
                  {pages.filter((p) => p.status === 'published' && p.pageId !== expStep.pageId).map((p) => <option key={p.pageId} value={p.pageId}>{p.title}</option>)}
                </select>
              </label>
              {sameAsOptions.length > 0 ? (
                <label className="u-grid u-gap-1">
                  <span className="u-label-sm">{t('fieldSameVisitors')}</span>
                  <select value={sameAs} onChange={(e) => setExpSameAs(e.target.value)}>
                    <option value="">{t('sameVisitorsNone')}</option>
                    {sameAsOptions.map(({ st, ix }) => <option key={st.stepId} value={st.stepId}>{ix + 1}. {st.name ?? t(`kind_${st.kind}`)}</option>)}
                  </select>
                </label>
              ) : null}
              <Button variant="primary" onClick={() => void startExperiment()} disabled={busy || locked || !expChallenger}>{t('startExperiment')}</Button>
            </>
          ) : null}
          {expStep?.experiment ? (
            <span className="action-bar">
              <span className={expStep.experiment.status === 'running' ? 'chip chip--success' : 'chip chip--muted'}>{t(`exp_${expStep.experiment.status}`)}</span>
              {expStep.experiment.status === 'running' && orgAccess.canWrite ? <Button variant="quiet" onClick={() => void stopExperiment()}>{t('stopExperiment')}</Button> : null}
            </span>
          ) : null}
        </div>
        {/* EXP-04 — what sharing groups does to the result, before and after starting. */}
        {expStep && !expStep.experiment && sameAs ? <p className="u-label-sm muted u-m-0" data-testid="same-visitors-hint">{t('sameVisitorsHint', { step: numberedStep(sameAs) })}</p> : null}
        {expStep?.experiment?.sameVisitorsAsStepId ? <p className="u-label-sm muted u-m-0" data-testid="same-visitors-note">{t('sameVisitorsNote', { step: numberedStep(expStep.experiment.sameVisitorsAsStepId) })}</p> : null}
        {expResultsFailed ? (
          <div role="alert"><p className="u-m-0 u-label-sm">{t('resultsLoadFailed')}</p></div>
        ) : null}
        {/* ADR 0949 P0 (E-4) — a broken split withholds every verdict. */}
        {expResults?.significanceWithheld === 'srm' ? <Notice variant="warning">{t('expSrmNotice')}</Notice> : null}
        {/* ADR 0949 P1b (E-2) — retention removed events from the test's life. */}
        {expResults?.significanceWithheld === 'coverage' ? <Notice variant="warning">{t('expCoverageNotice')}</Notice> : null}
        {/* ADR 0949 P0 (E-1) — the verdict is fixed-horizon: say so wherever it shows. */}
        {expResults?.health?.stopEarly ? <p className="u-label-sm muted u-m-0">{t('expStopEarlyNote')}</p> : null}
        {expResults ? (
          <table className="data-table">
            <caption>{t('captionResults')}</caption>
            <thead><tr><th scope="col">{t('colVariant')}</th><th scope="col">{t('colSessions')}</th><th scope="col">{t('colCompletions')}</th><th scope="col">{t('colConversion')}</th><th scope="col">{t('colVerdict')}</th></tr></thead>
            <tbody>
              {expResults.variants.map((v) => (
                <tr key={v.key}>
                  <td>{v.key}{v.pageId === null ? ` (${t('holdout')})` : ` — ${pageTitle(v.pageId)}`}</td>
                  <td>{fmt.number(v.sessions)}</td>
                  <td>{fmt.number(v.conversions)}</td>
                  <td>{`${Math.round(v.conversionRate * 100)}%`}</td>
                  {/* EXP-07 — the verdict is valid read once, at the end: a running test shows
                      none (the counts stay). It appears when the test is stopped. */}
                  <td>{v.insufficientSample ? t('verdictInsufficient', { min: expResults.minSessionsPerVariant }) : v.significant === null ? '—' : expResults.status === 'running' ? t('verdictWhenStopped') : v.significant ? t('verdictSignificant') : t('verdictNotSignificant')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </section>
      </>)}
      </div>
      </TabPanel>
    </section>
    )}
    </OrgSelectionState>
  );
}
