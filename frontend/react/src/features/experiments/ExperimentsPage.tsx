/**
 * Experiments (ADR 0949 P2b) — the org's experiments, and a form to start a
 * Decide experiment on a CMS page or a funnel step. A new experiment is a
 * DRAFT: its plan, lock and launch happen on its own page. Legacy CMS page and
 * funnel step tests are listed too, read-only here. Gated by `experiments`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { StateCard } from '../../ui/StateCard.js';
import { Notice } from '../../ui/Notice.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { OrgSelectionState } from '../../ui/OrgSelectionState.js';
import { SkeletonRows } from '../../ui/Skeleton.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { toast } from '../../ui/toast.js';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { useFormat } from '../../i18n/useFormat.js';
import { listOrgs, listPages, listVersions, type Org, type Page, type PageVersionSummary } from '../cms/cmsClient.js';
import { listFunnels, type Funnel } from '../funnels/funnelsClient.js';
import { createExperiment, listExperiments, type Experiment, type SurfaceKind } from './experimentsClient.js';
import { ExperimentStatusChip } from './ExperimentStatusChip.js';
import { ExperimentOutcomeCell } from './ExperimentOutcomeCell.js';
import { ServeDefaultsSwitch } from './ServeDefaultsSwitch.js';
import { SplitWatchChoice } from './SplitWatchChoice.js';
import { OneChangeVersion } from './OneChangeVersion.js';

/** ADR 1290 (EXP-02) — variants besides A each surface takes (its arm cap minus the control). */
const MAX_VARIANTS: Record<SurfaceKind, number> = { 'cms.page': 5, 'funnel.step': 3 };
const letterOf = (i: number): string => String.fromCharCode(66 + i); // B, C, D…

/** An even split in whole percents; A takes the remainder, so the total is 100. */
export function evenArms(refs: readonly string[]): Array<{ key: string; ref: string | null; weight: number }> {
  const each = Math.floor(100 / (refs.length + 1));
  return [
    { key: 'control', ref: null, weight: 100 - each * refs.length },
    ...refs.map((ref, i) => ({ key: letterOf(i).toLowerCase(), ref, weight: each })),
  ];
}

const SKELETON = ['40%', '20%', '15%', '15%'];

/** EXP-20 — where a test stands, as the list filter groups it. */
export const EXPERIMENT_GROUPS = ['all', 'not_started', 'running', 'finished', 'promoted', 'rolled_back', 'abandoned'] as const;
export type ExperimentGroup = typeof EXPERIMENT_GROUPS[number];
const GROUP_STATUSES: Record<Exclude<ExperimentGroup, 'all'>, ReadonlyArray<Experiment['status']>> = {
  not_started: ['proposed', 'draft'],
  running: ['running'],
  finished: ['stopped', 'concluded', 'promoting'],
  promoted: ['promoted'],
  rolled_back: ['rolled_back'],
  abandoned: ['abandoned'],
};

/** EXP-20 — how a test came out. `none`: no result on record (a draft, a running or an
 *  Optimize test, or a result this person may not read), so no row is ever unreachable. */
export const EXPERIMENT_RESULTS = ['all', 'won', 'lost', 'no_clear_difference', 'invalid', 'not_enough_data', 'none'] as const;
export type ExperimentResult = typeof EXPERIMENT_RESULTS[number];

/** Every word typed must appear in the name, the hypothesis or the change tested (any case, any order). */
export function filterExperiments(rows: Experiment[], query: string, group: ExperimentGroup, result: ExperimentResult = 'all'): Experiment[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((e) => {
    if (group !== 'all' && !GROUP_STATUSES[group].includes(e.status)) return false;
    if (result !== 'all' && (e.outcome?.kind ?? 'none') !== result) return false;
    const text = `${e.name} ${e.hypothesis ?? ''} ${e.rationale?.change ?? ''}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

export function ExperimentsPage(): JSX.Element {
  const { t } = useTranslation('experiments');
  const { t: tc } = useTranslation('common');
  const fmt = useFormat();
  const navigate = useNavigate();
  const access = useFeatureAccess('experiments');
  const [searchParams] = useSearchParams();
  const [deepLinkOrg] = useState(() => searchParams.get('org'));
  // ADR 1246 P7 — a deep link may prefill the create form's target (the Measure
  // step's "Set up the experiment": `kind=funnel.step&target=<funnelId>:<stepId>`).
  // Applied once, for the linked workspace only; the person still names it and picks variant B.
  const [deepTarget] = useState(() => {
    const k = searchParams.get('kind');
    const ref = searchParams.get('target');
    return (k === 'cms.page' || k === 'funnel.step') && ref ? { kind: k as SurfaceKind, ref } : null;
  });
  const deepTargetApplied = useRef(false);
  const { orgs, orgId, setOrgId, orgsFailed, retry: retryOrgs } = useOrgSelection<Org>(listOrgs, access.enabled, deepLinkOrg ?? '');

  const [rows, setRows] = useState<Experiment[] | null>(null);
  const [rowsFailed, setRowsFailed] = useState(false);
  const load = useCallback(async (org: string) => {
    if (!org) return;
    setRows(null); setRowsFailed(false);
    try { setRows(await listExperiments(org)); } catch { setRowsFailed(true); }
  }, []);
  useEffect(() => { if (orgId) void load(orgId); }, [orgId, load]);

  // EXP-20 — the list's own search, status and result filters. Reset with the workspace.
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<ExperimentGroup>('all');
  const [result, setResult] = useState<ExperimentResult>('all');
  const clearFilters = useCallback(() => { setQuery(''); setGroup('all'); setResult('all'); }, []);
  useEffect(() => { clearFilters(); }, [orgId, clearFilters]);
  const shown = useMemo(() => filterExperiments(rows ?? [], query, group, result), [rows, query, group, result]);
  /** How many tests each status filter holds, shown beside its name (the board's "Running 1"). */
  const groupCounts = useMemo(() => {
    const counts = {} as Record<ExperimentGroup, number>;
    for (const g of EXPERIMENT_GROUPS) counts[g] = filterExperiments(rows ?? [], '', g).length;
    return counts;
  }, [rows]);
  const resultCounts = useMemo(() => {
    const counts = {} as Record<ExperimentResult, number>;
    for (const r of EXPERIMENT_RESULTS) counts[r] = filterExperiments(rows ?? [], '', 'all', r).length;
    return counts;
  }, [rows]);

  // ADR 1267 — the list comes first, as the board shows it; the create form opens
  // from "New test". It starts open when there is nothing to list yet, or when a
  // deep link came to set a test up.
  const [formOpen, setFormOpen] = useState(false);
  const showForm = formOpen || deepTarget !== null || (rows !== null && rows.length === 0);

  // The create form: a name, a target (page or funnel step) and one ref per variant (B, C…).
  const [name, setName] = useState('');
  const [kind, setKind] = useState<SurfaceKind>('cms.page');
  const [mode, setMode] = useState<'decide' | 'optimize'>('decide');
  const [pages, setPages] = useState<Page[]>([]);
  const [funnels, setFunnels] = useState<Funnel[]>([]);
  const [target, setTarget] = useState('');
  const [versions, setVersions] = useState<PageVersionSummary[]>([]);
  const [variantRefs, setVariantRefs] = useState<string[]>(['']);
  const [busy, setBusy] = useState(false);
  // A picker whose read failed says so; an empty list must mean "none exist".
  const [pickerFailed, setPickerFailed] = useState(false);
  useEffect(() => {
    if (!orgId) return;
    setTarget(''); setVariantRefs(['']); setPickerFailed(false);
    void listPages(orgId).then(setPages, () => setPickerFailed(true));
    void listFunnels(orgId).then(setFunnels, () => setPickerFailed(true));
    if (deepTarget && !deepTargetApplied.current && orgId === deepLinkOrg) {
      deepTargetApplied.current = true;
      setKind(deepTarget.kind);
      setTarget(deepTarget.ref);
    }
  }, [orgId, deepTarget, deepLinkOrg]);
  useEffect(() => {
    setVariantRefs(['']); setVersions([]);
    if (kind === 'cms.page' && orgId && target) void listVersions(orgId, target).then(setVersions, () => setPickerFailed(true));
  }, [kind, orgId, target]);

  const stepOptions = useMemo(() => funnels.flatMap((f) => f.steps.map((s) => ({ ref: `${f.funnelId}:${s.stepId}`, label: `${f.name} › ${s.name ?? s.kind}` }))), [funnels]);
  const variantOptions = kind === 'cms.page'
    ? versions.map((v) => ({ ref: v.versionId, label: v.origin === 'variant' && v.variantOf
      ? t('oneChangeOption', { n: fmt.number(v.version), fields: v.variantOf.fields.join(', ') })
      : t('versionOption', { n: fmt.number(v.version), title: v.snapshot.title }) }))
    : pages.filter((p) => p.status === 'published').map((p) => ({ ref: p.pageId, label: p.title }));

  const maxVariants = MAX_VARIANTS[kind];
  const ready = variantRefs.length > 0 && variantRefs.every(Boolean) && new Set(variantRefs).size === variantRefs.length;
  const setRef = (i: number, ref: string): void => setVariantRefs((rs) => rs.map((r, j) => (j === i ? ref : r)));
  // A version made here goes into the first empty variant, or a new one under the cap.
  const madeVersion = useCallback((v: PageVersionSummary) => {
    setVersions((vs) => [v, ...vs]);
    setVariantRefs((rs) => {
      const free = rs.indexOf('');
      if (free >= 0) return rs.map((r, j) => (j === free ? v.versionId : r));
      return rs.length < MAX_VARIANTS['cms.page'] ? [...rs, v.versionId] : rs;
    });
  }, []);

  const add = useCallback(async () => {
    if (!orgId || !name.trim() || !target || !ready) return;
    setBusy(true);
    try {
      const exp = await createExperiment(orgId, {
        name: name.trim(), surface: { kind, ref: target },
        arms: evenArms(variantRefs),
        // ADR 0949 P4 — Optimize starts with safe defaults the experiment page can edit.
        ...(mode === 'optimize' ? { mode, optimize: { rewardMetric: { kind: 'conversion' as const, name: 'conversion' }, floorPct: 5, epochMinutes: 1440 } } : {}),
      });
      toast.success(t('created'));
      navigate(`/experiments/${encodeURIComponent(exp.experimentId)}?org=${encodeURIComponent(orgId)}`);
    } catch (e) { toast.error(e instanceof Error ? e.message : t('createFailed')); }
    finally { setBusy(false); }
  }, [orgId, name, target, ready, variantRefs, kind, mode, navigate, t]);

  const href = useCallback((id: string) => `/experiments/${encodeURIComponent(id)}?org=${encodeURIComponent(orgId)}`, [orgId]);
  const columns = useMemo<DataColumn<Experiment>[]>(() => [
    { key: 'name', header: t('colName'), render: (e) => <Link to={href(e.experimentId)}>{e.name}</Link>, sortValue: (e) => e.name },
    { key: 'mode', header: t('colMode'), render: (e) => t(e.mode === 'optimize' ? 'modeOptimize' : 'modeDecide'), sortValue: (e) => e.mode },
    { key: 'surface', header: t('colSurface'), render: (e) => t(e.surface.kind === 'funnel.step' ? 'surfaceFunnelStep' : 'surfaceCmsPage') },
    { key: 'status', header: t('colStatus'), render: (e) => <ExperimentStatusChip experiment={e} />, sortValue: (e) => e.status },
    { key: 'outcome', header: t('colOutcome'), render: (e) => <ExperimentOutcomeCell experiment={e} />, sortValue: (e) => e.outcome?.kind ?? null },
    { key: 'created', header: t('colCreated'), render: (e) => fmt.date(e.createdAt), sortValue: (e) => e.createdAt },
  ], [t, fmt, href]);

  if (access.loading) {
    return (
      <section className="u-grid u-gap-4" data-walkthrough="experiments.page">
        <PageHeader eyebrow={t('eyebrow')} title={t('title')} />
        <SkeletonRows rows={4} columns={SKELETON} />
      </section>
    );
  }
  if (!access.enabled) {
    return (
      <section className="u-grid u-gap-4" data-walkthrough="experiments.page">
        <PageHeader eyebrow={t('eyebrow')} title={t('title')} />
        <StateCard title={t('notEnabledTitle')} body={t('notEnabledBody')} />
      </section>
    );
  }

  return (
    <section className="u-grid u-gap-4" data-walkthrough="experiments.page">
      <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('lede')}
        actions={orgs && orgs.length > 0 ? (
          <Button variant="primary" aria-expanded={showForm} aria-controls={showForm ? 'experiments-create' : undefined} onClick={() => setFormOpen((o) => !o)}>{t('newTest')}</Button>
        ) : null} />
      <OrgSelectionState orgs={orgs} orgsFailed={orgsFailed} retry={retryOrgs} emptyBody={t('orgsEmptyClause')} failedBody={t('orgsFailedClause')}>
        {pickerFailed ? <Notice variant="error" announce={t('pickerFailed')}>{t('pickerFailed')}</Notice> : null}

        {rowsFailed ? (
          <StateCard announce title={tc('loadFailedTitle')} body={tc('loadFailedBody')} action={<Button variant="secondary" onClick={() => void load(orgId)}>{tc('retry')}</Button>} />
        ) : rows === null ? <SkeletonRows rows={4} columns={SKELETON} /> : rows.length === 0 ? (
          <StateCard title={t('noneTitle')} body={t('noneBody')} />
        ) : (
          <>
            {/* EXP-20 — find a past test: by words in its name, hypothesis or
                change, by where it stands, and by how it came out, losses included.
                Filtering is over the rows already loaded. */}
            <div className="filterbar" role="group" aria-label={t('filterGroup')}>
              <input type="search" className="ui-input filterbar-search" value={query} onChange={(e) => setQuery(e.target.value)}
                placeholder={t('filterSearchPlaceholder')} aria-label={t('filterSearchLabel')} />
              <select value={group} onChange={(e) => setGroup(e.target.value as ExperimentGroup)} aria-label={t('filterStatusLabel')} className="u-w-auto">
                {EXPERIMENT_GROUPS.map((g) => <option key={g} value={g}>{t('filterGroupCount', { label: t(`filterGroup_${g}`), n: fmt.number(groupCounts[g]) })}</option>)}
              </select>
              <select value={result} onChange={(e) => setResult(e.target.value as ExperimentResult)} aria-label={t('filterOutcomeLabel')} className="u-w-auto">
                {EXPERIMENT_RESULTS.map((r) => <option key={r} value={r}>{t('filterGroupCount', { label: t(r === 'all' ? 'filterOutcomeAll' : `outcome_${r}`), n: fmt.number(resultCounts[r]) })}</option>)}
              </select>
              <span className="u-fs-12 muted" role="status" data-testid="experiments-count">{t('filterCount', { shown: shown.length, total: rows.length })}</span>
            </div>
            {shown.length === 0 ? (
              <StateCard title={t('filterNoneTitle')} body={t('filterNoneBody')}
                action={<Button variant="secondary" onClick={clearFilters}>{t('filterClear')}</Button>} />
            ) : (
              <DataTable caption={t('captionExperiments')} columns={columns} rows={shown} rowKey={(e) => e.experimentId} />
            )}
          </>
        )}
        {showForm ? (
          <form id="experiments-create" className="surface-card u-p-4 surface-form" onSubmit={(e) => { e.preventDefault(); void add(); }} aria-label={t('createFormLabel')}>
            <label className="u-grid u-gap-1">
              <span className="u-label-sm">{t('ui:orgPickerLabel')}</span>
              <select value={orgId} onChange={(e) => setOrgId(e.target.value)}>
                {orgs === null ? <option value="">{t('ui:orgPickerLoading')}</option> : null}
                {(orgs ?? []).map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
              </select>
            </label>
            <label className="u-grid u-gap-1">
              <span className="u-label-sm">{t('fieldName')}</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('namePlaceholder')} />
            </label>
            {/* DESIGN.md §5.1 — the radio-group precedent (RevokePackDialog): option
                text in the sans field-check register, its help tied by aria-describedby. */}
            <fieldset className="field">
              <legend className="field-label">{t('fieldMode')}</legend>
              <label className="field-check-label u-iflex u-gap-2 u-items-center">
                <input type="radio" name="exp-mode" checked={mode === 'decide'} onChange={() => setMode('decide')} aria-describedby="exp-mode-decide-help" />
                <span>{t('modeDecide')}</span>
              </label>
              <p id="exp-mode-decide-help" className="u-label-sm muted u-m-0">{t('modeDecideHelp')}</p>
              <label className="field-check-label u-iflex u-gap-2 u-items-center">
                <input type="radio" name="exp-mode" checked={mode === 'optimize'} onChange={() => setMode('optimize')} aria-describedby="exp-mode-optimize-help" />
                <span>{t('modeOptimize')}</span>
              </label>
              <p id="exp-mode-optimize-help" className="u-label-sm muted u-m-0">{t('modeOptimizeHelp')}</p>
            </fieldset>
            <label className="u-grid u-gap-1">
              <span className="u-label-sm">{t('fieldKind')}</span>
              <select value={kind} onChange={(e) => { setKind(e.target.value as SurfaceKind); setTarget(''); }}>
                <option value="cms.page">{t('surfaceCmsPage')}</option>
                <option value="funnel.step">{t('surfaceFunnelStep')}</option>
              </select>
            </label>
            <label className="u-grid u-gap-1">
              <span className="u-label-sm">{t(kind === 'cms.page' ? 'fieldPage' : 'fieldStep')}</span>
              <select value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="">{t('choose')}</option>
                {kind === 'cms.page'
                  ? pages.map((p) => <option key={p.pageId} value={p.pageId}>{p.title}</option>)
                  : stepOptions.map((s) => <option key={s.ref} value={s.ref}>{s.label}</option>)}
              </select>
            </label>
            {variantRefs.map((ref, i) => (
              <div key={i} className="u-flex u-gap-2 u-items-end">
                <label className="u-grid u-gap-1 u-flex-1">
                  <span className="u-label-sm">{t(kind === 'cms.page' ? 'fieldVariantVersion' : 'fieldVariantPage', { letter: letterOf(i) })}</span>
                  <select value={ref} onChange={(e) => setRef(i, e.target.value)} disabled={!target}>
                    <option value="">{t('choose')}</option>
                    {/* A version already in another variant is not offered twice. */}
                    {variantOptions.filter((o) => o.ref === ref || !variantRefs.includes(o.ref)).map((o) => <option key={o.ref} value={o.ref}>{o.label}</option>)}
                  </select>
                </label>
                {variantRefs.length > 1 ? (
                  <Button variant="quiet" className="u-w-auto" onClick={() => setVariantRefs((rs) => rs.filter((_, j) => j !== i))}>{t('removeVariant', { letter: letterOf(i) })}</Button>
                ) : null}
              </div>
            ))}
            <span className="u-label-sm muted">{t('variantHelp')}</span>
            {variantRefs.length < maxVariants ? (
              <Button variant="secondary" className="u-w-auto" disabled={!target} onClick={() => setVariantRefs((rs) => [...rs, ''])}>{t('addVariant', { letter: letterOf(variantRefs.length) })}</Button>
            ) : <span className="u-label-sm muted">{t('variantCap', { n: fmt.number(maxVariants) })}</span>}
            {kind === 'cms.page' && target ? <OneChangeVersion orgId={orgId} pageId={target} onMade={madeVersion} /> : null}
            <Button variant="primary" type="submit" disabled={busy || !orgId || !name.trim() || !target || !ready}>{t('create')}</Button>
          </form>
        ) : null}
        <section className="u-grid u-gap-3" aria-labelledby="experiments-settings">
          <h2 id="experiments-settings" className="u-m-0">{t('settingsHeading')}</h2>
            <ServeDefaultsSwitch orgId={orgId} />
            <SplitWatchChoice orgId={orgId} />
        </section>
      </OrgSelectionState>
    </section>
  );
}
