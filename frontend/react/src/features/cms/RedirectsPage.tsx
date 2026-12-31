/**
 * ADR 1315 — the redirects of a site: old addresses, and where their visitors are sent.
 * Added one at a time or from a file, which always shows what it will do first.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../i18n/format.js';
import { Button } from '../../ui/Button.js';
import { confirm } from '../../ui/confirm.js';
import { CreateDialog } from '../../ui/CreateDialog.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { SelectField, TextField } from '../../ui/Field.js';
import { ArrowDownToLineIcon, ArrowUpToLineIcon, CheckIcon, LinkIcon, PlusIcon } from '../../ui/icons/index.js';
import { Notice } from '../../ui/Notice.js';
import { OrgSelectionState } from '../../ui/OrgSelectionState.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { Skeleton, SkeletonRows } from '../../ui/Skeleton.js';
import { StateCard } from '../../ui/StateCard.js';
import { toast } from '../../ui/toast.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { listOrgs, listPages, type Org, type Page } from './cmsClient.js';
import { addRedirect, changeRedirect, decoded, fromOf, listRedirects, readOldAddress, readPasted, redirectErrorKey, redirectsCsv, redirectsPath, removeRedirect, type Pasted, type RedirectTarget, type SiteRedirect, type SiteRedirects } from './redirectClient.js';
import { RedirectImportDialog } from './RedirectImportDialog.js';
import { SYSTEM_SITE_ORG } from './siteOrg.js';
import { isNotTheirs, SiteNoAccess } from '../../orgs/SiteNoAccess.js';
import { useCmsOrgAccess, useHereByRight } from './useCmsOrgAccess.js';

export function RedirectsPage(): JSX.Element {
  const { t } = useTranslation('cms');
  const navigate = useNavigate();
  const { routeOrgId } = useParams();
  const { orgs, orgId: chosen, setOrgId, orgsFailed, retry: retryOrgs } = useOrgSelection<Org>(listOrgs, true);
  const orgId = routeOrgId ?? chosen;
  const notTheirs = routeOrgId !== SYSTEM_SITE_ORG && isNotTheirs(routeOrgId, orgs);
  const byRight = useHereByRight();
  return (
    <section className="u-grid u-gap-4">
      <PageHeader eyebrow={t(byRight ? 'nav:websiteLabel' : 'headerEyebrow')} title={t('redirectsTitle')} lede={t('redirectsLede')} actions={
        orgs && orgs.length > 1 ? (
          <select value={orgId} className="u-w-auto" aria-label={t('ui:orgPickerLabel')} onChange={(e) => { setOrgId(e.target.value); void navigate(redirectsPath(e.target.value)); }}>
            {orgs.map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
          </select>
        ) : undefined} />
      <OrgSelectionState orgs={orgs} orgsFailed={orgsFailed} retry={retryOrgs} emptyBody={t('orgsEmptyClause')} failedBody={t('orgsFailedClause')} icon={<LinkIcon />}>
        {notTheirs ? <SiteNoAccess others /> : orgId && orgs ? <Redirects key={orgId} orgId={orgId} /> : <Skeleton />}
      </OrgSelectionState>
    </section>
  );
}

function Redirects({ orgId }: { orgId: string }): JSX.Element {
  const { t } = useTranslation('cms');
  const [params, setParams] = useSearchParams();
  const { canManage } = useCmsOrgAccess(orgId, null);
  const mayChange = canManage !== false; // what `redirectRoutes.ts` asks for a change
  const byRight = useHereByRight(); // the domains screen is an administrator's
  const [read, setRead] = useState<SiteRedirects | null>(null);
  const rows = read?.redirects ?? null;
  const missing = read?.site.missing;
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const from = params.get('from') ?? '';
  const [editing, setEditing] = useState<SiteRedirect | 'new' | null>(from ? 'new' : null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let live = true;
    setFailed(false);
    listRedirects(orgId).then((r) => { if (live) setRead(r); }, () => { if (live) { setRead(null); setFailed(true); } });
    return () => { live = false; };
  }, [orgId, tries]);
  const reload = useCallback(() => setTries((n) => n + 1), []);
  const close = (): void => { setEditing(null); if (from) setParams({}, { replace: true }); };

  const remove = async (r: SiteRedirect): Promise<void> => {
    if (!(await confirm({ title: t('redirectRemoveConfirm', { from: fromOf(r) }), body: t('redirectRemoveBody'), danger: true, confirmLabel: t('redirectRemove') }))) return;
    try { await removeRedirect(orgId, r.redirectId); toast.success(t('redirectRemoved')); reload(); } catch (e) { toast.error(t(redirectErrorKey(e))); }
  };
  const download = (): void => {
    const href = URL.createObjectURL(new Blob([redirectsCsv(rows ?? [])], { type: 'text/csv' }));
    const a = Object.assign(document.createElement('a'), { href, download: 'redirects.csv' });
    a.click();
    URL.revokeObjectURL(href);
  };
  const problems = rows?.filter((r) => r.problem).length ?? 0;
  const columns: DataColumn<SiteRedirect>[] = [
    { key: 'from', header: t('redirectFrom'), rowHeader: true, width: '20%', cellClassName: 'stack-end', sortValue: fromOf, render: (r) => <code className="u-break-anywhere">{decoded(fromOf(r))}</code> },
    { key: 'to', header: t('redirectTo'), width: '21%', cellClassName: 'stack-end', sortValue: (r) => r.toTitle ?? r.to, render: (r) => (
      <span className="u-grid">
        {r.toTitle ? <span>{r.toTitle}</span> : null}
        <span className={r.toTitle ? 'muted u-fs-13 u-break-anywhere' : 'u-break-anywhere'}>{decoded(r.to)}</span>
        {r.outside ? <span><span className="chip chip--muted">{t('redirectOutside')}</span></span> : null}
      </span>
    ) },
    { key: 'status', header: t('redirectKind'), width: '13%', cellClassName: 'stack-end', sortValue: (r) => r.status ?? 301, render: (r) => (r.kind === 'slug' ? t('redirectKindRename') : t(r.status === 302 ? 'redirectKindNow' : 'redirectKindGood')) },
    { key: 'check', header: t('redirectCheck'), cellClassName: 'stack-end', sortValue: (r) => (r.problem ? 0 : 1), render: (r) => (r.problem ? <span className="u-text-danger">{t(`redirectProblem_${r.problem}`)}</span> : missing ? <span className="chip chip--muted">{t('redirectNotYet')}</span> : <span className="chip chip--success"><CheckIcon size={12} /> {t('redirectWorks')}</span>) },
    ...(mayChange ? [{ key: 'act', header: t('redirectActions'), width: '17%', align: 'right' as const, render: (r: SiteRedirect) => (
      <span className="u-flex u-gap-1 u-justify-end">
        {r.kind === 'path' ? <Button variant="quiet" size="sm" aria-label={t('redirectChangeOne', { from: fromOf(r) })} onClick={() => setEditing(r)}>{t('redirectChange')}</Button> : null}
        <Button variant="quiet" size="sm" aria-label={t('redirectRemoveOne', { from: fromOf(r) })} onClick={() => void remove(r)}>{t('redirectRemove')}</Button>
      </span>
    ) }] : []),
  ];
  return (
    <>
      {mayChange ? (
        <div className="action-bar">
          <Button variant="primary" onClick={() => setEditing('new')}><PlusIcon size={14} /> {t('redirectAdd')}</Button>
          <Button variant="secondary" onClick={() => setLoading(true)}><ArrowUpToLineIcon size={14} /> {t('redirectLoadFile')}</Button>
          {rows && rows.length > 0 ? <Button variant="quiet" onClick={download}><ArrowDownToLineIcon size={14} /> {t('redirectDownload')}</Button> : null}
        </div>
      ) : <p className="muted u-m-0">{t('redirectReadOnly')}</p>}
      <p className="muted u-m-0 u-fs-13">{t('redirectLimits')}</p>
      {missing ? <Notice variant="warning">{t('redirectSiteMissing')} {t(`redirectSite_${missing}`)}{byRight ? null : <> <Link className="inline-link" to="/domains">{t('redirectSiteOpen')}</Link></>}</Notice> : null}
      {problems > 0 ? <Notice variant="warning">{t('redirectProblems', { count: problems, n: formatNumber(problems) })}</Notice> : null}
      {failed ? (
        <StateCard announce title={t('redirectsLoadFailed')} body={t('redirectsLoadFailedBody')} action={<Button variant="secondary" size="sm" onClick={reload}>{t('releaseRetry')}</Button>} />
      ) : !rows ? <SkeletonRows rows={4} columns={['30%', '40%', '30%']} />
        : rows.length === 0 ? <StateCard icon={<LinkIcon />} title={t('redirectsEmptyTitle')} body={t('redirectsEmptyBody')} />
          : <DataTable stack caption={t('redirectsTitle')} columns={columns} rows={rows} rowKey={(r) => r.redirectId}
              filterable={{ placeholder: t('redirectsSearch'), textOf: (r) => `${decoded(fromOf(r))} ${fromOf(r)} ${decoded(r.to)} ${r.toTitle ?? ''}` }} />}
      {editing && mayChange && read ? <RedirectDialog orgId={orgId} own={read.site.own} rule={editing === 'new' ? null : editing} from={from} onClose={close} onSaved={reload} /> : null}
      {loading ? <RedirectImportDialog orgId={orgId} onClose={() => setLoading(false)} onLoaded={reload} /> : null}
    </>
  );
}

type Where = 'page' | 'path' | 'url';

/** Add a redirect, or change where one goes. Its old address is what it is, so it is fixed. */
function RedirectDialog({ orgId, own, rule, from, onClose, onSaved }: {
  orgId: string; own: readonly string[]; rule: SiteRedirect | null; from: string; onClose: () => void; onSaved: () => void;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const target = rule?.target;
  const [fromPath, setFromPath] = useState(rule ? decoded(fromOf(rule)) : from);
  const [where, setWhere] = useState<Where>(!target || 'page' in target ? 'page' : 'path' in target ? 'path' : 'url');
  const [pageId, setPageId] = useState(target && 'page' in target ? target.page : '');
  const [path, setPath] = useState(target && 'path' in target ? decoded(target.path) : '');
  const [url, setUrl] = useState(target && 'url' in target ? target.url : '');
  const [status, setStatus] = useState<301 | 302>(rule?.status ?? 301);
  const [pages, setPages] = useState<Page[] | null>(null);
  const [pagesFailed, setPagesFailed] = useState(false);
  useEffect(() => {
    let live = true;
    listPages(orgId).then((all) => { if (live) setPages(all); }, () => { if (live) setPagesFailed(true); });
    return () => { live = false; };
  }, [orgId]);
  const choices = useMemo(() => (pages ?? []).filter((p) => !p.draftOf && (p.status === 'published' || p.pageId === pageId)).sort((a, b) => a.title.localeCompare(b.title)), [pages, pageId]);
  const old: Pasted = rule ? { path: '' } : readOldAddress(fromPath, own); // a saved one is not read again
  const twoPages = /[?#]/.test(old.path ?? '');
  const there = readPasted(path, own);
  const to: RedirectTarget | null = where === 'page' ? (pageId ? { page: pageId } : null) : where === 'path' ? (there.path ? { path: there.path } : null) : (url.trim() ? { url: url.trim() } : null);
  const save = async (): Promise<void> => {
    if (!to || old.path === undefined || twoPages) return;
    try {
      if (rule) await changeRedirect(orgId, rule.redirectId, { target: to, status });
      else await addRedirect(orgId, { fromPath: old.path, target: to, status });
    } catch (e) { throw new Error(t(redirectErrorKey(e))); }
    toast.success(t('redirectSaved'));
    onSaved();
  };
  return (
    <CreateDialog title={t(rule ? 'redirectChangeTitle' : 'redirectAdd')} submitLabel={t('redirectSave')} canSubmit={!!to && fromPath.trim() !== '' && old.path !== undefined && !twoPages} onSubmit={save} onClose={onClose} errorFallback={t('redirectReason_unknown')}>
      <TextField label={t('redirectFrom')} help={t(rule ? 'redirectFromFixed' : 'redirectFromHelp')} required maxLength={512} placeholder="/old-page" value={fromPath} readOnly={rule !== null}
        error={old.ours !== undefined ? t('redirectOtherOrg', { own: old.ours }) : old.elsewhere !== undefined ? t('redirectFromElsewhere', { host: old.elsewhere }) : twoPages ? t('redirectReason_query_in_address') : undefined}
        onChange={(e) => setFromPath(e.target.value)} onBlur={() => { if (!rule && old.path !== undefined) setFromPath(old.path); }} />
      <SelectField label={t('redirectWhere')} value={where} onChange={(e) => setWhere(e.target.value as Where)}>
        <option value="page">{t('redirectWhere_page')}</option>
        <option value="path">{t('redirectWhere_path')}</option>
        <option value="url">{t('redirectWhere_url')}</option>
      </SelectField>
      {where === 'page' ? (
        pagesFailed ? <Notice variant="error" announce={t('redirectPagesFailed')}>{t('redirectPagesFailed')}</Notice> : (
          <SelectField label={t('redirectPage')} required value={pageId} disabled={!pages} help={pages && choices.length === 0 ? t('redirectNoPages') : t('redirectPageHelp')} onChange={(e) => setPageId(e.target.value)}>
            <option value="">{t('redirectChoosePage')}</option>
            {choices.map((p) => <option key={p.pageId} value={p.pageId}>{p.title}</option>)}
          </SelectField>
        )
      ) : where === 'path' ? (
        <>
          <TextField label={t('redirectPath')} help={t('redirectPathHelp')} required maxLength={2048} placeholder="/blog" value={path} onChange={(e) => setPath(e.target.value)}
            error={there.ours !== undefined ? t('redirectOtherOrg', { own: there.ours }) : there.elsewhere !== undefined ? t('redirectPathElsewhere', { host: there.elsewhere }) : undefined} />
          {there.elsewhere !== undefined ? <div><Button variant="secondary" size="sm" onClick={() => { setUrl(path.trim()); setWhere('url'); }}>{t('redirectUseUrl')}</Button></div> : null}
        </>
      )
        : <TextField label={t('redirectUrl')} help={t('redirectUrlHelp')} required type="url" maxLength={2048} placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} />}
      <SelectField label={t('redirectKind')} help={t(status === 301 ? 'redirectKindGoodHelp' : 'redirectKindNowHelp')} value={String(status)} onChange={(e) => setStatus(e.target.value === '302' ? 302 : 301)}>
        <option value="301">{t('redirectKindGood')}</option>
        <option value="302">{t('redirectKindNow')}</option>
      </SelectField>
    </CreateDialog>
  );
}
