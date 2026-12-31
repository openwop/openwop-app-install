/**
 * Campaign operations inbox (ADR 0926 D1/D3, P0) — the "Operations" tab of the
 * Campaign Studio hub.
 *
 * One client at a time (P0), picked from the clients the caller can see. A
 * composer asks for a change; three columns show what is waiting for review,
 * what is in progress, and what needs attention. The composer is a structured
 * form that submits to the request service — NOT a chat (CLAUDE.md "one AI
 * chat"). Lists poll every 15 s while the tab is visible and right after every
 * action. Preview clients carry a persistent "nothing is written" banner.
 *
 * Plain words only: the copy never names the engine underneath (pinned by
 * `__tests__/copyDenylist.test.ts`).
 *
 * @see docs/adr/0926-campaign-ops-operator-inbox-and-preview-onboarding.md
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { onAuthChange } from '../../client/config.js';
import { planLimitOf, type Refusal } from '../../client/planLimit.js';
import { Button } from '../../ui/Button.js';
import { CheckboxField, SelectField, TextareaField, TextField } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { RefusalNotice } from '../../ui/Refusal.js';
import { toast } from '../../ui/toast.js';
import { StateCard } from '../../ui/StateCard.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { Modal } from '../../ui/Modal.js';
import { useLiveRegion } from '../../ui/announce.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { Tabs, TabPanel, useUrlTab } from '../../ui/Tabs.js';
import { useHub } from '../../chrome/hubContext.js';
import {
  listClients, updateClient, listAssets, listRequests, submitRequest, answerQuestions, reviseRequest,
  listChangeSets, getChangeSetDiff, requestApproval, listJobs, approveChangeSet, rejectChangeSet,
  CampaignOpsError, setUpHouseClient, orderClients,
  type ApprovalPolicyMode, type ClientAccount, type CampaignAsset, type ChangeRequest, type ChangeSet, type DiffEntry, type Job, type JobStep, type ExternalAgentsAccess,
} from './campaignOpsClient.js';
import { useClientRegistration } from './useClientRegistration.js';
import { ClientRegistrationDialog } from './ClientRegistrationDialog.js';
import { ChangeDiff } from './ChangeDiff.js';
import { ReviewDueField, ReviewDueLine, reviewDueIso, reviewDueProblem } from './ReviewDue.js';
import { AddPageDialog } from './AddPageDialog.js';
import { ClientApproversPanel, SendToClient } from './ClientApproval.js';

// ADR 0944 P4 — lazy: the memory panel is not needed to read the inbox.
const ClientMemoryPanel = lazy(() => import('./ClientMemoryPanel.js').then((m) => ({ default: m.ClientMemoryPanel })));

type TFn = ReturnType<typeof useTranslation>['t'];

// ADR 0943 P4 — the Team tab is a separate chunk, loaded only when opened.
const TeamPanel = lazy(() => import('./TeamPanel.js').then((m) => ({ default: m.TeamPanel })));
type OpsTab = 'requests' | 'team';
const OPS_TABS: readonly OpsTab[] = ['requests', 'team'];

const POLL_MS = 15_000;
const IN_PROGRESS: ReadonlySet<ChangeRequest['status']> = new Set(['interpreting', 'needs_facts', 'proposing']);
const KNOWN_REASONS = new Set(['newer_human_edit', 'readback_mismatch', 'publish_blocked', 'too_long', 'too_many', 'creative_blocked', 'not_authorized', 'preview_only', 'email_already_sent', 'unknown']);

/** The server's message when it sent one (409/403 copy is already plain), else ours. */
function errorText(e: unknown, t: TFn): string {
  if (e instanceof CampaignOpsError) {
    if (e.message) return e.message;
    if (e.reason === 'separation-of-duties') return t('forbiddenSelfApproval');
    if (e.status === 409) return t('conflictReload');
  }
  return t('actionFailed');
}

// ADR 0957 P0 — its own chunk: it renders nothing unless client reports are on.
const ClientReportsSection = lazy(() => import('./ClientReportsSection.js').then((m) => ({ default: m.ClientReportsSection })));
// ADR 1278 (PLT-01) — the client's guided setup, its own chunk.
const ClientSetupSection = lazy(() => import('./ClientSetupSection.js').then((m) => ({ default: m.ClientSetupSection })));
// ADR 0958 P3 — files collaborators sent for this client (own chunk; null when external collaborators are off).
const ClientIntakeSection = lazy(() => import('./ClientIntakeSection.js').then((m) => ({ default: m.ClientIntakeSection })));
// ADR 0958 P5 — the collaboration audit review (own chunk; agency admins; null when collaborators are off).
const ClientCollabAuditSection = lazy(() => import('./ClientCollabAuditSection.js').then((m) => ({ default: m.ClientCollabAuditSection })));
// ADR 0958 matrix row 10 — the agency's Collaborators panel (own chunk; agency admins; null when collaborators are off).
const ClientCollaboratorsPanel = lazy(() => import('./ClientCollaboratorsPanel.js').then((m) => ({ default: m.ClientCollaboratorsPanel })));

export function stepReasonKey(reason: string | undefined): string | null {
  if (!reason) return null;
  return KNOWN_REASONS.has(reason) ? `reason_${reason}` : 'reason_other';
}

interface OrgData {
  assets: CampaignAsset[] | null;
  assetsFailed: boolean;
  requests: ChangeRequest[];
  changeSets: ChangeSet[];
  jobs: Job[];
  loaded: boolean;
  failed: boolean;
}
const EMPTY_DATA: OrgData = { assets: null, assetsFailed: false, requests: [], changeSets: [], jobs: [], loaded: false, failed: false };

export function OperationsPage(): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  const { embedded } = useHub();
  // Inside the Campaign Studio hub the console owns the page chrome.
  if (embedded) return <OperationsInbox />;
  return (
    <div className="u-grid u-gap-4">
      <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('lede')} />
      <OperationsInbox />
    </div>
  );
}

function OperationsInbox(): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  const [clients, setClients] = useState<ClientAccount[] | null>(null);
  const [agencyAdmin, setAgencyAdmin] = useState(false);
  const [clientsFailed, setClientsFailed] = useState(false);
  const [registrationOpen, setRegistrationOpen] = useState(false);
  const [registeredName, setRegisteredName] = useState('');
  // The house-client ADR — "Set up your own business", then the brand-kit offer.
  const [houseBusy, setHouseBusy] = useState(false);
  const [houseError, setHouseError] = useState<Refusal>('');
  const [houseOffer, setHouseOffer] = useState<ClientAccount | null>(null);
  const [brandKitBusy, setBrandKitBusy] = useState(false);
  const [brandKitNote, setBrandKitNote] = useState<{ variant: 'info' | 'error'; text: string } | null>(null);
  const [disabled, setDisabled] = useState(false);
  // ADR 1154 P6 — `?org=&request=` (the Campaign Studio home and Review step
  // link here): that client is selected once the clients load, if the caller
  // has it, and the request is brought into view.
  const [searchParams] = useSearchParams();
  const linkedOrg = searchParams.get('org') ?? '';
  const linkedRequest = searchParams.get('request') ?? '';
  const linkedOrgRef = useRef(linkedOrg);
  linkedOrgRef.current = linkedOrg;
  const [orgId, setOrgId] = useState('');
  const [reloadClients, setReloadClients] = useState(0);
  const [data, setData] = useState<OrgData>(EMPTY_DATA);
  const [status, setStatus] = useLiveRegion();
  // `?view=` (the hub already owns `?tab=`): reload and share keep the view.
  const [tab, setTab] = useUrlTab<OpsTab>('view', OPS_TABS, 'requests');
  const identityGeneration = useRef(0);
  const renderedGeneration = identityGeneration.current;
  const clientSelectionEpoch = useRef(0);
  const renderedSelectionEpoch = clientSelectionEpoch.current;
  const orgRef = useRef(orgId);
  orgRef.current = orgId;
  const clientStatus = useCallback((text: string) => {
    if (identityGeneration.current === renderedGeneration && orgRef.current === orgId) setStatus(text);
  }, [orgId, renderedGeneration, setStatus]);

  const registrationCurrent = useCallback(() => identityGeneration.current === renderedGeneration, [renderedGeneration]);
  const registrationLifecycle = useClientRegistration({
    isCurrent: registrationCurrent,
    onStart: () => setRegistrationOpen(false),
    onRegistered: (added, created) => {
      if (!registrationCurrent()) return;
      setClients(cur => [...(cur ?? []).filter(c => c.orgId !== added.orgId), added]);
      if (!created || clientSelectionEpoch.current === renderedSelectionEpoch) setOrgId(added.orgId);
      setRegistrationOpen(false); setRegisteredName(created ? added.displayName : '');
      setReloadClients(n => n + 1);
    },
    onAuthorityLost: () => { setAgencyAdmin(false); setReloadClients(n => n + 1); },
  });
  const resetRegistration = registrationLifecycle.reset;

  useEffect(() => {
    const unsubscribe = onAuthChange(() => {
      // Invalidate synchronously: old promises/callbacks may settle before render.
      identityGeneration.current += 1;
      orgRef.current = '';
      setClients(null); setAgencyAdmin(false); setClientsFailed(false); setDisabled(false);
      resetRegistration(); setRegistrationOpen(false); setRegisteredName('');
      setHouseBusy(false); setHouseError(''); setHouseOffer(null); setBrandKitBusy(false); setBrandKitNote(null);
      setOrgId(''); setData(EMPTY_DATA); setStatus('');
      setReloadClients(n => n + 1);
    });
    return () => { unsubscribe(); identityGeneration.current += 1; orgRef.current = ''; };
  }, [setStatus, resetRegistration]);

  useEffect(() => {
    let cancelled = false;
    const generation = identityGeneration.current;
    setClientsFailed(false);
    setDisabled(false);
    void listClients()
      .then((out) => {
        if (cancelled || generation !== identityGeneration.current) return;
        setClients(out.clients); setRegisteredName('');
        setAgencyAdmin(out.agencyAdmin);
        setOrgId((cur) => (cur && out.clients.some((c) => c.orgId === cur) ? cur
          : linkedOrgRef.current && out.clients.some((c) => c.orgId === linkedOrgRef.current) ? linkedOrgRef.current
            : (orderClients(out.clients)[0]?.orgId ?? '')));
      })
      .catch((e: unknown) => {
        if (cancelled || generation !== identityGeneration.current) return;
        if (e instanceof CampaignOpsError && e.status === 404 && /not enabled/i.test(e.message)) { setDisabled(true); return; }
        setClientsFailed(true);
      });
    return () => { cancelled = true; };
  }, [reloadClients]);

  const client = useMemo(() => clients?.find((c) => c.orgId === orgId) ?? null, [clients, orgId]);

  const load = useCallback(async (forOrg: string): Promise<void> => {
    const generation = identityGeneration.current;
    const [assets, requests, changeSets, jobs] = await Promise.allSettled([
      listAssets(forOrg), listRequests(forOrg), listChangeSets(forOrg), listJobs(forOrg),
    ]);
    if (generation !== identityGeneration.current || orgRef.current !== forOrg) return; // the operator switched clients meanwhile
    const listsOk = requests.status === 'fulfilled' && changeSets.status === 'fulfilled' && jobs.status === 'fulfilled';
    setData((prev) => ({
      assets: assets.status === 'fulfilled' ? assets.value : prev.assets,
      assetsFailed: assets.status === 'rejected',
      requests: requests.status === 'fulfilled' ? requests.value : prev.requests,
      changeSets: changeSets.status === 'fulfilled' ? changeSets.value : prev.changeSets,
      jobs: jobs.status === 'fulfilled' ? jobs.value : prev.jobs,
      loaded: prev.loaded || listsOk,
      failed: !listsOk,
    }));
  }, []);

  const refresh = useCallback(() => { if (identityGeneration.current === renderedGeneration && orgRef.current === orgId && orgId) void load(orgId); }, [load, orgId, renderedGeneration]);

  useEffect(() => {
    setData(EMPTY_DATA);
    if (!orgId) return undefined;
    void load(orgId);
    const generation = identityGeneration.current;
    const tick = (): void => { if (generation === identityGeneration.current && orgRef.current === orgId && document.visibilityState === 'visible') void load(orgId); };
    const timer = window.setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [orgId, load]);

  const openRegistration = (): void => { if (registrationCurrent() && !registrationLifecycle.isOwned()) setRegistrationOpen(true); };

  // The house-client ADR D1 — one step: the server creates (or returns) the house
  // client; it is then selected and the brand-kit copy is offered.
  const setUpHouse = (): void => {
    if (!registrationCurrent() || houseBusy) return;
    const generation = identityGeneration.current;
    setHouseBusy(true); setHouseError(''); setBrandKitNote(null);
    resetRegistration();
    void setUpHouseClient().then(({ client: house }) => {
      if (generation !== identityGeneration.current) return;
      setClients(cur => [...(cur ?? []).filter(c => c.orgId !== house.orgId), house]);
      clientSelectionEpoch.current += 1; setOrgId(house.orgId);
      setHouseOffer(house);
      setReloadClients(n => n + 1);
    }).catch((e: unknown) => {
      if (generation !== identityGeneration.current) return;
      const limit = planLimitOf(e);
      setHouseError(limit ?? (e instanceof CampaignOpsError && e.message ? e.message : t('houseSetupFailed')));
      if (e instanceof CampaignOpsError && e.status === 403 && !limit) { setAgencyAdmin(false); setReloadClients(n => n + 1); }
    }).finally(() => { if (generation === identityGeneration.current) setHouseBusy(false); });
  };
  // The house-client ADR D2 — a one-time copy of the workspace brand kit; never a link.
  const copyBrandKit = (): void => {
    const house = houseOffer;
    if (!house || brandKitBusy || !registrationCurrent()) return;
    const generation = identityGeneration.current;
    setBrandKitBusy(true); setBrandKitNote(null);
    void setUpHouseClient({ copyBrandKit: true }).then(({ brandKit }) => {
      if (generation !== identityGeneration.current) return;
      if (brandKit?.copied) { setHouseOffer(null); toast.success(t('houseBrandKitCopied', { name: house.displayName })); return; }
      const reason = brandKit?.reason;
      setBrandKitNote(reason === 'no_workspace_brand' ? { variant: 'info', text: t('houseBrandKitNone') }
        : reason === 'house_has_brand' || reason === 'already_copied' ? { variant: 'info', text: t('houseBrandKitExists', { name: house.displayName }) }
        : { variant: 'error', text: t('houseBrandKitFailed') });
    }).catch((e: unknown) => {
      if (generation === identityGeneration.current) setBrandKitNote({ variant: 'error', text: e instanceof CampaignOpsError && e.message ? e.message : t('houseBrandKitFailed') });
    }).finally(() => { if (generation === identityGeneration.current) setBrandKitBusy(false); });
  };
  const houseStatus = <>
    {houseBusy ? <Notice variant="info" announce={t('houseSetupPending')}>{t('houseSetupPending')}</Notice> : null}
    {houseError ? <RefusalNotice refusal={houseError} /> : null}
    {houseOffer && agencyAdmin ? <Notice variant="success" announce={t('houseReady', { name: houseOffer.displayName })} onDismiss={() => { setHouseOffer(null); setBrandKitNote(null); }} dismissLabel={t('houseBrandKitDismiss')}>
      <span className="u-grid u-gap-2">
        <span>{t('houseReady', { name: houseOffer.displayName })} {t('houseBrandKitHelp')}</span>
        <span className="action-bar">
          <Button variant="primary" size="sm" disabled={brandKitBusy} onClick={copyBrandKit}>{t('houseBrandKitOffer')}</Button>
        </span>
      </span>
    </Notice> : null}
    {brandKitNote ? <Notice variant={brandKitNote.variant} announce={brandKitNote.text}>{brandKitNote.text}</Notice> : null}
  </>;
  const registration = registrationOpen && agencyAdmin && clients ? <ClientRegistrationDialog
    clients={clients} isCurrent={registrationCurrent} onClose={() => setRegistrationOpen(false)}
    onSubmit={registrationLifecycle.submit} /> : null;
  const registrationStatus = <>
    {registrationLifecycle.operation ? registrationLifecycle.operation.phase === 'pending'
      ? <Notice variant="info" announce={t('registrationPending')}>{t('registrationPending')}</Notice>
      : <Notice variant="error" announce={registrationLifecycle.operation.error || t('registrationUncertain')}>
        {registrationLifecycle.operation.error || t('registrationUncertain')}{' '}
        <Button disabled={registrationLifecycle.operation.checking} onClick={registrationLifecycle.recheck}>{t('registrationCheck')}</Button>
      </Notice> : null}
    {registrationLifecycle.error ? <RefusalNotice refusal={registrationLifecycle.error}>
      {/* The house-client ADR D4 — the root refusal offers the house client instead. */}
      {registrationLifecycle.errorReason === 'root_org_not_client' && agencyAdmin
        ? <>{' '}<Button size="sm" disabled={houseBusy} onClick={setUpHouse}>{t('setUpHouse')}</Button></> : null}
    </RefusalNotice> : null}
    {houseStatus}
  </>;

  if (disabled) return <StateCard title={t('notEnabledTitle')} body={t('notEnabledBody')} action={<Button onClick={() => setReloadClients(n => n + 1)}>{t('retry')}</Button>} />;
  if (clientsFailed) {
    return <>{registrationStatus}<StateCard announce title={t('loadFailedTitle')} body={registeredName ? t('registrationRefreshFailed', { name: registeredName }) : t('loadFailedBody')} action={<Button onClick={() => setReloadClients((n) => n + 1)}>{t('retry')}</Button>} /></>;
  }
  if (clients === null) return <StateCard loading title={t('loading')} />;
  // The house-client ADR D1/D4 — role-aware: an admin is offered both next steps,
  // with setting up their own business first; everyone else is told who adds clients.
  if (clients.length === 0) return <>{registrationStatus}<StateCard title={t('noClientsTitle')} body={agencyAdmin ? t('noClientsBodyAdmin') : t('noClientsBody')}
    {...(agencyAdmin ? { action: <span className="action-bar">
      <Button variant="primary" disabled={houseBusy || Boolean(registrationLifecycle.operation)} onClick={setUpHouse}>{t('setUpHouse')}</Button>
      <Button disabled={houseBusy || Boolean(registrationLifecycle.operation)} onClick={openRegistration}>{t('addClient')}</Button>
    </span> } : {})} />{registration}</>;

  return (
    <section className="u-grid u-gap-4" aria-labelledby="campaign-ops-title" data-walkthrough="campaign-ops.page">
      <h2 id="campaign-ops-title" className="sr-only">{t('title')}</h2>
      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">{status}</p>

      {/* CC-OPS-3 — a workspace that already has clients can still set up its own
          business: the empty state and the root refusal were the only doors, and the
          organization picker never lists the root org, so neither opened. */}
      {agencyAdmin ? <div className="action-bar"><Button disabled={Boolean(registrationLifecycle.operation)} onClick={openRegistration}>{t('addClient')}</Button>
        {clients.some((c) => c.house === true) ? null : <Button disabled={houseBusy || Boolean(registrationLifecycle.operation)} onClick={setUpHouse}>{t('setUpHouse')}</Button>}</div> : null}
      {registrationStatus}
      {registration}
      <ClientBar
        key={orgId}
        clients={orderClients(clients)}
        client={client}
        orgId={orgId}
        onSelect={(nextOrg) => { clientSelectionEpoch.current += 1; setOrgId(nextOrg); }}
        agencyAdmin={agencyAdmin}
        onModeChanged={(updated) => {
          if (identityGeneration.current !== renderedGeneration || orgRef.current !== orgId) return;
          setClients((cur) => cur?.map((c) => (c.orgId === updated.orgId ? updated : c)) ?? cur);
          setStatus(t(`modeChanged_${updated.mode}`, { name: updated.displayName }));
        }}
      />

      {client && agencyAdmin ? (
        <ClientApproversPanel
          key={`approvers-${client.orgId}`}
          client={client}
          onClientChanged={(updated) => setClients((cur) => cur?.map((c) => (c.orgId === updated.orgId ? updated : c)) ?? cur)}
        />
      ) : null}

      {client?.mode === 'preview' ? (
        <Notice variant="info">
          <strong>{t('previewBanner')}</strong> {t('previewBannerDetail')}
        </Notice>
      ) : null}

      {orgId ? (
        <>
          <Tabs
            items={[{ id: 'requests', label: t('tabRequests') }, { id: 'team', label: t('tabTeam') }]}
            value={tab}
            onChange={setTab}
            label={t('tablistLabel')}
            idBase="campaign-ops"
          />
          <TabPanel idBase="campaign-ops" tabId={tab}>
            {tab === 'requests' ? (
              <div className="u-grid u-gap-4">
                <Composer key={orgId} orgId={orgId} assets={data.assets} assetsFailed={data.assetsFailed} onStatus={clientStatus} onDone={refresh} />
                {data.failed ? <Notice variant="warning" announce={t('listsFailed')}>{t('listsFailed')}</Notice> : null}
                {!data.loaded && !data.failed ? <StateCard loading title={t('loading')} /> : null}
                {data.loaded ? <Columns orgId={orgId} policy={client?.approvalPolicy ?? 'agency'} data={data} onStatus={clientStatus} onDone={refresh}
                  {...(linkedRequest && orgId === linkedOrg ? { focusRequestId: linkedRequest } : {})} /> : null}
              </div>
            ) : (
              <Suspense fallback={<StateCard loading title={t('loading')} />}>
                <TeamPanel key={orgId} orgId={orgId} clientName={client?.displayName ?? ''} onStatus={clientStatus} />
              </Suspense>
            )}
          </TabPanel>
          <Suspense fallback={null}><ClientSetupSection key={`setup-${orgId}`} orgId={orgId} /></Suspense>
          <Suspense fallback={null}><ClientReportsSection key={`reports-${orgId}`} orgId={orgId} /></Suspense>
          <Suspense fallback={null}><ClientIntakeSection key={`intakes-${orgId}`} orgId={orgId} /></Suspense>
          {agencyAdmin && client ? <Suspense fallback={null}><ClientCollaboratorsPanel key={`collaborators-${orgId}`} orgId={orgId} clientStatus={client.status} /></Suspense> : null}
          {agencyAdmin ? <Suspense fallback={null}><ClientCollabAuditSection key={`collab-audit-${orgId}`} orgId={orgId} /></Suspense> : null}
          {client ? (
            <Suspense fallback={null}>
              <ClientMemoryPanel key={orgId} orgId={orgId} clientName={client.displayName} agencyAdmin={agencyAdmin} onStatus={clientStatus} />
            </Suspense>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

// ADR 0942 P5 — the client's default review policy; campaign-orchestration owns the editor, lazy-loaded.
const AutonomyPolicyPanel = lazy(() => import('../campaign-orchestration/autonomy/AutonomyPolicyPanel.js'));

function ClientBar({ clients, client, orgId, onSelect, agencyAdmin, onModeChanged }: {
  clients: ClientAccount[]; client: ClientAccount | null; orgId: string; onSelect: (id: string) => void;
  agencyAdmin: boolean; onModeChanged: (c: ClientAccount) => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  const [confirming, setConfirming] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [agentsBusy, setAgentsBusy] = useState(false);
  /** A choice staged behind Apply: arrowing through a closed select must not save each level. */
  const [agentsDraft, setAgentsDraft] = useState<ExternalAgentsAccess | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const next = client?.mode === 'preview' ? 'live' : 'preview';
  const nameOf = (c: ClientAccount): string =>
    c.status === 'paused' ? t('clientPaused', { name: c.displayName }) : c.status === 'archived' ? t('clientArchived', { name: c.displayName }) : c.displayName;

  return (
    <div className="u-flex u-flex-wrap u-items-end u-gap-3">
      <SelectField label={t('clientLabel')} value={orgId} onChange={(e) => onSelect(e.target.value)} className="u-minw-240">
        {clients.map((c) => <option key={c.orgId} value={c.orgId}>{nameOf(c)}</option>)}
      </SelectField>
      {client?.house ? <span className="chip chip--muted">{t('houseChip')}</span> : null}
      {client ? (
        <span className={`chip ${client.mode === 'live' ? 'chip--success' : 'chip--muted'}`}>
          {client.mode === 'live' ? t('liveBadge') : t('previewBadge')}
        </span>
      ) : null}
      {client && agencyAdmin ? (
        <Button size="sm" variant={next === 'live' ? 'secondary' : 'quiet'} onClick={() => { setError(null); setConfirming(true); }}>
          {next === 'live' ? t('switchToLive') : t('switchToPreview')}
        </Button>
      ) : null}
      {client ? (
        <Button size="sm" variant="quiet" onClick={() => setPolicyOpen(true)}>{t('reviewPolicy')}</Button>
      ) : null}
      {client && policyOpen ? (
        <Modal onClose={() => setPolicyOpen(false)} label={t('reviewPolicyTitle', { name: client.displayName })} showClose>
          <Suspense fallback={null}>
            <AutonomyPolicyPanel scope={{ kind: 'client', orgId: client.orgId }} bare />
          </Suspense>
        </Modal>
      ) : null}
      {client && agencyAdmin ? (
        // ADR 0962 D7 — what outside agents (Claude, ChatGPT, Copilot over MCP) may do for this client.
        <div className="u-flex u-flex-wrap u-items-end u-gap-2">
          <SelectField
            label={t('externalAgentsLabel')}
            help={t('externalAgentsHelp')}
            value={agentsDraft ?? client.externalAgents ?? 'off'}
            disabled={agentsBusy}
            className="u-minw-240"
            onChange={(e) => {
              const value = e.target.value as ExternalAgentsAccess;
              setAgentsError(null);
              setAgentsDraft(value === (client.externalAgents ?? 'off') ? null : value);
            }}
          >
            <option value="off">{t('externalAgents_off')}</option>
            <option value="read">{t('externalAgents_read')}</option>
            <option value="request">{t('externalAgents_request')}</option>
          </SelectField>
          {agentsDraft ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={agentsBusy}
              onClick={() => {
                setAgentsBusy(true); setAgentsError(null);
                void updateClient(client.orgId, { externalAgents: agentsDraft })
                  .then((updated) => { onModeChanged(updated); setAgentsDraft(null); toast.success(t('externalAgentsSaved')); })
                  .catch((err: unknown) => setAgentsError(errorText(err, t)))
                  .finally(() => setAgentsBusy(false));
              }}
            >
              {t('externalAgentsApply')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {agentsError ? <Notice variant="error" announce={agentsError}>{agentsError}</Notice> : null}
      {client && confirming ? (
        <ConfirmDialog
          title={next === 'live' ? t('switchToLiveTitle', { name: client.displayName }) : t('switchToPreviewTitle', { name: client.displayName })}
          body={next === 'live' ? t('switchToLiveBody') : t('switchToPreviewBody')}
          confirmLabel={next === 'live' ? t('switchToLive') : t('switchToPreview')}
          busy={busy}
          error={error ?? undefined}
          errorAnnounce={error ?? undefined}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setBusy(true);
            void updateClient(client.orgId, { mode: next })
              .then((updated) => { onModeChanged(updated); setConfirming(false); })
              .catch((e: unknown) => setError(errorText(e, t)))
              .finally(() => setBusy(false));
          }}
        />
      ) : null}
    </div>
  );
}

function Composer({ orgId, assets, assetsFailed, onStatus, onDone }: {
  orgId: string; assets: CampaignAsset[] | null; assetsFailed: boolean; onStatus: (s: string) => void; onDone: () => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  const [text, setText] = useState('');
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [duplicate, setDuplicate] = useState(false);
  const [reason, setReason] = useState('');
  const reasonRef = useRef<HTMLInputElement>(null);
  // CC-OPS-1 — register a client page from here instead of only through the API.
  const [addPageOpen, setAddPageOpen] = useState(false);
  const selected = (assets ?? []).filter((a) => !excluded.has(a.assetId)).map((a) => a.assetId);

  useEffect(() => { if (duplicate) reasonRef.current?.focus(); }, [duplicate]);

  const send = async (override?: { reason: string }): Promise<void> => {
    if (!text.trim()) { setError(t('submitNeedsText')); return; }
    if (selected.length === 0) { setError(t('submitNeedsAsset')); return; }
    if (override && !override.reason.trim()) { setError(t('duplicateNeedsReason')); return; }
    setBusy(true); setError(null); onStatus(t('sending'));
    try {
      const out = await submitRequest(orgId, { text: text.trim(), assetIds: selected, ...(override ? { overrideDuplicate: { reason: override.reason.trim() } } : {}) });
      if (out.duplicate) { setDuplicate(true); onStatus(t('duplicateTitle')); return; }
      setText(''); setDuplicate(false); setReason('');
      onStatus(t('sent'));
    } catch (e) {
      setError(errorText(e, t)); onStatus('');
    } finally {
      setBusy(false);
      onDone();
    }
  };

  return (
    <form className="surface-card u-grid u-gap-3" aria-labelledby="campaign-ops-composer" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <h3 id="campaign-ops-composer" className="u-m-0 u-fs-15">{t('composerHeading')}</h3>
      <TextareaField label={t('composerLabel')} help={t('composerHelp')} rows={3} value={text} onChange={(e) => { setText(e.target.value); setDuplicate(false); }} />
      <fieldset className="u-fieldset-bare u-grid u-gap-1">
        <legend className="field-label">{t('assetsLegend')}</legend>
        {assetsFailed && assets === null ? <p className="u-text-danger u-fs-13 u-m-0">{t('assetsFailed')}</p> : null}
        {assets === null && !assetsFailed ? <p className="u-text-muted u-fs-13 u-m-0">{t('loading')}</p> : null}
        {assets !== null && assets.length === 0 ? <p className="u-text-muted u-fs-13 u-m-0">{t('assetsEmpty')}</p> : null}
        {assets && assets.length > 0 ? (
          <ul className="u-list-plain u-flex u-flex-wrap u-gap-3 u-m-0">
            {assets.map((a) => (
              <li key={a.assetId}>
                <CheckboxField
                  label={a.label}
                  checked={!excluded.has(a.assetId)}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setExcluded((cur) => { const n = new Set(cur); if (on) n.delete(a.assetId); else n.add(a.assetId); return n; });
                  }}
                />
              </li>
            ))}
          </ul>
        ) : null}
        {assets !== null ? (
          <div>
            <Button type="button" onClick={() => setAddPageOpen(true)}>{t('addPage')}</Button>
          </div>
        ) : null}
      </fieldset>
      {addPageOpen ? (
        <AddPageDialog
          orgId={orgId}
          onClose={() => setAddPageOpen(false)}
          onAdded={() => { onStatus(t('addPageDone')); onDone(); }}
        />
      ) : null}

      {duplicate ? (
        <Notice variant="warning">
          <div className="u-grid u-gap-2">
            <strong>{t('duplicateTitle')}</strong>
            <span>{t('duplicateBody')}</span>
            <TextField ref={reasonRef} label={t('duplicateReasonLabel')} value={reason} onChange={(e) => setReason(e.target.value)} />
            <div className="u-flex u-gap-2">
              <Button size="sm" loading={busy} onClick={() => void send({ reason })}>{t('duplicateSendAnyway')}</Button>
              <Button size="sm" variant="quiet" onClick={() => { setDuplicate(false); setReason(''); }}>{t('duplicateCancel')}</Button>
            </div>
          </div>
        </Notice>
      ) : null}
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}

      <div className="u-flex u-gap-2">
        <Button type="submit" variant="primary" loading={busy} disabled={duplicate}>{busy ? t('sending') : t('submit')}</Button>
      </div>
    </form>
  );
}

function Columns({ orgId, policy, data, onStatus, onDone, focusRequestId }: { orgId: string; policy: ApprovalPolicyMode; data: OrgData; onStatus: (s: string) => void; onDone: () => void; focusRequestId?: string }): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  // ADR 1154 P6 — a linked request (or its change) is scrolled to and focused
  // once, when it is first on screen; a request no longer listed moves nothing.
  const rootRef = useRef<HTMLDivElement>(null);
  const focusedFor = useRef('');
  useEffect(() => {
    if (!focusRequestId || focusedFor.current === focusRequestId) return;
    const el = [...(rootRef.current?.querySelectorAll<HTMLElement>('[data-request]') ?? [])].find((e) => e.dataset.request === focusRequestId);
    if (!el) return;
    focusedFor.current = focusRequestId;
    el.scrollIntoView?.({ block: 'center' });
    el.focus({ preventScroll: true });
  });
  // One row per request version; keep only the newest row per request.
  const latest = useMemo(() => {
    const byId = new Map<string, ChangeRequest>();
    for (const r of data.requests) {
      const cur = byId.get(r.requestId);
      if (!cur || r.version > cur.version) byId.set(r.requestId, r);
    }
    return [...byId.values()];
  }, [data.requests]);
  const requestText = useMemo(() => new Map(latest.map((r) => [r.requestId, r.text])), [latest]);

  const review = data.changeSets.filter((c) => c.status === 'in_review');
  const proposed = data.changeSets.filter((c) => c.status === 'proposed');
  const stale = data.changeSets.filter((c) => c.status === 'stale');
  const working = latest.filter((r) => IN_PROGRESS.has(r.status));
  const failedReqs = latest.filter((r) => r.status === 'failed' || r.status === 'no_changes');
  const runningJobs = data.jobs.filter((j) => j.status === 'running');
  const attentionJobs = data.jobs.filter((j) => j.status === 'needs_attention');
  const doneJobs = data.jobs.filter((j) => j.status === 'finished').slice(0, 5);

  const progressCount = working.length + proposed.length + runningJobs.length;
  const attentionCount = attentionJobs.length + failedReqs.length + stale.length;

  return (
    <div className="u-grid u-gap-4" ref={rootRef}>
      <div className="u-grid-3 u-gap-4 u-items-start">
        <Column id="review" title={t('colReview')} count={review.length} empty={t('colReviewEmpty')}>
          {review.map((cs) => (
            <li key={cs.changeSetId} data-request={cs.requestId} tabIndex={-1}><ChangeSetCard orgId={orgId} policy={policy} cs={cs} requestText={requestText.get(cs.requestId)} onStatus={onStatus} onDone={onDone} /></li>
          ))}
        </Column>
        <Column id="progress" title={t('colProgress')} count={progressCount} empty={t('colProgressEmpty')}>
          {working.map((r) => <li key={r.requestId} data-request={r.requestId} tabIndex={-1}><RequestCard orgId={orgId} req={r} onStatus={onStatus} onDone={onDone} /></li>)}
          {proposed.map((cs) => (
            <li key={cs.changeSetId} data-request={cs.requestId} tabIndex={-1}><ChangeSetCard orgId={orgId} policy={policy} cs={cs} requestText={requestText.get(cs.requestId)} onStatus={onStatus} onDone={onDone} /></li>
          ))}
          {runningJobs.map((j) => <li key={j.jobId}><JobCard job={j} /></li>)}
        </Column>
        <Column id="attention" title={t('colAttention')} count={attentionCount} empty={t('colAttentionEmpty')}>
          {attentionJobs.map((j) => <li key={j.jobId}><JobCard job={j} /></li>)}
          {failedReqs.map((r) => <li key={r.requestId}><RequestCard orgId={orgId} req={r} onStatus={onStatus} onDone={onDone} /></li>)}
          {stale.map((cs) => (
            <li key={cs.changeSetId}>
              <article className="surface-card u-grid u-gap-1" aria-label={t('changeSet_stale')}>
                <span className="chip chip--warning u-self-start">{t('changeSet_stale')}</span>
                {requestText.get(cs.requestId) ? <p className="u-m-0 u-fs-13">{requestText.get(cs.requestId)}</p> : null}
                <p className="u-m-0 u-fs-13">{cs.staleReason ? t(`stale_${cs.staleReason}`) : t('changeSet_stale')}</p>
                <p className="u-m-0 u-fs-12 u-text-muted">{t('staleAction')}</p>
              </article>
            </li>
          ))}
        </Column>
      </div>
      {doneJobs.length > 0 ? (
        <section aria-labelledby="campaign-ops-col-done" className="u-grid u-gap-2">
          <h3 id="campaign-ops-col-done" className="u-m-0 u-fs-13 u-text-muted">{t('colDone')}</h3>
          <ul className="u-list-plain u-grid u-gap-1 u-m-0 u-fs-13">
            {doneJobs.map((j) => (
              <li key={j.jobId} className="u-flex u-flex-wrap u-gap-2">
                <span>{j.steps.map((s) => s.label).join(', ')}</span>
                {j.outcome ? <span className="u-text-muted">{t('jobOutcome', { confirmed: j.outcome.confirmed, total: j.outcome.total })}</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function Column({ id, title, count, empty, children }: { id: string; title: string; count: number; empty: string; children: React.ReactNode }): JSX.Element {
  const headingId = `campaign-ops-col-${id}`;
  return (
    <section aria-labelledby={headingId} className="u-grid u-gap-2 u-min-w-0">
      <h3 id={headingId} className="u-m-0 u-fs-14 u-flex u-items-center u-gap-2">
        {title} <span className="chip chip--muted">{count}</span>
      </h3>
      {count === 0 ? <p className="u-text-muted u-fs-13 u-m-0">{empty}</p> : <ul className="u-list-plain u-grid u-gap-2 u-m-0">{children}</ul>}
    </section>
  );
}

function RequestCard({ orgId, req, onStatus, onDone }: { orgId: string; req: ChangeRequest; onStatus: (s: string) => void; onDone: () => void }): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  const questions = req.status === 'needs_facts' ? (req.interpretation?.questions ?? []) : [];
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(req.text);
  const tone = req.status === 'failed' ? 'chip--danger' : req.status === 'no_changes' ? 'chip--warning' : req.status === 'needs_facts' ? 'chip--accent' : 'chip--muted';

  const act = async (fn: () => Promise<unknown>, done: string): Promise<void> => {
    setBusy(true); setError(null); onStatus(t('sending'));
    try { await fn(); onStatus(done); setEditing(false); }
    catch (e) { setError(errorText(e, t)); onStatus(''); }
    finally { setBusy(false); onDone(); }
  };

  const submitAnswers = (): void => {
    const list = questions.map((q) => ({ questionId: q.id, value: (answers[q.id] ?? '').trim() }));
    if (list.some((a) => !a.value)) { setError(t('answerNeedsValue')); return; }
    void act(() => answerQuestions(orgId, req.requestId, list), t('answered'));
  };

  return (
    <article className="surface-card u-grid u-gap-2" aria-label={t(`request_${req.status}`, { defaultValue: req.status })}>
      <div className="u-flex u-flex-wrap u-items-center u-gap-2">
        <span className={`chip ${tone}`}>{t(`request_${req.status}`, { defaultValue: req.status })}</span>
        {req.version > 1 ? <span className="u-fs-12 u-text-muted">{t('version', { n: req.version })}</span> : null}
      </div>
      <p className="u-m-0 u-fs-13 u-prewrap">{req.text}</p>
      {req.status === 'failed' && req.failure?.message ? <p className="u-m-0 u-fs-13 u-text-danger">{req.failure.message}</p> : null}
      {req.status === 'no_changes' ? <p className="u-m-0 u-fs-13">{t('noChangesBody')}</p> : null}

      {questions.length > 0 && !editing ? (
        <form className="u-grid u-gap-2" onSubmit={(e) => { e.preventDefault(); submitAnswers(); }}>
          {questions.map((q) => (
            <div key={q.id} className="u-grid u-gap-1">
              {q.options && q.options.length > 0 ? (
                <fieldset className="u-fieldset-bare u-grid u-gap-1">
                  <legend className="field-label">{q.prompt}</legend>
                  <div className="u-flex u-flex-wrap u-gap-1">
                    {q.options.map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        className="chip"
                        aria-pressed={answers[q.id] === opt}
                        onClick={() => setAnswers((cur) => ({ ...cur, [q.id]: opt }))}
                      >
                        {opt}
                      </button>
                    ))}
                  </div>
                </fieldset>
              ) : (
                <TextField label={q.prompt} value={answers[q.id] ?? ''} onChange={(e) => setAnswers((cur) => ({ ...cur, [q.id]: e.target.value }))} />
              )}
            </div>
          ))}
          <div className="u-flex u-gap-2">
            <Button type="submit" size="sm" variant="primary" loading={busy}>{t('answerSubmit')}</Button>
          </div>
        </form>
      ) : null}

      {editing ? (
        <form className="u-grid u-gap-2" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) void act(() => reviseRequest(orgId, req.requestId, draft.trim()), t('sent')); }}>
          <TextareaField label={t('editLabel')} rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus />
          <div className="u-flex u-gap-2">
            <Button type="submit" size="sm" variant="primary" loading={busy} disabled={!draft.trim()}>{t('editSave')}</Button>
            <Button size="sm" variant="quiet" onClick={() => { setEditing(false); setDraft(req.text); }}>{t('editCancel')}</Button>
          </div>
        </form>
      ) : req.status === 'needs_facts' || req.status === 'failed' || req.status === 'no_changes' ? (
        <div className="u-flex u-gap-2">
          <Button size="sm" variant="quiet" onClick={() => { setDraft(req.text); setEditing(true); }}>{t('edit')}</Button>
        </div>
      ) : null}
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
    </article>
  );
}

function ChangeSetCard({ orgId, policy, cs, requestText, onStatus, onDone }: {
  orgId: string; policy: ApprovalPolicyMode; cs: ChangeSet; requestText: string | undefined; onStatus: (s: string) => void; onDone: () => void;
}): JSX.Element {
  // ADR 0924 D4 / P2b — who acts on an in-review change: the agency approves
  // (`agency`), sends the client the link (`client`), or both (`client_and_agency`).
  const agencyApproves = policy !== 'client';
  const clientApproves = policy !== 'agency';
  const { t } = useTranslation('campaign-ops');
  const [diff, setDiff] = useState<DiffEntry[] | null>(null);
  const [diffFailed, setDiffFailed] = useState(false);
  const [busy, setBusy] = useState<'review' | 'approve' | 'reject' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  // GOV-05 — the optional due time for this review (a `datetime-local` value).
  const [due, setDue] = useState('');
  const [dueProblem, setDueProblem] = useState<ReturnType<typeof reviewDueProblem>>(null);
  const approvalId = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setDiffFailed(false);
    void getChangeSetDiff(orgId, cs.changeSetId)
      .then((out) => { if (!cancelled) setDiff(out.diff); })
      .catch(() => { if (!cancelled) setDiffFailed(true); });
    return () => { cancelled = true; };
  }, [orgId, cs.changeSetId, cs.hash]);

  /** The approval id: remembered from "Send for review", else re-asked (idempotent). */
  const ensureApproval = async (): Promise<string> => {
    if (approvalId.current) return approvalId.current;
    const out = await requestApproval(orgId, cs.changeSetId);
    approvalId.current = out.approvalId;
    return out.approvalId;
  };

  const act = async (kind: 'review' | 'approve' | 'reject', fn: () => Promise<unknown>, done: string | ((out: unknown) => string)): Promise<void> => {
    setBusy(kind); setError(null); onStatus(t('sending'));
    try { const out = await fn(); onStatus(typeof done === 'function' ? done(out) : done); setRejecting(false); }
    catch (e) { setError(errorText(e, t)); onStatus(''); }
    finally { setBusy(null); onDone(); }
  };

  const label = cs.rejectedAs === 'changes_requested' ? t('changeSet_changes_requested') : t(`changeSet_${cs.status}`, { defaultValue: cs.status });
  return (
    <article className="surface-card u-grid u-gap-2" aria-label={label}>
      <span className={`chip ${cs.status === 'in_review' ? 'chip--accent' : 'chip--muted'} u-self-start`}>{label}</span>
      {requestText ? (
        <p className="u-m-0 u-fs-13"><span className="u-text-muted">{t('requestLabel')}: </span>{requestText}</p>
      ) : null}
      {diffFailed ? <p className="u-m-0 u-fs-13 u-text-danger">{t('diffFailed')}</p>
        : diff === null ? <p className="u-m-0 u-fs-13 u-text-muted">{t('diffLoading')}</p>
        : <ChangeDiff diff={diff} />}
      {cs.status === 'proposed' ? (
        <ReviewDueField value={due} problem={dueProblem} disabled={busy !== null} onChange={(v) => { setDue(v); setDueProblem(null); }} />
      ) : null}
      {cs.status === 'in_review' && cs.reviewDueAt ? <ReviewDueLine dueAt={cs.reviewDueAt} nowMs={Date.now()} /> : null}
      <div className="u-flex u-flex-wrap u-gap-2">
        {cs.status === 'proposed' ? (
          <Button size="sm" variant="primary" loading={busy === 'review'} disabled={busy !== null}
            onClick={() => {
              // Judged at the press, against the clock then: a time that was fine
              // when typed can be too close by the time it is sent.
              const problem = reviewDueProblem(due, Date.now());
              setDueProblem(problem);
              if (problem) return;
              const dueAt = reviewDueIso(due);
              void act('review', async () => { const out = await requestApproval(orgId, cs.changeSetId, dueAt ? { dueAt } : {}); approvalId.current = out.approvalId; }, t('sentForReview'));
            }}>
            {t('sendForReview')}
          </Button>
        ) : null}
        {cs.status === 'in_review' ? (
          <>
            {/* ADR 0924 D4 — under client approval the agency sends the link and cannot
                approve; under both-party approval it does both (P2b). */}
            {agencyApproves ? (
              <Button size="sm" variant="primary" loading={busy === 'approve'} disabled={busy !== null || diff === null}
                onClick={() => void act('approve', async () => approveChangeSet(await ensureApproval(), cs.hash), (out) => (out === 'pending' ? t('approvedWaitingClient') : t('approved')))}>
                {t('approve')}
              </Button>
            ) : null}
            {clientApproves ? <SendToClient orgId={orgId} changeSetId={cs.changeSetId} disabled={busy !== null || diff === null} /> : null}
            <Button size="sm" variant="danger" disabled={busy !== null} onClick={() => { setError(null); setRejecting(true); }}>
              {t('reject')}
            </Button>
          </>
        ) : null}
      </div>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {rejecting ? (
        <ConfirmDialog
          title={t('rejectTitle')}
          body={(
            <div className="u-grid u-gap-2">
              <p className="u-m-0">{t('rejectBody')}</p>
              <TextField label={t('rejectNoteLabel')} value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
          )}
          confirmLabel={t('rejectConfirm')}
          danger
          busy={busy === 'reject'}
          error={error ?? undefined}
          onCancel={() => setRejecting(false)}
          onConfirm={() => void act('reject', async () => rejectChangeSet(await ensureApproval(), note.trim() || undefined), t('rejected'))}
        />
      ) : null}
    </article>
  );
}

function JobCard({ job }: { job: Job }): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  const tone = job.status === 'needs_attention' ? 'chip--warning' : job.status === 'finished' ? 'chip--success' : 'chip--muted';
  const label = t(`job_${job.status}`);
  return (
    <article className="surface-card u-grid u-gap-2" aria-label={label}>
      <div className="u-flex u-flex-wrap u-items-center u-gap-2">
        <span className={`chip ${tone}`}>{label}</span>
        {job.outcome ? <span className="u-fs-12 u-text-muted">{t('jobOutcome', { confirmed: job.outcome.confirmed, total: job.outcome.total })}</span> : null}
      </div>
      <ul className="u-list-plain u-grid u-gap-1 u-m-0">
        {job.steps.map((s) => <li key={s.assetId}><StepLine step={s} /></li>)}
      </ul>
    </article>
  );
}

function StepLine({ step }: { step: JobStep }): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  const reasonKey = stepReasonKey(step.reason);
  const bad = step.state === 'conflicted' || step.state === 'incomplete';
  return (
    <div className="u-grid u-fs-13">
      <span className="u-flex u-flex-wrap u-gap-2">
        <strong>{step.label}</strong>
        <span className={bad ? 'u-text-warning' : step.state === 'confirmed' ? 'u-text-success' : 'u-text-muted'}>{t(`step_${step.state}`)}</span>
      </span>
      {reasonKey ? <span className="u-text-muted u-fs-12">{t(reasonKey)}</span> : null}
    </div>
  );
}
