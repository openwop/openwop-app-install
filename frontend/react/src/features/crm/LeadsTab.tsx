/**
 * ADR 0954 D10 (Campaign Studio CRM-04) — one client's lead queue, overdue first.
 *
 * `?lead=<contactId>` opens that lead's grade card above the list: the address both
 * lead notices use. `?show=overdue|unassigned` filters. The order is the server's
 * (`compareQueue`), so the queue and the clock share one rule for "overdue".
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { DeepLinkMissNotice, isDeepLinkMiss } from '../../ui/DeepLinkMissNotice.js';
import { KeyFigureBand } from '../../ui/KeyFigure.js';
import { Notice } from '../../ui/Notice.js';
import { SkeletonRows } from '../../ui/Skeleton.js';
import { StateCard } from '../../ui/StateCard.js';
import { StatusBadge } from '../../ui/StatusBadge.js';
import { UsersIcon } from '../../ui/icons/index.js';
import { formatDateTime, formatNumber, formatRelativeTime } from '../../i18n/format.js';
import { loadOrgMembers } from '../../orgs/orgMembers.js';
import { listLeads, leadPath, type Lead, type LeadQueue } from './leadClient.js';
import { LeadGradeCard } from './LeadGradeCard.js';
import { CrmRequestError } from './crmRequestError.js';
import { focusFirst } from './crmUiHelpers.js';
import { useCrmOrgAccess } from './useCrmOrgAccess.js';

type Show = 'overdue' | 'unassigned';
const rowLinkId = (contactId: string): string => `lead-row-${contactId}`;

/** Where the lead stands: always words, with the time behind them. */
function ResponseCell({ lead }: { lead: Lead }): JSX.Element {
  const { t } = useTranslation('crm');
  const { state, dueAt, firstTouchAt } = lead.response;
  const badge = state === 'overdue' ? 'failed' : state === 'waiting' ? 'waiting' : state === 'met' ? 'completed' : '';
  const label = t(`leadResponse_${state.replace('-', '_')}`);
  const detail = state === 'met' && firstTouchAt ? formatDateTime(firstTouchAt)
    : dueAt && (state === 'overdue' || state === 'waiting') ? t(state === 'overdue' ? 'leadWasDue' : 'leadDue', { when: formatRelativeTime(dueAt) }) : '';
  return (
    <span className="u-flex u-wrap u-items-center u-gap-2">
      {badge ? <StatusBadge status={badge} label={label} /> : <span className="muted">{label}</span>}
      {detail ? <span className="u-fs-13 muted" title={formatDateTime(dueAt ?? firstTouchAt ?? '')}>{detail}</span> : null}
    </span>
  );
}

export function LeadsTab({ orgId }: { orgId: string }): JSX.Element {
  const { t } = useTranslation('crm');
  const { t: tc } = useTranslation('common');
  const [params, setParams] = useSearchParams();
  const [queue, setQueue] = useState<LeadQueue | null>(null);
  const rows = queue?.leads ?? null;
  const [failed, setFailed] = useState<'none' | 'missing' | 'failed'>('none');
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const access = useCrmOrgAccess(orgId);
  const captionRef = useRef<HTMLTableCaptionElement>(null);
  const openId = params.get('lead');
  const raw = params.get('show');
  const show: Show | null = raw === 'overdue' || raw === 'unassigned' ? raw : null;

  const seq = useRef(0);
  const openRef = useRef(openId);
  openRef.current = openId;
  const load = useCallback(() => {
    if (!orgId) return;
    const mine = ++seq.current;
    setFailed('none');
    listLeads(orgId, openRef.current)
      .then((read) => { if (mine === seq.current) setQueue(read); })
      .catch((e: unknown) => {
        if (mine !== seq.current) return;
        console.warn('[crm] lead queue read failed:', e instanceof Error ? e.message : e);
        setQueue(null); // unknown, never an empty queue
        setFailed(e instanceof CrmRequestError && e.status === 404 ? 'missing' : 'failed');
      });
  }, [orgId]);
  useEffect(() => { setQueue(null); load(); }, [load]);
  // A link followed while the list is open may name a lead past the limit: ask for it, once.
  const beyond = queue !== null && queue.capped.length > 0 && openId !== null && !queue.leads.some((l) => l.contactId === openId) ? openId : null;
  useEffect(() => { if (beyond !== null) load(); }, [beyond, load]);

  useEffect(() => {
    if (!orgId) return;
    let live = true;
    setNames(new Map());
    loadOrgMembers(orgId)
      .then((members) => { if (live) setNames(new Map(members.flatMap((m) => (m.subject ? [[m.subject, m.displayName] as const] : [])))); })
      .catch(() => undefined); // each name then reads "Name not available"
    return () => { live = false; };
  }, [orgId]);
  const nameOf = useCallback((subject: string) => names.get(subject) ?? t('leadPersonUnknown'), [names, t]);

  const setParam = useCallback((key: 'lead' | 'show', value: string | null) => {
    setParams((p) => {
      const next = new URLSearchParams(p);
      if (value === null) next.delete(key); else next.set(key, value);
      return next;
    }, { replace: true });
  }, [setParams]);

  const columns = useMemo<DataColumn<Lead>[]>(() => [
    { key: 'lead', header: t('leadColLead'), rowHeader: true, render: (l) => (
      <span className="u-grid">
        <Link id={rowLinkId(l.contactId)} to={leadPath(orgId, l.contactId)} aria-current={l.contactId === openId ? 'true' : undefined}>{l.contact?.name ?? t('leadNameHidden')}</Link>
        {l.contact?.company ? <span className="u-fs-13 muted">{l.contact.company}</span> : null}
      </span>
    ) },
    { key: 'response', header: t('leadColResponse'), render: (l) => <ResponseCell lead={l} /> },
    { key: 'grade', header: t('leadColGrade'), sortValue: (l) => l.grade?.score ?? null, render: (l) => (l.grade
      ? t('leadBandScore', { band: l.grade.band, score: formatNumber(l.grade.score) }) : <span className="muted">{t('leadNotGraded')}</span>) },
    { key: 'owner', header: t('fieldOwner'), render: (l) => (l.owner ? nameOf(l.owner) : <span className="muted">{t('leadUnassigned')}</span>) },
    { key: 'status', header: t('colStatus'), render: (l) => t(`leadStatus_${l.status}`) },
  ], [orgId, openId, nameOf, t]);

  if (failed === 'missing') return <StateCard announce icon={<UsersIcon />} title={t('leadsNoClientTitle')} body={t('leadsNoClientBody')} />;
  if (failed === 'failed') {
    return <StateCard announce icon={<UsersIcon />} title={tc('loadFailedTitle')} body={tc('loadFailedBody')} action={<Button variant="secondary" onClick={load}>{tc('retry')}</Button>} />;
  }
  if (queue === null || rows === null) return <SkeletonRows rows={4} columns={[180, 160, 90, 140, 90]} />;
  if (rows.length === 0) {
    return (
      <div className="u-grid u-gap-4">
        <DeepLinkMissNotice show={openId !== null} onClear={() => setParam('lead', null)} />
        <StateCard icon={<UsersIcon />} title={t('leadsEmptyTitle')} body={t('leadsEmptyBody')} />
      </div>
    );
  }

  const inState = (s: Show): Lead[] => rows.filter((l) => l.response.state === s);
  // A capped group's count is a floor, so it never reads as the total.
  const count = (n: number, more: boolean): string => (more ? t('leadsAtLeast', { number: formatNumber(n) }) : formatNumber(n));
  const visible = show ? inState(show) : rows;
  const open = rows.find((l) => l.contactId === openId);
  return (
    <div className="u-grid u-gap-4">
      <DeepLinkMissNotice show={isDeepLinkMiss(openId, true, open)} onClear={() => setParam('lead', null)} />
      {open ? (
        <LeadGradeCard key={`${orgId}:${open.contactId}`} orgId={orgId} lead={open} nameOf={nameOf} canWrite={access.canWrite} onGraded={load}
          onClose={() => { setParam('lead', null); focusFirst(document.getElementById(rowLinkId(open.contactId)), captionRef.current); }} />
      ) : null}
      <KeyFigureBand
        ariaLabel={t('leadsFilterLabel')}
        activeKey={show ?? 'all'}
        onToggle={(key) => setParam('show', key === 'all' || key === show ? null : key)}
        figures={[
          { key: 'all', label: t('leadsAll'), value: count(rows.length, queue.capped.length > 0) },
          { key: 'overdue', label: t('leadResponse_overdue'), value: count(inState('overdue').length, queue.capped.includes('overdue')), ...(inState('overdue').length > 0 ? { tone: 'attention' as const } : {}) },
          { key: 'unassigned', label: t('leadUnassigned'), value: count(inState('unassigned').length, queue.capped.includes('unassigned')) },
        ]}
      />
      {queue.capped.length > 0 ? <Notice variant="info">{t('leadsCapped', { limit: formatNumber(queue.limit) })}</Notice> : null}
      <DataTable stack rows={visible} rowKey={(l) => l.contactId} columns={columns} caption={t('leadsCaption')} captionRef={captionRef}
        empty={<StateCard icon={<UsersIcon />} title={t(show === 'overdue' ? 'leadsNoneOverdue' : 'leadsNoneUnassigned')} action={<Button variant="secondary" onClick={() => setParam('show', null)}>{t('leadsShowAll')}</Button>} />} />
    </div>
  );
}
