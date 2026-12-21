/**
 * Projects page (ADR 0046) — the `kind:'project'` Subject surface. Lists the
 * workspace's projects (the ones the caller can read) from the portfolio read
 * (ADR 1094), every page of it. ADR 1271: a count line, a search over name,
 * goal and subtitle, one filter chip per phase (the deployment's phase
 * provider's, else the charter status), and a List (a table: Project · Phase ·
 * Lead · Next) or Board (a column per phase) view. Creating one opens a dialog
 * from the header's "New project" button (issue 5921: the form used to sit
 * above the list on every visit). Uses the shared `ui/` primitives.
 */

import { Button } from '../../ui/Button.js';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../ui/PageHeader.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { TextField, SelectField } from '../../ui/Field.js';
import { CreateDialog } from '../../ui/CreateDialog.js';
import { announce } from '../../ui/announce.js';
import { ViewToggle, useViewMode } from '../../ui/ViewToggle.js';
import { DataTable } from '../../ui/DataTable.js';
import { FolderIcon, PlusIcon } from '../../ui/icons/index.js';
import { getEffectiveAccess } from '../../client/accessClient.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { OrgSelectionState } from '../../ui/OrgSelectionState.js';
import { loadErrorMessage } from '../../client/loadErrorMessage.js';
import { listPortfolio, createProject, listOrgs, type PortfolioRow, type Org } from './projectsClient.js';
import { ProjectBoardCard, projectColumns } from './ProjectViews.js';
import { groupRows, matchesQuery } from './projectPhases.js';

/** The chip that shows every phase. */
const ALL = '__all';

export function ProjectsPage(): JSX.Element {
  const { t } = useTranslation('projects');
  const [projects, setProjects] = useState<PortfolioRow[] | null>(null);

  const [error, setError] = useState<string | null>(null);
  /** The list read FAILED — distinct from `null` (loading) and `[]` (genuinely
   *  none). #2596's correction: the right resolution depends on what the EMPTY
   *  state says, and this one instructs. */
  const [loadFailed, setLoadFailed] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  // ADR 0063 — only offer "Create project" to a caller who can actually write
  // somewhere in this workspace (createProject needs `workspace:write` in the
  // chosen org), so a read-only member doesn't get a form that 403s on submit.
  // This is the active-workspace write union; a multi-org caller with mixed
  // scopes still picks the org, and the backend re-checks per-org, fail-closed.
  const [canCreate, setCanCreate] = useState(false);
  /** UX_UPGRADE-projects R2 (PRJ2-M4) — the two reads that gate creation used
   *  to fail into `catch {}` / `catch(false)`. Both failures LOOK like an
   *  answer about the workspace rather than a failure to get one:
   *   - `listOrgs` → the workspace picker renders EMPTY, `effectiveOrg` is `''`,
   *     and the Create button is permanently disabled. Told: this workspace has
   *     no orgs to create in. True: the org read failed.
   *   - `getEffectiveAccess` → `canCreate` false hides the entire form. Staying
   *     fail-closed is correct (the backend re-checks anyway), but saying
   *     nothing turns "we could not confirm your permission" into "you do not
   *     have permission", which is a claim we never verified.
   *
   *  The org half is NOT hand-rolled here. The first fix added a bespoke
   *  `orgsFailed` flag + its own notice — making this the 19th copy of an idiom
   *  the app had already extracted twice over, and reproducing the mistake the
   *  extraction exists to stop: the notice went INSIDE the create form, below
   *  the picker, so a failed read still rendered a workspace `<select>` and a
   *  dead Create button above it. `useOrgSelection` owns the three states and
   *  `OrgSelectionState` owns the branch ORDER (failed → empty → loading), and
   *  the ratchet in `ui/__tests__/orgSelectionEdgeRatchet.test.ts` is what
   *  caught the duplicate. */
  const { orgs, orgId, setOrgId, orgsFailed, retry: retryOrgs } = useOrgSelection<Org>(listOrgs);
  const [accessFailed, setAccessFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [featuresOnly, setFeaturesOnly] = useState(false); // ADR 0852 D3
  // ADR 1271 — Grid became Board (cards in a column per phase), so a stored
  // 'grid' choice opens the Board, still cards; a new visitor starts on the List.
  const [viewMode, setViewMode] = useViewMode('projects', 'list');
  const [phase, setPhase] = useState<string>(ALL);

  const grouping = useMemo(() => groupRows(projects ?? [], t), [projects, t]);
  /** Search and the features-only box narrow the rows; the chip counts follow them. */
  const scoped = useMemo(() => {
    const rows = featuresOnly ? (projects ?? []).filter((p) => p.facet === 'feature') : (projects ?? []);
    return rows.filter((p) => matchesQuery(p, query));
  }, [projects, query, featuresOnly]);
  const countOf = (id: string): number => scoped.filter((r) => grouping.keyOf(r) === id).length;
  // A phase that left the grouping (a reload moved its last project) falls back to All.
  const activePhase = phase === ALL || grouping.groups.some((g) => g.id === phase) ? phase : ALL;
  const visible = activePhase === ALL ? scoped : scoped.filter((r) => grouping.keyOf(r) === activePhase);
  const anyFeature = (projects ?? []).some((p) => p.facet === 'feature');
  const openCount = (projects ?? []).filter((p) => p.status !== 'done').length;
  const columns = useMemo(() => projectColumns(t, grouping, grouping.groups), [t, grouping]);

  const refresh = useCallback(async () => {
    try { setLoadFailed(false); setProjects(await listPortfolio()); }
    catch (e) {
      setError(loadErrorMessage(t, e));
      setLoadFailed(true);
    }
  }, [t]);

  useEffect(() => {
    void refresh();
    void getEffectiveAccess()
      .then((a) => { setCanCreate(a.scopes.includes('workspace:write')); setAccessFailed(false); })
      // Still fail-closed on the affordance — but now we say WHY it is missing.
      .catch(() => { setCanCreate(false); setAccessFailed(true); });
  }, [refresh]);

  const effectiveOrg = orgId;

  const onCreate = async (): Promise<void> => {
    const created = name.trim();
    try { await createProject(effectiveOrg, created); }
    // The client's message is `createProject failed (403)`: classify it and show the
    // localized reason, as the page did before the dialog (UX_UPGRADE-projects R2).
    catch (err) { throw new Error(`${t('createProjectError')} ${loadErrorMessage(t, err)}`); }
    setName('');
    announce(t('projectCreated', { name: created }));
    await refresh();
  };
  const openCreate = (): void => { setError(null); setCreateOpen(true); };
  const newProjectButton = <Button variant="primary" size="sm" onClick={openCreate}><PlusIcon size={13} /> {t('newProject')}</Button>;

  return (
    <div data-walkthrough="projects.page">
      <PageHeader
        eyebrow={t('listEyebrow')}
        title={t('listTitle')}
        lede={projects && projects.length > 0
          ? `${t('summaryProjects', { count: projects.length })} · ${t('summaryOpen', { count: openCount })}`
          : t('listLede')}
        actions={canCreate ? newProjectButton : undefined}
      />
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}

      {/* PRJ2-M4 — the access read failed, so we cannot say whether this person
          may create a project. The form stays hidden (fail-closed) and the
          reason is stated, instead of impersonating a permission answer. */}
      {accessFailed ? (
        <Notice variant="warning" announce={t('accessCheckFailed')}>{t('accessCheckFailed')}</Notice>
      ) : null}

      {createOpen ? (
        <CreateDialog
          title={t('newProject')}
          submitLabel={<><PlusIcon size={14} /> {t('createProject')}</>}
          canSubmit={!!effectiveOrg && !!name.trim()}
          ready={!orgsFailed && (orgs?.length ?? 0) > 0}
          onSubmit={onCreate}
          onClose={() => setCreateOpen(false)}
          errorFallback={t('createProjectError')}
        >
          {/* Failed → empty → loading, in that order, owned by the shared
              component. Its children render ONLY once the read succeeded with
              at least one workspace — so a failed read can no longer present a
              picker and a dead Create button, which the bespoke notice did. */}
          <OrgSelectionState
            orgs={orgs}
            orgsFailed={orgsFailed}
            retry={retryOrgs}
            variant="inline"
            emptyBody={t('orgsEmptyBody')}
            failedBody={t('orgsFailedBody')}
          >
            <SelectField label={t('ui:orgPickerLabel')} value={effectiveOrg} onChange={(e) => setOrgId(e.target.value)}>
              {(orgs ?? []).map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
            </SelectField>
            <TextField label={t('newProjectNameLabel')} value={name} onChange={(e) => setName(e.target.value)} placeholder={t('newProjectNamePlaceholder')} />
          </OrgSelectionState>
        </CreateDialog>
      ) : null}

      {projects === null && loadFailed ? (
        // NOT an empty list: this page's empty state reads "No projects yet —
        // create one above", which invites creating a project that may already
        // exist. Ordered ABOVE the loading branch or the spinner wins and the
        // distinction is decorative.
        <StateCard announce icon={<FolderIcon size={20} />} title={t('loadFailedTitle')} body={t('loadFailedBody')} />
      ) : projects === null ? (
        <StateCard icon={<FolderIcon size={20} />} title={t('loadingProjects')} loading />
      ) : projects.length === 0 ? (
        <StateCard icon={<FolderIcon size={20} />} title={t('noProjectsTitle')} body={t('noProjectsBody')} action={canCreate ? newProjectButton : undefined} />
      ) : (
        <>
          <div className="filterbar" role="group" aria-label={t('filterGroup')}>
            <input
              type="search"
              className="ui-input filterbar-search"
              placeholder={t('filterPlaceholder')}
              aria-label={t('filterAria')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {anyFeature || featuresOnly ? (
              <label className="u-flex u-items-center u-gap-1 u-fs-13">
                <input type="checkbox" checked={featuresOnly} onChange={(e) => setFeaturesOnly(e.target.checked)} /> {t('facetFeaturesOnly')}
              </label>
            ) : null}
            <ViewToggle value={viewMode} onChange={setViewMode} labels={{ grid: t('viewBoard'), list: t('viewList') }} className="u-ml-auto" />
          </div>

          <div className="projects-phase-chips" role="group" aria-label={t('phaseFilterGroup')}>
            <Button variant="primary" className="chip" aria-pressed={activePhase === ALL} onClick={() => setPhase(ALL)}>
              {t('phaseAll', { n: scoped.length })}
            </Button>
            {grouping.groups.map((g) => (
              <Button key={g.id} variant="primary" className="chip" aria-pressed={activePhase === g.id} onClick={() => setPhase(g.id)}>
                {t('phaseChip', { label: g.label, n: countOf(g.id) })}
              </Button>
            ))}
          </div>

          {scoped.length === 0 ? (
            <StateCard
              icon={<FolderIcon size={20} />}
              title={t('noMatchTitle')}
              body={t('noMatchBody')}
              action={<Button variant="secondary" onClick={() => { setQuery(''); setFeaturesOnly(false); }}>{t('clearSearch')}</Button>}
            />
          ) : viewMode === 'grid' ? (
            <div className="projects-board" role="region" tabIndex={0} aria-label={t('boardLabel')}>
              {grouping.groups.filter((g) => activePhase === ALL || g.id === activePhase).map((g) => {
                const rows = visible.filter((r) => grouping.keyOf(r) === g.id);
                return (
                  <section key={g.id} className="projects-board-col" aria-label={g.label}>
                    <h2 className="projects-board-col-head"><span>{g.label}</span><span className="muted">{rows.length}</span></h2>
                    {rows.length === 0
                      ? <p className="muted u-fs-13 u-m-0">{t('phaseEmpty')}</p>
                      : rows.map((r) => <ProjectBoardCard key={r.id} row={r} />)}
                  </section>
                );
              })}
            </div>
          ) : visible.length === 0 ? (
            <p className="muted">{t('phaseEmpty')}</p>
          ) : (
            <div className="surface-card u-p-0">
              <DataTable columns={columns} rows={visible} rowKey={(r) => r.id} caption={t('tableCaption')} stack />
            </div>
          )}
        </>
      )}
    </div>
  );
}
