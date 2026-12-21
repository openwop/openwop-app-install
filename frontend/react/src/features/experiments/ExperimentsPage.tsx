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
import { ServeDefaultsSwitch } from './ServeDefaultsSwitch.js';
import { SplitWatchChoice } from './SplitWatchChoice.js';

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

/** Every word typed must appear in the name or the hypothesis (any case, any order). */
export function filterExperiments(rows: Experiment[], query: string, group: ExperimentGroup): Experiment[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((e) => {
    if (group !== 'all' && !GROUP_STATUSES[group].includes(e.status)) return false;
    const text = `${e.name} ${e.hypothesis ?? ''}`.toLowerCase();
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

  // EXP-20 — the list's own search and status filter. Reset with the workspace.
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<ExperimentGroup>('all');
  useEffect(() => { setQuery(''); setGroup('all'); }, [orgId]);
  const shown = useMemo(() => filterExperiments(rows ?? [], query, group), [rows, query, group]);

  // The create form: a name, a target (page or funnel step) and the variant B ref.
  const [name, setName] = useState('');
  const [kind, setKind] = useState<SurfaceKind>('cms.page');
  const [mode, setMode] = useState<'decide' | 'optimize'>('decide');
  const [pages, setPages] = useState<Page[]>([]);
  const [funnels, setFunnels] = useState<Funnel[]>([]);
  const [target, setTarget] = useState('');
  const [versions, setVersions] = useState<PageVersionSummary[]>([]);
  const [variantRef, setVariantRef] = useState('');
  const [busy, setBusy] = useState(false);
  // A picker whose read failed says so; an empty list must mean "none exist".
  const [pickerFailed, setPickerFailed] = useState(false);
  useEffect(() => {
    if (!orgId) return;
    setTarget(''); setVariantRef(''); setPickerFailed(false);
    void listPages(orgId).then(setPages, () => setPickerFailed(true));
    void listFunnels(orgId).then(setFunnels, () => setPickerFailed(true));
    if (deepTarget && !deepTargetApplied.current && orgId === deepLinkOrg) {
      deepTargetApplied.current = true;
      setKind(deepTarget.kind);
      setTarget(deepTarget.ref);
    }
  }, [orgId, deepTarget, deepLinkOrg]);
  useEffect(() => {
    setVariantRef(''); setVersions([]);
    if (kind === 'cms.page' && orgId && target) void listVersions(orgId, target).then(setVersions, () => setPickerFailed(true));
  }, [kind, orgId, target]);

  const stepOptions = useMemo(() => funnels.flatMap((f) => f.steps.map((s) => ({ ref: `${f.funnelId}:${s.stepId}`, label: `${f.name} › ${s.name ?? s.kind}` }))), [funnels]);
  const variantOptions = kind === 'cms.page'
    ? versions.map((v) => ({ ref: v.versionId, label: t('versionOption', { n: fmt.number(v.version), title: v.snapshot.title }) }))
    : pages.filter((p) => p.status === 'published').map((p) => ({ ref: p.pageId, label: p.title }));

  const add = useCallback(async () => {
    if (!orgId || !name.trim() || !target || !variantRef) return;
    setBusy(true);
    try {
      const exp = await createExperiment(orgId, {
        name: name.trim(), surface: { kind, ref: target },
        arms: [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: variantRef, weight: 50 }],
        // ADR 0949 P4 — Optimize starts with safe defaults the experiment page can edit.
        ...(mode === 'optimize' ? { mode, optimize: { rewardMetric: { kind: 'conversion' as const, name: 'conversion' }, floorPct: 5, epochMinutes: 1440 } } : {}),
      });
      toast.success(t('created'));
      navigate(`/experiments/${encodeURIComponent(exp.experimentId)}?org=${encodeURIComponent(orgId)}`);
    } catch (e) { toast.error(e instanceof Error ? e.message : t('createFailed')); }
    finally { setBusy(false); }
  }, [orgId, name, target, variantRef, kind, mode, navigate, t]);

  const href = useCallback((id: string) => `/experiments/${encodeURIComponent(id)}?org=${encodeURIComponent(orgId)}`, [orgId]);
  const columns = useMemo<DataColumn<Experiment>[]>(() => [
    { key: 'name', header: t('colName'), render: (e) => <Link to={href(e.experimentId)}>{e.name}</Link>, sortValue: (e) => e.name },
    { key: 'mode', header: t('colMode'), render: (e) => t(e.mode === 'optimize' ? 'modeOptimize' : 'modeDecide'), sortValue: (e) => e.mode },
    { key: 'surface', header: t('colSurface'), render: (e) => t(e.surface.kind === 'funnel.step' ? 'surfaceFunnelStep' : 'surfaceCmsPage') },
    { key: 'status', header: t('colStatus'), render: (e) => <ExperimentStatusChip experiment={e} />, sortValue: (e) => e.status },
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
      <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('lede')} />
      <OrgSelectionState orgs={orgs} orgsFailed={orgsFailed} retry={retryOrgs} emptyBody={t('orgsEmptyClause')} failedBody={t('orgsFailedClause')}>
        {pickerFailed ? <Notice variant="error" announce={t('pickerFailed')}>{t('pickerFailed')}</Notice> : null}
        <ServeDefaultsSwitch orgId={orgId} />
        <SplitWatchChoice orgId={orgId} />
        <form className="surface-card u-p-4 surface-form" onSubmit={(e) => { e.preventDefault(); void add(); }} aria-label={t('createFormLabel')}>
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
          <label className="u-grid u-gap-1">
            <span className="u-label-sm">{t(kind === 'cms.page' ? 'fieldVariantVersion' : 'fieldVariantPage')}</span>
            <select value={variantRef} onChange={(e) => setVariantRef(e.target.value)} disabled={!target}>
              <option value="">{t('choose')}</option>
              {variantOptions.map((o) => <option key={o.ref} value={o.ref}>{o.label}</option>)}
            </select>
            <span className="u-label-sm muted">{t('variantHelp')}</span>
          </label>
          <Button variant="primary" type="submit" disabled={busy || !orgId || !name.trim() || !target || !variantRef}>{t('create')}</Button>
        </form>

        {rowsFailed ? (
          <StateCard announce title={tc('loadFailedTitle')} body={tc('loadFailedBody')} action={<Button variant="secondary" onClick={() => void load(orgId)}>{tc('retry')}</Button>} />
        ) : rows === null ? <SkeletonRows rows={4} columns={SKELETON} /> : rows.length === 0 ? (
          <StateCard title={t('noneTitle')} body={t('noneBody')} />
        ) : (
          <>
            {/* EXP-20 — find a past test: by words in its name or hypothesis, and by
                where it ended. Filtering is over the rows already loaded. */}
            <div className="filterbar" role="group" aria-label={t('filterGroup')}>
              <input type="search" className="ui-input filterbar-search" value={query} onChange={(e) => setQuery(e.target.value)}
                placeholder={t('filterSearchPlaceholder')} aria-label={t('filterSearchLabel')} />
              <select value={group} onChange={(e) => setGroup(e.target.value as ExperimentGroup)} aria-label={t('filterStatusLabel')} className="u-w-auto">
                {EXPERIMENT_GROUPS.map((g) => <option key={g} value={g}>{t(`filterGroup_${g}`)}</option>)}
              </select>
              <span className="u-fs-12 muted" role="status" data-testid="experiments-count">{t('filterCount', { shown: shown.length, total: rows.length })}</span>
            </div>
            {shown.length === 0 ? (
              <StateCard title={t('filterNoneTitle')} body={t('filterNoneBody')}
                action={<Button variant="secondary" onClick={() => { setQuery(''); setGroup('all'); }}>{t('filterClear')}</Button>} />
            ) : (
              <DataTable caption={t('captionExperiments')} columns={columns} rows={shown} rowKey={(e) => e.experimentId} />
            )}
          </>
        )}
      </OrgSelectionState>
    </section>
  );
}
