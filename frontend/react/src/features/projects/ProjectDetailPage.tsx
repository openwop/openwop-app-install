/**
 * Project detail (ADR 0046) — the `kind:'project'` Subject's surfaces: a Board tab
 * (the project's kanban board, embedded via the shared `<AgentBoardPanel>` board
 * renderer), a Memory tab (the `project:<id>` scope, via the shared
 * `<MemoryBrowser>`), and a Knowledge tab (cited documents over the generic subject
 * binding, via the shared `<SubjectKnowledgePanel>`). Reuses the existing renderers
 * — no bespoke board/memory/knowledge UI.
 */

import { Button } from '../../ui/Button.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { PageHeader } from '../../ui/PageHeader.js';

import { confirm } from '../../ui/confirm.js';import { Tabs, TabPanel } from '../../ui/Tabs.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { FolderIcon, TrashIcon } from '../../ui/icons/index.js';
import { AgentBoardPanel } from '../../agents/AgentBoardPanel.js';
import { MemoryBrowser } from '../../memory/MemoryBrowser.js';
import { MemoryProposals } from './MemoryProposals.js';
import { SubjectKnowledgePanel, type SubjectKnowledgeClient } from '../../knowledge/SubjectKnowledgePanel.js';
import { ProjectSchedulesTab } from './ProjectSchedulesTab.js';
import { ProjectWorkflowsTab } from './ProjectWorkflowsTab.js';
import { ProjectOverviewTab } from './ProjectOverviewTab.js';
// ADR 0079 Phase 4 — strategy alignment is composed from the strategy feature
// (one-directional import; the strategy package never imports projects).
import { ProjectStrategyChips } from '../strategy/StrategyAlignment.js';
import { ProjectMembersTab } from './ProjectMembersTab.js';
import { ProjectChatTab } from './ProjectChatTab.js';
import { ProjectClientAccessTab } from './ProjectClientAccessTab.js';
import { ProjectClientMessages } from './ProjectClientMessages.js';
// ADR 0084 correction — notebooks (Sources) + podcasts as project tabs, not standalone.
import { useFeatureAccess, useFeatureVisible } from '../../featureToggles/FeatureAccessContext.js';
import { featureProjectTabs } from '../registry.js';
import { ADOPTER_PROJECT_TABS_LAYER, shapeProjectTabs } from './adopterProjectTabs.js';
import { featureLazyProjectTabs } from '../featureExtensions.js';
import { ProjectSourcesPanel } from '../notebooks/NotebooksPage.js';
import { ProjectPodcastPanel } from '../podcasts/PodcastStudioPage.js';
import { classifyHttpError } from '../../client/classifyHttpError.js';
import { loadErrorMessage } from '../../client/loadErrorMessage.js';
import { toast } from '../../ui/toast.js';
import { formatList, formatNumber } from '../../i18n/format.js';
import { setProjectFacet, getProject, deleteProject, deleteRefusalOf, getDeletePreview, listMemory, addMemory, deleteMemory, type Project, type ProjectDependentCounts } from './projectsClient.js';
import {
  getProjectKnowledge, listOrgs, createCollection, unbindCollection, ingestText, deleteDocument, retrieve,
} from './projectKnowledgeClient.js';

type HostTab = 'overview' | 'members' | 'clients' | 'chat' | 'board' | 'memory' | 'knowledge' | 'sources' | 'podcast' | 'workflows' | 'schedules';
/** A host tab, or a feature-contributed tab's key (ADR 1090). */
type Tab = HostTab | (string & {});

/** ADR 1090 — every contributed tab, computed once: the registry is fixed at boot.
 *  Core-shrink W2c — the lazily declared ones too (the team ledger's Ledger tab),
 *  after the eager ones, in the same order rule. */
const CONTRIBUTED_TABS = [...featureProjectTabs(), ...featureLazyProjectTabs()]
  .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.key.localeCompare(b.key));

const TAB_LABEL_KEYS: Record<HostTab, string> = {
  overview: 'tabOverview',
  members: 'tabMembers',
  // ADR 1099 P1 — inviting outside parties to this project.
  clients: 'tabClientAccess',
  chat: 'tabChat',
  board: 'tabBoard',
  memory: 'tabMemory',
  knowledge: 'tabKnowledge',
  // ADR 0084 correction — notebooks (Sources) + podcasts surfaced as project tabs.
  sources: 'tabSources',
  podcast: 'tabPodcast',
  workflows: 'tabWorkflows',
  schedules: 'tabSchedules',
};

/** ADR 1090 D3 — the host's own tab keys; a contributed key may not repeat one. */
export const HOST_TAB_KEYS: readonly string[] = Object.keys(TAB_LABEL_KEYS);

export function ProjectDetailPage(): JSX.Element {
  const { t } = useTranslation('projects');
  const { projectId = '' } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const [project, setProject] = useState<Project | null>(null);
  /** UX_UPGRADE-projects R2 (PRJ2-M3) — the LOAD failure, which legitimately
   *  replaces the page: with no project there is nothing to render. Kept
   *  strictly separate from `actionError` below, because one `error` state
   *  meant a failed DELETE — an action that changed NOTHING — unmounted the
   *  whole project. The user's tabs, their place, and every unsaved edit in
   *  them went with it, and the surviving screen was a bare error notice with
   *  no way back: the project still existed, but the app now behaved as if it
   *  had never loaded. */
  const [loadError, setLoadError] = useState<string | null>(null);
  /** An ACTION failed (delete). The project is intact and stays on screen. */
  const [actionError, setActionError] = useState<string | null>(null);
  /** ADR 1092 D2 — bumped when a proposal is approved, so the memory list reloads. */
  const [memoryVersion, setMemoryVersion] = useState(0);
  const [searchParams, setSearchParams] = useSearchParams();
  // ADR 0054 — Members (membership + visibility) and Chat are always-on
  // (graduated off the `project-collab` toggle 2026-06-16). ADR 0084 correction —
  // Sources (notebooks) + Podcast appear as project tabs ONLY when their toggle is
  // enabled for the tenant (notebooks/podcasts default OFF).
  const notebooksEnabled = useFeatureAccess('notebooks').enabled;
  const podcastsEnabled = useFeatureAccess('podcasts').enabled;
  // ADR 1099 P1 — Client access shows when the sub-toggle is on and the caller can
  // write here; the routes still decide (an editor who is not an admin is told so).
  const clientPortalEnabled = useFeatureAccess('projects.client-portal').enabled;
  const HOST_TABS: readonly HostTab[] = [
    'overview', 'members',
    ...(clientPortalEnabled && project?.canWrite ? ['clients' as const] : []),
    'chat', 'board', 'memory', 'knowledge',
    ...(notebooksEnabled ? ['sources' as const] : []),
    ...(podcastsEnabled ? ['podcast' as const] : []),
    'workflows', 'schedules',
  ];
  // ADR 1090 — a contributed tab follows its feature's visibility; a key that
  // repeats a host tab or an earlier contribution is dropped (the first wins).
  const visible = useFeatureVisible();
  const contributed = useMemo(() => {
    const seen = new Set<string>(HOST_TAB_KEYS);
    const out: typeof CONTRIBUTED_TABS = [];
    for (const c of CONTRIBUTED_TABS) {
      if (!visible(c.featureId) || seen.has(c.key)) continue;
      // ADR 1095 — a role-limited tab: a writer always sees it, others by their project role.
      if (c.forRoles && !(project?.canWrite || (project?.myRole && c.forRoles.includes(project.myRole)))) continue;
      seen.add(c.key);
      out.push(c);
    }
    return out;
  }, [visible, project?.canWrite, project?.myRole]);
  // Core-shrink W2c — a contributed tab may sit right after a visible host tab
  // (`afterHostTab`); the rest follow the host tabs, as before.
  const ALL_TABS: readonly Tab[] = [
    ...HOST_TABS.flatMap((h) => [h, ...contributed.filter((c) => c.afterHostTab === h).map((c) => c.key)]),
    ...contributed.filter((c) => !c.afterHostTab || !HOST_TABS.includes(c.afterHostTab as HostTab)).map((c) => c.key),
  ];
  const tabParam = searchParams.get('tab');
  // ADR 1090 P2 — the adopter's order and hidden tabs. A link to a hidden tab still opens it.
  const TABS: readonly Tab[] = shapeProjectTabs(ALL_TABS, ADOPTER_PROJECT_TABS_LAYER, tabParam);
  const home = project ? contributed.find((c) => TABS.includes(c.key) && c.isHome?.(project))?.key : undefined;
  const tab: Tab = TABS.find((id) => id === tabParam) ?? home ?? TABS.find((id) => id === 'overview') ?? TABS[0] ?? 'overview';
  // PROJ-UX-2 — the charter editor (Overview tab) reports its dirty state here,
  // and the ONE `setTab` seam intercepts a tab click that would unmount it: the
  // tab bar sits directly above the editor, so a stray click used to destroy an
  // entire drafted charter with no prompt. A ref, not state: the guard is read
  // inside the click handler only — re-rendering the page per keystroke of the
  // charter brief would be waste.
  const charterDirtyRef = useRef(false);
  const onCharterDirtyChange = useCallback((d: boolean): void => { charterDirtyRef.current = d; }, []);
  // ADR 1103 D9 — the Sources tab's drafts (source text, YouTube URL, note) ride the
  // same guard: switching tab unmounts them.
  const sourcesDirtyRef = useRef(false);
  const onSourcesDirtyChange = useCallback((d: boolean): void => { sourcesDirtyRef.current = d; }, []);
  const setTab = (next: Tab): void => {
    void (async () => {
      if (next !== tab && (charterDirtyRef.current || sourcesDirtyRef.current)) {
        const ok = await confirm({
          title: t('ui:unsavedLeaveTitle'),
          body: t('ui:unsavedLeaveBody'),
          danger: true,
          confirmLabel: t('ui:unsavedLeaveConfirm'),
        });
        if (!ok) return; // stay — the draft survives
        charterDirtyRef.current = false; // discarded with the unmounting editor
        sourcesDirtyRef.current = false;
      }
      setSearchParams((p) => { const n = new URLSearchParams(p); n.set('tab', next); return n; }, { replace: true });
    })();
  };

  useEffect(() => {
    let cancelled = false;
    void getProject(projectId)
      .then((p) => { if (!cancelled) setProject(p); })
      // A 404 is the one status with a domain meaning here (the project is
      // gone, not the request); everything else falls through to the shared
      // localized classification rather than the raw `getProject failed (503)`.
      .catch((e) => {
        if (cancelled) return;
        setLoadError(classifyHttpError(e).kind === 'not-found' ? t('projectNotFound') : loadErrorMessage(t, e));
      });
    return () => { cancelled = true; };
  }, [projectId, t]);

  const list = useCallback(() => listMemory(projectId), [projectId]);
  const add = useCallback((content: string) => addMemory(projectId, content), [projectId]);
  const remove = useCallback((noteId: string) => deleteMemory(projectId, noteId), [projectId]);

  const knowledgeClient = useMemo<SubjectKnowledgeClient>(() => ({
    getKnowledge: () => getProjectKnowledge(projectId),
    listOrgs: () => listOrgs(),
    createCollection: (orgId, name) => createCollection(projectId, orgId, name),
    unbindCollection: (collectionId) => unbindCollection(projectId, collectionId),
    ingestText: (orgId, collectionId, title, text) => ingestText(projectId, orgId, collectionId, title, text),
    deleteDocument: (orgId, collectionId, documentId) => deleteDocument(projectId, orgId, collectionId, documentId),
    retrieve: (query) => retrieve(projectId, query),
  }), [projectId]);

  /** ADR 0839 D2 — the non-zero dependent counts as localized phrases. */
  const dependentItems = (c: ProjectDependentCounts): string[] => [
    c.canvases ? t('dependentCanvases', { count: c.canvases, n: formatNumber(c.canvases) }) : '',
    c.documents ? t('dependentDocuments', { count: c.documents, n: formatNumber(c.documents) }) : '',
    c.entities ? t('dependentEntities', { count: c.entities, n: formatNumber(c.entities) }) : '',
    c.priorityLists ? t('dependentPriorityLists', { count: c.priorityLists, n: formatNumber(c.priorityLists) }) : '',
    c.teamLedger ? t('dependentTeamLedger') : '',
    // ADR 1099 P1 — grants to people outside the workspace are revoked with the project.
    c.collaboratorGrants ? t('dependentCollaboratorGrants', { count: c.collaboratorGrants, n: formatNumber(c.collaboratorGrants) }) : '',
  ].filter(Boolean);

  // ADR 0839 / grade-ux B1 — the delete now waits on a preview read BEFORE its confirm,
  // and the confirm is app-shell-mounted (it survives navigation). Without a guard, a
  // second click during either wait asked "Delete X?" again — once even AFTER X was gone
  // and the page had navigated away. One delete at a time, and the button says which
  // step it is on.
  const [deleting, setDeleting] = useState<'checking' | 'deleting' | null>(null);
  const [labelBusy, setLabelBusy] = useState(false);
  const deletingRef = useRef(false);

  const onDelete = async (): Promise<void> => {
    if (deletingRef.current) return;
    deletingRef.current = true;
    setDeleting('checking');
    try { await runDelete(); } finally { deletingRef.current = false; setDeleting(null); }
  };

  const runDelete = async (): Promise<void> => {
    // PROJ-UX-5 — the confirm NAMES the blast radius (board, memory, schedules,
    // the chat's full history — and, when the delete will erase one, the whole
    // ingested source corpus) instead of the generic "cannot be undone".
    //
    // ADR 0601 § Corrections (HIGH-2) — this used to ask `facet === 'notebook'`,
    // which is a DIFFERENT question from the one the backend answers when it
    // decides whether to erase the corpus. `ensureNotebookForProject` — what
    // opening the Sources tab calls — provisions a corpus and never stamps
    // `facet`, so that whole population got the generic warning and found out its
    // sources were gone from the SUCCESS TOAST afterwards. `deletesCorpus` is
    // computed by the server from the SAME predicate the eraser acts on, so the
    // consent and the consequence cannot drift apart again.
    const cascade = project?.deletesCorpus === true ? t('deleteCascadeBodyNotebook') : t('deleteCascadeBody');
    // ADR 0839 D2 — the delete now also takes what OTHER features keep under the project
    // (canvases, documents, priority lists, the team ledger). Name them before the person
    // commits. A failed count is said as such — never rendered as "nothing else".
    let dependents: string;
    try {
      const items = dependentItems(await getDeletePreview(projectId));
      dependents = items.length > 0 ? t('deleteDependents', { items: formatList(items) }) : '';
    } catch {
      dependents = t('deleteDependentsUnknown');
    }
    const body = [cascade, dependents, t('common:cannotBeUndone')].filter(Boolean).join(' ');
    if (!(await confirm({ title: t('deleteProjectConfirm', { name: project?.name ?? projectId }), body, danger: true, confirmLabel: t('common:delete') }))) return;
    setDeleting('deleting');
    setActionError(null);
    try {
      // PROJ-UX-5 — the backend's receipt finally gets a reader: surface the
      // counts as a toast (it survives the navigation — Toaster is at the shell).
      const receipt = await deleteProject(projectId);
      const summary = t('deleteReceipt', {
        conversations: formatNumber(receipt.conversationsDeleted ?? 0),
        memory: formatNumber(receipt.memoryEntriesCleared ?? 0),
        schedules: formatNumber(receipt.schedulesCleared ?? 0),
      });
      const removed = dependentItems(receipt.dependentsDeleted ?? {});
      toast.success([
        summary,
        receipt.notebookCorpusDeleted ? t('deleteReceiptCorpus') : '',
        removed.length > 0 ? t('deleteReceiptDependents', { items: formatList(removed) }) : '',
      ].filter(Boolean).join(' '));
      navigate('/projects');
    }
    catch (e) {
      const refusal = deleteRefusalOf(e);
      setActionError(`${t('deleteProjectError')} ${
        refusal?.reason === 'restricted_documents' ? t('deleteRestrictedSources', { count: refusal.count })
          : refusal ? t('deleteSyncedSources') : loadErrorMessage(t, e)}`);
    }
  };

  if (loadError) return <Notice variant="error" announce={loadError}>{loadError}</Notice>;
  if (!project) return <StateCard icon={<FolderIcon size={20} />} title={t('loadingProject')} loading />;

  // ADR 0063 — the caller's effective write access, projected by the read.
  // Fail-closed: a response without the field (or `false`) is treated as no-write,
  // so write affordances are hidden rather than shown-then-403. The backend
  // remains the authority on every write route.
  const canWrite = project.canWrite === true;
  const toggleFeature = async (): Promise<void> => {
    setLabelBusy(true); setActionError(null);
    try { setProject(await setProjectFacet(project.id, project.facet === 'feature' ? null : 'feature')); }
    catch { setActionError(t('facetSaveFailed')); }
    finally { setLabelBusy(false); }
  };

  return (
    <div>
      <PageHeader
        eyebrow={t('detailEyebrow')}
        title={project.name}
        lede={t('detailLede')}
        actions={canWrite ? (
          <>
            {/* ADR 0852 D3 — the feature label (a notebook / campaign project keeps its own). */}
            {project.facet !== 'notebook' && project.facet !== 'campaign' ? (
              <Button variant="secondary" disabled={labelBusy} aria-pressed={project.facet === 'feature'} onClick={() => void toggleFeature()}>
                {project.facet === 'feature' ? t('facetUnmarkFeature') : t('facetMarkFeature')}
              </Button>
            ) : null}
            <Button variant="danger" disabled={deleting !== null} aria-busy={deleting !== null} onClick={() => void onDelete()}>
              <TrashIcon size={14} /> {deleting === 'checking' ? t('deleteChecking') : deleting === 'deleting' ? t('deleteInProgress') : t('common:delete')}
            </Button>
          </>
        ) : undefined}
      />

      {/* PRJ2-M3 — an action that failed is reported IN the page it failed on,
          and announced. The project below it is untouched. */}
      {actionError ? <Notice variant="error" announce={actionError}>{actionError}</Notice> : null}

      {!canWrite ? (
        <Notice variant="info"><Trans i18nKey="readOnlyNotice" ns="projects" components={[<code />]} /></Notice>
      ) : null}

      <Tabs
        items={TABS.map((tabId) => {
          const c = contributed.find((x) => x.key === tabId);
          return { id: tabId, label: c ? (c.labelKey ? t(c.labelKey, { ns: c.labelNamespace ?? c.featureId, defaultValue: c.label }) : c.label) : t(TAB_LABEL_KEYS[tabId as HostTab]) };
        })}
        value={tab}
        onChange={(id) => setTab(id as Tab)}
        label={t('tablistLabel')}
        idBase="project"
        className="u-mb-4"
      />

      <TabPanel idBase="project" tabId={tab}>
      {tab === 'overview' ? (
        <>
          <ProjectOverviewTab project={project} canWrite={canWrite} onSaved={setProject} onDirtyChange={onCharterDirtyChange} />
          {/* ADR 0079 Phase 4 — strategies this project is aligned to (strategy-owned,
              toggle-gated; renders nothing when off or unaligned). */}
          <ProjectStrategyChips projectId={project.id} />
        </>
      ) : tab === 'members' ? (
        <ProjectMembersTab project={project} canWrite={canWrite} onSaved={setProject} />
      ) : tab === 'clients' ? (
        <>
          <ProjectClientAccessTab project={project} />
          {/* ADR 1099 D7 — each outside collaborator's thread with the firm. */}
          <ProjectClientMessages project={project} canWrite={canWrite} />
        </>
      ) : tab === 'chat' ? (
        <ProjectChatTab project={project} canWrite={canWrite} onSaved={setProject} />
      ) : tab === 'board' ? (
        <AgentBoardPanel boardId={project.boardId} persona={project.name} readOnly={!canWrite} />
      ) : tab === 'memory' ? (
        <>
        <MemoryProposals projectId={project.id} canWrite={canWrite} onApproved={() => setMemoryVersion((v) => v + 1)} />
        <MemoryBrowser
          key={memoryVersion}
          list={list}
          add={add}
          remove={remove}
          readOnly={!canWrite}
          addPlaceholder={t('memoryAddPlaceholder')}
          emptyBody={t('memoryEmptyBody')}
        />
        </>
      ) : tab === 'knowledge' ? (
        <SubjectKnowledgePanel
          client={knowledgeClient}
          readOnly={!canWrite}
          copy={{
            intro: <Trans i18nKey="knowledgeIntro" ns="projects" components={[<strong />]} />,
            emptyBody: t('knowledgeEmptyBody'),
            searchTitle: t('knowledgeSearchTitle'),
            searchPlaceholder: t('knowledgeSearchPlaceholder'),
            // `PRJWF-3` — the slot exists precisely for this lane (its docblock names the
            // project case first) and only the personal tab was passing it.
            createAudience: t('knowledgeAudience'),
          }}
        />
      ) : tab === 'sources' ? (
        // ADR 0084 correction — the notebook surface (sources, context levels,
        // audio/YouTube ingest, transformations, grounded Ask) scoped to this project.
        // `key` — a different project is a different notebook: never carry one's drafts,
        // give-ups or run cards into another (ADR 1103 round-5 UX re-grade).
        <ProjectSourcesPanel key={projectId} projectId={projectId} readOnly={!canWrite} onDirtyChange={onSourcesDirtyChange} />
      ) : tab === 'podcast' ? (
        // ADR 0086 — generate a multi-speaker audio overview of THIS project.
        <ProjectPodcastPanel orgId={project.orgId} projectId={projectId} />
      ) : contributed.some((c) => c.key === tab) ? (
        // ADR 1090 — a feature-contributed tab.
        contributed.find((c) => c.key === tab)!.render({ project, canWrite })
      ) : tab === 'workflows' ? (
        <ProjectWorkflowsTab projectId={projectId} workflows={project.workflows} canWrite={canWrite} onSaved={setProject} />
      ) : (
        <ProjectSchedulesTab projectId={projectId} workflows={project.workflows} canWrite={canWrite} />
      )}
      </TabPanel>
    </div>
  );
}
