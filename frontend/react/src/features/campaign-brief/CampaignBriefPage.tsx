/**
 * Personas & Campaign Brief page (ADR 0156, Phase 4). Two tabs — Briefs and
 * Personas — on the shared ui/ cohesion layer. The brief detail is the shared
 * `BriefEditor` (ADR 1246 P6; the campaign's Brief step renders the same one):
 * a sectioned editor (identity · product · audience · channels · messaging) with a Validate
 * action and a read-only Kernel panel; generating the kernel happens through the
 * one chat scoped to the Brief Strategist agent (ADR 0058 — deep-link, no second
 * chat). The messaging kernel is the foundation every channel echoes.
 *
 * @see docs/adr/0156-campaign-studio-personas-brief.md
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { DeepLinkMissNotice, isDeepLinkMiss } from '../../ui/DeepLinkMissNotice.js';
import { Modal } from '../../ui/Modal.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { TextField, TextareaField, SelectField } from '../../ui/Field.js';
import { Tabs, TabPanel, useUrlTab } from '../../ui/Tabs.js';
import { useHub } from '../../chrome/hubContext.js';
import { stageComposerDraft } from '../../chat/composerSeed.js';
import { chosenSetup, usualBriefSetup, UsualSetupFields } from './BriefUsualSetup.js';
import { BriefEditor, ClientBrandSelect, StatusChip, splitLines, joinLines, type BrandCatalogState, type TFn } from './BriefEditor.js';
import { MegaphoneIcon, PlusIcon, TrashIcon } from '../../ui/icons/index.js';
import {
  listPersonas, createPersona, updatePersona, deletePersona,
  listBriefs, createBrief, deleteBrief,
  listOrgs, listBrands, findCampaignForBrief, BUYER_STAGES, FeatureDisabledError, BRIEF_STRATEGIST_AGENT,
  type Persona, type CampaignBrief, type BrandRef, type OrgRef, type BuyerStage,
} from './campaignBriefClient.js';

export function CampaignBriefPage(): JSX.Element {
  const { t } = useTranslation('campaign-brief');
  // CMPUX-14: shared <Tabs> + URL-bound tab (deep-linkable) — was a hand-rolled
  // roving tablist without tab↔panel wiring.
  // CC-HUB-1: inside the Campaign Studio hub, `?tab` is the HUB's tab (it names
  // this page, `campaign-brief`). Writing `tab=personas` replaced it, so the hub
  // fell back to its first tab and personas were unreachable. Embedded, this
  // page's own tab rides `section`. Standalone, `?tab=personas` deep links still work.
  const { embedded } = useHub();
  const [tab, setTab] = useUrlTab<'briefs' | 'personas'>(embedded ? 'section' : 'tab', ['briefs', 'personas'], 'briefs');
  // CBC-11: the brief detail replaces the page (Campaign Studio parity) — hide
  // the tab strip while a detail is open.
  const [detailOpen, setDetailOpen] = useState(false);
  const [disabled, setDisabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [orgs, setOrgs] = useState<OrgRef[]>([]);
  const [brands, setBrands] = useState<BrandRef[] | null>(null);
  // R2 CB-SP-6 — a FAILED orgs/brands read is not an empty one: "No organization
  // yet — create an organization first" told a user with orgs to start over.
  const [orgsFailed, setOrgsFailed] = useState(false);
  const [brandsFailed, setBrandsFailed] = useState(false);
  const brandsState: BrandCatalogState = brandsFailed ? 'failed' : brands === null ? 'loading' : 'ready';

  useEffect(() => {
    void listOrgs().then(setOrgs).catch(() => setOrgsFailed(true));
    void listBrands().then(setBrands).catch(() => setBrandsFailed(true));
  }, []);

  // R2 CB-SP-14 (found by the CB-SP-5 test) — these were INLINE arrows, so
  // every page re-render minted a new identity, re-armed each tab's
  // refresh-effect, and the refresh's CBC-5 `onError('')` wiped an
  // action-failure banner the FRAME after it was set. Every save/delete error
  // was invisible; two extra fetches rode along each time.
  const onDisabled = useCallback(() => setDisabled(true), []);

  return (
    // `campaign-brief-page` carries the Intel containment (global.css, ADR 0891).
    <div className="campaign-brief-page" data-testid="campaign-brief-page">
      <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('lede')} />
      {error ? <Notice variant="error">{error}</Notice> : null}
      {disabled ? (
        <StateCard icon={<MegaphoneIcon size={22} />} title={t('notEnabledTitle')} body={t('notEnabledBody')} />
      ) : (
        <>
          {!detailOpen && (
            <Tabs
              className="u-mb-4"
              idBase="campaign-brief"
              label={t('tablistLabel')}
              items={[{ id: 'briefs', label: t('tabBriefs') }, { id: 'personas', label: t('tabPersonas') }]}
              value={tab}
              onChange={setTab}
            />
          )}
          <TabPanel idBase="campaign-brief" tabId={tab}>
            {tab === 'briefs'
              ? <BriefsTab t={t} orgs={orgs} orgsFailed={orgsFailed} brands={brands ?? []} brandsState={brandsState} onDisabled={onDisabled} onError={setError} onDetailOpen={setDetailOpen} />
              : <PersonasTab t={t} orgs={orgs} orgsFailed={orgsFailed} brands={brands ?? []} brandsState={brandsState} onDisabled={onDisabled} onError={setError} />}
          </TabPanel>
        </>
      )}
    </div>
  );
}

// ============================================================================
// BRIEFS
// ============================================================================

function BriefsTab({ t, orgs, orgsFailed, brands, brandsState, onDisabled, onError, onDetailOpen }: { t: TFn; orgs: OrgRef[]; orgsFailed: boolean; brands: BrandRef[]; brandsState: BrandCatalogState; onDisabled: () => void; onError: (m: string) => void; onDetailOpen: (open: boolean) => void }): JSX.Element {
  const navigate = useNavigate();
  const [briefs, setBriefs] = useState<CampaignBrief[] | null>(null);
  // A DIFFERENT shape from the empty-state defects: the generic catch below never set
  // `briefs` at all, so a first-load failure left it `null` — and `null` is the LOADING
  // sentinel, so the page span forever under a skeleton while the error banner sat above
  // it. Reporting a failure and claiming to still be working on it, in the same frame.
  const [briefsFailed, setBriefsFailed] = useState(false);
  // R2 CB-SP-12 — the load failure's SPECIFIC message lives on the StateCard,
  // not the banner (two competing messages for one failure otherwise).
  const [briefsFailedMsg, setBriefsFailedMsg] = useState<string | null>(null);
  const [personas, setPersonas] = useState<Persona[]>([]);
  // R2 CB-SP-6 — a failed personas read must not render the audience section's
  // "No personas in this organization yet" while the validator demands one.
  const [personasReadFailed, setPersonasReadFailed] = useState(false);
  // Deep-link spine (Phase 3): the open brief rides the URL (?brief=) instead of
  // an unshareable stateful button — the whole page swaps to the wizard, so
  // losing it on reload read as a bug. `current` derives from the param.
  const [searchParams, setSearchParams] = useSearchParams();
  const selected = searchParams.get('brief');
  const setSelected = useCallback((id: string | null) => {
    setSearchParams((prev) => { const n = new URLSearchParams(prev); if (id) n.set('brief', id); else n.delete('brief'); return n; }, { replace: true });
  }, [setSearchParams]);
  const [createOpen, setCreateOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<CampaignBrief | null>(null);
  // ADR 1272 — bumped after proposals are applied: the editor's form is seeded once,
  // so it is re-opened with the applied brief rather than left holding the old one.
  const [editorEpoch, setEditorEpoch] = useState(0);

  const refresh = useCallback(async () => {
    onError(''); // CBC-5: a later success clears the sticky banner
    setBriefsFailed(false); setBriefsFailedMsg(null);
    try { setBriefs(await listBriefs()); }
    catch (e) {
      if (e instanceof FeatureDisabledError) { onDisabled(); setBriefs([]); return; }
      // Resolve the loading sentinel AND mark the failure. Setting `[]` alone would swap a
      // permanent skeleton for "No campaign briefs yet" — trading a hang for a false claim.
      // The specific message rides the StateCard (CB-SP-12), NOT the banner.
      setBriefs([]);
      setBriefsFailed(true);
      setBriefsFailedMsg(e instanceof Error ? e.message : null);
    }
  }, [onDisabled, onError]);
  useEffect(() => {
    void refresh();
    setPersonasReadFailed(false);
    void listPersonas().then(setPersonas).catch(() => setPersonasReadFailed(true));
  }, [refresh]);

  const current = useMemo(() => briefs?.find((b) => b.id === selected) ?? null, [briefs, selected]);
  useEffect(() => { onDetailOpen(current !== null); return () => onDetailOpen(false); }, [current, onDetailOpen]);

  // §4.5 collection kit (DESIGN.md rule 13): gated name/product search + status facet → separate memo.
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | CampaignBrief['status']>('');
  const visibleBriefs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (briefs ?? []).filter((b) =>
      (!q || b.name.toLowerCase().includes(q) || (b.productName ?? '').toLowerCase().includes(q))
      && (!statusFilter || b.status === statusFilter));
  }, [briefs, query, statusFilter]);
  const clearFilters = useCallback(() => { setQuery(''); setStatusFilter(''); }, []);

  if (current) {
    return (
      <BriefEditor
        key={`${current.id}:${editorEpoch}`}
        brief={current} brands={brands} brandsState={brandsState} personas={personas} personasReadFailed={personasReadFailed}
        onPersonaCreated={(p) => setPersonas((prev) => [...prev, p])}
        onSeedsApplied={async (out) => { setPersonas((prev) => [...prev, ...out.personas]); await refresh(); setEditorEpoch((e) => e + 1); }}
        onBack={() => { setSelected(null); void refresh(); }}
        onChanged={refresh} onError={onError}
        onOpenStrategist={(intent) => {
          // CC-UX-2 — open the ONE chat with a draft that names this brief by id, so the
          // Strategist reads it with get-brief instead of making the marketer re-identify it.
          stageComposerDraft(t(intent === 'research' ? 'strategistResearchDraft' : 'strategistKernelDraft', { name: current.name, briefId: current.id, orgId: current.orgId }));
          void navigate(`/?agent=${encodeURIComponent(BRIEF_STRATEGIST_AGENT)}`);
        }}
      />
    );
  }

  return (
    <>
      {briefs === null ? (
        <StateCard icon={<MegaphoneIcon size={20} />} title={t('loadingBriefs')} loading />
      ) : briefsFailed ? (
        <StateCard announce icon={<MegaphoneIcon size={22} />} title={t('common:loadFailedTitle')} body={briefsFailedMsg ?? t('common:loadFailedBody')} />
      ) : briefs.length === 0 ? (
        orgsFailed
          // R2 CB-SP-6 — a failed orgs read must not assert "No organization
          // yet"; the user may have orgs and hit a blip.
          ? <StateCard announce icon={<MegaphoneIcon size={22} />} title={t('common:loadFailedTitle')} body={t('orgsLoadFailed')} />
          : orgs.length === 0
            ? <StateCard icon={<MegaphoneIcon size={22} />} title={t('noOrgTitle')} body={t('noOrgBody')} />
            : <StateCard icon={<MegaphoneIcon size={22} />} title={t('emptyBriefsTitle')} body={t('emptyBriefsBody')} action={<Button variant="primary" size="sm" data-walkthrough="new-brief" onClick={() => setCreateOpen(true)}><PlusIcon size={13} /> {t('newBrief')}</Button>} />
      ) : (
        <>
          <DeepLinkMissNotice show={isDeepLinkMiss(selected, briefs !== null, current)} onClear={() => setSelected(null)} />
          <div className="action-bar u-flex u-justify-end u-mb-3">
            <Button variant="primary" size="sm" data-walkthrough="new-brief" onClick={() => setCreateOpen(true)}><PlusIcon size={13} /> {t('newBrief')}</Button>
          </div>
          {briefs.length > 3 ? (
            <div className="filterbar u-mb-3" role="group" aria-label={t('filterGroup')}>
              <input
                type="search"
                className="ui-input filterbar-search"
                placeholder={t('filterBriefsPlaceholder')}
                aria-label={t('filterBriefsAria')}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <select className="ui-input filterbar-select" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as '' | CampaignBrief['status'])} aria-label={t('filterStatusLabel')}>
                <option value="">{t('allStatuses')}</option>
                <option value="draft">{t('status_draft')}</option>
                <option value="validated">{t('status_validated')}</option>
                <option value="confirmed">{t('status_confirmed')}</option>
              </select>
            </div>
          ) : null}
          {visibleBriefs.length === 0 ? (
            <StateCard icon={<MegaphoneIcon size={22} />} title={t('noMatchTitle')} body={t('noMatchBody')} action={<Button variant="secondary" size="sm" onClick={clearFilters}>{t('clearFilters')}</Button>} />
          ) : (
          <ul className="surface-card list-view u-list-none u-m-0">
            {visibleBriefs.map((b) => (
              <li key={b.id} className="list-row">
                <button type="button" className="list-row-id" onClick={() => setSelected(b.id)}>
                  <span className="list-row-name-wrap">
                    <span className="list-row-name-line"><span className="list-row-name u-fw-600">{b.name}</span><StatusChip status={b.status} t={t} />{b.kernelStale ? <span className="chip chip--warning">{t('kernelStale')}</span> : null}</span>
                    {b.productName ? <span className="u-fs-13 muted">{b.productName}</span> : null}
                  </span>
                </button>
                <div className="list-row-name-line">
                  {b.kernel ? <span className="chip chip--success">{t('hasKernel')}</span> : <span className="chip chip--muted">{t('noKernel')}</span>}
                  <span className="chip chip--muted">{t('channelsEnabled', { count: b.channels.filter((c) => c.enabled).length })}</span>
                </div>
                <Button variant="quiet" size="sm" aria-label={t('common:delete')} onClick={() => setConfirmDelete(b)}><TrashIcon size={15} /></Button>
              </li>
            ))}
          </ul>
          )}
        </>
      )}

      {createOpen ? (
        <CreateBriefModal t={t} orgs={orgs} briefs={briefs ?? []} brands={brands} personas={personas} onClose={() => setCreateOpen(false)} onCreated={async (b) => { setCreateOpen(false); await refresh(); setSelected(b.id); }} onError={onError} />
      ) : null}
      {confirmDelete ? (
        <DeleteBriefDialog t={t} brief={confirmDelete}
          onConfirm={async () => { try { await deleteBrief(confirmDelete.id); setConfirmDelete(null); await refresh(); } catch (e) { setConfirmDelete(null); onError(e instanceof Error ? e.message : t('actionFailed')); } }}
          onCancel={() => setConfirmDelete(null)} />
      ) : null}
    </>
  );
}

/** R2 CB-SP-1 — the delete confirm probes for a finalized campaign and, ONLY
 *  when one exists, discloses the orphan consequence (it stays, loses its
 *  brief, and can never be re-finalized). A probe failure or orchestration-OFF
 *  degrades to the base body — saying nothing extra, never asserting absence.
 *  CB-SP-8 — `busy` blocks the double-submit. */
function DeleteBriefDialog({ t, brief, onConfirm, onCancel }: { t: TFn; brief: CampaignBrief; onConfirm: () => Promise<void>; onCancel: () => void }): JSX.Element {
  const [linked, setLinked] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  useEffect(() => {
    let live = true;
    void findCampaignForBrief(brief.orgId, brief.id).then((c) => { if (live) setLinked(c); }).catch(() => { /* degrade to the base body */ });
    return () => { live = false; };
  }, [brief.orgId, brief.id]);
  return (
    <ConfirmDialog title={t('deleteBriefTitle')}
      body={linked ? `${t('deleteBriefBody')} ${t('deleteBriefLinkedCampaign', { name: linked.name })}` : t('deleteBriefBody')}
      confirmLabel={t('common:delete')} danger busy={deleting}
      onConfirm={async () => { setDeleting(true); try { await onConfirm(); } finally { setDeleting(false); } }}
      onCancel={onCancel} />
  );
}


function CreateBriefModal({ t, orgs, briefs, brands, personas, onClose, onCreated, onError }: { t: TFn; orgs: OrgRef[]; briefs: CampaignBrief[]; brands: BrandRef[] | null; personas: Persona[]; onClose: () => void; onCreated: (b: CampaignBrief) => void; onError: (m: string) => void }): JSX.Element {
  const [orgId, setOrgId] = useState(orgs[0]?.orgId ?? '');
  // CMP-09 — the client's usual brand and personas, ticked by default. The
  // unticked set is per client: choosing another client starts from its own.
  const setup = useMemo(() => usualBriefSetup(orgId, briefs, brands, personas), [orgId, briefs, brands, personas]);
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string): void => setOff((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const [name, setName] = useState('');
  const [productName, setProductName] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (): Promise<void> => {
    setBusy(true);
    try { onCreated(await createBrief({ orgId, name, productName, ...chosenSetup(setup, off) })); }
    catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); setBusy(false); }
  };
  return (
    <Modal label={t('newBrief')} onClose={onClose} showClose>
      <h2 className="u-mt-0">{t('newBrief')}</h2>
      <form data-walkthrough="new-brief-form" onSubmit={(e) => { e.preventDefault(); if (name.trim() && orgId && !busy) void submit(); }}>
        <SelectField label={t('fieldOrg')} value={orgId} onChange={(e) => { setOrgId(e.target.value); setOff(new Set()); }} required>
          {orgs.map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
        </SelectField>
        <TextField label={t('fieldBriefName')} value={name} onChange={(e) => setName(e.target.value)} required />
        <TextField label={t('fieldProductName')} value={productName} onChange={(e) => setProductName(e.target.value)} />
        <UsualSetupFields setup={setup} off={off} onToggle={toggle} />
        <div className="action-bar u-flex u-gap-2 u-justify-end">
          <Button variant="secondary" size="sm" onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" size="sm" data-walkthrough="create-brief" disabled={!name.trim() || !orgId || busy}>{t('common:create')}</Button>
        </div>
      </form>
    </Modal>
  );
}


// ============================================================================
// PERSONAS
// ============================================================================

function PersonasTab({ t, orgs, orgsFailed, brands, brandsState, onDisabled, onError }: { t: TFn; orgs: OrgRef[]; orgsFailed: boolean; brands: BrandRef[]; brandsState: BrandCatalogState; onDisabled: () => void; onError: (m: string) => void }): JSX.Element {
  const [personas, setPersonas] = useState<Persona[] | null>(null);
  // R2 CB-SP-2 — the R1 briefs fix, finally applied here: a load failure used
  // to leave the `null` loading sentinel forever (banner over an eternal
  // skeleton — reporting a failure and claiming to still work on it at once).
  const [personasFailed, setPersonasFailed] = useState(false);
  const [personasFailedMsg, setPersonasFailedMsg] = useState<string | null>(null);
  // Deep-link spine (ADR 0336): the persona being EDITED rides ?persona= (a
  // shareable entity view); "compose new" stays a local flag (ephemeral, no id).
  const [searchParams, setSearchParams] = useSearchParams();
  const editingId = searchParams.get('persona');
  const editingPersona = useMemo(() => personas?.find((p) => p.id === editingId) ?? null, [personas, editingId]);
  const [creating, setCreating] = useState(false);
  const selectPersona = useCallback((id: string | null) => {
    setSearchParams((prev) => { const n = new URLSearchParams(prev); if (id) n.set('persona', id); else n.delete('persona'); return n; }, { replace: true });
  }, [setSearchParams]);
  const closeEditor = useCallback(() => { setCreating(false); selectPersona(null); }, [selectPersona]);
  const [confirmDelete, setConfirmDelete] = useState<Persona | null>(null);
  const [deletingPersona, setDeletingPersona] = useState(false);

  const refresh = useCallback(async () => {
    setPersonasFailed(false); setPersonasFailedMsg(null);
    try { setPersonas(await listPersonas()); }
    catch (e) {
      if (e instanceof FeatureDisabledError) { onDisabled(); setPersonas([]); return; }
      setPersonas([]);
      setPersonasFailed(true);
      setPersonasFailedMsg(e instanceof Error ? e.message : null);
    }
  }, [onDisabled]);
  useEffect(() => { void refresh(); }, [refresh]);

  // §4.5 collection kit (DESIGN.md rule 13): gated name/role search + buyer-stage facet → separate memo.
  const [query, setQuery] = useState('');
  const [stageFilter, setStageFilter] = useState<'' | BuyerStage>('');
  const visiblePersonas = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (personas ?? []).filter((p) =>
      (!q || p.name.toLowerCase().includes(q) || (p.role ?? '').toLowerCase().includes(q))
      && (!stageFilter || p.buyerStage === stageFilter));
  }, [personas, query, stageFilter]);
  const clearFilters = useCallback(() => { setQuery(''); setStageFilter(''); }, []);

  return (
    <>
      {personas === null ? (
        <StateCard icon={<MegaphoneIcon size={20} />} title={t('loadingPersonas')} loading />
      ) : personasFailed ? (
        <StateCard announce icon={<MegaphoneIcon size={22} />} title={t('common:loadFailedTitle')} body={personasFailedMsg ?? t('common:loadFailedBody')} />
      ) : personas.length === 0 ? (
        orgsFailed
          ? <StateCard announce icon={<MegaphoneIcon size={22} />} title={t('common:loadFailedTitle')} body={t('orgsLoadFailed')} />
          : orgs.length === 0
            ? <StateCard icon={<MegaphoneIcon size={22} />} title={t('noOrgTitle')} body={t('noOrgBody')} />
            : <StateCard icon={<MegaphoneIcon size={22} />} title={t('emptyPersonasTitle')} body={t('emptyPersonasBody')} action={<Button variant="primary" size="sm" onClick={() => setCreating(true)}><PlusIcon size={13} /> {t('newPersona')}</Button>} />
      ) : (
        <>
          <div className="action-bar u-flex u-justify-end u-mb-3"><Button variant="primary" size="sm" onClick={() => setCreating(true)}><PlusIcon size={13} /> {t('newPersona')}</Button></div>
          {personas.length > 3 ? (
            <div className="filterbar u-mb-3" role="group" aria-label={t('filterGroup')}>
              <input
                type="search"
                className="ui-input filterbar-search"
                placeholder={t('filterPersonasPlaceholder')}
                aria-label={t('filterPersonasAria')}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <select className="ui-input filterbar-select" value={stageFilter} onChange={(e) => setStageFilter(e.target.value as '' | BuyerStage)} aria-label={t('filterStageLabel')}>
                <option value="">{t('allStages')}</option>
                {BUYER_STAGES.map((s) => <option key={s} value={s}>{t(`buyerStage_${s}`)}</option>)}
              </select>
            </div>
          ) : null}
          {visiblePersonas.length === 0 ? (
            <StateCard icon={<MegaphoneIcon size={22} />} title={t('noMatchTitle')} body={t('noMatchBody')} action={<Button variant="secondary" size="sm" onClick={clearFilters}>{t('clearFilters')}</Button>} />
          ) : (
          <ul className="surface-card list-view u-list-none u-m-0">
            {visiblePersonas.map((p) => (
              <li key={p.id} className="list-row">
                <button type="button" className="list-row-id" onClick={() => selectPersona(p.id)}>
                  <span className="list-row-name-wrap">
                    <span className="list-row-name-line"><span className="list-row-name u-fw-600">{p.name}</span>{p.role ? <span className="muted u-fs-13">{p.role}</span> : null}</span>
                  </span>
                </button>
                <div className="list-row-name-line"><span className="chip chip--muted">{t(`buyerStage_${p.buyerStage}`)}</span>{p.painPoints.length ? <span className="chip chip--muted">{t('painPointsCount', { count: p.painPoints.length })}</span> : null}</div>
                <Button variant="quiet" size="sm" aria-label={t('common:delete')} onClick={() => setConfirmDelete(p)}><TrashIcon size={15} /></Button>
              </li>
            ))}
          </ul>
          )}
        </>
      )}
      {(creating || editingPersona) ? <PersonaEditor t={t} persona={creating ? null : editingPersona} orgs={orgs} brands={brands} brandsState={brandsState} onClose={closeEditor} onSaved={async () => { closeEditor(); await refresh(); }} onError={onError} /> : null}
      {confirmDelete ? (
        <ConfirmDialog title={t('deletePersonaTitle')} body={t('deletePersonaBody')} confirmLabel={t('common:delete')} danger busy={deletingPersona}
          onConfirm={async () => {
            setDeletingPersona(true);
            try { await deletePersona(confirmDelete.id); setConfirmDelete(null); await refresh(); }
            catch (e) { setConfirmDelete(null); onError(e instanceof Error ? e.message : t('actionFailed')); }
            finally { setDeletingPersona(false); }
          }}
          onCancel={() => setConfirmDelete(null)} />
      ) : null}
    </>
  );
}

function PersonaEditor({ t, persona, orgs, brands, brandsState, onClose, onSaved, onError }: { t: TFn; persona: Persona | null; orgs: OrgRef[]; brands: BrandRef[]; brandsState: BrandCatalogState; onClose: () => void; onSaved: () => void; onError: (m: string) => void }): JSX.Element {
  const [orgId, setOrgId] = useState(persona?.orgId ?? orgs[0]?.orgId ?? '');
  const [name, setName] = useState(persona?.name ?? '');
  const [role, setRole] = useState(persona?.role ?? '');
  const [buyerStage, setBuyerStage] = useState<BuyerStage>(persona?.buyerStage ?? 'problem_aware');
  const [painPoints, setPainPoints] = useState(joinLines(persona?.painPoints ?? []));
  const [objections, setObjections] = useState(joinLines(persona?.objections ?? []));
  const [goals, setGoals] = useState(joinLines(persona?.goals ?? []));
  const [proofNeeds, setProofNeeds] = useState(joinLines(persona?.proofNeeds ?? []));
  const [language, setLanguage] = useState(joinLines(persona?.language ?? []));
  const [demographics, setDemographics] = useState(persona?.demographics ?? '');
  const [brandId, setBrandId] = useState(persona?.brandId ?? '');
  const [busy, setBusy] = useState(false);

  const save = async (): Promise<void> => {
    setBusy(true);
    const payload = { name, role, buyerStage, painPoints: splitLines(painPoints), objections: splitLines(objections), goals: splitLines(goals), proofNeeds: splitLines(proofNeeds), language: splitLines(language), demographics, brandId };
    try {
      if (persona) await updatePersona(persona.id, payload);
      else await createPersona({ ...payload, orgId });
      onSaved();
    } catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); setBusy(false); }
  };

  // A new persona has no saved legacy binding to preserve after a client switch.
  const canSave = name.trim().length > 0 && (persona !== null || orgId.length > 0)
    && (persona !== null || !brandId || brands.some((b) => b.id === brandId && b.orgId === orgId));
  return (
    <Modal label={persona ? t('editPersona') : t('newPersona')} onClose={onClose} showClose>
      <h2 className="u-mt-0">{persona ? t('editPersona') : t('newPersona')}</h2>
      <form onSubmit={(e) => { e.preventDefault(); if (canSave && !busy) void save(); }}>
        {!persona ? (
          <SelectField label={t('fieldOrg')} value={orgId} onChange={(e) => setOrgId(e.target.value)} required>
            {orgs.map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
          </SelectField>
        ) : null}
        <TextField label={t('fieldPersonaName')} value={name} onChange={(e) => setName(e.target.value)} required />
        <TextField label={t('fieldRole')} value={role} onChange={(e) => setRole(e.target.value)} />
        <SelectField label={t('fieldBuyerStage')} value={buyerStage} onChange={(e) => setBuyerStage(e.target.value as BuyerStage)}>
          {BUYER_STAGES.map((s) => <option key={s} value={s}>{t(`buyerStage_${s}`)}</option>)}
        </SelectField>
        <TextareaField label={t('fieldPainPoints')} help={t('linePerItem')} value={painPoints} rows={3} onChange={(e) => setPainPoints(e.target.value)} />
        <TextareaField label={t('fieldObjections')} help={t('linePerItem')} value={objections} rows={3} onChange={(e) => setObjections(e.target.value)} />
        <TextareaField label={t('fieldGoals')} help={t('linePerItem')} value={goals} rows={2} onChange={(e) => setGoals(e.target.value)} />
        <TextareaField label={t('fieldProofNeeds')} help={t('fieldProofNeedsHelp')} value={proofNeeds} rows={2} onChange={(e) => setProofNeeds(e.target.value)} />
        <TextareaField label={t('fieldLanguage')} help={t('fieldLanguageHelp')} value={language} rows={2} onChange={(e) => setLanguage(e.target.value)} />
        <TextareaField label={t('fieldDemographics')} value={demographics} rows={2} onChange={(e) => setDemographics(e.target.value)} />
        <ClientBrandSelect t={t} brands={brands} brandsState={brandsState} orgId={orgId} brandId={brandId} onChange={setBrandId} />
        <div className="action-bar u-flex u-gap-2 u-justify-end">
          <Button variant="secondary" size="sm" onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" size="sm" disabled={!canSave || busy}>{t('common:save')}</Button>
        </div>
      </form>
    </Modal>
  );
}
