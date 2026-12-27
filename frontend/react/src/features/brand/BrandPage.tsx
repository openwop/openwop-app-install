/**
 * Brand & Guardrails page (ADR 0155, Phase 4). A workspace-tier list + editor for
 * the workspace's brands — voice, formality, approved/banned phrases, positioning,
 * per-channel rules, and governance. Composes the shared ui/ cohesion layer
 * (PageHeader / Notice / StateCard / Modal / Field / ConfirmDialog); no bespoke
 * chrome, no raw color literals.
 *
 * @see docs/adr/0155-campaign-studio-brand-guardrails.md
 */
import { Button } from '../../ui/Button.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../ui/PageHeader.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { Modal } from '../../ui/Modal.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { TextField, TextareaField, SelectField, CheckboxField } from '../../ui/Field.js';
import { loadOrgMembers } from '../../orgs/orgMembers.js';
import { BrandAuditTrail } from './BrandAuditTrail.js';
import type { OrgMember } from '../../client/accessClient.js';
import { MegaphoneIcon, PlusIcon, TrashIcon } from '../../ui/icons/index.js';
import { BrandParentField } from './BrandParentField.js';
import {
  listBrands, createBrand, updateBrand, deleteBrand, listOrgs, getBrandAudit, type BrandAuditRow,
  listBrandFonts, uploadBrandFont, deleteBrandFont,
  BRAND_CHANNELS, FeatureDisabledError,
  type Brand, type BrandChannel, type BrandInput, type BrandLockLevel, type BrandFontMeta, type BrandFontRole, type ChannelVoiceRule, type OrgRef,
} from './brandClient.js';
import { BrandVisualRulesDialog } from './BrandVisualRulesDialog.js';
import { BrandCheckDialog } from './BrandCheckDialog.js';
import { BrandImportDialog } from './BrandImportDialog.js';
import { BrandSummary } from './BrandSummary.js';

type TFn = ReturnType<typeof useTranslation>['t'];

const FORMALITY_LEVELS = [1, 2, 3, 4, 5] as const;
const LOCK_LEVELS: BrandLockLevel[] = ['none', 'partial', 'full'];

const splitLines = (s: string): string[] => s.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
const joinLines = (a: string[]): string => a.join('\n');

export function BrandPage(): JSX.Element {
  const { t } = useTranslation('brand');
  const { t: tc } = useTranslation('common');
  const [brands, setBrands] = useState<Brand[] | null>(null);
  const [brandsFailed, setBrandsFailed] = useState(false);
  const [orgs, setOrgs] = useState<OrgRef[]>([]);
  const [orgsFailed, setOrgsFailed] = useState(false);
  const [disabled, setDisabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Brand | 'new' | null>(null);
  const [visualRulesFor, setVisualRulesFor] = useState<Brand | null>(null); // BRD-01
  const [checkFor, setCheckFor] = useState<Brand | null>(null); // BRD-05
  const [importFor, setImportFor] = useState<Brand | null>(null); // BRD-02
  const [confirmDelete, setConfirmDelete] = useState<Brand | null>(null);

  // UX-01 (gap-closure plan S07 / audit) — only the NEWEST read may settle the
  // list. A slow first read answering after a Retry's success would otherwise
  // put the old failure (or the old list) back on screen.
  const brandsSeq = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++brandsSeq.current;
    setBrandsFailed(false);
    // R2 BR-SP-3 — a recovered list must not render under a STALE error
    // banner, and a load failure must not dual-message (the announce
    // StateCard below is the load-failure surface; the Notice is for
    // mutations).
    setError(null);
    try {
      const next = await listBrands();
      if (seq !== brandsSeq.current) return;
      setBrands(next);
      setDisabled(false);
    } catch (e) {
      if (seq !== brandsSeq.current) return;
      if (e instanceof FeatureDisabledError) { setDisabled(true); setBrands([]); return; }
      // The list already shown (if any) is kept: a failed REFRESH is reported
      // over the last good list, never by blanking it.
      setBrandsFailed(true);
    }
  }, []);

  const orgsSeq = useRef(0);
  const loadOrgs = useCallback(async () => {
    const seq = ++orgsSeq.current;
    setOrgsFailed(false);
    // BRAND-R2-1 — a failed orgs read must not impersonate "no organization
    // yet": the empty-state branch below tells the user to CREATE an org, and
    // a transient 500 said that to users who already own one.
    try { const o = await listOrgs(); if (seq === orgsSeq.current) setOrgs(o); }
    catch { if (seq === orgsSeq.current) setOrgsFailed(true); }
  }, []);

  useEffect(() => {
    void refresh();
    void loadOrgs();
    // An unmount retires every read still in flight, the same way a newer read
    // does. The counters are bumped, not read, so the live ref is the intent.
    const seqs = [brandsSeq, orgsSeq];
    return () => { for (const r of seqs) r.current++; };
  }, [refresh, loadOrgs]);

  const retryLoad = useCallback(() => {
    void refresh();
    if (orgsFailed) void loadOrgs();
  }, [refresh, loadOrgs, orgsFailed]);
  const retryButton = <Button variant="secondary" size="sm" onClick={retryLoad}>{tc('retry')}</Button>;

  // R2 BR-SP-2 — the delete failure surfaced ONLY behind the dialog's scrim
  // (the exact BR-G1 class, delete lane): the dialog stayed open with zero
  // feedback and could double-fire. The error now renders IN the dialog and
  // `busy` guards the double-fire.
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const remove = useCallback(async (b: Brand) => {
    setDeleteBusy(true);
    setDeleteError(null);
    try { await deleteBrand(b.id); setConfirmDelete(null); await refresh(); }
    catch (e) { setDeleteError(e instanceof Error ? e.message : t('saveFailed')); }
    finally { setDeleteBusy(false); }
  }, [refresh, t]);

  // §4.5 collection kit (DESIGN.md rule 13): gated name/description search + status facet → separate memo.
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | 'active' | 'archived'>('');
  const visibleBrands = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (brands ?? []).filter((b) =>
      (!q || b.name.toLowerCase().includes(q) || b.description.toLowerCase().includes(q))
      && (!statusFilter || b.status === statusFilter));
  }, [brands, query, statusFilter]);
  const clearFilters = useCallback(() => { setQuery(''); setStatusFilter(''); }, []);
  // The brand shown at a glance (the Campaign Studio "Brand" board): the one picked,
  // else the first active brand in view, else the first in view.
  const [shownId, setShownId] = useState<string | null>(null);
  const shown = useMemo(() => visibleBrands.find((b) => b.id === shownId)
    ?? visibleBrands.find((b) => b.status === 'active') ?? visibleBrands[0] ?? null, [visibleBrands, shownId]);

  if (disabled) {
    return (
      <div>
        <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('lede')} />
        <StateCard icon={<MegaphoneIcon size={22} />} title={t('notEnabledTitle')} body={t('notEnabledBody')} />
      </div>
    );
  }

  return (
    <div data-walkthrough="brand.page">
      <PageHeader
        eyebrow={t('eyebrow')}
        title={t('title')}
        lede={t('lede')}
        actions={brands && brands.length > 0 ? (
          <Button variant="primary" size="sm" onClick={() => setEditing('new')}>
            <PlusIcon size={13} /> {t('newBrand')}
          </Button>
        ) : undefined}
      />
      {error ? <Notice variant="error">{error}</Notice> : null}

      {brands && brands.length > 3 ? (
        <div className="filterbar u-mb-3" role="group" aria-label={t('filterGroup')}>
          <input
            type="search"
            className="ui-input filterbar-search"
            placeholder={t('filterBrandsPlaceholder')}
            aria-label={t('filterBrandsAria')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select className="ui-input filterbar-select" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as '' | 'active' | 'archived')} aria-label={t('filterStatusLabel')}>
            <option value="">{t('allStatuses')}</option>
            <option value="active">{t('statusActive')}</option>
            <option value="archived">{t('archivedChip')}</option>
          </select>
        </div>
      ) : null}
      {brands !== null && brandsFailed ? (
        <div className="u-mb-3">
          <Notice variant="warning" announce={t('refreshFailedStale')}>
            <span className="u-flex u-gap-2 u-items-center">{t('refreshFailedStale')} {retryButton}</span>
          </Notice>
        </div>
      ) : null}
      {/* UX-01 — a failed FIRST read is checked before the loading branch: it
          leaves `brands` null, and testing null first kept the spinner up for
          good with the failure hidden behind it. */}
      {brands === null && brandsFailed ? (
        <StateCard announce icon={<MegaphoneIcon size={22} />} title={tc('loadFailedTitle')} body={tc('loadFailedBody')} action={retryButton} />
      ) : brands === null ? (
        <StateCard icon={<MegaphoneIcon size={20} />} title={t('loading')} loading />
      ) : brands.length === 0 ? (
        orgs.length === 0 ? (
          orgsFailed ? (
            <StateCard announce icon={<MegaphoneIcon size={22} />} title={tc('loadFailedTitle')} body={tc('loadFailedBody')} action={retryButton} />
          ) : (
            <StateCard icon={<MegaphoneIcon size={22} />} title={t('noOrgTitle')} body={t('noOrgBody')} />
          )
        ) : (
          <StateCard
            icon={<MegaphoneIcon size={22} />}
            title={t('emptyTitle')}
            body={t('emptyBody')}
            action={<Button variant="primary" size="sm" onClick={() => setEditing('new')}><PlusIcon size={13} /> {t('createFirst')}</Button>}
          />
        )
      ) : visibleBrands.length === 0 ? (
        <StateCard icon={<MegaphoneIcon size={22} />} title={t('noMatchTitle')} body={t('noMatchBody')} action={<Button variant="secondary" size="sm" onClick={clearFilters}>{t('clearFilters')}</Button>} />
      ) : (
        <>
          {visibleBrands.length > 1 ? (
            <div className="brand-summary__picker">
              <SelectField label={t('summaryPick')} value={shown?.id ?? ''} onChange={(e) => setShownId(e.target.value)}>
                {visibleBrands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </SelectField>
            </div>
          ) : null}
          {shown ? (
            <BrandSummary brand={shown} onEdit={() => setEditing(shown)} onVisualRules={() => setVisualRulesFor(shown)}
              onCheck={() => setCheckFor(shown)} onImport={() => setImportFor(shown)} />
          ) : null}
          <h2 className="brand-summary__list-title">{t('summaryAllBrands')}</h2>
          <ul className="surface-card list-view u-list-none u-m-0">
            {visibleBrands.map((b) => (
              <BrandRow key={b.id} brand={b} t={t} onEdit={() => setEditing(b)} onDelete={() => setConfirmDelete(b)} />
            ))}
          </ul>
        </>
      )}

      {checkFor ? <BrandCheckDialog brand={checkFor} onClose={() => setCheckFor(null)} /> : null}
      {importFor ? (
        <BrandImportDialog brand={importFor} onClose={() => setImportFor(null)}
          onBrandChanged={(next) => setBrands((cur) => (cur ? cur.map((b) => (b.id === next.id ? next : b)) : cur))} />
      ) : null}

      {visualRulesFor ? (
        <BrandVisualRulesDialog
          brand={visualRulesFor}
          onClose={() => setVisualRulesFor(null)}
          onSaved={async () => { setVisualRulesFor(null); await refresh(); }}
        />
      ) : null}


      {editing ? (
        <BrandEditor
          brand={editing === 'new' ? null : editing}
          brands={brands ?? []}
          orgs={orgs}
          t={t}
          onClose={() => setEditing(null)}
          onSaved={async () => { setEditing(null); await refresh(); }}
          onError={setError}
        />
      ) : null}

      {confirmDelete ? (
        <ConfirmDialog
          title={t('deleteConfirmTitle')}
          body={<>
            {t('deleteConfirmBody')}
            {/* Review F4/F5 — an inline role=alert INSIDE the dialog: the
                global announcer lives outside aria-modal (AT may drop it),
                and a block Notice inside ConfirmDialog's <p> is invalid
                nesting. role=alert fires on insertion within the dialog. */}
            {deleteError ? <span role="alert" className="u-text-danger u-fs-13"> {deleteError}</span> : null}
          </>}
          confirmLabel={t('common:delete')}
          danger
          busy={deleteBusy}
          onConfirm={() => { void remove(confirmDelete); }}
          onCancel={() => { setDeleteError(null); setConfirmDelete(null); }}
        />
      ) : null}
    </div>
  );
}

function BrandRow({ brand, t, onEdit, onDelete }: { brand: Brand; t: TFn; onEdit: () => void; onDelete: () => void }): JSX.Element {
  const banned = brand.keyPhrases.bannedPhrases.length;
  const channels = brand.channelVoiceRules.length;
  return (
    <li className="list-row">
      <button type="button" className="list-row-id" onClick={onEdit}>
        <span className="list-row-name-wrap">
          <span className="list-row-name-line">
            <span className="list-row-name u-fw-600">{brand.name}</span>
            {brand.status === 'archived' ? <span className="chip chip--muted">{t('archivedChip')}</span> : null}
            {brand.governance.lockLevel !== 'none' ? <span className="chip chip--warning">{t('lockedChip')}</span> : null}
          </span>
          {brand.description ? <span className="u-fs-13 u-text-muted">{brand.description}</span> : null}
        </span>
      </button>
      <div className="list-row-name-line">
        <span className="chip chip--muted">{t('formalityChip', { level: brand.voiceProfile.formalityLevel })}</span>
        {banned > 0 ? <span className="chip chip--danger">{t('bannedChip', { count: banned })}</span> : null}
        {channels > 0 ? <span className="chip chip--accent">{t('channelsChip', { count: channels })}</span> : null}
      </div>
      {/* Visual rules (BRD-01), Check a draft (BRD-05) and Import rules (BRD-02)
          open from the brand summary above, for the brand it shows. */}
      <Button variant="quiet" size="sm" aria-label={t('common:delete')} onClick={onDelete}><TrashIcon size={15} /></Button>
    </li>
  );
}

interface EditorState {
  orgId: string;
  name: string;
  description: string;
  voice: string;
  formalityLevel: number;
  guidelines: string;
  approved: string;
  banned: string;
  tagline: string;
  elevatorPitch: string;
  channelRules: ChannelVoiceRule[];
  lockLevel: BrandLockLevel;
  allowedEditors: string[];
  /** BRD-06 — when an ad waits for approval on brand compliance. */
  blockPublish: 'off' | 'critical' | 'threshold';
  /** The score (0–100) below which an ad waits, under `threshold`. Text while typed. */
  blockThreshold: string;
  /** BRD-09 — '' means no parent. */
  parentBrandId: string;
}

/** BRD-06 — the rule as saved. A threshold is a whole number 0–100; a blank or
 *  unreadable one falls back to 60, the server's own default, and is shown as such. */
export function publishRuleOf(blockPublish: 'off' | 'critical' | 'threshold', threshold: string): { blockPublish: 'off' | 'critical' | 'threshold'; blockThreshold?: number } {
  if (blockPublish !== 'threshold') return { blockPublish };
  const n = Number(threshold);
  return { blockPublish, blockThreshold: threshold.trim() !== '' && Number.isFinite(n) ? Math.max(0, Math.min(100, Math.floor(n))) : 60 };
}

function initialState(brand: Brand | null, orgs: OrgRef[]): EditorState {
  if (!brand) {
    return {
      orgId: orgs[0]?.orgId ?? '', name: '', description: '', voice: '', formalityLevel: 3, guidelines: '',
      approved: '', banned: '', tagline: '', elevatorPitch: '', channelRules: [], lockLevel: 'none', allowedEditors: [],
      blockPublish: 'off', blockThreshold: '60', parentBrandId: '',
    };
  }
  return {
    orgId: brand.orgId,
    name: brand.name,
    description: brand.description,
    voice: brand.voiceProfile.voice,
    formalityLevel: brand.voiceProfile.formalityLevel,
    guidelines: brand.voiceProfile.guidelines,
    approved: joinLines(brand.keyPhrases.approvedTaglines),
    banned: joinLines(brand.keyPhrases.bannedPhrases),
    tagline: brand.positioning.tagline,
    elevatorPitch: brand.positioning.elevatorPitch,
    channelRules: brand.channelVoiceRules,
    lockLevel: brand.governance.lockLevel,
    allowedEditors: brand.governance.allowedEditors,
    blockPublish: brand.governance.compliance?.blockPublish ?? 'off',
    blockThreshold: String(brand.governance.compliance?.blockThreshold ?? 60),
    parentBrandId: brand.parentBrandId ?? '',
  };
}

function BrandEditor({ brand, brands, orgs, t, onClose, onSaved, onError }: {
  brand: Brand | null; brands: Brand[]; orgs: OrgRef[]; t: TFn;
  onClose: () => void; onSaved: () => void; onError: (m: string) => void;
}): JSX.Element {
  const [s, setS] = useState<EditorState>(() => initialState(brand, orgs));
  const [saving, setSaving] = useState(false);
  // BR-G1 — failures raised INSIDE the dialog have to be shown inside it. The
  // parent's <Notice> renders outside `ModalPortal`, i.e. behind the scrim, so a
  // failed save read as a Save button that simply did nothing. `Modal` already
  // exposes an `error` slot for exactly this; the editor just never used it.
  const [editorError, setEditorError] = useState<string | null>(null);
  // R3 BR-SP-7 — the guardrail-change audit trail (wire-only since ADR 0354 P5)
  // gets its reader: a disclosure inside the editor, existing brands only.
  // Failed ≠ empty; loaded lazily on first open.
  const [auditOpen, setAuditOpen] = useState(false);
  const [audit, setAudit] = useState<BrandAuditRow[] | null>(null);
  const [auditFailed, setAuditFailed] = useState(false);
  const [auditNames, setAuditNames] = useState<Map<string, string> | null>(null);
  const loadAudit = (): void => {
    if (!brand) return;
    setAuditFailed(false); setAudit(null);
    // BRD-12 — names for the history's actors. The partial-lock picker loads members
    // only under a partial lock, so the history asks for itself. A failed load leaves
    // the names unknown, which the history says; it never guesses "left the client".
    if (s.orgId) void loadOrgMembers(s.orgId).then((m) => setAuditNames(new Map(m.filter((x) => typeof x.subject === 'string' && x.subject).map((x) => [x.subject as string, x.displayName])))).catch(() => setAuditNames(null));
    void getBrandAudit(brand.id).then(setAudit).catch(() => setAuditFailed(true));
  };
  const toggleAudit = (): void => {
    setAuditOpen((open) => {
      if (!open && audit === null && !auditFailed) loadAudit();
      return !open;
    });
  };
  const set = <K extends keyof EditorState>(k: K, v: EditorState[K]): void => setS((p) => ({ ...p, [k]: v }));

  // BR2UX-1 — `allowedEditors` was API-only: a partial lock named editors nobody
  // could see or change. The org's members are the candidates; listing them needs
  // member-read access, which a governance change (org admin) has anyway. A failed
  // load is said, never shown as "no members".
  const [members, setMembers] = useState<OrgMember[] | null>(null);
  const [membersFailed, setMembersFailed] = useState(false);
  useEffect(() => {
    if (s.lockLevel !== 'partial' || !s.orgId) return;
    let live = true;
    setMembersFailed(false);
    loadOrgMembers(s.orgId).then((m) => { if (live) setMembers(m); }).catch(() => { if (live) setMembersFailed(true); });
    return () => { live = false; };
  }, [s.lockLevel, s.orgId]);
  const toggleEditor = (subject: string, on: boolean): void =>
    set('allowedEditors', on ? [...new Set([...s.allowedEditors, subject])] : s.allowedEditors.filter((x) => x !== subject));
  const pickable = (members ?? []).filter((m): m is OrgMember & { subject: string } => typeof m.subject === 'string' && m.subject.length > 0);
  const unlisted = s.allowedEditors.filter((id) => !pickable.some((m) => m.subject === id)).length;

  // BR2UX-2 — a failed save is shown at the top of a long dialog while Save sits at
  // the bottom: bring the error into view (it is also spoken, `errorAnnounce`).
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!editorError) return;
    const dialog = formRef.current?.closest('[role="dialog"]');
    if (dialog) dialog.scrollTop = 0;
  }, [editorError]);

  const addRule = (): void => {
    const used = new Set(s.channelRules.map((r) => r.channel));
    const next = BRAND_CHANNELS.find((c) => !used.has(c));
    if (next) set('channelRules', [...s.channelRules, { channel: next, tone: '', samplePhrases: [], avoidPhrases: [] }]);
  };
  const updateRule = (i: number, patch: Partial<ChannelVoiceRule>): void =>
    set('channelRules', s.channelRules.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  // maxLength is exact-optional (number, not number|undefined) — clearing it must
  // OMIT the key, not assign undefined.
  const setRuleMaxLength = (i: number, raw: string): void =>
    set('channelRules', s.channelRules.map((r, j) => {
      if (j !== i) return r;
      if (!raw) { const { maxLength: _omit, ...rest } = r; return rest; }
      return { ...r, maxLength: Number(raw) };
    }));
  const removeRule = (i: number): void => set('channelRules', s.channelRules.filter((_, j) => j !== i));
  /** Channels already spoken for — see BR-G3 at the channel select below. */
  const usedChannels = new Set(s.channelRules.map((r) => r.channel));

  const save = useCallback(async () => {
    setSaving(true);
    // R2 BR-SP-1 (Blocker) — the backend replaces each provided facet
    // WHOLESALE, so a payload holding only the fields this editor renders
    // silently wiped everything else: a rename reset
    // governance.allowedEditors → [] (partial-lock editors lost access),
    // requireApproval → false, DELETED governance.compliance (the ads
    // blockPublish enforcement switched off by any save), and erased
    // agent-authored voice samplePhrases / keyPhrases.valuePropositions /
    // positioning.differentiators. Every facet now spreads the LOADED brand
    // first and overrides only the fields the editor actually edits.
    const payload: BrandInput = {
      name: s.name,
      description: s.description,
      voiceProfile: { ...brand?.voiceProfile, voice: s.voice, formalityLevel: s.formalityLevel, guidelines: s.guidelines },
      keyPhrases: { ...brand?.keyPhrases, approvedTaglines: splitLines(s.approved), bannedPhrases: splitLines(s.banned) },
      positioning: { ...brand?.positioning, tagline: s.tagline, elevatorPitch: s.elevatorPitch },
      channelVoiceRules: s.channelRules,
      // BRD-06 — the publish rule is edited here now. 'off' sends `blockPublish: 'off'`,
      // which the server stores as no rule; the spread before it keeps `requireApproval`.
      governance: { ...brand?.governance, lockLevel: s.lockLevel, allowedEditors: s.allowedEditors, compliance: publishRuleOf(s.blockPublish, s.blockThreshold) },
      // BRD-09 — the parent is sent only when it was changed here ('' clears it),
      // so an ordinary save never re-runs the parent check.
      ...(s.parentBrandId !== (brand?.parentBrandId ?? '') ? { parentBrandId: s.parentBrandId } : {}),
      // R2 BR-SP-5 — a stale editor gets a 409, never a silent clobber.
      ...(brand ? { expectedUpdatedAt: brand.updatedAt } : {}),
    };
    try {
      if (brand) await updateBrand(brand.id, payload);
      else await createBrand({ ...payload, orgId: s.orgId });
      onSaved();
    } catch (e) {
      // Also surfaced to the parent so the message survives if the dialog is
      // dismissed, but the dialog is where the user is looking.
      const raw = e instanceof Error ? e.message : '';
      // Review F7 — branch on the carried HTTP status, not a message regex.
      const status = (e as { status?: number }).status;
      const msg = status === 409 ? t('saveConflict') : (raw || t('saveFailed'));
      setEditorError(msg);
      onError(msg);
      setSaving(false);
    }
  }, [brand, s, onSaved, onError, t]);

  const canSave = s.name.trim().length > 0 && (brand !== null || s.orgId.length > 0);

  return (
    <Modal
      label={brand ? t('editorEditTitle') : t('editorCreateTitle')}
      onClose={onClose}
      showClose
      error={editorError}
      errorAnnounce={editorError ?? undefined}
    >
      <h2 className="u-mt-0">{brand ? t('editorEditTitle') : t('editorCreateTitle')}</h2>
      {/* BR-G2 — the list already knows this brand is locked (it renders a chip
          for it). State the rule BEFORE five fieldsets of work, the way a
          governed record is expected to announce its own editability. This
          discloses the rule; it deliberately does NOT predict this user's
          verdict — the server holds the org-scope facts, and a wrong prediction
          would lock out someone who may in fact edit. */}
      {brand && brand.governance.lockLevel !== 'none' ? (
        <div className="u-mb-3">
          <Notice variant="warning">
            {brand.governance.lockLevel === 'full' ? t('lockNoticeFull') : t('lockNoticePartial')}
          </Notice>
        </div>
      ) : null}
      <form ref={formRef} onSubmit={(e) => { e.preventDefault(); if (canSave && !saving) void save(); }}>
        <fieldset className="u-mb-4 u-border-none u-p-0">
          <legend className="u-fw-600 u-mb-2">{t('secIdentity')}</legend>
          {!brand ? (
            <SelectField label={t('fieldOrg')} value={s.orgId} onChange={(e) => setS((p) => ({ ...p, orgId: e.target.value, parentBrandId: '' }))} required>
              {orgs.map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
            </SelectField>
          ) : null}
          <TextField label={t('fieldName')} value={s.name} placeholder={t('fieldNamePlaceholder')} onChange={(e) => set('name', e.target.value)} required />
          <TextareaField label={t('fieldDescription')} value={s.description} rows={2} onChange={(e) => set('description', e.target.value)} />
          <BrandParentField brands={brands} orgId={s.orgId} brandId={brand?.id} value={s.parentBrandId} onChange={(v) => set('parentBrandId', v)} />
        </fieldset>

        <fieldset className="u-mb-4 u-border-none u-p-0">
          <legend className="u-fw-600 u-mb-2">{t('secVoice')}</legend>
          <TextField label={t('fieldVoice')} value={s.voice} placeholder={t('fieldVoicePlaceholder')} onChange={(e) => set('voice', e.target.value)} />
          <SelectField label={t('fieldFormality')} value={String(s.formalityLevel)} onChange={(e) => set('formalityLevel', Number(e.target.value))}>
            {FORMALITY_LEVELS.map((n) => <option key={n} value={n}>{n} — {t(`formality_${n}`)}</option>)}
          </SelectField>
          <TextareaField label={t('fieldGuidelines')} help={t('fieldGuidelinesHelp')} value={s.guidelines} rows={3} onChange={(e) => set('guidelines', e.target.value)} />
        </fieldset>

        <fieldset className="u-mb-4 u-border-none u-p-0">
          <legend className="u-fw-600 u-mb-2">{t('secPhrases')}</legend>
          <TextareaField label={t('fieldApproved')} help={t('fieldApprovedHelp')} value={s.approved} rows={3} onChange={(e) => set('approved', e.target.value)} />
          <TextareaField label={t('fieldBanned')} help={t('fieldBannedHelp')} value={s.banned} rows={3} onChange={(e) => set('banned', e.target.value)} />
        </fieldset>

        <fieldset className="u-mb-4 u-border-none u-p-0">
          <legend className="u-fw-600 u-mb-2">{t('secPositioning')}</legend>
          <TextField label={t('fieldTagline')} value={s.tagline} onChange={(e) => set('tagline', e.target.value)} />
          <TextareaField label={t('fieldElevatorPitch')} value={s.elevatorPitch} rows={2} onChange={(e) => set('elevatorPitch', e.target.value)} />
        </fieldset>

        <fieldset className="u-mb-4 u-border-none u-p-0">
          <legend className="u-fw-600 u-mb-2">{t('secChannels')}</legend>
          {s.channelRules.map((r, i) => (
            <div key={i} className="surface-form u-mb-2">
              {/* BR-G3 — `addRule` picks an UNUSED channel, but this select used
                  to offer every channel, so an edit could duplicate one. Scoring
                  resolves a rule with `find(r => r.channel === channel)` —
                  first match wins — so the duplicate is inert: an author could
                  write a tone and a maxLength that silently never apply. Offer
                  only the free channels plus this row's own. */}
              <SelectField label={t('fieldChannel')} value={r.channel} onChange={(e) => updateRule(i, { channel: e.target.value as BrandChannel })}>
                {BRAND_CHANNELS.filter((c) => c === r.channel || !usedChannels.has(c))
                  .map((c) => <option key={c} value={c}>{t(`channel_${c}`)}</option>)}
              </SelectField>
              <TextField label={t('fieldTone')} value={r.tone} onChange={(e) => updateRule(i, { tone: e.target.value })} />
              <TextField label={t('fieldMaxLength')} type="number" value={r.maxLength ?? ''} onChange={(e) => setRuleMaxLength(i, e.target.value)} />
              <Button variant="quiet" size="sm" aria-label={t('removeRule')} onClick={() => removeRule(i)}><TrashIcon size={15} /></Button>
            </div>
          ))}
          {s.channelRules.length < BRAND_CHANNELS.length ? (
            <Button variant="secondary" size="sm" onClick={addRule}><PlusIcon size={13} /> {t('addChannelRule')}</Button>
          ) : null}
        </fieldset>

        <fieldset className="u-mb-4 u-border-none u-p-0">
          <legend className="u-fw-600 u-mb-2">{t('secGovernance')}</legend>
          <SelectField label={t('fieldLockLevel')} value={s.lockLevel} onChange={(e) => set('lockLevel', e.target.value as BrandLockLevel)}>
            {LOCK_LEVELS.map((l) => <option key={l} value={l}>{t(`lock_${l}`)}</option>)}
          </SelectField>
          {s.lockLevel === 'partial' ? (
            <div role="group" aria-labelledby="brand-editors-label" className="u-mb-3">
              <span id="brand-editors-label" className="u-fw-600 u-fs-13">{t('fieldAllowedEditors')}</span>
              <p className="muted u-fs-13 u-mt-0">{t('fieldAllowedEditorsHelp')}</p>
              {membersFailed ? (
                <p className="muted u-fs-13 u-m-0">{t('allowedEditorsUnavailable', { count: s.allowedEditors.length })}</p>
              ) : members === null ? (
                <p className="muted u-fs-13 u-m-0">{t('common:loading')}</p>
              ) : pickable.length === 0 ? (
                <p className="muted u-fs-13 u-m-0">{t('allowedEditorsNone')}</p>
              ) : (
                pickable.map((m) => (
                  <CheckboxField
                    key={m.memberId}
                    label={m.displayName || m.email || m.subject}
                    checked={s.allowedEditors.includes(m.subject)}
                    onChange={(e) => toggleEditor(m.subject, e.target.checked)}
                  />
                ))
              )}
              {!membersFailed && members !== null && unlisted > 0 ? (
                <p className="muted u-fs-13 u-m-0">{t('allowedEditorsUnlisted', { count: unlisted })}</p>
              ) : null}
            </div>
          ) : null}
          {/* BR2UX-1 — the two server-side governance facts this editor does not
              edit are at least stated, so a save is never a surprise. */}
          {brand ? (
            <p className="muted u-fs-13 u-m-0">
              {t(brand.governance.requireApproval ? 'governanceApprovalOn' : 'governanceApprovalOff')}
            </p>
          ) : null}
          {/* BRD-06 — the publish rule, editable. It covers ads only: pages, emails
              and social posts are not checked, and the help text says so. */}
          <SelectField label={t('fieldPublishRule')} value={s.blockPublish} onChange={(e) => set('blockPublish', e.target.value as EditorState['blockPublish'])}>
            {(['off', 'critical', 'threshold'] as const).map((v) => <option key={v} value={v}>{t(`publishRule_${v}`)}</option>)}
          </SelectField>
          {s.blockPublish === 'threshold' ? (
            <TextField label={t('fieldPublishThreshold')} type="number" min={0} max={100} step={1} inputMode="numeric" value={s.blockThreshold} onChange={(e) => set('blockThreshold', e.target.value)} />
          ) : null}
          <p className="muted u-fs-13 u-m-0" data-testid="publish-rule-effect">
            {t(`governancePublish_${s.blockPublish}`, { threshold: publishRuleOf(s.blockPublish, s.blockThreshold).blockThreshold ?? 60 })}
            {' '}{t('publishRuleScope')}
          </p>
        </fieldset>

        {/* ADR 0399 OQ-1 — ad-render fonts. Edit-mode only (needs a brandId);
            managed by their own routes, so NOT part of the brand save payload. */}
        {brand ? (
          <fieldset className="u-mb-4 u-border-none u-p-0">
            <legend className="u-fw-600 u-mb-2">{t('secAdFonts')}</legend>
            <p className="muted u-fs-13 u-mt-0">{t('adFontsLede')}</p>
            <BrandFontsSection brandId={brand.id} t={t} onError={setEditorError} />
          </fieldset>
        ) : null}

        {brand ? (
          <fieldset className="u-border-0 u-p-0 u-m-0">
            {/* R3 BR-SP-7 — the ADR 0354 P5 audit trail, wire-only until now.
                A DISCLOSURE (aria-expanded), lazy-loaded; failed ≠ empty. */}
            <Button
              type="button" variant="quiet" size="sm"
              aria-expanded={auditOpen} aria-controls="brand-audit-panel"
              onClick={toggleAudit}
            >{t('auditTrail')}</Button>
            {auditOpen ? (
              <div id="brand-audit-panel" className="u-grid u-gap-1 u-mt-2">
                {auditFailed ? (
                  <span className="u-fs-13 muted">{t('auditLoadFailed')} <Button type="button" variant="quiet" size="sm" onClick={loadAudit}>{t('common:retry')}</Button></span>
                ) : audit === null ? <span className="u-fs-13 muted">{t('common:loading')}</span> : audit.length === 0 ? (
                  <span className="u-fs-13 muted">{t('auditEmpty')}</span>
                ) : <BrandAuditTrail rows={audit} memberNames={auditNames} />}
              </div>
            ) : null}
          </fieldset>
        ) : null}

        <div className="action-bar u-flex u-gap-2 u-justify-end">
          <Button variant="secondary" size="sm" onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" size="sm" disabled={!canSave || saving}>{t('common:save')}</Button>
        </div>
      </form>
    </Modal>
  );
}

/** ADR 0399 OQ-1 — per-role (sans/serif) custom-font upload for ad rendering.
 *  Gated behind a license attestation; managed by its own routes. */
const AD_FONT_ROLES: BrandFontRole[] = ['sans', 'serif'];

function BrandFontsSection({ brandId, t, onError }: { brandId: string; t: TFn; onError: (m: string) => void }): JSX.Element {
  const [fonts, setFonts] = useState<BrandFontMeta[] | null>(null);
  // Distinct from `[]`. A failed read used to fall to `[]`, and this section then rendered
  // EVERY font role as unassigned — not an empty state but a FORM showing defaults, which
  // reads as "you have no brand fonts" and invites re-uploading one that already exists.
  const [fontsFailed, setFontsFailed] = useState(false);
  const [attested, setAttested] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<BrandFontRole | null>(null);

  const load = useCallback(async () => {
    setFontsFailed(false);
    try { setFonts(await listBrandFonts(brandId)); }
    catch (e) { onError(e instanceof Error ? e.message : t('adFontsLoadFailed')); setFonts([]); setFontsFailed(true); }
  }, [brandId, onError, t]);
  useEffect(() => { void load(); }, [load]);

  const byRole = (role: BrandFontRole): BrandFontMeta | undefined => (fonts ?? []).find((f) => f.role === role);

  const upload = async (role: BrandFontRole, file: File): Promise<void> => {
    if (!attested[role]) { onError(t('adFontsAttestFirst')); return; }
    setBusy(role);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(typeof r.result === 'string' ? r.result : '');
        r.onerror = () => reject(new Error('read failed'));
        r.readAsDataURL(file);
      });
      const b64 = dataUrl.split(',')[1] ?? '';
      await uploadBrandFont(brandId, role, b64, true);
      await load();
    } catch (e) { onError(e instanceof Error ? e.message : t('adFontsUploadFailed')); }
    finally { setBusy(null); }
  };

  const remove = async (role: BrandFontRole): Promise<void> => {
    setBusy(role);
    try { await deleteBrandFont(brandId, role); await load(); }
    catch (e) { onError(e instanceof Error ? e.message : t('adFontsUploadFailed')); }
    finally { setBusy(null); }
  };

  if (fonts === null) return <span className="muted u-fs-13">{t('common:loading')}</span>;
  // Ordered ABOVE the role grid: the grid renders each role from `fonts`, so on a failed
  // read it would show them all empty — a claim about the brand, not a report of a failure.
  if (fontsFailed) return <span className="muted u-fs-13">{t('common:loadFailed')}</span>;

  return (
    <div className="u-grid u-gap-2">
      {AD_FONT_ROLES.map((role) => {
        const current = byRole(role);
        return (
          <div key={role} className="surface-form u-grid u-gap-1">
            <span className="u-fw-600 u-fs-13">{t(`adFontRole_${role}`)}</span>
            {current ? (
              <div className="u-flex u-items-center u-gap-2 u-wrap">
                <span className="chip chip--success">{current.family}</span>
                <Button variant="quiet" size="sm" disabled={busy === role} onClick={() => void remove(role)}>
                  <TrashIcon size={13} /> {t('adFontsRemove')}
                </Button>
              </div>
            ) : (
              <div className="u-grid u-gap-1">
                <label className="u-flex u-items-start u-gap-2 u-fs-13">
                  <input type="checkbox" checked={!!attested[role]} onChange={(e) => setAttested((a) => ({ ...a, [role]: e.target.checked }))} />
                  <span>{t('adFontsAttest')}</span>
                </label>
                <input type="file" accept=".ttf,.otf,font/ttf,font/otf" disabled={!attested[role] || busy === role}
                  aria-label={t('adFontsChoose', { role: t(`adFontRole_${role}`) })}
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(role, f); e.target.value = ''; }} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
