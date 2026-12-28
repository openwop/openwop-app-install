/**
 * The one campaign-brief editor (ADR 1246 D7 / P6). Rendered by the
 * `/campaign-brief` page and by a campaign's Brief step: one editor, never two.
 *
 * Split out of `CampaignBriefPage` (ADR 0156), with every behaviour it had: the
 * sectioned form, Validate (save-first when dirty), the kernel panel, Confirm,
 * the Intel view, rename and duplicate. P6 adds:
 *  - a section nav with done states and Back/Next between sections;
 *  - autosave to a DRAFT revision beside the brief (`PUT …/briefs/:id/draft`).
 *    Autosave never writes the brief, so it cannot demote a confirmed brief or
 *    mark its approved core message stale; Save is the one explicit write, and
 *    it clears the draft in the same request;
 *  - inline persona add, "Edit in Library" beside Brand, and a Strategist side
 *    panel on the shared `EmbeddedChatPanel` (ADR 0073; no second chat).
 *
 * @see docs/adr/1246-campaign-studio-design-gaps.md
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { scrollBehavior } from '../../ui/motion.js';
import { Notice } from '../../ui/Notice.js';
import { TextField, TextareaField, SelectField, CheckboxField } from '../../ui/Field.js';
import { Tabs, TabPanel, useUrlTab } from '../../ui/Tabs.js';
import { SeedsSection } from './SeedsSection.js';
import { IntelWorkspace, type StrategistIntent } from './IntelWorkspace.js';
import { BriefKnowledgeField } from './BriefKnowledgeField.js';
import { CoreMessageCard } from './CoreMessageCard.js';
import { toast } from '../../ui/toast.js';
import { PlusIcon, AlertIcon, ArrowLeftIcon, ArrowRightIcon, PencilIcon, CheckIcon } from '../../ui/icons/index.js';
import {
  updateBrief, duplicateBrief, validateBriefById, findCampaignForBrief, getPendingKernelRun, saveBriefDraft, discardBriefDraft, createPersona,
  BUYER_STAGES, BRIEF_STRATEGIST_AGENT,
  type Persona, type CampaignBrief, type BrandRef, type ValidationResult, type BuyerStage, type CampaignChannel,
  type GroundingPolicy, type BriefInput, type BriefDraftFields,
} from './campaignBriefClient.js';
import { minorToMajorString, majorToMinor, isIsoCurrency } from './budgetUnits.js';
import { OfferFields, offerToForm, formToOffer, offerFormInvalid, sameOffer, type OfferForm } from './OfferFields.js';
import { formatCurrencyMinor, formatDateTime } from '../../i18n/format.js';

// The chat is loaded only when the Strategist panel opens (ADR 0073 import note).
const EmbeddedChatPanel = lazy(() => import('../../chat/EmbeddedChatPanel.js').then((m) => ({ default: m.EmbeddedChatPanel })));

export type TFn = ReturnType<typeof useTranslation>['t'];
export type BrandCatalogState = 'loading' | 'ready' | 'failed';

/** Brand generation is client-bound (ADR 0891 D7). Keep an unavailable saved
 * binding visible until the user explicitly replaces or removes it. */
export function ClientBrandSelect({ t, brands, brandsState, orgId, brandId, onChange }: {
  t: TFn; brands: BrandRef[]; brandsState: BrandCatalogState; orgId: string; brandId: string; onChange: (id: string) => void;
}): JSX.Element {
  const choices = brands.filter((b) => b.orgId === orgId);
  const retained = brandId !== '' && !choices.some((b) => b.id === brandId);
  // Pending/failed reads cannot establish absence; keep the saved value visible.
  const unavailable = brandsState === 'ready' && retained;
  const retainedLabel = brandsState === 'loading' ? t('common:loading')
    : brandsState === 'failed' ? t('reviewBrandUnknown') : t('brandUnavailableOption');
  return <>
    <SelectField label={t('fieldBrand')} value={brandId} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t('brandNone')}</option>
      {retained ? <option value={brandId} disabled>{retainedLabel}</option> : null}
      {choices.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
    </SelectField>
    {unavailable ? <Notice variant="warning" announce={t('brandUnavailableWarning')}>{t('brandUnavailableWarning')}</Notice> : null}
  </>;
}

/** CC-BRIEF-2: the server's TEXT_MAX for messaging prose (briefService.ts), so the input stops where the server would refuse. */
const MESSAGING_PROSE_MAX = 2000;

export const splitLines = (s: string): string[] => s.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
export const joinLines = (a: string[]): string => a.join('\n');

export function StatusChip({ status, t }: { status: CampaignBrief['status']; t: TFn }): JSX.Element {
  const cls = status === 'confirmed' ? 'chip--accent' : status === 'validated' ? 'chip--success' : 'chip--muted';
  return <span className={`chip ${cls}`}>{t(`status_${status}`)}</span>;
}

/** ADR 1246 D7 — the brief with a draft's fields laid over it (null = cleared). */
function withDraft(brief: CampaignBrief, fields: BriefDraftFields): CampaignBrief {
  const out: Record<string, unknown> = { ...brief };
  for (const [k, v] of Object.entries(fields)) out[k] = v === null ? undefined : v;
  const merged = out as unknown as CampaignBrief;
  return { ...merged, messaging: { ...brief.messaging, ...(fields.messaging ?? {}) }, personaIds: merged.personaIds ?? [], channels: merged.channels ?? brief.channels };
}

/** How long the editor waits after the last edit before it autosaves the draft. */
export const AUTOSAVE_MS = 1500;

/** The brief's sections, in order: the nav, Back/Next and the done marks. */
const SECTIONS = ['product', 'audience', 'channels', 'messaging', 'plan', 'review'] as const;
type SectionId = (typeof SECTIONS)[number];
const SECTION_LABEL: Record<SectionId, string> = {
  product: 'secProduct', audience: 'secAudience', channels: 'secChannels', messaging: 'secMessaging', plan: 'secPlan', review: 'secCheckConfirm',
};

export function BriefEditor({ brief, brands, brandsState, personas, personasReadFailed, onBack, onChanged, onError, onOpenStrategist, onPersonaCreated, onSeedsApplied, backLabel }: {
  brief: CampaignBrief; brands: BrandRef[]; brandsState: BrandCatalogState; personas: Persona[]; personasReadFailed: boolean;
  /** Back to where the editor was opened from; absent in the campaign's Brief step. */
  onBack?: () => void; onChanged: () => Promise<void>; onError: (m: string) => void; onOpenStrategist: (intent: StrategistIntent) => void;
  /** A persona added inline in the Audience section (the caller adds it to its list). */
  onPersonaCreated?: (p: Persona) => void;
  /** ADR 1272 — proposals were applied: the caller re-opens the editor with the new
   *  brief (its form is seeded once) and adds the created personas to its list. */
  onSeedsApplied: (out: { brief: CampaignBrief; personas: Persona[] }) => Promise<void>;
  /** The Back control's label; the brief page's "Back to briefs" by default. */
  backLabel?: string;
}): JSX.Element {
  // The editor owns its namespace, so each caller renders the same copy.
  const { t } = useTranslation('campaign-brief');
  // ADR 1246 D7 — a draft written against THIS version opens in the form; one
  // written before the brief last changed is offered, never applied silently.
  const draftFresh = !!brief.draft && brief.draft.baseVersion === (brief.version ?? 1);
  const [src] = useState<CampaignBrief>(() => (draftFresh && brief.draft ? withDraft(brief, brief.draft.fields) : brief));
  const [objective, setObjective] = useState(src.objective);
  const [productName, setProductName] = useState(src.productName);
  const [productDescription, setProductDescription] = useState(src.productDescription);
  const [industryVertical, setIndustryVertical] = useState(src.industryVertical);
  const [briefStage, setBriefStage] = useState<BuyerStage | ''>(src.buyerStage ?? '');
  const [brandId, setBrandId] = useState(src.brandId ?? '');
  const [kbCollectionId, setKbCollectionId] = useState(src.kbCollectionId ?? '');
  const [groundingPolicy, setGroundingPolicy] = useState(src.groundingPolicy ?? 'best-effort');
  const [competitors, setCompetitors] = useState((src.competitors ?? []).join(', '));
  const [personaIds, setPersonaIds] = useState<string[]>(src.personaIds);
  const [channels, setChannels] = useState(src.channels);
  // R2 CB-SP-3 — minor⇄major derives its exponent from the brief's CURRENCY
  // (JPY→0, KWD→3), never a hard-coded /100.
  const [budgetTotal, setBudgetTotal] = useState(src.budget?.totalMinor !== undefined ? minorToMajorString(src.budget.totalMinor, src.budget?.currency) : '');
  const [currency, setCurrency] = useState(src.budget?.currency ?? '');
  const [utmSource, setUtmSource] = useState(src.utm?.source ?? '');
  const [utmMedium, setUtmMedium] = useState(src.utm?.medium ?? '');
  const [utmCampaign, setUtmCampaign] = useState(src.utm?.campaign ?? '');
  // R2 CB-SP-4/11 — term/content were invisible AND wiped by any save that
  // blanked the visible trio; they are fields now.
  const [utmTerm, setUtmTerm] = useState(src.utm?.term ?? '');
  const [utmContent, setUtmContent] = useState(src.utm?.content ?? '');
  // R2 CB-SP-11 — toneOverride was preserved blind but invisible (agent-settable).
  const [toneOverride, setToneOverride] = useState(src.messaging.toneOverride ?? '');
  // CMP-05 (ADR 1273) — the offer, one form value (OfferFields owns its fields).
  const [offerForm, setOfferForm] = useState<OfferForm>(() => offerToForm(src.offer));
  // R2 CB-R2-2 — the handoff chip: which campaign this brief finalized into.
  const [linkedCampaign, setLinkedCampaign] = useState<{ id: string; name: string; finalized: boolean } | null>(null);
  // ADR 1020 D8 — a generated kernel saved only on approval: while one waits, say
  // so and link to its run, instead of inviting a second generation.
  const [pendingKernelRunId, setPendingKernelRunId] = useState<string | null>(null);
  // Which revision that answer is for: until it arrives, a stored marker still counts.
  const [pendingKernelCheckedAt, setPendingKernelCheckedAt] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const at = brief.updatedAt;
    void getPendingKernelRun(brief.id).then((id) => { if (live) { setPendingKernelRunId(id); setPendingKernelCheckedAt(at); } }).catch(() => { if (live) { setPendingKernelRunId(null); setPendingKernelCheckedAt(null); } });
    return () => { live = false; };
  }, [brief.id, brief.updatedAt]);
  // CORRECTED (prod acceptance walk, 2026-12-27): `brief.kernelReview` is a marker
  // nothing clears when the message is rejected, so it is not "a message waits".
  // The server's answer (the run still at its gate) is; the marker counts only
  // until that answer for this revision arrives, or when it could not be read.
  const messageWaiting = !!brief.kernelReview && (pendingKernelCheckedAt !== brief.updatedAt || pendingKernelRunId !== null);
  useEffect(() => {
    let live = true;
    void findCampaignForBrief(brief.orgId, brief.id).then((c) => { if (live) setLinkedCampaign(c); }).catch(() => { /* absent chip, never a false claim */ });
    return () => { live = false; };
  }, [brief.orgId, brief.id]);
  const [valueProp, setValueProp] = useState(src.messaging.primaryValueProp);
  const [proofPoints, setProofPoints] = useState(joinLines(src.messaging.proofPoints));
  const [ctaStrategy, setCtaStrategy] = useState(src.messaging.ctaStrategy);
  const [validation, setValidation] = useState<ValidationResult | null>(null);
  const [busy, setBusy] = useState(false);
  // ADR 0403 P4 — the Intel view rides the URL (?view=intel) beside the editor.
  const [view, setView] = useUrlTab<'editor' | 'intel'>('view', ['editor', 'intel'], 'editor');

  const brandAvailable = brands.some((b) => b.id === brandId && b.orgId === brief.orgId);
  const orgPersonas = useMemo(() => personas.filter((p) => p.orgId === brief.orgId), [personas, brief.orgId]);
  const togglePersona = (id: string): void => setPersonaIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  const toggleChannel = (type: CampaignChannel): void => setChannels((prev) => prev.map((c) => c.type === type ? { ...c, enabled: !c.enabled } : c));

  const currencyClean = currency.trim().toUpperCase();
  const currencyInvalid = currencyClean !== '' && !isIsoCurrency(currencyClean);
  // R2 review fold-in (m2) — an invalid total showed a field error but Save
  // proceeded, silently clearing totalMinor through the preserve branch.
  const budgetTotalInvalid = budgetTotal.trim() !== '' && !(Number.isFinite(Number(budgetTotal)) && Number(budgetTotal) >= 0);
  // CMP-05 — an invalid offer field blocks Save and autosave the same way.
  const planInvalid = currencyInvalid || budgetTotalInvalid || offerFormInvalid(offerForm);

  // R3 CB-G3 — the un-renameable brief: `name` is create-modal-only and
  // save() never sends it, so an empty- or wrong-named brief had no control
  // to fix it. Inline rename; sends ONLY { name } (merge-preserving save
  // discipline — the big save stays untouched). The backend falls back to
  // the existing name when the cleaned value is empty, so a blank submit
  // cannot wipe it — the client still refuses locally for honest UX.
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const submitRename = async (): Promise<void> => {
    const next = renameDraft.trim();
    if (!next || next === brief.name) { setRenaming(false); return; }
    setBusy(true);
    try {
      await updateBrief(brief.id, { name: next });
      await onChanged();
      setRenaming(false);
      toast.success(t('renamedToast', { name: next }));
    } catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); }
    finally { setBusy(false); }
  };

  /** What Save writes, and what autosave stores as the draft (ADR 1246 D7):
   *  one builder, so a saved draft is exactly what Save would have sent. */
  const buildPayload = (): BriefInput => {
    // R2 CB-SP-4 — never derive "clear the object" from the visible subset:
    // a cleared total keeps the perChannel allocations (and currency) the
    // editor doesn't render; UTM keeps all five fields (all visible now), so
    // empty-all → null is finally an honest clear.
    const cur = currencyClean ? { currency: currencyClean } : {};
    const perChannel = brief.budget?.perChannel ? { perChannel: brief.budget.perChannel } : {};
    const hasTotal = budgetTotal.trim() !== '' && Number.isFinite(Number(budgetTotal));
    const budget = hasTotal
      ? { totalMinor: majorToMinor(budgetTotal, currencyClean || undefined), ...cur, ...perChannel }
      : (brief.budget?.perChannel || currencyClean) ? { ...cur, ...perChannel } : null;
    const utmFields = {
      ...(utmSource.trim() ? { source: utmSource.trim() } : {}),
      ...(utmMedium.trim() ? { medium: utmMedium.trim() } : {}),
      ...(utmCampaign.trim() ? { campaign: utmCampaign.trim() } : {}),
      ...(utmTerm.trim() ? { term: utmTerm.trim() } : {}),
      ...(utmContent.trim() ? { content: utmContent.trim() } : {}),
    };
    return {
      objective, productName, productDescription, industryVertical,
      buyerStage: briefStage === '' ? null : briefStage,
      groundingPolicy,
      kbCollectionId,
      competitors: competitors.split(',').map((c) => c.trim()).filter(Boolean),
      brandId,
      personaIds, channels,
      messaging: { primaryValueProp: valueProp, proofPoints: splitLines(proofPoints), ctaStrategy, ...(toneOverride.trim() ? { toneOverride: toneOverride.trim() } : {}) },
      budget,
      utm: Object.keys(utmFields).length ? utmFields : null,
      offer: formToOffer(offerForm),
    };
  };

  /** R2 CB-SP-5 — reports whether the write LANDED, so Save&Validate can abort
   *  instead of validating the stale stored document. */
  const save = async (): Promise<boolean> => {
    setBusy(true);
    try {
      // ADR 1246 D7 — Save is the one write of the brief; it clears the
      // autosaved draft in the same request (only when there is one).
      await updateBrief(brief.id, { ...buildPayload(), ...(brief.draft ? { draft: null } : {}) });
      lastDraftJson.current = payloadJson;
      setDraftNote(null);
      setAutosave({ state: 'idle' });
      await onChanged();
      toast.success(t('savedToast'));
      return true;
    } catch (e) {
      onError(e instanceof Error ? e.message : t('actionFailed'));
      return false;
    } finally { setBusy(false); }
  };
  const [validating, setValidating] = useState(false);

  // CB-G1 — the validator returns `{ field, message }` per issue and the page
  // used to throw `field` away, joining every message into one run-on line. On a
  // five-section editor that leaves the reader hunting for what the server
  // already told them. Each section gets a focus target so an issue can carry
  // the reader to its own control.
  const sectionRefs = {
    product: useRef<HTMLElement>(null),
    audience: useRef<HTMLElement>(null),
    channels: useRef<HTMLElement>(null),
    messaging: useRef<HTMLElement>(null),
    // ADR 1154 correction — the campaign's "Confirm the brief" link lands here.
    confirm: useRef<HTMLElement>(null),
    // ADR 1246 D7 — the section nav's last two stops.
    plan: useRef<HTMLElement>(null),
    review: useRef<HTMLElement>(null),
  };
  /** Which section owns a validator field. Unknown fields simply get no jump —
   *  the message still shows, we just don't guess where it lives. */
  const SECTION_OF: Record<string, keyof typeof sectionRefs> = {
    productName: 'product',
    personaIds: 'audience',
    channels: 'channels',
    'messaging.primaryValueProp': 'messaging',
    'messaging.proofPoints': 'messaging',
    // The knowledge collection is chosen in the product section.
    kbCollectionId: 'product',
  };
  const jumpTo = (field: string): void => {
    const key = SECTION_OF[field];
    const el = key ? sectionRefs[key].current : null;
    if (!el) return;
    // Focus FIRST: moving focus is the part that has to happen (it is what
    // carries a keyboard or screen-reader user to the section). Scrolling is a
    // sighted-user nicety, and `scrollIntoView` is absent in some environments —
    // letting it run first meant a throw could swallow the focus entirely.
    el.focus();
    el.scrollIntoView?.({ block: 'start', behavior: scrollBehavior() });
  };

  // ADR 1154 P5 — a link from the campaign's Brief step names a section in the
  // hash (`#product`, `#audience`, `#channels`, `#messaging`). Carry the reader
  // there once, when the brief opens; an unknown hash does nothing.
  const { hash } = useLocation();
  const hashSection = hash.replace(/^#/, '');
  useEffect(() => {
    const el = hashSection in sectionRefs ? sectionRefs[hashSection as keyof typeof sectionRefs].current : null;
    if (!el) return;
    el.focus();
    el.scrollIntoView?.({ block: 'start', behavior: scrollBehavior() });
    // The refs are stable objects; only the brief and the hash decide this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [brief.id, hashSection]);

  // CB-G2 — Validate asks the server about the SAVED brief. With unsaved edits
  // on screen that is a different document: the Review panel below reads live
  // form state ("2 personas") while Validate could answer about the stored one
  // ("At least one persona is required") — two panels on one screen disagreeing.
  // When the form is dirty the action saves first, and says so in its label, so
  // the answer is always about what the reader is looking at.
  const dirty = useMemo(() => (
    objective !== (brief.objective ?? '')
    || productName !== brief.productName
    || productDescription !== (brief.productDescription ?? '')
    || industryVertical !== (brief.industryVertical ?? '')
    || briefStage !== (brief.buyerStage ?? '')
    || groundingPolicy !== (brief.groundingPolicy ?? 'best-effort')
    || kbCollectionId !== (brief.kbCollectionId ?? '')
    || brandId !== (brief.brandId ?? '')
    || competitors !== (brief.competitors ?? []).join(', ')
    || valueProp !== brief.messaging.primaryValueProp
    || proofPoints !== joinLines(brief.messaging.proofPoints)
    || ctaStrategy !== brief.messaging.ctaStrategy
    || personaIds.join(',') !== brief.personaIds.join(',')
    || channels.map((c) => `${c.type}:${c.enabled}`).join(',') !== brief.channels.map((c) => `${c.type}:${c.enabled}`).join(',')
    // R2 — budget/UTM/tone edits count as dirty too (they never did, so a
    // budget-only edit skipped the save-first half of CB-G2).
    || budgetTotal !== (brief.budget?.totalMinor !== undefined ? minorToMajorString(brief.budget.totalMinor, brief.budget?.currency) : '')
    || currency !== (brief.budget?.currency ?? '')
    || utmSource !== (brief.utm?.source ?? '') || utmMedium !== (brief.utm?.medium ?? '') || utmCampaign !== (brief.utm?.campaign ?? '')
    || utmTerm !== (brief.utm?.term ?? '') || utmContent !== (brief.utm?.content ?? '')
    || toneOverride !== (brief.messaging.toneOverride ?? '')
    || !sameOffer(offerForm, brief.offer)
  ), [offerForm, objective, productName, productDescription, industryVertical, briefStage, groundingPolicy, kbCollectionId, brandId, competitors, valueProp, proofPoints, ctaStrategy, personaIds, channels, budgetTotal, currency, utmSource, utmMedium, utmCampaign, utmTerm, utmContent, toneOverride, brief]);

  // ── ADR 1246 D7 — autosave writes a draft revision only ──────────────────
  // The draft goes to its own route, beside the brief: the brief's content,
  // status, version and core message are never touched by it. Save (above) is
  // the one write of the brief; Confirm still needs a saved, validated brief.
  const payloadJson = JSON.stringify(buildPayload());
  // What the server already holds as the draft; the form as it opened counts as held.
  const lastDraftJson = useRef<string | undefined>(undefined);
  if (lastDraftJson.current === undefined) lastDraftJson.current = payloadJson;
  const [autosave, setAutosave] = useState<{ state: 'idle' | 'saving' | 'saved' | 'failed'; at?: string }>(
    draftFresh && brief.draft ? { state: 'saved', at: brief.draft.savedAt } : { state: 'idle' },
  );
  // The draft the brief arrived with: one opened into the form, or one written
  // before the brief last changed (offered, not applied).
  const [draftNote, setDraftNote] = useState<{ kind: 'loaded' | 'stale'; at: string } | null>(
    brief.draft ? { kind: draftFresh ? 'loaded' : 'stale', at: brief.draft.savedAt } : null,
  );
  useEffect(() => {
    if (!dirty || planInvalid || busy || view !== 'editor' || payloadJson === lastDraftJson.current) return;
    const handle = setTimeout(() => {
      lastDraftJson.current = payloadJson;
      setAutosave({ state: 'saving' });
      saveBriefDraft(brief.id, JSON.parse(payloadJson) as BriefInput)
        .then((b) => setAutosave({ state: 'saved', at: b.draft?.savedAt ?? new Date().toISOString() }))
        // A failed autosave is said on screen, and the next edit tries again.
        .catch(() => { lastDraftJson.current = ''; setAutosave({ state: 'failed' }); });
    }, AUTOSAVE_MS);
    return () => clearTimeout(handle);
  }, [payloadJson, dirty, planInvalid, busy, view, brief.id]);

  /** Put a brief's (or a draft's) content into the form. */
  const loadInto = useCallback((b: CampaignBrief): void => {
    setObjective(b.objective ?? ''); setProductName(b.productName ?? ''); setProductDescription(b.productDescription ?? '');
    setIndustryVertical(b.industryVertical ?? ''); setBriefStage(b.buyerStage ?? ''); setBrandId(b.brandId ?? '');
    setKbCollectionId(b.kbCollectionId ?? ''); setGroundingPolicy(b.groundingPolicy ?? 'best-effort');
    setCompetitors((b.competitors ?? []).join(', ')); setPersonaIds(b.personaIds); setChannels(b.channels);
    setBudgetTotal(b.budget?.totalMinor !== undefined ? minorToMajorString(b.budget.totalMinor, b.budget?.currency) : '');
    setCurrency(b.budget?.currency ?? ''); setUtmSource(b.utm?.source ?? ''); setUtmMedium(b.utm?.medium ?? '');
    setUtmCampaign(b.utm?.campaign ?? ''); setUtmTerm(b.utm?.term ?? ''); setUtmContent(b.utm?.content ?? '');
    setToneOverride(b.messaging.toneOverride ?? ''); setValueProp(b.messaging.primaryValueProp);
    setProofPoints(joinLines(b.messaging.proofPoints)); setCtaStrategy(b.messaging.ctaStrategy);
    setOfferForm(offerToForm(b.offer));
  }, []);
  const loadStaleDraft = (): void => {
    if (!brief.draft) return;
    loadInto(withDraft(brief, brief.draft.fields));
    setDraftNote({ kind: 'loaded', at: brief.draft.savedAt });
  };
  const [discarding, setDiscarding] = useState(false);
  const discardDraft = async (): Promise<void> => {
    if (discarding || busy) return;
    setDiscarding(true);
    try {
      await discardBriefDraft(brief.id);
      loadInto(brief);
      lastDraftJson.current = undefined;
      setDraftNote(null);
      setAutosave({ state: 'idle' });
      await onChanged();
      toast.success(t('draftDiscardedToast'));
    } catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); }
    finally { setDiscarding(false); }
  };

  // CC-UX-2 review — the staged draft asks the Strategist to read the SAVED brief,
  // so with unsaved edits on screen save first (CB-G2's rule), and say so in the label.
  const openStrategist = async (intent: StrategistIntent): Promise<void> => {
    if (busy) return;
    if (dirty && !(await save())) return;
    onOpenStrategist(intent);
  };
  const strategistLabel = dirty ? t('saveAndGenerateWithStrategist') : t('generateWithStrategist');

  // ADR 1154 correction (2026-12-04) — the guided Brief step waits for the
  // brief to be CONFIRMED, and nothing on any screen confirmed one: the step
  // could never finish (MEASURED in production). Confirming is offered exactly
  // when the step's own rule is otherwise met: validated, with a current
  // approved kernel and no kernel waiting for approval, and no unsaved edits.
  // The existing update path pins the confirmed revision (snapshotBrief).
  //
  // CORRECTED (prod acceptance walk, 2026-12-26): the step's rule is "the brief
  // validates and has a current message" (progress.ts briefStep), not "status is
  // validated". A brief carried into a follow-up campaign keeps its message but
  // starts as a draft, so the step said "Confirm the brief" and this page offered
  // nothing (Validate does not change the status). A draft with a current message
  // is offered too; confirming it asks the server to validate first and confirms
  // only a brief that passes.
  const confirmable = (brief.status === 'validated' || brief.status === 'draft') && !!brief.kernel && !brief.kernelStale && !messageWaiting && !dirty;
  const [confirming, setConfirming] = useState(false);
  const confirmBrief = async (): Promise<void> => {
    if (confirming || busy) return;
    setConfirming(true);
    try {
      if (brief.status !== 'validated') {
        const result = await validateBriefById(brief.id);
        setValidation(result);
        if (!result.valid) return;
      }
      await updateBrief(brief.id, { status: 'confirmed' });
      await onChanged();
      toast.success(t('confirmedToast'));
    } catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); }
    finally { setConfirming(false); }
  };

  const validate = async (): Promise<void> => {
    if (validating || busy) return;
    setValidating(true);
    try {
      // R2 CB-SP-5 — if the dirty save did NOT land, validating would report on
      // the stale stored brief while the screen shows different content — the
      // exact disagreement CB-G2 exists to prevent, on the failure path.
      if (dirty && !(await save())) return;
      setValidation(await validateBriefById(brief.id));
    } catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); }
    finally { setValidating(false); }
  };

  // ── ADR 1246 D7 — section nav: done marks, the current section, Back/Next ──
  // Every section stays on the page (the validator's jump links and each
  // field stay reachable); the nav and Back/Next move focus between them.
  const done: Record<SectionId, boolean> = {
    product: productName.trim() !== '',
    audience: personaIds.length > 0,
    channels: channels.some((c) => c.enabled),
    messaging: valueProp.trim() !== '',
    plan: !currencyInvalid && !budgetTotalInvalid && budgetTotal.trim() !== '' && currencyClean !== '',
    review: brief.status === 'confirmed' && !dirty,
  };
  const [active, setActive] = useState<SectionId>('product');
  const activeIndex = SECTIONS.indexOf(active);
  const goTo = (id: SectionId): void => {
    setActive(id);
    // The last stop is the Confirm card when it is offered, else the review summary.
    const el = (id === 'review' && confirmable ? sectionRefs.confirm.current : null) ?? sectionRefs[id].current;
    if (!el) return;
    el.focus();
    el.scrollIntoView?.({ block: 'start', behavior: scrollBehavior() });
  };
  const prevSection = activeIndex > 0 ? SECTIONS[activeIndex - 1] : undefined;
  const nextSection = activeIndex < SECTIONS.length - 1 ? SECTIONS[activeIndex + 1] : undefined;

  // ── ADR 1246 D7 — inline persona add (Audience) ────────────────────────────
  const [addingPersona, setAddingPersona] = useState(false);
  const [newPersonaName, setNewPersonaName] = useState('');
  const [newPersonaRole, setNewPersonaRole] = useState('');
  const [personaBusy, setPersonaBusy] = useState(false);
  const addPersona = async (): Promise<void> => {
    const name = newPersonaName.trim();
    if (!name || personaBusy) return;
    setPersonaBusy(true);
    try {
      const p = await createPersona({ orgId: brief.orgId, name, role: newPersonaRole.trim(), ...(brandId ? { brandId } : {}) });
      onPersonaCreated?.(p);
      setPersonaIds((prev) => (prev.includes(p.id) ? prev : [...prev, p.id]));
      setNewPersonaName(''); setNewPersonaRole(''); setAddingPersona(false);
      toast.success(t('personaAddedToast', { name: p.name }));
    } catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); }
    finally { setPersonaBusy(false); }
  };

  // ── ADR 1246 D7 — the Strategist side panel (the ONE chat, embedded) ──────
  const [strategistOpen, setStrategistOpen] = useState(false);

  return (
    <div>
      <div className="action-bar u-flex u-items-center u-gap-2 u-mb-4">
        {onBack ? <Button variant="quiet" size="sm" onClick={onBack}><ArrowLeftIcon size={14} /> {backLabel ?? t('backToBriefs')}</Button> : null}
        {renaming ? (
          <form className="u-flex-1 u-flex u-gap-2 u-items-center" onSubmit={(e) => { e.preventDefault(); void submitRename(); }}>
            <input
              className="ui-input u-flex-1" aria-label={t('renameLabel')} value={renameDraft}
              autoFocus
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setRenaming(false); }}
            />
            <Button type="submit" variant="primary" size="sm" disabled={busy || !renameDraft.trim()}>{t('common:save')}</Button>
            <Button type="button" variant="quiet" size="sm" onClick={() => setRenaming(false)}>{t('common:cancel')}</Button>
          </form>
        ) : (
          <h2 className="u-m-0 u-flex-1">
            {brief.name}{' '}
            <Button variant="quiet" size="sm" aria-label={t('renameLabel')} onClick={() => { setRenameDraft(brief.name); setRenaming(true); }}>
              <PencilIcon size={13} aria-hidden />
            </Button>
          </h2>
        )}
        {/* R2 CB-SP-11 — status was visible in the LIST row only, so a BRIEF-1
            demotion-to-draft was invisible at the surface where the protected
            edit happened. */}
        <StatusChip status={brief.status} t={t} />
        {brief.version !== undefined ? <span className="chip chip--muted">{t('revisionLabel', { version: brief.version })}</span> : null}
        {/* R2 CB-R2-2 — the handoff made visible on the source object. */}
        {linkedCampaign ? <Link className="chip chip--accent" to={`/campaign-studio/campaigns/${encodeURIComponent(linkedCampaign.id)}`}>{t(linkedCampaign.finalized ? 'finalizedCampaignChip' : 'linkedCampaignChip', { name: linkedCampaign.name })}</Link> : null}
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void (async () => {
          // R2 CB-SP-8 — Duplicate was disabled={busy} but never SET busy, so a
          // double-click minted two copies.
          setBusy(true);
          try { const copy = await duplicateBrief(brief.id); await onChanged(); toast.success(t('duplicatedToast', { name: copy.name })); onBack?.(); } catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); }
          finally { setBusy(false); }
        })()}><PlusIcon size={13} /> {t('duplicateAsTemplate')}</Button>
        {view === 'editor' ? (
          <>
            <Button variant="secondary" size="sm" disabled={validating || busy || (dirty && planInvalid)} onClick={() => void validate()}>
              {dirty ? t('saveAndValidate') : t('validate')}
            </Button>
            <Button variant="primary" size="sm" disabled={busy || planInvalid} onClick={() => void save()}>{busy ? t('common:saving') : t('common:save')}</Button>
          </>
        ) : null}
      </div>

      {/* ADR 0403 P4 — the per-brief Editor | Intel sub-tabs (deep-linkable). */}
      <Tabs
        className="u-mb-4"
        idBase="brief-detail"
        label={t('briefViewsLabel')}
        items={[{ id: 'editor', label: t('viewEditor') }, { id: 'intel', label: t('viewIntel') }]}
        value={view}
        onChange={setView}
      />

      {view === 'intel' ? (
        <TabPanel idBase="brief-detail" tabId="intel">
          <IntelWorkspace brief={brief} onError={onError} onOpenStrategist={(intent) => void openStrategist(intent)} />
        </TabPanel>
      ) : (
      <TabPanel idBase="brief-detail" tabId="editor">
      <SeedsSection briefId={brief.id} blocked={dirty} onError={onError} onApplied={onSeedsApplied} />
      <div className="brief-editor">
      {/* ADR 1246 D7 — the section nav: each stop marks done, the current one is aria-current. */}
      <nav className="brief-editor__nav" aria-label={t('sectionNavLabel')}>
        <ol className="brief-editor__steps">
          {SECTIONS.map((id) => (
            <li key={id}>
              <Button variant="quiet" size="sm" className="brief-editor__step" aria-current={id === active ? 'step' : undefined} onClick={() => goTo(id)}>
                {done[id] ? <CheckIcon size={14} /> : <span className="brief-editor__dot" aria-hidden="true" />}
                {t(SECTION_LABEL[id])}
                {done[id] ? <span className="sr-only"> ({t('sectionDone')})</span> : null}
              </Button>
            </li>
          ))}
        </ol>
      </nav>
      <div className="brief-editor__main">

      {draftNote ? (
        <Notice variant={draftNote.kind === 'stale' ? 'warning' : 'info'}>
          <span>{t(draftNote.kind === 'stale' ? 'draftStale' : 'draftLoaded', { when: formatDateTime(draftNote.at) })}</span>{' '}
          {draftNote.kind === 'stale' ? <Button variant="link" onClick={loadStaleDraft}>{t('draftLoad')}</Button> : null}{' '}
          <Button variant="link" disabled={discarding} onClick={() => void discardDraft()}>{t('draftDiscard')}</Button>
        </Notice>
      ) : null}

      {validation ? (
        <div aria-label={t('validationSummaryLabel')} role="group">
          <Notice variant={validation.valid ? 'success' : 'warning'} onDismiss={() => setValidation(null)} dismissLabel={t('common:close')}>
            {validation.valid
              ? <span>{t('validValid', { channels: validation.enabledChannels.map((c) => t(`channel_${c}`)).join(', ') })}</span>
              : (
                <div>
                  <p className="u-m-0 u-fw-600">{t('validInvalidCount', { count: validation.issues.length })}</p>
                  {/* CB-G1 — one row per issue, each naming the section the
                      server pointed at, each a control that takes the reader
                      there. A jump is offered only for a field we can place;
                      an unrecognised field still shows its message. */}
                  <ul className="u-m-0 u-mt-1">
                    {validation.issues.map((i) => (
                      <li key={`${i.field}:${i.message}`}>
                        {SECTION_OF[i.field] ? (
                          <Button variant="link" onClick={() => jumpTo(i.field)}>
                            {t(`validSection_${SECTION_OF[i.field]!}`)}
                          </Button>
                        ) : <span className="u-fw-600">{i.field}</span>}
                        {': '}{i.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            {/* CMP-02 — findings that do not stop the brief: claims with no source
                to check them against. Shown under a valid result too, so "ready"
                never hides an unchecked claim. */}
            {validation.warnings && validation.warnings.length > 0 ? (
              <div className="u-mt-2" data-testid="brief-validation-warnings">
                <p className="u-m-0 u-fw-600">{t('validWarningsTitle', { count: validation.warnings.length })}</p>
                <ul className="u-m-0 u-mt-1">
                  {validation.warnings.map((w) => (
                    <li key={`${w.field}:${w.message}`}>
                      {SECTION_OF[w.field] ? (
                        <Button variant="link" onClick={() => jumpTo(w.field)}>
                          {t(`validSection_${SECTION_OF[w.field]!}`)}
                        </Button>
                      ) : <span className="u-fw-600">{w.field}</span>}
                      {': '}{w.message}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </Notice>
        </div>
      ) : null}

      {confirmable ? (
        <section className="surface-card u-mb-4" ref={sectionRefs.confirm} tabIndex={-1} aria-labelledby="brief-confirm-title">
          <h3 id="brief-confirm-title" className="u-mt-0 u-fs-16">{t('confirmBriefTitle')}</h3>
          <p className="muted u-mt-0">{t(brief.status === 'draft' ? 'confirmBriefHintDraft' : 'confirmBriefHint')}</p>
          <Button variant="primary" size="sm" disabled={confirming || busy} onClick={() => void confirmBrief()}>
            {confirming ? t('confirmBriefBusy') : t('confirmBrief')}
          </Button>
        </section>
      ) : null}

      {pendingKernelRunId ? (
        <Notice variant="info">{t('kernelPendingApproval')} <Link to={`/runs/${encodeURIComponent(pendingKernelRunId)}`}>{t('kernelPendingReview')}</Link></Notice>
      ) : null}
      {/* CMP-06 (ADR 1274) — the core message: shown, and written by hand as well as generated. */}
      {brief.kernel || !pendingKernelRunId ? (
        <CoreMessageCard
          brief={brief}
          stale={brief.kernelStale && !pendingKernelRunId ? <p className="u-fs-13 muted u-mt-0">{t('kernelStaleExplain')} <Button variant="link" onClick={() => void openStrategist('kernel')}>{strategistLabel}</Button></p> : null}
          staleAction={<Button variant="link" onClick={() => void openStrategist('kernel')}>{strategistLabel}</Button>}
          onSaved={async () => { await onChanged(); toast.success(t('kernelSavedToast')); }}
        />
      ) : null}

      <section className="surface-card u-mb-4" ref={sectionRefs.product} tabIndex={-1} onFocus={() => setActive('product')}>
        <h3 className="u-mt-0">{t('secProduct')}</h3>
        <TextareaField label={t('fieldObjective')} value={objective} rows={2} onChange={(e) => setObjective(e.target.value)} />
        <TextField label={t('fieldProductName')} value={productName} onChange={(e) => setProductName(e.target.value)} />
        <TextareaField label={t('fieldProductDescription')} value={productDescription} rows={2} onChange={(e) => setProductDescription(e.target.value)} />
        <TextField label={t('fieldIndustry')} value={industryVertical} onChange={(e) => setIndustryVertical(e.target.value)} />
        {/* CMP-02 — the stage this campaign speaks to; it overrides each persona's own. */}
        <SelectField label={t('fieldBriefBuyerStage')} help={t('fieldBriefBuyerStageHelp')} value={briefStage} onChange={(e) => setBriefStage(e.target.value as BuyerStage | '')}>
          <option value="">{t('briefBuyerStage_none')}</option>
          {BUYER_STAGES.map((s) => <option key={s} value={s}>{t(`buyerStage_${s}`)}</option>)}
        </SelectField>
        <ClientBrandSelect t={t} brands={brands} brandsState={brandsState} orgId={brief.orgId} brandId={brandId} onChange={setBrandId} />
        {/* ADR 1246 D7 — the brand is edited in the Library, not here. */}
        <p className="u-fs-13 muted u-mt-0">{t('brandHint')} <Link to="/brand">{t('editInLibrary')}</Link></p>
        {/* ADR 0351 P2 — grounding policy: strict makes generation FAIL rather
            than draft ungrounded when the KB has no coverage. */}
        <BriefKnowledgeField key={brief.orgId} orgId={brief.orgId} value={kbCollectionId} onChange={setKbCollectionId} />
        <SelectField label={t('fieldGroundingPolicy')} value={groundingPolicy} onChange={(e) => setGroundingPolicy(e.target.value as GroundingPolicy)}>
          <option value="best-effort">{t('groundingBestEffort')}</option>
          <option value="strict">{t('groundingStrict')}</option>
          <option value="off">{t('groundingOff')}</option>
        </SelectField>
        <p className="u-label-sm u-m-0">{t('groundingHint')}</p>
        {/* ADR 0355 P5 — competitor differentiation. */}
        <TextField label={t('fieldCompetitors')} value={competitors} onChange={(e) => setCompetitors(e.target.value)} placeholder={t('competitorsPlaceholder')} />
      </section>

      <section className="surface-card u-mb-4" ref={sectionRefs.audience} tabIndex={-1} onFocus={() => setActive('audience')}>
        <h3 className="u-mt-0">{t('secAudience')}</h3>
        {/* R2 CB-SP-6 — a failed personas read must not claim the org has none
            while the validator demands at least one. */}
        {personasReadFailed ? <p className="muted"><AlertIcon size={14} /> {t('personasLoadFailed')}</p>
          : orgPersonas.length === 0 ? <p className="muted">{t('noPersonasForOrg')}</p> : orgPersonas.map((p) => (
          <CheckboxField key={p.id} label={`${p.name}${p.role ? ` — ${p.role}` : ''}`} checked={personaIds.includes(p.id)} onChange={() => togglePersona(p.id)} />
        ))}
        {/* ADR 1246 D7 — add a persona without leaving the brief; it is ticked here. */}
        {addingPersona ? (
          <form className="brief-editor__persona-add" aria-label={t('addPersona')} onSubmit={(e) => { e.preventDefault(); void addPersona(); }}>
            <TextField label={t('fieldPersonaName')} value={newPersonaName} onChange={(e) => setNewPersonaName(e.target.value)} required />
            <TextField label={t('fieldRole')} value={newPersonaRole} onChange={(e) => setNewPersonaRole(e.target.value)} />
            <div className="action-bar u-flex u-gap-2">
              <Button type="submit" variant="primary" size="sm" disabled={personaBusy || !newPersonaName.trim()}>{t('addPersonaSubmit')}</Button>
              <Button variant="quiet" size="sm" onClick={() => setAddingPersona(false)}>{t('common:cancel')}</Button>
            </div>
          </form>
        ) : (
          <Button variant="secondary" size="sm" onClick={() => setAddingPersona(true)}><PlusIcon size={13} /> {t('addPersona')}</Button>
        )}
      </section>

      <section className="surface-card u-mb-4" ref={sectionRefs.channels} tabIndex={-1} onFocus={() => setActive('channels')}>
        <h3 className="u-mt-0">{t('secChannels')}</h3>
        {channels.map((c) => (
          <CheckboxField key={c.type} label={t(`channel_${c.type}`)} checked={c.enabled} onChange={() => toggleChannel(c.type)} />
        ))}
      </section>

      <section className="surface-card u-mb-4" ref={sectionRefs.messaging} tabIndex={-1} onFocus={() => setActive('messaging')}>
        <h3 className="u-mt-0">{t('secMessaging')}</h3>
        <TextareaField label={t('fieldValueProp')} value={valueProp} rows={2} maxLength={MESSAGING_PROSE_MAX} onChange={(e) => setValueProp(e.target.value)} />
        <TextareaField label={t('fieldProofPoints')} help={t('fieldProofPointsHelp')} value={proofPoints} rows={3} onChange={(e) => setProofPoints(e.target.value)} />
        <TextField label={t('fieldCtaStrategy')} value={ctaStrategy} maxLength={MESSAGING_PROSE_MAX} onChange={(e) => setCtaStrategy(e.target.value)} />
        <TextField label={t('fieldToneOverride')} help={t('fieldToneOverrideHelp')} value={toneOverride} maxLength={MESSAGING_PROSE_MAX} onChange={(e) => setToneOverride(e.target.value)} />
        <OfferFields value={offerForm} onChange={setOfferForm} />
      </section>

      <section className="surface-card u-mb-4" ref={sectionRefs.plan} tabIndex={-1} onFocus={() => setActive('plan')}>
        <h3 className="u-mt-0">{t('secPlan')}</h3>
        <p className="muted u-fs-13 u-mt-0">{t('secPlanHint')}</p>
        <TextField label={t('fieldBudgetTotal')} help={t('fieldBudgetTotalHelp')} value={budgetTotal} inputMode="decimal"
          error={budgetTotal.trim() !== '' && !(Number.isFinite(Number(budgetTotal)) && Number(budgetTotal) >= 0) ? t('fieldBudgetInvalid') : undefined}
          onChange={(e) => setBudgetTotal(e.target.value)} />
        <TextField label={t('fieldCurrency')} help={t('fieldCurrencyHelp')} value={currency} maxLength={3}
          error={currencyInvalid ? t('fieldCurrencyInvalid') : undefined}
          onChange={(e) => setCurrency(e.target.value)} />
        {brief.budget?.perChannel && Object.keys(brief.budget.perChannel).length ? (
          // R2 CB-SP-4/11 — per-channel allocations were invisible AND wiped by
          // a save that blanked the total; read-only until an editor exists.
          <p className="u-fs-13 muted">{t('budgetPerChannel', {
            lines: Object.entries(brief.budget.perChannel).map(([ch, m]) => `${t(`channel_${ch}`, { defaultValue: ch })}: ${brief.budget?.currency ? formatCurrencyMinor(m, brief.budget.currency) : minorToMajorString(m, undefined)}`).join(' · '),
          })}</p>
        ) : null}
        <TextField label={t('fieldUtmSource')} value={utmSource} onChange={(e) => setUtmSource(e.target.value)} />
        <TextField label={t('fieldUtmMedium')} value={utmMedium} onChange={(e) => setUtmMedium(e.target.value)} />
        <TextField label={t('fieldUtmCampaign')} help={t('fieldUtmCampaignHelp')} value={utmCampaign} onChange={(e) => setUtmCampaign(e.target.value)} />
        <TextField label={t('fieldUtmTerm')} value={utmTerm} onChange={(e) => setUtmTerm(e.target.value)} />
        <TextField label={t('fieldUtmContent')} value={utmContent} onChange={(e) => setUtmContent(e.target.value)} />
      </section>

      {/* ADR 0356 P7 — the Review step: what generation will actually use.
          A summary card over the sectioned editor (the stepper variant was
          deliberately traded for this — recorded in the ADR). */}
      <section className="surface-card u-mb-4" ref={sectionRefs.review} tabIndex={-1} onFocus={() => setActive('review')}>
        <h3 className="u-mt-0">{t('secReview')}</h3>
        <div className="u-flex u-gap-2 u-wrap">
          {/* Pending/failed catalogs cannot classify a saved brand binding. */}
          <span className={`chip ${brandsState === 'ready' && brandAvailable ? 'chip--success' : 'chip--muted'}`}>{brandsState === 'loading' ? t('common:loading') : brandsState === 'failed' ? t('reviewBrandUnknown') : brandId ? brandAvailable ? t('reviewBrandBound') : t('reviewBrandUnavailable') : t('reviewBrandMissing')}</span>
          <span className={`chip ${personaIds.length > 0 ? 'chip--success' : 'chip--muted'}`}>{personaIds.length > 0 ? t('reviewPersonas', { count: personaIds.length }) : t('reviewPersonasMissing')}</span>
          <span className={`chip ${brief.kbCollectionId ? 'chip--success' : 'chip--muted'}`}>{brief.kbCollectionId ? t('reviewKbBound') : t('reviewKbMissing')}</span>
          {/* CS-UX-4: the policy enum maps to its localized label — never raw. */}
          <span className="chip chip--muted">{t('reviewGrounding', { policy: t(groundingPolicy === 'strict' ? 'groundingStrict' : groundingPolicy === 'off' ? 'groundingOff' : 'groundingBestEffort') })}</span>
          {competitors.trim() ? <span className="chip chip--muted">{t('reviewCompetitors', { count: competitors.split(',').filter((c) => c.trim()).length })}</span> : null}
          {/* CMP-05 — generation states only the offer's terms; say whether there are any. */}
          <span className={`chip ${formToOffer(offerForm) ? 'chip--success' : 'chip--muted'}`}>{formToOffer(offerForm) ? t('reviewOfferSet') : t('reviewOfferMissing')}</span>
        </div>
        <p className="u-label-sm u-m-0">{t('reviewHint')}</p>
      </section>

      {/* ADR 1246 D7 — the draft's status, then Back/Next between sections. */}
      <div className="brief-editor__footer">
        <p className="u-fs-13 muted u-m-0" role="status">
          {autosave.state === 'saving' ? t('draftSaving')
            : autosave.state === 'saved' && autosave.at ? t('draftSavedAt', { when: formatDateTime(autosave.at) })
              : autosave.state === 'failed' ? t('draftSaveFailed')
                : dirty ? t('draftUnsaved') : t('draftNone')}
        </p>
        <div className="action-bar u-flex u-gap-2">
          {prevSection ? <Button variant="secondary" size="sm" onClick={() => goTo(prevSection)}><ArrowLeftIcon size={14} /> {t('sectionBack', { name: t(SECTION_LABEL[prevSection]) })}</Button> : null}
          {nextSection ? <Button variant="primary" size="sm" onClick={() => goTo(nextSection)}>{t('sectionNext', { name: t(SECTION_LABEL[nextSection]) })} <ArrowRightIcon size={14} /></Button> : null}
        </div>
      </div>
      </div>

      {/* ADR 1246 D7 — the Strategist beside the brief: the ONE chat
          (EmbeddedChatPanel, ADR 0073), loaded only when opened. */}
      <aside className="brief-editor__aside surface-card" aria-labelledby="brief-strategist-title">
        <p className="brief-editor__eyebrow u-m-0">{t('strategistAsideEyebrow')}</p>
        <h3 id="brief-strategist-title" className="u-mt-0 u-fs-16">{t('strategistAsideTitle')}</h3>
        <p className="muted u-mt-0">{t('strategistAsideBody')}</p>
        {strategistOpen ? (
          <Suspense fallback={<p className="muted">{t('common:loading')}</p>}>
            <EmbeddedChatPanel
              agentId={BRIEF_STRATEGIST_AGENT}
              contextLabel={t('strategistAsideContext', { name: brief.name })}
              onTurnSettled={() => void onChanged()}
              renderEmptyState={(_send, actions) => (
                <div className="u-flex u-flex-col u-gap-1">
                  <Button variant="quiet" className="u-text-left u-fs-13" onClick={() => actions.fill(t('strategistKernelDraft', { name: brief.name, briefId: brief.id, orgId: brief.orgId }))}>{t('strategistAsidePromptKernel')}</Button>
                  <Button variant="quiet" className="u-text-left u-fs-13" onClick={() => actions.fill(t('strategistResearchDraft', { name: brief.name, briefId: brief.id, orgId: brief.orgId }))}>{t('strategistAsidePromptResearch')}</Button>
                </div>
              )}
            />
          </Suspense>
        ) : (
          <Button variant="secondary" size="sm" onClick={() => setStrategistOpen(true)}>{t('strategistAsideOpen')}</Button>
        )}
        <p className="u-fs-13 muted u-mb-0">{t('strategistAsideFoot')}</p>
      </aside>
      </div>
      </TabPanel>
      )}
    </div>
  );
}
