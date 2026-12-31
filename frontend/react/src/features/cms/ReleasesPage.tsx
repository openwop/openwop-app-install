/**
 * ADR 1366 — site releases: the list, and one release with everything that can be done to it.
 * Several pages are prepared, checked, reviewed, launched, timed and undone as one.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { formatDateTime } from '../../i18n/format.js';
import { Button } from '../../ui/Button.js';
import { confirm } from '../../ui/confirm.js';
import { CreateDialog } from '../../ui/CreateDialog.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { TextField } from '../../ui/Field.js';
import { ArrowLeftIcon, ClockIcon, PackageIcon, PlusIcon } from '../../ui/icons/index.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { OrgSelectionState } from '../../ui/OrgSelectionState.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { Skeleton, SkeletonRows } from '../../ui/Skeleton.js';
import { StateCard } from '../../ui/StateCard.js';
import { toast } from '../../ui/toast.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { cmsErrorInfo, listOrgs, listPages, type Org, type Page, type Section } from './cmsClient.js';
import { PublicPreviewFrame } from './PublicPreviewFrame.js';
import {
  addStylesToRelease, addToRelease, createRelease, deleteRelease, editedSinceOf, getRelease, getReleaseContent, listReleases, OPEN_RELEASE_STATES, publishRelease, removeFromRelease, renameRelease, reopenRelease,
  scheduleRelease, SITE_STYLE_ITEM, submitRelease, undoRelease, type ReleaseAbout, type ReleaseItem, type ReleaseItemKind, type SiteRelease, type SiteReleaseSummary,
} from './releaseClient.js';
import { ReleaseLinks } from './ReleaseLinks.js';
import { ReleaseStateChip, releasesPath } from './releaseParts.js';
import { RenderSections } from './SectionRenderer.js';
import { SitePreview } from './SitePreview.js';
import { stylesPath } from './stylesPath.js';
import { SYSTEM_SITE_ORG } from './siteOrg.js';
import { isNotTheirs, SiteNoAccess } from '../../orgs/SiteNoAccess.js';
import { useCmsOrgAccess, useHereByRight } from './useCmsOrgAccess.js';

/** How often a launch under way is read again. */
const POLL_MS = 1500;

function useErrorText(): (e: unknown) => string {
  const { t } = useTranslation('cms');
  return useCallback((e: unknown) => {
    const known = cmsErrorInfo(e);
    return known ? t(known.key, known.options ?? {}) : t('releaseActionFailed');
  }, [t]);
}

export function ReleasesPage(): JSX.Element {
  const { t } = useTranslation('cms');
  const navigate = useNavigate();
  const { routeOrgId, releaseId } = useParams();
  const access = useFeatureAccess('cms-site-releases');
  const { orgs, orgId: chosen, setOrgId, orgsFailed, retry: retryOrgs } = useOrgSelection<Org>(listOrgs, access.enabled);
  const orgId = routeOrgId ?? chosen;
  const notTheirs = routeOrgId !== SYSTEM_SITE_ORG && isNotTheirs(routeOrgId, orgs);
  const byRight = useHereByRight();
  return (
    <section className="u-grid u-gap-4">
      <PageHeader eyebrow={t(byRight ? 'nav:websiteLabel' : 'headerEyebrow')} title={t('releasesTitle')} lede={t('releasesLede')} actions={
        !releaseId && orgs && orgs.length > 1 ? (
          <select value={orgId} className="u-w-auto" aria-label={t('ui:orgPickerLabel')} onChange={(e) => { setOrgId(e.target.value); void navigate(releasesPath(e.target.value)); }}>
            {orgs.map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
          </select>
        ) : undefined} />
      {!access.enabled ? <StateCard icon={<PackageIcon />} title={t('releasesOffTitle')} body={t('releasesOffBody')} /> : (
        <OrgSelectionState orgs={orgs} orgsFailed={orgsFailed} retry={retryOrgs} emptyBody={t('orgsEmptyClause')} failedBody={t('orgsFailedClause')} icon={<PackageIcon />}>
          {notTheirs ? <SiteNoAccess others /> : !orgId || !orgs ? <Skeleton /> : releaseId ? <ReleaseDetail key={releaseId} orgId={orgId} releaseId={releaseId} /> : <ReleaseList key={orgId} orgId={orgId} />}
        </OrgSelectionState>
      )}
    </section>
  );
}

// ── The list ────────────────────────────────────────────────────────────────

function ReleaseList({ orgId }: { orgId: string }): JSX.Element {
  const { t } = useTranslation('cms');
  const navigate = useNavigate();
  const errorText = useErrorText();
  const { canWrite, translator } = useCmsOrgAccess(orgId, null);
  const mayWrite = canWrite !== false;
  const [rows, setRows] = useState<SiteReleaseSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    let live = true;
    setFailed(false);
    listReleases(orgId).then((r) => { if (live) setRows(r.releases); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [orgId, tries]);
  const create = async (): Promise<void> => {
    try { void navigate(releasesPath(orgId, (await createRelease(orgId, name.trim())).releaseId)); } catch (e) { throw new Error(errorText(e)); }
  };
  const columns: DataColumn<SiteReleaseSummary>[] = [
    { key: 'name', header: t('releaseName'), rowHeader: true, sortValue: (r) => r.name, render: (r) => <Link to={releasesPath(orgId, r.releaseId)}>{r.name}</Link> },
    { key: 'state', header: t('releaseStateHeader'), sortValue: (r) => r.state, render: (r) => <ReleaseStateChip state={r.state} /> },
    { key: 'pages', header: t('releasePagesHeader'), align: 'right', sortValue: (r) => r.items.length, render: (r) => (r.siteStyles ? t('releasePagesAndStyles', { count: r.items.length }) : r.items.length) },
    { key: 'when', header: t('releaseWhenHeader'), sortValue: (r) => r.liveAt ?? r.scheduledAt ?? null, render: (r) => (r.liveAt ? t('releaseWentLive', { at: formatDateTime(r.liveAt) }) : r.scheduledAt ? t('releaseGoesLive', { at: formatDateTime(r.scheduledAt) }) : '—') },
  ];
  return (
    <>
      {mayWrite ? <div className="action-bar"><Button variant="primary" onClick={() => setCreating(true)}><PlusIcon size={14} /> {t('releaseCreate')}</Button></div> : <Notice variant="info">{t(translator ? 'lookOnlyTranslator' : 'lookOnly')}</Notice>}
      {creating ? (
        <CreateDialog title={t('releaseCreate')} submitLabel={t('releaseCreateSubmit')} canSubmit={name.trim() !== ''} onSubmit={create} onClose={() => setCreating(false)} errorFallback={t('releaseActionFailed')}>
          <TextField label={t('releaseName')} required maxLength={120} placeholder={t('releaseNamePlaceholder')} value={name} onChange={(e) => setName(e.target.value)} />
        </CreateDialog>
      ) : null}
      {failed ? (
        <StateCard announce title={t('releasesLoadFailed')} body={t('releasesLoadFailedBody')} action={<Button variant="secondary" size="sm" onClick={() => setTries((n) => n + 1)}>{t('releaseRetry')}</Button>} />
      ) : !rows ? <SkeletonRows rows={3} columns={['40%', '20%', '10%', '30%']} />
        : rows.length === 0 ? <StateCard icon={<PackageIcon />} title={t('releasesEmptyTitle')} body={mayWrite ? t('releasesEmptyBody') : undefined} />
          : <DataTable caption={t('releasesTitle')} columns={columns} rows={rows} rowKey={(r) => r.releaseId} />}
    </>
  );
}

// ── One release ─────────────────────────────────────────────────────────────

function ReleaseDetail({ orgId, releaseId }: { orgId: string; releaseId: string }): JSX.Element {
  const { t } = useTranslation('cms');
  const navigate = useNavigate();
  const errorText = useErrorText();
  const { canAdmin, canWrite, translator } = useCmsOrgAccess(orgId, null);
  const mayPublish = canAdmin !== false;
  const mayWrite = canWrite !== false;
  const [r, setR] = useState<SiteRelease | null>(null);
  const [others, setOthers] = useState<{ approvalRequired: boolean; releases: SiteReleaseSummary[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [showing, setShowing] = useState<ReleaseItem | null>(null);
  const [edited, setEdited] = useState<Array<{ title: string }> | null>(null);
  useEffect(() => {
    let live = true;
    setFailed(false);
    getRelease(orgId, releaseId).then((next) => { if (live) setR(next); }, () => { if (live) setFailed(true); });
    listReleases(orgId).then((next) => { if (live) setOthers(next); }, () => { if (live) setOthers(null); });
    return () => { live = false; };
  }, [orgId, releaseId, tries]);
  const reload = useCallback(() => setTries((n) => n + 1), []);
  // Only while its pages are being stored.
  useEffect(() => {
    if (r?.state !== 'switching') return undefined;
    const timer = setInterval(reload, POLL_MS);
    return () => clearInterval(timer);
  }, [r?.state, reload]);

  const run = async (work: () => Promise<SiteRelease>, done?: string): Promise<SiteRelease | null> => {
    setBusy(true); setError(null);
    try {
      const next = await work();
      if (next.releaseId === releaseId) setR(next);
      if (done) toast.success(done);
      return next;
    } catch (e) {
      setError(errorText(e));
      reload(); // the page's own list of problems is the detail of the refusal
      return null;
    } finally { setBusy(false); }
  };
  const undo = async (choice?: 'leave' | 'replace'): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const made = await undoRelease(orgId, releaseId, choice);
      setEdited(null);
      toast.success(made.state === 'in_review' ? t('releaseUndoSent') : t('releaseUndone'));
      void navigate(releasesPath(orgId, made.releaseId));
    } catch (e) {
      const changed = editedSinceOf(e);
      if (changed) setEdited(changed); else { setEdited(null); setError(errorText(e)); reload(); }
    } finally { setBusy(false); }
  };

  if (!r) {
    return failed
      ? <StateCard announce title={t('releaseLoadFailed')} body={t('releasesLoadFailedBody')} action={<Button variant="secondary" size="sm" onClick={reload}>{t('releaseRetry')}</Button>} />
      : <SkeletonRows rows={4} columns={['50%', '25%', '25%']} />;
  }
  const editable = mayWrite && r.state === 'draft' && !r.undoOf;
  const needsReview = others?.approvalRequired === true && (r.state === 'draft');
  /** Approved or timed: only someone who may launch it may stop it. */
  const stoppable = r.state === 'approved' || r.state === 'scheduled';
  const ready = r.state === 'draft' ? !needsReview && !r.undoOf : r.state === 'approved';
  const problemOf = new Map(r.problems.map((p) => [p.pageId, p.reason]));
  const rows: Row[] = [...(r.siteStyles ? [{ kind: SITE_STYLE_ITEM, pageId: SITE_STYLE_ITEM, title: t('releaseStyles') } as const] : []), ...r.items];
  const blocked = busy || rows.length === 0 || r.problems.length > 0;
  const columns: DataColumn<Row>[] = [
    { key: 'page', header: t('releasePageHeader'), rowHeader: true, render: (i) => i.kind === SITE_STYLE_ITEM ? <Link to={stylesPath(orgId)}>{i.title}</Link> : <Link to={`/cms/p/${encodeURIComponent(orgId)}/${encodeURIComponent(i.kind === 'page' && r.state === 'draft' && !r.undoOf ? `${i.pageId}~draft` : i.pageId)}`}>{i.title}</Link> },
    { key: 'kind', header: t('releaseChangeHeader'), render: (i) => t(`releaseKind_${i.kind}`) },
    { key: 'check', header: t('releaseCheckHeader'), render: (i) => {
      const reason = problemOf.get(i.pageId);
      if (reason) return <span className="u-text-danger">{t(`releaseProblem_${reason}`, { defaultValue: t('releaseProblem_unknown') })}</span>;
      if (r.editedSince.some((e) => e.pageId === i.pageId)) return <span className="muted">{t('releaseEditedSince')}</span>;
      return <span className="muted">{t(OPEN_RELEASE_STATES.has(r.state) ? 'releaseCheckOk' : 'releaseCheckDone')}</span>;
    } },
    { key: 'act', header: <span className="sr-only">{t('releaseActionsHeader')}</span>, align: 'right', render: (i) => (
      <span className="u-flex u-gap-1 u-justify-end">
        {i.kind !== 'unpublish' && i.kind !== SITE_STYLE_ITEM ? <Button variant="quiet" size="sm" aria-label={t('releasePreviewPage', { title: i.title })} onClick={() => setShowing(i)}>{t('releasePreview')}</Button> : null}
        {editable ? <Button variant="quiet" size="sm" disabled={busy} aria-label={t('releaseRemovePage', { title: i.title })} onClick={() => void run(() => removeFromRelease(orgId, releaseId, i.pageId))}>{t('releaseTakeOut')}</Button> : null}
      </span>
    ) },
  ];
  const when = at ? new Date(at) : null;
  const time = when && !Number.isNaN(when.getTime()) ? when.toISOString() : undefined;
  return (
    <>
      <div className="u-flex u-gap-2 u-items-center u-wrap">
        <Link className="btn-ghost btn-sm" to={releasesPath(orgId)}><ArrowLeftIcon size={14} /> {t('releaseBack')}</Link>
        {renaming === null ? <h2 className="u-fs-16 u-m-0">{r.name}</h2> : (
          <form className="u-flex u-gap-1 u-items-center" onSubmit={(e) => { e.preventDefault(); void run(() => renameRelease(orgId, releaseId, renaming)).then((ok) => { if (ok) setRenaming(null); }); }}>
            <input className="ui-input u-w-auto" value={renaming} maxLength={120} aria-label={t('releaseName')} onChange={(e) => setRenaming(e.target.value)} />
            <Button variant="secondary" size="sm" type="submit" disabled={busy || !renaming.trim()}>{t('releaseSaveName')}</Button>
            <Button variant="quiet" size="sm" onClick={() => setRenaming(null)}>{t('releaseCancel')}</Button>
          </form>
        )}
        <ReleaseStateChip state={r.state} />
        {editable && renaming === null ? <Button variant="quiet" size="sm" onClick={() => setRenaming(r.name)}>{t('releaseRename')}</Button> : null}
      </div>
      <p className="u-m-0" role="status">
        {r.state === 'scheduled' && r.scheduledAt ? t('releaseNext_scheduled', { at: formatDateTime(r.scheduledAt) })
          : r.state === 'in_review' && r.scheduledAt ? t('releaseNext_in_review_at', { at: formatDateTime(r.scheduledAt) })
            : r.state === 'live' && r.liveAt ? t('releaseNext_live', { at: formatDateTime(r.liveAt) })
              : t(needsReview ? 'releaseNext_draft_review' : `releaseNext_${r.state}`)}
      </p>
      {r.note ? <Notice variant="warning" title={r.state === 'draft' ? t('releaseSentBack') : t('releaseNotLive')}>{r.note}</Notice> : null}
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {mayWrite ? null : <Notice variant="info">{t(translator ? 'lookOnlyTranslator' : 'lookOnly')}</Notice>}

      {rows.length > 0
        ? <DataTable caption={t('releasePagesHeader')} columns={columns} rows={rows} rowKey={(i) => i.pageId} />
        : <StateCard icon={<PackageIcon />} title={t('releaseNoPagesTitle')} body={t('releaseNoPagesBody')} />}
      {r.about ? <AboutRelease about={r.about} /> : null}
      {editable && r.canAddStyles ? (
        <div className="action-bar">
          <Button variant="secondary" disabled={busy} onClick={() => void run(() => addStylesToRelease(orgId, releaseId))}><PlusIcon size={14} /> {t('releaseAddStyles')}</Button>
          <span className="u-label-sm muted">{t('releaseAddStylesHint')}</span>
        </div>
      ) : null}
      {editable && others ? <AddPages orgId={orgId} release={r} others={others.releases} busy={busy} onAdd={(pageId, kind) => run(() => addToRelease(orgId, releaseId, pageId, kind))} /> : null}

      <div className="action-bar">
        {needsReview && !r.undoOf && mayWrite ? (
          <>
            <Button variant="primary" disabled={blocked} aria-busy={busy} onClick={() => void run(() => submitRelease(orgId, releaseId, time), t('releaseSent'))}>{time ? t('releaseSubmitAt') : t('releaseSubmit')}</Button>
            <LaunchTime value={at} onChange={setAt} />
          </>
        ) : null}
        {ready && mayPublish ? (
          <>
            <Button variant="primary" disabled={blocked} aria-busy={busy} onClick={() => void confirm({ title: r.siteStyles ? t('releasePublishConfirmStyles', { name: r.name }) : t('releasePublishConfirm', { count: r.items.length }), body: t('releasePublishConfirmBody'), confirmLabel: t('releasePublish') })
              .then((ok) => (ok ? run(() => publishRelease(orgId, releaseId), t('releasePublished')) : null))}>{t('releasePublish')}</Button>
            <LaunchTime value={at} onChange={setAt} />
            <Button variant="secondary" disabled={blocked || !time} onClick={() => { if (time) void run(() => scheduleRelease(orgId, releaseId, time), t('releaseScheduledToast')); }}><ClockIcon size={13} /> {t('releaseSchedule')}</Button>
          </>
        ) : null}
        {ready && !mayPublish ? <span className="u-label-sm muted">{t('releasePublishNotAllowed')}</span> : null}
        {mayWrite && !r.undoOf && (['in_review', 'failed'].includes(r.state) || (stoppable && mayPublish)) ? (
          <Button variant="secondary" disabled={busy} onClick={() => void run(() => reopenRelease(orgId, releaseId))}>{t('releaseReopen')}</Button>
        ) : null}
        {r.canUndo && mayPublish ? (
          <Button variant="secondary" disabled={busy} onClick={() => void confirm({ title: t('releaseUndoConfirm', { name: r.name }), body: t(others?.approvalRequired ? 'releaseUndoConfirmBodyReview' : 'releaseUndoConfirmBody'), confirmLabel: t('releaseUndo') }).then((ok) => (ok ? undo() : undefined))}>{t('releaseUndo')}</Button>
        ) : null}
        {mayWrite && (['draft', 'failed'].includes(r.state) || (r.undoOf && (r.state === 'in_review' || (stoppable && mayPublish)))) ? (
          <Button variant="quiet" disabled={busy} onClick={() => void confirm({ title: t('releaseDeleteConfirm', { name: r.name }), body: t('releaseDeleteConfirmBody'), danger: true, confirmLabel: t('common:delete') }).then(async (ok) => {
            if (!ok) return;
            setBusy(true);
            try { await deleteRelease(orgId, releaseId); void navigate(releasesPath(orgId)); } catch (e) { setError(errorText(e)); reload(); } finally { setBusy(false); }
          })}>{t('releaseDelete')}</Button>
        ) : null}
        {r.undoOf ? <Link to={releasesPath(orgId, r.undoOf)}>{t('releaseUndoneOne')}</Link> : null}
      </div>
      {mayWrite && rows.length > 0 && !r.undoOf && !['live', 'undone', 'switching'].includes(r.state) ? <ReleaseLinks orgId={orgId} releaseId={releaseId} name={r.name} /> : null}
      {showing ? <ReleasePagePreview orgId={orgId} releaseId={releaseId} item={showing} onClose={() => setShowing(null)} /> : null}
      {edited ? (
        <Modal onClose={() => setEdited(null)} label={t('releaseEditedTitle')} showClose>
          <div className="u-grid u-gap-3">
            <h2 className="u-fs-16 u-m-0">{t('releaseEditedTitle')}</h2>
            <p className="u-m-0">{t('releaseEditedBody')}</p>
            <ul className="u-m-0">{edited.map((p, i) => <li key={`${i}:${p.title}`}>{p.title}</li>)}</ul>
            <div className="action-bar">
              <Button variant="primary" disabled={busy} onClick={() => void undo('leave')}>{t('releaseEditedLeave')}</Button>
              <Button variant="secondary" disabled={busy} onClick={() => void undo('replace')}>{t('releaseEditedReplace')}</Button>
              <Button variant="quiet" disabled={busy} onClick={() => setEdited(null)}>{t('releaseCancel')}</Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

type Row = ReleaseItem | { kind: typeof SITE_STYLE_ITEM; pageId: string; title: string };

/** What a workflow changed on each page and why, and the pages it had to leave out. */
function AboutRelease({ about }: { about: ReleaseAbout }): JSX.Element {
  const { t } = useTranslation('cms');
  return (
    <div className="surface-card u-p-3 u-grid u-gap-2">
      {about.changes.length > 0 ? (
        <section className="u-grid u-gap-1">
          <h3 className="u-fs-14 u-m-0">{t('releaseAboutChanges')}</h3>
          <ul className="u-m-0">{about.changes.map((c) => (
            <li key={c.pageId}><strong>{c.title}</strong>: {c.reason}
              {c.toFix ? <span className="u-text-danger"> {t('releaseAboutToFix', { count: c.toFix })}</span> : null}
              {c.unknown ? <span className="muted"> {t('releaseAboutUnknown', { count: c.unknown })}</span> : null}
            </li>
          ))}</ul>
        </section>
      ) : null}
      {about.leftOut.length > 0 ? (
        <section className="u-grid u-gap-1">
          <h3 className="u-fs-14 u-m-0">{t('releaseAboutLeftOut')}</h3>
          <ul className="u-m-0">{about.leftOut.map((c) => <li key={c.pageId}><strong>{c.title}</strong>: {t(`releaseLeftOut_${c.reason}`, { defaultValue: t('releaseLeftOut_unknown') })}</li>)}</ul>
        </section>
      ) : null}
    </div>
  );
}

function LaunchTime({ value, onChange }: { value: string; onChange: (v: string) => void }): JSX.Element {
  const { t } = useTranslation('cms');
  return <TextField type="datetime-local" label={t('releaseAt')} value={value} onChange={(e) => onChange(e.target.value)} />;
}

/** The pages that can join: changes to live pages, pages not live yet, and live pages to take down. */
function AddPages({ orgId, release, others, busy, onAdd }: {
  orgId: string; release: SiteRelease; others: SiteReleaseSummary[]; busy: boolean;
  onAdd: (pageId: string, kind: ReleaseItemKind) => Promise<unknown>;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const [pages, setPages] = useState<Page[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState('');
  useEffect(() => {
    let live = true;
    listPages(orgId).then((p) => { if (live) setPages(p); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [orgId]);
  const groups = useMemo(() => {
    const taken = new Set([release, ...others.filter((o) => OPEN_RELEASE_STATES.has(o.state))].flatMap((o) => o.items.map((i) => i.pageId)));
    const all = pages ?? [];
    const free = (id: string): boolean => !taken.has(id);
    return {
      page: all.filter((p) => p.draftOf && p.status === 'draft' && free(p.draftOf)).map((p) => ({ id: p.draftOf!, title: p.title })),
      'new-page': all.filter((p) => !p.draftOf && p.status === 'draft' && !p.scheduledPublishAt && free(p.pageId)).map((p) => ({ id: p.pageId, title: p.title })),
      unpublish: all.filter((p) => !p.draftOf && p.status === 'published' && free(p.pageId)).map((p) => ({ id: p.pageId, title: p.title })),
    } satisfies Record<ReleaseItemKind, Array<{ id: string; title: string }>>;
  }, [pages, release, others]);
  if (failed) return <Notice variant="warning" announce={t('releasePagesFailed')}>{t('releasePagesFailed')}</Notice>;
  if (!pages) return <Skeleton />;
  const kinds: ReleaseItemKind[] = ['page', 'new-page', 'unpublish'];
  if (kinds.every((k) => groups[k].length === 0)) return <p className="u-label-sm muted u-m-0">{t('releaseNothingToAdd')}</p>;
  return (
    <form className="action-bar" onSubmit={(e) => {
      e.preventDefault();
      const cut = picked.indexOf('|');
      if (cut > 0) void onAdd(picked.slice(cut + 1), picked.slice(0, cut) as ReleaseItemKind).then(() => setPicked(''));
    }}>
      <select className="ui-input u-w-auto" value={picked} aria-label={t('releaseAddPage')} onChange={(e) => setPicked(e.target.value)}>
        <option value="">{t('releaseAddPagePick')}</option>
        {kinds.map((k) => (groups[k].length > 0 ? (
          <optgroup key={k} label={t(`releaseAddGroup_${k}`)}>
            {groups[k].map((p) => <option key={p.id} value={`${k}|${p.id}`}>{p.title}</option>)}
          </optgroup>
        ) : null))}
      </select>
      <Button variant="secondary" type="submit" disabled={busy || !picked}><PlusIcon size={14} /> {t('releaseAddPage')}</Button>
    </form>
  );
}

/** The page as it will go live: the reviewed words once the release is sent, the draft until then. */
function ReleasePagePreview({ orgId, releaseId, item, onClose }: { orgId: string; releaseId: string; item: ReleaseItem; onClose: () => void }): JSX.Element {
  const { t, i18n } = useTranslation('cms');
  const [content, setContent] = useState<{ title: string; sections: Section[]; look?: object } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    getReleaseContent(orgId, releaseId, item.pageId).then((c) => { if (live) setContent(c); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [orgId, releaseId, item.pageId]);
  return (
    <Modal onClose={onClose} label={t('releasePreviewPage', { title: item.title })} className="surface-card hire-modal cms-release-preview" showClose>
      <h2 className="u-fs-16 u-m-0">{item.title}</h2>
      {failed ? <Notice variant="error" announce={t('releasePreviewFailed')}>{t('releasePreviewFailed')}</Notice> : !content ? <Skeleton /> : (
        <SitePreview active orgId={orgId} pageId={item.pageId} title={content.title} sections={content.sections} locale={i18n.language} {...(content.look ? { look: content.look } : {})}>
          <PublicPreviewFrame title={item.title}><RenderSections sections={content.sections} mode="public" /></PublicPreviewFrame>
        </SitePreview>
      )}
    </Modal>
  );
}
