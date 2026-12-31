/**
 * CMS + Page Builder (host-extension product feature — ADR 0009).
 *
 * ALWAYS-ON (ADR 0027 — the `cms` toggle is retired, so it must NOT gate on
 * useFeatureAccess: an absent id resolves to the OFF fallback and bricked every
 * fresh install; /browser 2026-07-03 finding). RBAC stays server-side. An org picker drives a page list + a
 * section-based editor (the core section set), the editorial workflow buttons
 * (the backend enforces who may approve/publish — a wrong-authority click
 * surfaces a 403 toast), and a live preview. Section images are Media-Library
 * tokens.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { scrollBehavior } from '../../ui/motion.js';
import { useTranslation } from 'react-i18next';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { formatDateTime } from '../../i18n/format.js';
import { Button } from '../../ui/Button.js';
import { SelectField } from '../../ui/Field.js';
import { PageHeader } from '../../ui/PageHeader.js';

import { confirm } from '../../ui/confirm.js';import { Notice } from '../../ui/Notice.js';
import { announce } from '../../ui/announce.js';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { stylesPath } from './stylesPath.js';
import { visitorsPath } from './simulatedVisitClient.js';
import { useCmsOrgAccess, useHereByRight } from './useCmsOrgAccess.js';
import { isNotTheirs, SiteNoAccess } from '../../orgs/SiteNoAccess.js';
import { Tabs, TabPanel } from '../../ui/Tabs.js';
import { StateCard } from '../../ui/StateCard.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { OrgSelectionState } from '../../ui/OrgSelectionState.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { IconButton } from '../../ui/IconButton.js';
import { Modal } from '../../ui/Modal.js';
import { toast } from '../../ui/toast.js';
import { ArrowLeftIcon, ClockIcon, CopyIcon, EyeIcon, FileTextIcon, GlobeIcon, LinkIcon, PackageIcon, MoreHorizontalIcon, PencilIcon, PlusIcon, RedoIcon, RotateCcwIcon, RotateCwIcon, SaveIcon, SearchIcon, ShieldIcon, SparklesIcon, TrashIcon, UndoIcon, XIcon, ListIcon, MessageSquareIcon } from '../../ui/icons/index.js';
import { Menu } from '../../ui/Menu.js';
import { ViewToggle, useViewMode } from '../../ui/ViewToggle.js';
import { PublicPreviewFrame } from './PublicPreviewFrame.js';
import { SitePreview } from './SitePreview.js';
import { DYNAMIC_VALUE_MAX, safeDynamicValue, scanDynamicText, type DynamicParam, type DynamicValues } from './dynamicText.js';
import { useConfirmDiscardUnsaved, useUnsavedChangesWarning } from '../../ui/useUnsavedChangesWarning.js';
import { RenderSections } from './SectionRenderer.js';
import { PageExperimentsPanel } from './PageExperimentsPanel.js';
import { PreviewDeviceContext } from './DeviceSettingsField.js';
import { localeLabel } from './contentLocale.js';
import { SectionFields, SectionsEditor } from './SectionsEditor.js';
import { AllSizes, SIZES, useRoomForAllSizes, type SizeDevice } from './AllSizes.js';
import { CmsCanvas, FollowingPage } from './CmsCanvas.js';
import { fieldAt, getField, setField, withoutDesign } from './cmsSectionFields.js';
import { DesignLock, useDesignPolicy } from './designPolicy.js';
import { AddToReleaseDialog, PageReleaseNotice, usePageRelease } from './PageRelease.js';
import { Components, componentsPath, useComponentsOf } from './componentClient.js';
import { offerRedirect } from './offerRedirect.js';
import { redirectsPath } from './redirectClient.js';
import { releasesPath } from './releaseParts.js';
import { DesignPolicySettings } from './DesignPolicySettings.js';
import type { CommitField, PickImage } from './InlineFields.js';
import { SectionPicker } from './SectionPicker.js';
import { PageTemplatePicker } from './PageTemplatePicker.js';
import { PageImportDialog } from './PageImportDialog.js';
import type { PageImportPictureResult, PageTemplate } from './cmsClient.js';
import { SectionAiBar } from './SectionAiBar.js';
import { PageAssistant, type PagePart } from './PageAssistant.js';
import { PageComments, type CommentableSection } from './PageComments.js';
import { usePageComments } from './usePageComments.js';
import { registerCommandSource } from '../../ui/commandContributions.js';
import { sectionLabel } from './sectionLabel.js';
import { sectionIdAt, sectionInFrame } from './frameSections.js';
import { isUnfinished } from './sectionNeeds.js';
import { KeptTexts, keptTexts, LimitNote, PAGE_TITLE_MAX, tooLong } from './TextLimits.js';
import { fieldName, lastKey } from '../cms-fields/fieldNames.js';
import { mergePage, type EDITABLE_FIELDS } from './mergePage.js';
import { AgentEditsNote } from './AgentEditsNote.js';
import { withoutStaleMarks } from './agentUndo.js';
import { PublishChecklist } from './PublishChecklist.js';
import { publishChecks } from './publishChecks.js';
import { useFormSectionStates } from './useFormSectionStates.js';
import { useRedirectsForChecks, useSitePagesForChecks } from './useSitePagesForChecks.js';
import { CmsLanguageSettings } from './CmsLanguageSettings.js';
import { A11yIssuesPanel } from '../../a11y/A11yIssuesPanel.js';
import { cmsPageToA11yModel, splitA11yRef } from './cmsA11y.js';
import { fillAltFromLibrary, libraryAltOf } from './altFromLibrary.js';
import { a11yCheckAnnouncement, a11yLocateAction, a11yRefPosition, a11ySharedUnreadOf } from './a11yLocation.js';
import { checkContentA11y, type A11yIssue } from '../../a11y/contentA11y.js';
import { diffSections, type SectionDiffEntry } from './sectionDiff.js';
import { resolveSharedRefs } from './resolveSharedRefs.js';
import { resolvePreviewSections } from './resolvePreviewLocale.js';
import { stageComposerDraft } from '../../chat/composerSeed.js';
import { MediaPickerDialog } from '../media/MediaPickerDialog.js';
import { withSizes } from '../media/imageSizes.js';
import { listAssets, uploadAsset } from '../media/mediaClient.js';
import { createLink, listLinks, revokeLink, sharedPageUrl, type ShareLink } from '../sharing/sharingClient.js';
import {
  assetUrl,
  cancelSchedule,
  cancelScheduleUnpublish,
  createPage,
  createSharedSection,
  deletePage,
  deleteSharedSection,
  getLanguageSettings,
  getMyLocaleGrant,
  getPage,
  getPageReview,
  type PageReview,
  listOrgs,
  listTranslatorOrgs,
  listPages,
  listSharedSectionPages,
  listSharedSections,
  listVersions,
  getVersion,
  restoreVersion, rollbackLiveVersion,
  openLiveDraft, publishLiveDraft, keepLiveDraft,
  savePage,
  schedulePublish,
  scheduleUnpublish,
  setLocalePublish,
  getTranslationStatus,
  confirmTranslationSource,
  type PageTranslationStatus,
  transition,
  translateSection,
  updateSharedSection,
  PAGE_STATUSES,
  SYSTEM_SITE_ORG,
  type CmsLocaleGrant,
  type LanguageSettings,
  type MediaAssetRef,
  type Org,
  type Page,
  type PageSiteNav,
  type PageStatus,
  type PageVersion,
  type PageVersionSummary,
  type Section,
  type SharedSection,
  type WorkflowAction,
  CmsApiError,
  cmsErrorInfo,
} from './cmsClient.js';
import { getSiteConfig, putSiteConfig, invalidateFrontPage, type SiteConfig } from '../site/siteConfigClient.js';
import { getSeo, putSeo, type PageSeo } from '../publishing/publishingClient.js';
import { PageMenuFields } from './PageMenuFields.js';
import { mergeSeo } from '../publishing/mergeSeo.js';
import { copyOwner, dropUnsavedCopy, forgetOldCopies, keepUnsavedCopy, keptWords, readUnsavedCopy, withKeptCopy, type UnsavedCopy } from './unsavedCopy.js';
import { refreshBackendSession, useBackendSession } from '../../auth/backendSession.js';
import { useStorageSubject } from '../../platform/useStorageSubject.js';
import { copyToClipboard } from '../../ui/copyToClipboard.js';
import './cmsEditor.css';

/** The CMS localizer agent (vendor.openwop-app.cms.agents) — the ADR 0058/0073 chat
 *  deep-link target ("no second chat system"). */
const CMS_LOCALIZER_AGENT = 'vendor.openwop-app.cms.agents.localizer';

/** The CMS content-editor agent (vendor.openwop-app.cms.agents C6) — reads a page, patches
 *  DRAFT sections, and can submit for review; publishing stays a human action.
 *  Same ADR 0058/0073 chat deep-link target. */
const CMS_CONTENT_EDITOR_AGENT = 'vendor.openwop-app.cms.agents.content-editor';
const A11Y_REVIEWER_AGENT = 'vendor.openwop-app.accessibility.agents.accessibility-reviewer'; // ADR 1100 D4


/** Status → the workflow actions to OFFER (authority is enforced server-side). */
const ACTIONS_FOR: Record<string, WorkflowAction[]> = {
  draft: ['submit', 'publish'],
  // ADR 0593 D3 (CMSAU-3) — `submit` is offered ON `in_review`, because that is
  // the stale-review 409's OWN remedy. The backend deliberately allows a
  // resubmit from `in_review` so an edited in-review page can RE-PIN its
  // approval (`TRANSITIONS.submit` + its CMS2-M1 note); the UI offered only
  // approve/reject, so once a page was edited under review, Approve 409'd
  // forever and the only exit was Reject — a real rejection event and lifecycle
  // webhook nobody intended. A gate whose remedy is unreachable is a gate with
  // no exit; the backend fixed the trap and the UI still set it.
  in_review: ['submit', 'approve', 'reject'],
  published: ['unpublish', 'archive'],
  archived: ['unpublish'],
};

/** The one action that moves a page forward, shown as the primary button. */
const PRIMARY_ACTION: Record<string, WorkflowAction | undefined> = { draft: 'publish', in_review: 'approve' };
/** Workflow actions with the primary one last (rightmost, nearest the eye's end). */
function orderedActions(status: string): WorkflowAction[] {
  const all = ACTIONS_FOR[status] ?? [];
  const primary = PRIMARY_ACTION[status];
  return [...all.filter((a) => a !== primary), ...all.filter((a) => a === primary)];
}

/** Public-preview viewport widths — check a page's responsive breakpoints
 *  without leaving the editor. `desktop` = the stage's full width. */
type PreviewDevice = SizeDevice | 'all';
const DEVICE_MAXW: Record<SizeDevice, string | undefined> = { desktop: undefined, tablet: '834px', mobile: '390px' };

/** Actions that pass through the review checklist before they run. */
const CHECKED_ACTIONS: ReadonlySet<WorkflowAction> = new Set<WorkflowAction>(['publish', 'approve', 'submit']);

/** How long a draft waits after the last edit before it saves itself. */
const AUTOSAVE_MS = 1500;
/** PAG-01 — how long after the last change the browser's own copy is written. */
const UNSAVED_COPY_MS = 1000;

/** Page status → a §5.3 chip variant (color is never the sole signal — the
 *  status word rides alongside). */
function statusChipClass(status: string): string {
  switch (status) {
    case 'published': return 'chip chip--success';
    case 'in_review': return 'chip chip--warning';
    case 'archived': return 'chip chip--muted';
    default: return 'chip chip--muted'; // draft
  }
}

/**
 * `translatorSurface` (ADR 0592 §2 / CMSLU-1) — the workspace-tier translator
 * mode: the SAME editor, narrowed to what an ADR 0205 D1 grant actually
 * permits (granted-locale overlays; base content read-only; no structure,
 * workflow, settings, or history affordances). Presentation only — the
 * server's grant narrowing stays the authority, so this mode can never widen
 * access; it only stops rendering controls that could only 403.
 */
/** ADR 0813 — the post facets (kind, category, byline) that differ from the
 *  loaded page. Sent only when changed, so a plain page save never stamps them. */
/** The editor's title/sections/tags/post facets diverge from the saved page.
 *  One predicate for the dirty guard and the save-before-transition step. */
function hasUnsavedEdits(cur: Page | null, base: Page | null): boolean {
  return cur !== null && base !== null &&
    (cur.title !== base.title ||
      cur.slug !== base.slug ||
      JSON.stringify(cur.sections) !== JSON.stringify(base.sections) ||
      JSON.stringify(cur.tags ?? []) !== JSON.stringify(base.tags ?? []) ||
      Object.keys(postFacetPatch(cur, base)).length > 0);
}

/** The parts of a page the editor changes: what undo and redo restore. */
type EditableContent = Pick<Page, (typeof EDITABLE_FIELDS)[number]>;
/** The server's answer to a save built on an older version of the search settings. */
const isStaleSeo = (e: unknown): boolean => e instanceof CmsApiError && e.details?.reason === 'stale_write';
/** The status a refused save found the page in, when that is why it was refused. */
const movedStatus = (e: unknown): PageStatus | undefined => (e instanceof CmsApiError && e.details?.reason === 'status_changed' ? PAGE_STATUSES.find((s) => s === e.details?.currentStatus) : undefined);
interface EditSnapshot { content: EditableContent; seo: PageSeo | null }
function editableContent(p: Page): EditableContent {
  // Optional fields are copied only when present (exactOptionalPropertyTypes).
  return {
    title: p.title, slug: p.slug, sections: p.sections,
    ...(p.tags !== undefined ? { tags: p.tags } : {}),
    ...(p.kind !== undefined ? { kind: p.kind } : {}),
    ...(p.category !== undefined ? { category: p.category } : {}),
    ...(p.authorId !== undefined ? { authorId: p.authorId } : {}),
    ...(p.siteNav !== undefined ? { siteNav: p.siteNav } : {}),
  };
}
/** A kept copy also changes the address, tags, menu or search settings, which a draft of a live page has no place for. */
const beyondWords = (kept: UnsavedCopy, page: Page): boolean => kept.seo !== null || hasUnsavedEdits({ ...withKeptCopy(page, kept), title: page.title, sections: page.sections }, page);
/** ADR 1356 correction — the live page changed after this draft was opened. */
const isLiveMoved = (e: unknown): boolean => e instanceof CmsApiError && e.details?.reason === 'live_moved';

/** Key order is not a change: the server returns the keys in its own order. */
const navKey = (p: Page | null): string => JSON.stringify(Object.entries(p?.siteNav ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Content compared for undo, normalized the way the server returns it (absent
 *  tags are [], absent facets null) and without section ids, which the server
 *  mints on save; so a save is never mistaken for an edit. */
const contentKey = (p: Page): string => JSON.stringify({
  title: p.title, slug: p.slug, tags: p.tags ?? [], kind: p.kind ?? 'page', category: p.category ?? null, authorId: p.authorId ?? null, siteNav: navKey(p),
  sections: p.sections.map(({ sectionId: _id, ...rest }) => rest),
});
/** Edits closer together than this undo as one step (a burst of typing). */
const UNDO_COALESCE_MS = 800;
const UNDO_LIMIT = 100;

/** The address as it is typed: the server's slug rules (lowercase letters,
 *  digits and single hyphens), minus its trim of a trailing hyphen, so the
 *  next word can still be typed. The server trims and de-duplicates on save. */
function typedSlug(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, 64);
}

function postFacetPatch(cur: Page, base: Page | null): { kind?: 'page' | 'post'; authorId?: string | null; category?: string | null; siteNav?: PageSiteNav | null } {
  const out: { kind?: 'page' | 'post'; authorId?: string | null; category?: string | null; siteNav?: PageSiteNav | null } = {};
  if ((cur.kind ?? 'page') !== (base?.kind ?? 'page')) out.kind = cur.kind ?? 'page';
  const curCat = (cur.category ?? '').trim();
  if (curCat !== (base?.category ?? '')) out.category = curCat === '' ? null : curCat;
  if ((cur.authorId ?? null) !== (base?.authorId ?? null)) out.authorId = cur.authorId ?? null;
  if (navKey(cur) !== navKey(base)) out.siteNav = cur.siteNav ?? null;
  return out;
}

/** The server refused to show it: they hold no right in that organization. */
const isRefusedRead = (e: unknown): boolean => e instanceof CmsApiError && e.status === 403;

/** ADR 1369 — the workflows that change or make several pages at once. */
const MANY_PAGE_CHAINS = [
  ['cms.launch-from-brief', 'manyPagesBrief'], ['cms.bulk-edit', 'manyPagesEdit'], ['cms.refresh-stale-pages', 'manyPagesRefresh'],
] as const;

/** A page that is not live shows readers nothing yet, so every undescribed picture on it is new. */
const NOT_LIVE: ReadonlySet<string> = new Set();

export function CmsPage({ translatorSurface = false }: { translatorSurface?: boolean } = {}): JSX.Element {
  // `comments` names the page's comment button; it is a lazy catalog, so load it here.
  const { t } = useTranslation(['cms', 'comments', 'cms-fields']);
  const nameSection = useCallback((s: Section): string => sectionLabel(s) || t(`sectionType_${s.type}`, { defaultValue: s.type }), [t]);
  const navigate = useNavigate();
  // ADR 1100 D4 — only the Reviewer link reads this; the CMS itself is always on (header).
  const a11yAccess = useFeatureAccess('accessibility');
  // PAG-12 — whether visits to public pages are counted. Unknown while the toggles
  // load or after they failed to: the checklist then says nothing about it.
  const inlineAccess = useFeatureAccess('cms-inline-editing'); // ADR 1364
  const releasesAccess = useFeatureAccess('cms-site-releases'); // ADR 1366
  const componentsAccess = useFeatureAccess('cms-components'); // ADR 1365
  const assistantAccess = useFeatureAccess('cms-page-assistant'); // ADR 1368
  const visitorsAccess = useFeatureAccess('cms-simulated-visitors'); // ADR 1377 item 20
  const [assistantOpen, setAssistantOpen] = useState(false);
  const assistantBtnRef = useRef<HTMLButtonElement>(null);
  const [pickedPart, setPickedPart] = useState<PagePart | null>(null);
  const analyticsAccess = useFeatureAccess('analytics');
  const domainsAccess = useFeatureAccess('custom-domains');
  // ADR 0064 — off: stored translations stay readable and editable, but the server refuses these actions.
  const localizationAccess = useFeatureAccess('cms-localization');
  const visitsMeasured = analyticsAccess.loading || analyticsAccess.resolutionFailed ? undefined : analyticsAccess.enabled;
  const { routeOrgId, routePageId } = useParams();
  const [urlParams, setUrlParams] = useSearchParams();
  const [orgId, setOrgId] = useState('');
  const [pages, setPages] = useState<Page[] | null>(null);
  const [selected, setSelected] = useState<Page | null>(null);
  // The loaded/last-saved page baseline — `selected` is edited in place, so it
  // diverges from this on edit and matches again on open / save / workflow
  // transition. UX CONT-6.
  const [savedPage, setSavedPage] = useState<Page | null>(null);
  const [assets, setAssets] = useState<MediaAssetRef[]>([]);
  const [settings, setSettings] = useState<LanguageSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [templatesOpen, setTemplatesOpen] = useState(false); // PAG-06: the library is read when this opens
  const [releaseDialog, setReleaseDialog] = useState(false);
  const [importOpen, setImportOpen] = useState(false); // ADR-1320 P2: bring in a page by its address
  const [busy, setBusy] = useState(false);
  // Page-list filters (ADR 0206 B3) — server-side narrowing.
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | PageStatus>('');
  const [tagFilter, setTagFilter] = useState('');
  // Preview fidelity (ADR 0206 B2): rough editor blocks vs the real public markup.
  // Collection landing view (grid default) + the detail view mode. Public is
  // the default detail view — you open a page and see the real rendered page;
  // switch to Editor to change it, Outline for the rough section blocks.
  const [view, setView] = useViewMode('cms', 'grid');
  // The page workspace: Edit shows the section list, the live page and the
  // settings panel; Preview shows the page alone. The selected section is the
  // one the settings panel edits, outlined on the page and marked in the list.
  const [modeAsked, setWorkspaceMode] = useState<'edit' | 'preview' | 'page'>('edit');
  // The one section open for editing in place on the Edit tab (null = none).
  const [editingSectionId, setEditingSectionId] = useState<string | null>(null);
  // Where the section picker will insert (an index into the sections), or null.
  const [insertAt, setInsertAt] = useState<number | null>(null);
  // The preview frame's document, so shortcuts and focus work inside the page.
  const [frameDoc, setFrameDoc] = useState<Document | null>(null);
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(null);
  // Autosave in flight (drafts only; see the autosave effect).
  const [saving, setSaving] = useState(false);
  // The workflow action waiting on the review checklist (ADR 0828 phase 3).
  const [pendingAction, setPendingAction] = useState<WorkflowAction | null>(null);
  const [previewDevice, setPreviewDevice] = useState<PreviewDevice>('desktop');
  const [sizeDevice, setSizeDevice] = useState<SizeDevice>('desktop');
  const roomForAll = useRoomForAllSizes();
  // The board gives Versions its own entry in the page header; it opens the
  // history (on the Page tab) instead of leaving it a closed block to find.
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyRef = useRef<HTMLDetailsElement | null>(null);
  // ADR 0592 §5 (CMSLU-5) — preview-in-locale: which locale the Public preview
  // resolves. '' = the base locale. Only locales from the org's configured set
  // are offered (fail-closed by construction).
  const [previewLocale, setPreviewLocale] = useState('');
  const [a11yIssues, setA11yIssues] = useState<A11yIssue[] | null>(null); // ADR 0363 P2
  const [a11yIncomplete, setA11yIncomplete] = useState(false); // ADR 1100 D3 — recorded with the result
  // Version history (ADR 0206 B1) — lazily loaded per open of the panel.
  const [versions, setVersions] = useState<PageVersionSummary[] | null>(null);
  const [versionsFailed, setVersionsFailed] = useState(false);
  const [diffVersion, setDiffVersion] = useState<PageVersion | null>(null);
  /** UXG-1112-14 — the history list carries no sections, so Compare reads the capture first. */
  const [comparingId, setComparingId] = useState<string | null>(null);
  // Tag draft input for the selected page.
  const [newTag, setNewTag] = useState('');
  // ADR 0592 §1 (CMSLU-3) — a stale save 409'd: the page changed under this
  // editor. Non-null renders the designed conflict state (reload vs explicit
  // overwrite); local edits are NEVER auto-discarded.
  const [saveConflict, setSaveConflict] = useState<{ currentVersion: number } | null>(null);
  /** The status the page got (live, in review, archived) while it was being written on here. */
  const [statusMoved, setStatusMoved] = useState<PageStatus | null>(null);
  // Search and social (the publishing feature's per-page SEO record), edited
  // on the Page tab and saved with the page. `seoFailed`: the read failed, so
  // the fields stay hidden rather than offering blanks that would overwrite it.
  const [seo, setSeo] = useState<PageSeo | null>(null);
  const [savedSeo, setSavedSeo] = useState<PageSeo | null>(null);
  const [seoFailed, setSeoFailed] = useState(false);
  /** The page being shown, one object per opening. A reply that belongs to another opening is
   *  dropped, so no page shows (or saves) another's content or search settings. `savedPage` /
   *  `savedSeo`: the reply to a save that was answered during this opening, newer than a read
   *  that began before it. `answered`: the page's own read came back, or failed. */
  const openingRef = useRef<{ orgId: string; pageId: string; answered?: boolean; savedPage?: Page; savedSeo?: PageSeo } | null>(null);
  /** Words typed on a live page before its draft opened, with the draft they go into. They wait
   *  here until the draft is shown with them, or another page opens. */
  const carriedRef = useRef<{ draft: Page; typed: Page } | null>(null);
  /** The live page whose kept copy went into this draft, and the person who kept it. The copy goes when the draft is stored,
   *  not when it opens. */
  const copyOwedRef = useRef<{ draftId: string; livePageId: string; who: string | null } | null>(null);
  /** The editor's state as last rendered, for a reply that lands after the page was reopened. */
  const latest = useRef({ selected, savedPage, savedSeo });
  latest.current = { selected, savedPage, savedSeo };
  /** What the server called each section that was new here, by the id it had until its first
   *  save. Somebody may be typing in one, or choosing its picture, when that save returns. */
  const givenIds = useRef(new Map<string, string>());
  const isSection = useCallback((id: string, asked: string): boolean => id === asked || givenIds.current.get(id) === asked || givenIds.current.get(asked) === id, []);
  const sectionKey = useCallback((id: string): string => { for (const [was, is] of givenIds.current) if (is === id) return was; return id; }, []);
  const noteIds = useCallback((sent: readonly Section[], saved: readonly Section[]): Map<string, string> => {
    const ids = new Map<string, string>();
    if (saved.length === sent.length) sent.forEach((x, i) => { const y = saved[i]; if (y && y.sectionId !== x.sectionId) ids.set(x.sectionId, y.sectionId); });
    for (const [was, is] of ids) givenIds.current.set(was, is);
    return ids;
  }, []);
  /** Words typed on the page that had no place left to go: kept until copied or dismissed. */
  const [strayWords, setStrayWords] = useState<{ pageId: string; section: string; words: string }[]>([]);
  // The search settings were saved elsewhere since they were read. Like `saveConflict`,
  // it pauses autosave until the person chooses.
  const [seoConflict, setSeoConflict] = useState(false);
  const seoDirty = seo !== null && savedSeo !== null && JSON.stringify(seo) !== JSON.stringify(savedSeo);
  // Media picker (ADR 0206 B4): resolver for the in-flight pick, if any.
  const [pickerResolve, setPickerResolve] = useState<((token: string | null) => void) | null>(null);
  // Shared sections (ADR 0204 C4): the org's list, and the one open in the edit modal.
  /** The stored language open in the shared-section editor; '' is the base text. */
  const [sharedLocale, setSharedLocale] = useState('');
  const [sharedSections, setSharedSections] = useState<SharedSection[]>([]);
  /** UX_UPGRADE-content R2 (CMS2-B5) — `listSharedSections` swallowed into `[]`
   *  told the editor FOUR lies at once, all of them "this section was deleted":
   *  the block read "Shared section no longer exists — remove or replace this
   *  block", Detach vanished (it needs the shared body to copy in), the ref
   *  block was DROPPED from both previews so the page rendered as if the header
   *  were already gone, and the shared-sections list disappeared. The obvious
   *  next action is Remove — which destroys a `ref` used on every page in the
   *  org, recoverable only through version history. The neighbouring
   *  `sharedImpactFailed` flag in this same file is the pattern. */
  const [sharedFailed, setSharedFailed] = useState(false);
  // ADR 1100 D3 — until the first shared-section read settles, references resolve
  // to nothing, and the accessibility check must not call them clean.
  const [sharedLoaded, setSharedLoaded] = useState(false);
  const [editShared, setEditShared] = useState<SharedSection | null>(null);
  const [sharedImpact, setSharedImpact] = useState<Array<{ pageId: string; title: string; status?: string; scheduledPublishAt?: string }> | null>(null);
  const [sharedImpactFailed, setSharedImpactFailed] = useState(false);
  // Preview links (ADR 0204 C3 — sharing composes the token lifecycle): links
  // for the selected page, lazily loaded per panel open.
  const [previewLinks, setPreviewLinks] = useState<ShareLink[] | null>(null);
  // A failed share-link read must not read as "No active preview links" —
  // an author could conclude a live link was revoked.
  const [previewLinksFailed, setPreviewLinksFailed] = useState(false);
  // Scheduled publish (ADR 0204 C2) — the datetime-local draft value.
  const [scheduleAt, setScheduleAt] = useState('');
  const [unpublishAt, setUnpublishAt] = useState('');
  // Front-page collapse (ADR 0027): the public homepage is a real CMS page in
  // the reserved system-site org, editable here by a super admin. `siteConfig`
  // resolves only for a super admin (the probe 403s otherwise), so its presence
  // gates the "Front page" scope + its on/off switch. Null ⇒ not a site admin
  // (or still probing) ⇒ the scope stays hidden.
  const [siteConfig, setSiteConfig] = useState<SiteConfig | null>(null);
  // Only a refusal says "not theirs"; a read that failed says nothing, and is offered again.
  const [siteAsked, setSiteAsked] = useState<'refused' | 'failed' | null>(null);
  const [siteAttempt, setSiteAttempt] = useState(0);
  const [siteBusy, setSiteBusy] = useState(false);
  const isSiteAdmin = siteConfig !== null;
  const isSystemScope = orgId === SYSTEM_SITE_ORG;
  // ADR 0836 (grade-ux H1) — the admin tier in THIS org, tri-state: hide a
  // control only when the answer is KNOWN to be no (see the hook).
  const { canAdmin, canWrite, canManage, canRun, translator } = useCmsOrgAccess(orgId, isSystemScope ? isSiteAdmin : null, !translatorSurface);
  const byRight = useHereByRight();
  const lookOnly = translator ? 'lookOnlyTranslator' : 'lookOnly';
  const knownNotAdmin = canAdmin === false;
  // ADR 1315 — a redirect is an administrator's to save (`redirectRoutes.ts`), so nobody else is offered one.
  const maySendOn = canManage !== false && !isSystemScope;
  // ADR 1377 item 8 — this person cannot save the open page: writing is not theirs, or the page
  // is past its draft and putting words before visitors is not. It is shown, not edited. A
  // translator's own limits are the translator surface's.
  const mayWrite = canWrite !== false;
  const readOnly = !translatorSurface && !!selected && (!mayWrite || (knownNotAdmin && selected.status !== 'draft'));
  const workspaceMode = readOnly && modeAsked === 'edit' ? 'preview' : modeAsked;
  // ADR 1365 D5 — hidden only when the answer is known to be no; the server decides.
  const designPolicy = useDesignPolicy(orgId);
  const designLocked = designPolicy.policy?.mayDesign === false;
  const structureLocked = designLocked && designPolicy.policy?.lockStructure === true;
  // Translator surface (ADR 0592 §2): the caller's OWN grant. undefined =
  // probing; null = no grant (honest empty state). A FAILED probe is its own
  // state — a failed read must never render as "you have no access"
  // (absence-is-a-claim).
  const [myGrant, setMyGrant] = useState<CmsLocaleGrant | null | undefined>(undefined);
  const [myGrantFailed, setMyGrantFailed] = useState(false);
  // ADR 0592 §6 (CMSLU-6) — a failed language-settings read is ITS OWN state:
  // without it the editor silently rendered monolingual (tabs gone, translate
  // gone) — a failed read presenting the positive claim "this org has no
  // translations".
  const [settingsFailed, setSettingsFailed] = useState(false);
  // The surface's index path — every internal navigation stays on-surface.
  const indexPath = translatorSurface ? '/cms/translate' : '/cms';

  // `.catch(() => setOrgs([]))` USED TO DEFEAT THE GUARD THIS PAGE ALREADY HAD.
  // The default-selection effect below bails on `orgs === null` precisely so it
  // waits for the probe to settle — and the catch made a FAILURE look settled.
  // For a site admin the consequence was invisible rather than loud: `pickerOrgs`
  // prepends the synthetic Front-page scope, so the picker was non-empty, an org
  // was auto-selected, the page rendered completely, and EVERY REAL WORKSPACE WAS
  // SILENTLY MISSING. No spinner, no empty state, no error — a healthy-looking
  // page showing a subset. The hook keeps `orgs` null on failure, which restores
  // the guard for free.
  const { orgs, orgsFailed, retry: retryOrgs } = useOrgSelection<Org>(translatorSurface ? listTranslatorOrgs : listOrgs);
  // `?org=`: the site a link named.
  const [params] = useSearchParams();
  const linkedOrg = params.get('org') ?? '';
  /** The organization of a page or a list that answered "not yours". */
  const [refusedOrg, setRefusedOrg] = useState('');

  useEffect(() => {
    // Probe the superadmin-gated site config; success ⇒ this caller may edit the
    // public front page, so surface it as a scope. A 403 or a failure hides it there.
    // The translator surface never offers the Front-page scope — skip the probe.
    if (translatorSurface) return;
    setSiteAsked(null);
    void getSiteConfig().then(setSiteConfig).catch((e: unknown) => {
      setSiteConfig(null);
      setSiteAsked(e instanceof Error && 'status' in e && e.status === 403 ? 'refused' : 'failed');
    });
  }, [translatorSurface, siteAttempt]);

  // ADR 0592 §2 — the translator surface's grant probe (self-scoped read).
  useEffect(() => {
    if (!translatorSurface || !orgId) return;
    let cancelled = false;
    setMyGrant(undefined); setMyGrantFailed(false);
    void getMyLocaleGrant(orgId)
      .then((g) => { if (!cancelled) setMyGrant(g); })
      .catch(() => { if (!cancelled) { setMyGrant(null); setMyGrantFailed(true); } });
    return () => { cancelled = true; };
  }, [translatorSurface, orgId]);

  // The scopes the picker offers: real workspaces + (for a site admin) the
  // reserved Front-page system scope, prepended.
  const frontPageScope: Org = { orgId: SYSTEM_SITE_ORG, name: t('frontPageScope') };
  const pickerOrgs: readonly Org[] = isSiteAdmin ? [frontPageScope, ...(orgs ?? [])] : (orgs ?? []);

  // Default the selection once both probes settle: prefer a real workspace, else
  // fall back to the Front-page scope (a superadmin with no orgs of their own).
  useEffect(() => {
    if (orgId || orgs === null || linkedOrg) return; // a site a link names is opened below, or refused
    const firstOrg = orgs[0];
    if (firstOrg) setOrgId(firstOrg.orgId);
    else if (isSiteAdmin) setOrgId(SYSTEM_SITE_ORG);
  }, [orgId, orgs, isSiteAdmin, linkedOrg]);
  const asked = routeOrgId ?? linkedOrg;
  const notTheirs = asked === SYSTEM_SITE_ORG ? siteAsked === 'refused' : isNotTheirs(asked, orgs) || (asked !== '' && refusedOrg === asked);
  const frontPageUnread = asked === SYSTEM_SITE_ORG && siteAsked === 'failed';
  const linkedIsListed = pickerOrgs.some((o) => o.orgId === linkedOrg);
  useEffect(() => {
    if (!linkedIsListed || routeOrgId) return;
    setOrgId(linkedOrg);
  }, [linkedOrg, linkedIsListed, routeOrgId]);

  const toggleSiteEnabled = useCallback(async (enabled: boolean) => {
    setSiteBusy(true);
    try {
      const next = await putSiteConfig({ enabled });
      setSiteConfig(next);
      invalidateFrontPage();
      toast.success(enabled ? t('frontPageEnabledOn') : t('frontPageEnabledOff'));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('frontPageToggleFailed'));
    } finally {
      setSiteBusy(false);
    }
  }, [t]);

  // ADR 0592 §6 (CMSLU-7) — the error surface prefers a LOCALIZED message for
  // known backend codes (grant denials rebuilt from details.grantedLocales;
  // the toggle-off 404 by code, not an English regex) and demotes to the raw
  // server message only when no mapping exists.
  const apiErrMsg = useCallback((e: unknown, fallback: string): string => {
    const info = cmsErrorInfo(e);
    if (info) return t(info.key, { ...(info.options ?? {}), defaultValue: fallback });
    return e instanceof Error && e.message ? e.message : fallback;
  }, [t]);

  const filterRef = useRef({ q, statusFilter, tagFilter });
  filterRef.current = { q, statusFilter, tagFilter };
  const loadPages = useCallback((org: string) => {
    const f = filterRef.current;
    void listPages(org, { ...(f.q ? { q: f.q } : {}), ...(f.tagFilter ? { tag: f.tagFilter } : {}), ...(f.statusFilter ? { status: f.statusFilter } : {}) })
      .then(setPages)
      .catch((e) => setError(e instanceof Error ? e.message : t('loadPagesFailed')));
  }, [t]);

  useEffect(() => {
    if (!orgId) return;
    // FP-1: guard against a stale org's responses landing after a fast org
    // switch and stomping the newer org's data. The cleanup flips `cancelled`,
    // so in-flight resolutions for the previous org are dropped.
    let cancelled = false;
    setPages(null); setSelected(null); setSavedPage(null); setError(null); setSettings(null); setVersions(null); setPreviewLocale('');
    setSharedSections([]); setPreviewLinks(null);
    void listPages(orgId).then((p) => { if (!cancelled) setPages(p); })
      .catch((e) => {
        if (cancelled) return;
        if (!translatorSurface && isRefusedRead(e)) setRefusedOrg(orgId);
        else setError(e instanceof Error ? e.message : t('loadPagesFailed'));
      });
    // The reserved system-site org has its own Media library too (ADR 0817: the
    // media routes admit a super admin there, as the CMS routes do), so the
    // public site's pages pick and upload images like any org's.
    void listAssets(orgId).then((a) => { if (!cancelled) setAssets(a); }).catch(() => { if (!cancelled) setAssets([]); });
    setSettingsFailed(false);
    void getLanguageSettings(orgId)
      .then((s) => { if (!cancelled) setSettings(s); })
      .catch(() => { if (!cancelled) { setSettings(null); setSettingsFailed(true); } });
    setSharedLoaded(false);
    void listSharedSections(orgId)
      .then((s) => { if (!cancelled) { setSharedSections(s); setSharedFailed(false); } })
      .catch(() => { if (!cancelled) { setSharedSections([]); setSharedFailed(true); } })
      .finally(() => { if (!cancelled) setSharedLoaded(true); });
    return () => { cancelled = true; };
  }, [orgId, translatorSurface, t]);

  // Re-query the list when a filter changes (debounced for the text input —
  // one request per pause, not per keystroke; rate-limit fan-out discipline).
  useEffect(() => {
    if (!orgId) return;
    const handle = setTimeout(() => loadPages(orgId), q || tagFilter ? 250 : 0);
    return () => clearTimeout(handle);
  }, [orgId, q, statusFilter, tagFilter, loadPages]);

  // Editor locale tabs (ADR 0064): [base, ...supported]. Empty/1-entry ⇒ no tabs.
  // Translator surface: tabs narrow to base (read-only) + the GRANTED locales
  // that are actually configured — a grant for an unconfigured locale renders
  // nothing (no lane delivers it; CMSL-7 rejects new ones at write).
  const locales = settings
    ? [settings.baseLocale, ...settings.supportedLocales.filter((l) => !translatorSurface || (myGrant?.locales ?? []).includes(l))]
    : [];
  const baseLocale = settings?.baseLocale ?? 'en';

  // ADR 0861 D6 — translation status of the SAVED page (missing / current /
  // OUTDATED / unknown per section × locale). Refetched whenever the saved
  // version moves, so it always describes what is stored, never unsaved edits.
  const [trStatus, setTrStatus] = useState<PageTranslationStatus | null>(null);
  // CMSL2UX-5 — a failed read is said, not hidden: no status is not "all current".
  const [trFailed, setTrFailed] = useState(false);
  const trPageId = savedPage?.pageId;
  const trVersion = savedPage?.version;
  const hasLocales = locales.length > 1;
  useEffect(() => {
    if (!trPageId || !hasLocales) { setTrStatus(null); setTrFailed(false); return; }
    let live = true;
    getTranslationStatus(orgId, trPageId)
      .then((st) => { if (live) { setTrStatus(st); setTrFailed(false); } })
      .catch(() => { if (live) { setTrStatus(null); setTrFailed(true); } }); // advisory — never blocks editing
    return () => { live = false; };
  }, [orgId, trPageId, trVersion, hasLocales]);
  // CMSL2UX-4 — language names, a counted noun, and only the locales this editor
  // works in (a translator's grant-filtered `locales`).
  const outdatedSummary = trStatus
    ? trStatus.locales
      .filter((l) => locales.includes(l) && (trStatus.counts[l]?.outdated ?? 0) > 0)
      .map((l) => t('translationOutdatedSummaryItem', { language: localeLabel(l), count: trStatus.counts[l]?.outdated ?? 0 }))
    : [];
  const confirmSource = useCallback(async (sectionId: string, locale: string): Promise<boolean> => {
    if (!selected || !savedPage) return false;
    // CMSL2UX-2 — the status describes the SAVED page; with unsaved edits a confirm
    // would race the autosave (or vouch for text the editor is still changing).
    if (hasUnsavedEdits(selected, savedPage)) {
      toast.info(t('confirmSourceSaveFirst'));
      return false;
    }
    try {
      // CMSL2UX-1 — pinned to the version this editor holds; a 409 means someone
      // else saved first, and the page is NOT adopted over their save.
      const p = await confirmTranslationSource(orgId, savedPage.pageId, sectionId, locale, savedPage.version);
      setSelected(p); setSavedPage(p); // no unsaved edits ⇒ the server page IS the editor's page
      toast.success(t('confirmSourceToast', { language: localeLabel(locale) }));
      return true;
    } catch (e) {
      toast.error(apiErrMsg(e, t('confirmSourceFailed')));
      return false;
    }
  }, [orgId, t, apiErrMsg, selected, savedPage]);

  const open = useCallback((pageId: string) => {
    // A page opens on the Section tab in Edit mode. Set here, when the open
    // starts, not in an effect keyed on the loaded page: that effect ran after
    // the page rendered and could undo a tab the person had already chosen.
    setWorkspaceMode('edit'); setEditingSectionId(null);
    setVersions(null); setHistoryOpen(false); // history reloads lazily for the newly opened page
    setSaveConflict(null); setSeoConflict(false); setStatusMoved(null); // a fresh load IS the reload-and-reapply baseline
    setReview(null); setReviewLoaded(false); setRejectNote(null);
    const opening: NonNullable<typeof openingRef.current> = { orgId, pageId };
    openingRef.current = opening;
    const isOpen = (): boolean => openingRef.current === opening;
    const carried = carriedRef.current?.draft.pageId === pageId ? carriedRef.current : null;
    if (!carried) carriedRef.current = null;
    if (copyOwedRef.current?.draftId !== pageId) copyOwedRef.current = null;
    const shown = getPage(orgId, pageId)
      .then((read) => {
        if (!isOpen()) return false;
        opening.answered = true;
        const p = opening.savedPage && opening.savedPage.version > read.version ? opening.savedPage : read;
        history.current.pageId = null; // Undo must not bring back what this load replaced
        // A draft somebody saved meanwhile is met by the usual save conflict.
        if (carried) {
          carriedRef.current = null;
          // The draft may be on the screen already, with words typed or saved since.
          const own = (page: Page) => (cur: Page | null): Page => (cur?.pageId === pageId ? cur : page);
          setSelected(own(carried.typed)); setSavedPage(own(carried.draft)); return true;
        }
        if (copyOwedRef.current?.draftId === pageId) copyOwedRef.current = null; // shown without the kept words: no save of it stores them
        setSelected(p); setSavedPage(p);
        return true;
      })
      .catch((e) => {
        opening.answered = true;
        if (isOpen() && !translatorSurface && isRefusedRead(e)) setRefusedOrg(orgId);
        else if (isOpen()) toast.error(apiErrMsg(e, t('openFailed')));
        return false;
      });
    setSeo(null); setSavedSeo(null); setSeoFailed(false);
    if (!translatorSurface) {
      // Applied after the page itself, so the page being left never shows these.
      void getSeo(orgId, pageId)
        .then(async (v) => {
          if (!(await shown) || !isOpen()) return;
          const loaded = opening.savedSeo ?? v ?? { noindex: false }; setSeo(loaded); setSavedSeo(loaded);
        })
        .catch(() => { if (isOpen()) setSeoFailed(true); });
    }
    // ADR 0593 D4 (CMSAU-5) — enrichment; a failure renders nothing.
    void getPageReview(orgId, pageId).then((r) => { if (isOpen()) { setReview(r); setReviewLoaded(true); } });
  }, [orgId, translatorSurface, t, apiErrMsg]);

  // The URL is the source of truth for WHICH page is open — deep-linkable +
  // back-button-addressable (/cms/p/:routeOrgId/:routePageId). Opening is a
  // navigation; in-place edits stay `setSelected`.
  const pagePath = useCallback((pageId: string) => `${translatorSurface ? '/cms/translate' : '/cms/p'}/${encodeURIComponent(orgId)}/${encodeURIComponent(pageId)}`, [orgId, translatorSurface]);
  const openPage = useCallback((pageId: string) => navigate(pagePath(pageId)), [navigate, pagePath]);
  // Route → scope: adopt the URL's org.
  useEffect(() => { if (routeOrgId && routeOrgId !== orgId) setOrgId(routeOrgId); }, [routeOrgId, orgId]);
  // Route → open/close: open the URL's page once its scope is active; a bare
  // /cms (no page param) closes the detail.
  useEffect(() => {
    if (routePageId) {
      // One opening per visit. The address changes a moment after `selected` when a draft or a new
      // page opens: the page being left is not read again, and an unanswered read is not started twice.
      // A page that was emptied (another language) is read again.
      const at = openingRef.current;
      if (orgId === routeOrgId && (at?.orgId !== orgId || at.pageId !== routePageId || (at.answered && !selected))) open(routePageId);
    } else {
      openingRef.current = null; // nothing is open: a reply still on its way is dropped
      if (selected) { setSelected(null); setSavedPage(null); }
    }
  }, [routePageId, routeOrgId, orgId, selected, open]);

  const loadVersions = useCallback((pageId: string) => {
    // "No published versions yet" is a claim about this page's history. A failed
    // read may not make it — an author seeing it could reasonably conclude their
    // publish history was lost.
    setVersionsFailed(false);
    void listVersions(orgId, pageId)
      // ADR 1290 — a one-change test version belongs to its test, not to the page's history.
      .then((vs) => { if (openingRef.current?.pageId === pageId) setVersions(vs.filter((v) => v.origin !== 'variant')); })
      .catch(() => { if (openingRef.current?.pageId === pageId) { setVersions([]); setVersionsFailed(true); } });
  }, [orgId]);

  // A slow read must not open one page's capture over another page the author moved to.
  const comparePageRef = useRef<string | null>(null);
  comparePageRef.current = selected?.pageId ?? null;
  // The busy button is disabled, which drops keyboard focus, so the dialog's own
  // restore lands on <body>. Closing the diff puts focus back on this button.
  const compareOpenerRef = useRef<HTMLElement | null>(null);
  const closeDiff = useCallback(() => {
    setDiffVersion(null);
    const opener = compareOpenerRef.current;
    requestAnimationFrame(() => { if (opener?.isConnected) opener.focus(); });
  }, []);
  const compareVersion = useCallback(async (versionId: string, opener: HTMLElement) => {
    const pageId = comparePageRef.current;
    if (!pageId) return;
    compareOpenerRef.current = opener;
    setComparingId(versionId);
    try {
      const full = await getVersion(orgId, pageId, versionId);
      if (comparePageRef.current === pageId) setDiffVersion(full);
    } catch {
      // The catalog line, not the server's English: a failed read has no reason worth showing.
      toast.error(t('historyDiffFailed'));
    } finally {
      setComparingId(null);
    }
  }, [orgId, t]);

  const restore = useCallback(async (versionId: string, versionNo: number) => {
    if (!selected) return;
    // ADR 0836 D8 — restoring a LIVE page takes it offline (it lands in draft);
    // say so before, not after.
    // (An archived page is already off the public site, so only `published` is
    // "live" here.) Taking a page down is the danger tier (DESIGN.md).
    const live = selected.status === 'published';
    if (!(await confirm({ title: t('restoreConfirmTitle', { version: versionNo }), body: t(live ? 'restoreConfirmBodyLive' : 'restoreConfirmBody'), confirmLabel: t('historyRestore'), ...(live ? { danger: true } : {}) }))) return;
    try {
      const p = await restoreVersion(orgId, selected.pageId, versionId, selected.version);
      setSelected(p); setSavedPage(p); loadPages(orgId); loadVersions(p.pageId);
      toast.success(t(live ? 'historyRestoredLive' : 'historyRestored', { version: versionNo }));
    } catch (e) {
      // ADR 0836 D8 — the restore is pinned to the version on screen.
      if (e instanceof CmsApiError && e.code === 'conflict' && !e.details?.gate) toast.error(t('restoreConflict'));
      else toast.error(apiErrMsg(e, t('actionFailed', { action: 'restore' })));
    }
  }, [orgId, selected, loadPages, loadVersions, t, apiErrMsg]);

  // ADR 1280 D1 — the version readers see. Only when the page's content IS its
  // published version: a page edited live before every live edit was kept can carry
  // a stale `publishedVersion`, and marking an older row "Live" would be false.
  const openHistory = useCallback((): void => {
    setWorkspaceMode('page');
    setHistoryOpen(true);
    // After the Page tab renders, bring the history into view.
    window.setTimeout(() => historyRef.current?.scrollIntoView?.({ block: 'start', behavior: scrollBehavior() }), 0);
  }, []);
  const liveVersion = selected?.status === 'published' && selected.publishedVersion === selected.version ? selected.version : undefined;

  // ADR 1280 D2 (PAG-07) — a live page goes back to a stored version and STAYS live
  // (restore takes it offline). The gate's refusal is its own message: the remedy is
  // restore-then-submit, which the server's English names but a toast should say in
  // the reader's language.
  const rollback = useCallback(async (versionId: string, versionNo: number) => {
    if (!selected || selected.status !== 'published') return;
    if (!(await confirm({ title: t('rollbackConfirmTitle', { version: versionNo }), body: t('rollbackConfirmBody', { version: versionNo }), confirmLabel: t('historyRollback') }))) return;
    try {
      const p = await rollbackLiveVersion(orgId, selected.pageId, versionId, selected.version);
      setSelected(p); setSavedPage(p); loadPages(orgId); loadVersions(p.pageId);
      toast.success(t('historyRolledBack', { version: versionNo }));
    } catch (e) {
      if (e instanceof CmsApiError && e.code === 'conflict' && e.details?.gate) toast.error(t('rollbackGated'));
      else if (e instanceof CmsApiError && e.code === 'conflict') toast.error(t('restoreConflict'));
      else toast.error(apiErrMsg(e, t('actionFailed', { action: 'rollback' })));
    }
  }, [orgId, selected, loadPages, loadVersions, t, apiErrMsg]);

  const create = useCallback(async () => {
    if (!newTitle.trim()) return;
    setBusy(true);
    try { const p = await createPage(orgId, newTitle.trim()); setNewTitle(''); loadPages(orgId); setSelected(p); setSavedPage(p); openPage(p.pageId); toast.success(t('pageCreated')); }
    catch (e) { toast.error(apiErrMsg(e, t('createFailed'))); } finally { setBusy(false); }
  }, [orgId, newTitle, loadPages, openPage, t, apiErrMsg]);

  // ADR-1320 P2 — the accepted import is a new DRAFT; open it like any other new page.
  const importCreated = useCallback((p: Page, pictures: PageImportPictureResult[]) => {
    setImportOpen(false); loadPages(orgId); setSelected(p); setSavedPage(p); openPage(p.pageId);
    const failed = pictures.filter((x) => x.status === 'failed').length;
    if (failed > 0) toast.warning(t('importCreatedSomePictures', { n: failed }));
    else toast.success(t('importCreated'));
  }, [orgId, loadPages, openPage, t]);

  // PAG-06 — a new DRAFT from a template, in one create (the server validates the
  // template's sections like any others). The typed title wins over the template's name.
  const createFromTemplate = useCallback(async (tpl: PageTemplate) => {
    setBusy(true);
    try {
      // ADR 1365 D5 — someone who may not design gets the template's words, plain.
      const sections = designLocked ? tpl.sections.map((s) => ({ ...s, data: withoutDesign(s.type, s.data) })) : tpl.sections;
      const p = await createPage(orgId, newTitle.trim() || tpl.name, sections);
      setNewTitle(''); setTemplatesOpen(false); loadPages(orgId); setSelected(p); setSavedPage(p); openPage(p.pageId); toast.success(t('templatesCreated', { name: tpl.name }));
    } catch (e) { toast.error(apiErrMsg(e, t('createFailed'))); } finally { setBusy(false); }
  }, [orgId, newTitle, designLocked, loadPages, openPage, t, apiErrMsg]);

  // Clone (ADR 0206) — a new draft page seeded with the source's sections + tags
  // (create is title-only, so copy the content in a follow-up save), then open it.
  // The copy's name must fit too; one that does not keeps the name it copies.
  const copyTitle = (title: string, from: string): string => (title.length > PAGE_TITLE_MAX ? from : title);
  const clone = useCallback(async (src: Page) => {
    setBusy(true);
    try {
      const created = await createPage(orgId, copyTitle(t('cloneTitle', { title: src.title }), src.title));
      const copied = await savePage(orgId, created.pageId, { sections: src.sections, tags: src.tags ?? [], expectedVersion: created.version });
      loadPages(orgId); setSelected(copied); setSavedPage(copied); openPage(copied.pageId); toast.success(t('pageCloned'));
    } catch (e) { toast.error(apiErrMsg(e, t('createFailed'))); } finally { setBusy(false); }
  }, [orgId, loadPages, openPage, t, apiErrMsg]);

  // Words that are stored already, on this page or in a shared section put on it, may stay as they are.
  const kept = useMemo(() => keptTexts([...(savedPage?.sections ?? []), ...sharedSections]), [savedPage, sharedSections]);
  /** Shows the status a refused save found the page in, which stops the autosave: from here on
   *  saving is a choice. A page that went back to being a draft just goes on saving itself. */
  const adoptStatus = useCallback((pageId: string, status: PageStatus | undefined): boolean => {
    if (!status) return false;
    const withStatus = (p: Page | null): Page | null => (p?.pageId === pageId ? { ...p, status } : p);
    setSelected(withStatus); setSavedPage(withStatus);
    setStatusMoved(status === 'draft' ? null : status); loadPages(orgId);
    return true;
  }, [orgId, loadPages]);
  /** A save was stored: a live page's kept words that went into this draft are safe now. */
  const settleCopy = useCallback((pageId: string): void => {
    const owed = copyOwedRef.current;
    if (owed?.draftId !== pageId) return;
    copyOwedRef.current = null; dropUnsavedCopy(owed.who, orgId, owed.livePageId);
  }, [orgId]);
  const save = useCallback(async (opts?: { silent?: boolean }): Promise<boolean> => {
    if (!selected) return false;
    // ADR 1377 item 27 — the server would refuse it, and says so only in English.
    const long = selected.sections.find((s) => tooLong(s, kept));
    if (long || (selected.title.trim().length > PAGE_TITLE_MAX && selected.title !== savedPage?.title)) {
      if (!opts?.silent) toast.error(long ? t('saveTooLong', { section: nameSection(long), field: fieldName(t, lastKey(tooLong(long, kept)?.path ?? '')) }) : t('saveTitleTooLong', { max: PAGE_TITLE_MAX }));
      return false;
    }
    // ADR 0836 D3 — a save by anyone but an admin cancels a pending scheduled
    // publish. Ask first (autosave is off on such a page, so this is the only
    // way in); an admin's save keeps (re-pins) it.
    if (selected.scheduledPublishAt && canAdmin !== true && !translatorSurface && hasUnsavedEdits(selected, savedPage)) {
      if (!(await confirm({
        title: t('scheduleCancelConfirmTitle'),
        body: t('scheduledEditWarning', { at: formatDateTime(selected.scheduledPublishAt) }),
        confirmLabel: t('scheduleCancelConfirmAction'),
      }))) return false;
    }
    setBusy(true); setSaving(true);
    let pageWritten = false;
    // While this save is in flight the page may be left, or left and opened again. `now` is the
    // opening its reply belongs to: null when another page is open, and then nothing on screen changes.
    const opening = openingRef.current;
    const now = (): typeof opening => (openingRef.current?.orgId === orgId && openingRef.current.pageId === selected.pageId ? openingRef.current : null);
    try {
      // ADR 0592 §1 — ALWAYS pinned on the editor lane. `selected.version` is
      // only ever written by server merges (save/open/transition/schedule/
      // locale-state), so it is the loaded baseline, not a local edit.
      // Review F1 (ADR 0592 §Corrections) — the D1 guard refuses a grant-
      // holder on the PRESENCE of title/tags (not on change), so the
      // translator surface sends sections + the pin ONLY. The full-editor
      // payload is unchanged.
      // The page record saves when it changed, or on an explicit Save with
      // nothing else to save (the version check doubles as a refresh).
      if (hasUnsavedEdits(selected, savedPage) || !seoDirty) {
      const saved = await savePage(orgId, selected.pageId, translatorSurface
        ? { sections: selected.sections, expectedVersion: selected.version, expectedStatus: selected.status }
        : { title: selected.title, sections: selected.sections, tags: selected.tags ?? [], ...postFacetPatch(selected, savedPage), ...(selected.slug !== savedPage?.slug ? { slug: selected.slug } : {}), expectedVersion: selected.version, expectedStatus: selected.status });
      settleCopy(selected.pageId);
      // Keep edits typed while the save was in flight: adopt the server's
      // version and timestamps, and the saved content only if nothing changed.
      // A new section is sent with a `new:` id and the server mints its
      // permanent `sec:` id. Map the sent ids to the saved ones (same order and
      // count) so the selection, and edits typed while this save was in flight,
      // follow the section instead of losing it.
      const idMap = noteIds(selected.sections, saved.sections);
      const remap = (list: Section[]): Section[] => (idMap.size === 0 ? list : list.map((x) => { const id = idMap.get(x.sectionId); return id ? { ...x, sectionId: id } : x; }));
      // ADR 0836 D3 — the server owns the schedule fields: a save by someone
      // without publish authority cancels a pending scheduled publish, and an
      // admin's save re-pins it. Adopt them even when local edits are kept.
      const adoptSchedule = (p: Page): Page => {
        const out: Page = { ...p };
        if (saved.scheduledPublishAt) out.scheduledPublishAt = saved.scheduledPublishAt; else delete out.scheduledPublishAt;
        if (saved.scheduledPublishVersion !== undefined) out.scheduledPublishVersion = saved.scheduledPublishVersion; else delete out.scheduledPublishVersion;
        if (saved.scheduledUnpublishAt) out.scheduledUnpublishAt = saved.scheduledUnpublishAt; else delete out.scheduledUnpublishAt;
        return out;
      };
      const reopened = now();
      if (reopened && reopened !== opening) {
        // Opened again meanwhile, perhaps from a read older than this save. Edits made since
        // are carried over; if they touch what this save changed, the editor keeps its older
        // version, so its next save is refused and offers both.
        reopened.savedPage = saved;
        const { selected: cur, savedPage: base } = latest.current;
        if (cur?.pageId === selected.pageId && base && base.version < saved.version) {
          const merged = mergePage(cur, base, saved);
          if (merged.both.length === 0) { setSelected(merged.value); setSavedPage(saved); }
        }
      } else if (reopened) {
      setSelected((cur) => (cur?.pageId !== selected.pageId ? cur : hasUnsavedEdits(cur, selected) ? adoptSchedule({ ...cur, sections: remap(cur.sections), version: saved.version, updatedAt: saved.updatedAt }) : saved));
      if (savedPage?.scheduledPublishAt && !saved.scheduledPublishAt) toast.warning(t('scheduleCancelledByEdit'), 0);
      if (idMap.size > 0) {
        setSelectedSectionId((id) => (id ? idMap.get(id) ?? id : id));
        setEditingSectionId((id) => (id ? idMap.get(id) ?? id : id));
      }
      setSavedPage((cur) => (cur?.pageId !== selected.pageId ? cur : saved)); setSaveConflict(null); setStatusMoved(null);
      }
      loadPages(orgId);
      pageWritten = true;
      if (!opts?.silent && savedPage?.scheduledPublishAt && saved.scheduledPublishAt && saved.scheduledPublishVersion !== savedPage.scheduledPublishVersion) {
        toast.info(t('scheduleKeptOnEdit', { at: formatDateTime(saved.scheduledPublishAt) }));
      }
      }
      if (!translatorSurface && seoDirty && seo) {
        const sent = seo;
        let stored: PageSeo;
        try {
          stored = await putSeo(orgId, selected.pageId, sent, savedSeo?.etag, selected.status);
        } catch (e) {
          if (isStaleSeo(e) && now() === opening) { setSeoConflict(true); return false; }
          // The page content above DID save; say exactly what did not.
          if (pageWritten && !movedStatus(e)) { toast.error(t('seoNotSaved', { reason: apiErrMsg(e, t('saveFailed')) })); return false; }
          throw e;
        }
        const shownNow = now();
        if (shownNow) {
          shownNow.savedSeo = stored;
          // What was typed since: compared with what was sent or, after a reopening, with what that one loaded.
          const base = shownNow === opening ? sent : latest.current.savedSeo;
          if (base) { // null: its read is still on its way, and will show `stored`
            setSavedSeo(stored); setSeoConflict(false);
            setSeo((cur) => (cur ? mergeSeo(cur, base, stored).value : stored));
          }
        }
      }
      if (!opts?.silent) toast.success(t('pageSaved'));
      return true;
    } catch (e) {
      // ADR 0836 — only a VERSION conflict opens the reload/overwrite banner. A
      // gate 409 (`details.gate`, e.g. an SEO save on a gated live page) is a
      // refusal: overwriting would hit the same gate, so it is a toast.
      if (e instanceof CmsApiError && e.code === 'conflict' && typeof e.details?.currentVersion === 'number' && !e.details?.gate && now() === opening) {
        // Somebody else saved first. Where the two did not touch the same thing both are kept,
        // and nothing is sent: the person sees the page with the other changes before it saves.
        const theirs = await getPage(orgId, selected.pageId).catch(() => null);
        if (now() !== opening) return false;
        const { selected: cur, savedPage: was } = latest.current;
        const merged = theirs && was && cur?.pageId === theirs.pageId ? mergePage(cur, was, theirs) : null;
        const moved = adoptStatus(selected.pageId, movedStatus(e) && (theirs?.status ?? movedStatus(e)));
        if (merged && merged.both.length === 0) {
          if (!moved || (!pageWritten && was?.version !== theirs?.version)) {
            history.current.pageId = null; // Undo must not take the other person's changes out
            toast.info(t('saveMerged'));
          }
          setSelected(merged.value); setSavedPage(theirs); loadPages(orgId);
          return false;
        }
        if (moved && e.details.currentVersion === was?.version) return false;
        setSaveConflict({ currentVersion: e.details.currentVersion });
      } else {
        toast.error(apiErrMsg(e, t('saveFailed')));
      }
      return false;
    } finally { setBusy(false); setSaving(false); }
  }, [orgId, selected, savedPage, seo, savedSeo?.etag, seoDirty, translatorSurface, canAdmin, loadPages, adoptStatus, settleCopy, noteIds, t, apiErrMsg, nameSection, kept]);

  // ADR 1368 D3 — the page as saved after a suggestion was accepted. What was typed while
  // that ran is kept; where both changed one thing, the next save asks which to keep.
  const adoptAccepted = useCallback((next: Page) => {
    const { selected: cur, savedPage: was } = latest.current;
    if (cur?.pageId !== next.pageId) return;
    const merged = mergePage(cur, was, next);
    if (merged.both.length > 0) return;
    setSelected(merged.value); setSavedPage(next); loadPages(orgId);
  }, [orgId, loadPages]);

  // What a person chose: the section open in its editor, else the last place clicked on the
  // page. `selectedSectionId` alone is not a choice, because a page opens on its first section.
  const chosenId = editingSectionId ?? pickedPart?.sectionId;
  const chosenPart = chosenId && selected?.sections.some((x) => x.sectionId === chosenId)
    ? (pickedPart?.sectionId === chosenId ? pickedPart : { sectionId: chosenId })
    : null;

  // Conflict recovery (ADR 0592 §1): reload THEIR version (discarding local
  // edits, confirmed), or explicitly OVERWRITE with mine — which refetches the
  // fresh version and resends with a fresh pin (the lane stays preconditioned;
  // a pinless resend would reopen the silent-clobber hole this closes).
  const conflictReload = useCallback(async () => {
    if (!selected) return;
    if (!(await confirm({ title: t('ui:unsavedLeaveTitle'), body: t('ui:unsavedLeaveBody'), danger: true, confirmLabel: t('ui:unsavedLeaveConfirm') }))) return;
    open(selected.pageId);
  }, [selected, open, t]);
  const conflictOverwrite = useCallback(async () => {
    if (!selected) return;
    if (!(await confirm({ title: t('saveConflictOverwriteConfirmTitle'), body: t('saveConflictOverwriteConfirmBody'), danger: true, confirmLabel: t('saveConflictOverwrite') }))) return;
    setBusy(true);
    try {
      const fresh = await getPage(orgId, selected.pageId);
      const saved = await savePage(orgId, selected.pageId, translatorSurface
        ? { sections: selected.sections, expectedVersion: fresh.version, expectedStatus: selected.status }
        : { title: selected.title, sections: selected.sections, tags: selected.tags ?? [], ...postFacetPatch(selected, fresh), ...(selected.slug !== fresh.slug ? { slug: selected.slug } : {}), expectedVersion: fresh.version, expectedStatus: selected.status });
      settleCopy(selected.pageId); noteIds(selected.sections, saved.sections);
      setSelected(saved); setSavedPage(saved); setSaveConflict(null); setStatusMoved(null); loadPages(orgId); toast.success(t('pageSaved'));
    } catch (e) { if (!adoptStatus(selected.pageId, movedStatus(e))) toast.error(apiErrMsg(e, t('saveFailed'))); } finally { setBusy(false); }
  }, [orgId, selected, translatorSurface, loadPages, adoptStatus, settleCopy, noteIds, t, apiErrMsg]);

  // The same two choices for the search settings. Both read the newer record; Overwrite puts
  // only the fields changed here on top of it.
  const seoConflictResolve = useCallback(async (choice: 'reload' | 'overwrite') => {
    const opening = openingRef.current;
    if (!selected || !seo) return;
    if (!(await confirm(choice === 'reload'
      ? { title: t('ui:unsavedLeaveTitle'), body: t('ui:unsavedLeaveBody'), danger: true, confirmLabel: t('ui:unsavedLeaveConfirm') }
      : { title: t('saveConflictOverwriteConfirmTitle'), body: t('seoConflictOverwriteBody'), danger: true, confirmLabel: t('saveConflictOverwrite') }))) return;
    setBusy(true);
    try {
      const fresh = await getSeo(orgId, selected.pageId);
      let next: PageSeo = fresh ?? { noindex: false };
      if (choice === 'overwrite') next = await putSeo(orgId, selected.pageId, mergeSeo(seo, savedSeo, next).value, fresh?.etag, selected.status);
      if (openingRef.current !== opening) return;
      history.current.pageId = null; // Undo must not bring back what this replaced
      const settled = next;
      setSeo((cur) => (cur && choice === 'overwrite' ? mergeSeo(cur, seo, settled).value : settled)); setSavedSeo(settled); setSeoConflict(false);
      if (choice === 'overwrite') toast.success(t('pageSaved'));
    } catch (e) { if (!adoptStatus(selected.pageId, movedStatus(e))) toast.error(apiErrMsg(e, t('saveFailed'))); } finally { setBusy(false); }
  }, [orgId, selected, seo, savedSeo, adoptStatus, t, apiErrMsg]);

  // ADR 0593 D4 (CMSAU-5) — the SUBMITTER's feedback loop. A rejected page read
  // `draft`, indistinguishable from never-submitted, with the reviewer's reason
  // rendered nowhere. `review` is enrichment: absent ⇒ no claim is made.
  const [review, setReview] = useState<PageReview | null>(null);
  // ADR 0859 D4 (UX grade CMSA2UX-6) — until the review has loaded we cannot tell a
  // submitter from another approver, so Approve is held back rather than flashed.
  const [reviewLoaded, setReviewLoaded] = useState(false);
  const [rejectNote, setRejectNote] = useState<string | null>(null);
  /** F7(4) — where focus returns when the reason step closes. */
  const rejectBtnRef = useRef<HTMLButtonElement | null>(null);

  /** ADR 1356 correction — a 409 `live_moved`: the live page changed after this draft
   *  was opened. Says so, and on a clear yes keeps the draft over the version the
   *  refusal named. Returns the kept draft, or null when the person stepped back. */
  const keepOverLive = useCallback(async (e: unknown, draftId: string): Promise<Page | null> => {
    const details = e instanceof CmsApiError ? e.details : undefined;
    if (details?.reason !== 'live_moved' || typeof details.liveVersion !== 'number') return null;
    if (!(await confirm({ title: t('draftLiveMovedTitle'), body: t('draftLiveMovedBody'), danger: true, confirmLabel: t('draftLiveMovedKeep') }))) return null;
    const kept = await keepLiveDraft(orgId, draftId, details.liveVersion);
    setSelected(kept); setSavedPage(kept);
    return kept;
  }, [orgId, t]);

  const runAction = useCallback(async (action: WorkflowAction, note?: string): Promise<boolean> => {
    if (!selected) return false;
    // A transition acts on the SAVED page and its reply replaced the editor
    // state, so Publish/Submit with unsaved edits published the old content
    // and silently dropped the edits. Save first; a failed save (conflict,
    // validation) stops the transition with the save's own message.
    if ((hasUnsavedEdits(selected, savedPage) || seoDirty) && !(await save())) return false;
    // ADR 0592 §9 (CMSLU-14) — submit can run up to 20 synchronous provider
    // calls; the workflow buttons disable while in flight (no double-submit).
    setBusy(true);
    try {
      const p = await transition(orgId, selected.pageId, action, note).catch(async (e: unknown) => {
        // The author's choice belongs to submit. An approver cannot make it for them.
        if (action !== 'submit' || !isLiveMoved(e)) throw e;
        return (await keepOverLive(e, selected.pageId)) ? transition(orgId, selected.pageId, action, note) : null;
      });
      if (!p) return false;
      setSelected(p); setSavedPage(p); loadPages(orgId);
      void getPageReview(orgId, p.pageId).then(setReview);
      // A transition can capture a snapshot — refresh an already-open History
      // panel in place (setting null would strand it on a skeleton).
      if (versions !== null) loadVersions(p.pageId);
      // ADR 0593 (CMSAU-8) — the LOCALIZED status word. This interpolated the
      // raw enum ("Página in_review.") in every non-English locale, two lines
      // below the `status_*` keys that already existed and went unused.
      toast.success(t('pageStatusChanged', { status: t(`status_${p.status}`) }));
      // ADR 0064 amendment — surface the AI-drafted overlay counts a submit produced.
      if (p.autoTranslated) {
        const total = Object.values(p.autoTranslated).reduce((a, b) => a + b, 0);
        toast.success(t('autoTranslatedToast', { count: total, locales: Object.keys(p.autoTranslated).join(', ') }));
      }
      // ADR 0592 §9 (CMSL-5) — a capped/errored/invalid sweep is DISCLOSED:
      // "8 drafts added" must not silently mean "…and the rest were skipped".
      if (p.autoTranslateDegraded) {
        const d = p.autoTranslateDegraded;
        const parts: string[] = [];
        if (d.capped) parts.push(t('autoTranslateCapped'));
        if (d.errored) parts.push(t('autoTranslateErrored'));
        if (d.timedOut) parts.push(t('autoTranslateTimedOut'));
        if (d.invalid) parts.push(t('autoTranslateInvalid', { count: d.invalid }));
        if (d.conflict) parts.push(t('autoTranslateConflict'));
        if (parts.length > 0) toast.error(t('autoTranslateDegradedToast', { reasons: parts.join(' · ') }));
      }
      if (selected.status === 'published' && p.status !== 'published' && maySendOn) await offerRedirect(orgId, selected, navigate); // ADR 1315
      return true;
    }
    catch (e) {
      toast.error(action === 'approve' && isLiveMoved(e) ? t('draftLiveMovedReview') : apiErrMsg(e, t('actionFailed', { action })));
      // ADR 0859 D4 — a refused decide (e.g. separation of duties decided elsewhere)
      // re-reads the review, so a control the server refuses does not stay offered.
      if (action === 'approve' || action === 'reject') void getPageReview(orgId, selected.pageId).then(setReview);
      return false;
    }
    finally { setBusy(false); }
  }, [orgId, selected, savedPage, seoDirty, save, versions, loadPages, loadVersions, keepOverLive, apiErrMsg, t, maySendOn, navigate]);

  // ADR 0206 B4 — one in-flight pick at a time; the dialog resolves a token or null.
  const pickMedia = useCallback((): Promise<string | null> => {
    return new Promise<string | null>((resolve) => { setPickerResolve(() => resolve); });
  }, []);
  // ADR 1100 D2 — the picked asset replaces its row in `assets` (or joins it, for a
  // fresh upload), so the alt filled from the library is the asset's CURRENT one,
  // not the one loaded with the page.
  // The editor's onChange reads the description through `libraryAlt` at CALL
  // time, and the Browse button calls it right after the pick, before React has
  // re-rendered — so the ref is updated here, synchronously, not in an effect.
  const assetsRef = useRef<MediaAssetRef[]>(assets);
  assetsRef.current = assets;
  const upsertPickedAsset = useCallback((asset: MediaAssetRef) => {
    const cur = assetsRef.current;
    const next = cur.some((a) => a.assetId === asset.assetId) ? cur.map((a) => (a.assetId === asset.assetId ? asset : a)) : [...cur, asset];
    assetsRef.current = next;
    setAssets(next);
  }, []);
  const libraryAlt = useCallback((token: string) => libraryAltOf(assetsRef.current, token), []);

  // ── Shared sections (ADR 0204 C4) ──
  const reloadShared = useCallback(() => {
    void listSharedSections(orgId)
      .then((s) => { setSharedSections(s); setSharedFailed(false); })
      .catch(() => { setSharedSections([]); setSharedFailed(true); })
      .finally(() => setSharedLoaded(true));
  }, [orgId]);

  const saveAsShared = useCallback(async (section: Section) => {
    if (!selected) return;
    try {
      const name = `${selected.title} · ${section.type}`;
      await createSharedSection(orgId, { name, type: section.type, data: section.data, ...(section.localizations ? { localizations: section.localizations } : {}) });
      reloadShared();
      toast.success(t('sharedCreated', { name }));
    } catch (e) { toast.error(apiErrMsg(e, t('sharedCreateFailed'))); }
  }, [orgId, selected, reloadShared, t, apiErrMsg]);

  const openSharedEditor = useCallback((shared: SharedSection, locale?: string) => {
    setSharedLocale(locale ?? '');
    setEditShared(shared);
    setSharedImpact(null);
    setSharedImpactFailed(false);
    // `[]` on failure did TWO harmful things: it told the author this shared
    // section is used on no pages, and — because the save confirmation is gated
    // on `impact.length > 0` — it silently REMOVED the "this will change N
    // pages" guardrail from a fan-out edit.
    void listSharedSectionPages(orgId, shared.sharedSectionId)
      .then(setSharedImpact)
      .catch(() => { setSharedImpact([]); setSharedImpactFailed(true); });
  }, [orgId]);

  const saveShared = useCallback(async () => {
    if (!editShared) return;
    const long = tooLong(editShared, kept);
    if (long || (editShared.name.trim().length > PAGE_TITLE_MAX && editShared.name !== sharedSections.find((s) => s.sharedSectionId === editShared.sharedSectionId)?.name)) {
      toast.error(long ? t('saveTooLong', { section: editShared.name, field: fieldName(t, lastKey(long.path)) }) : t('sharedNameTooLong', { max: PAGE_TITLE_MAX }));
      return;
    }
    const impact = sharedImpact ?? [];
    // Confirm when we KNOW it fans out, and also when we could not find out —
    // an unknown blast radius is a reason to ask, not a reason to skip asking.
    if (sharedImpactFailed) {
      if (!(await confirm({
        title: t('sharedSaveUnknownImpactTitle'),
        body: t('sharedSaveUnknownImpactBody'),
        confirmLabel: t('common:save'),
        danger: true,
      }))) return;
    } else if (impact.length > 0 && !(await confirm({
      title: t('sharedSaveConfirmTitle', { count: impact.length }),
      body: impact.map((p) => p.title).join(' · '),
      confirmLabel: t('common:save'),
    }))) return;
    try {
      await updateSharedSection(orgId, editShared.sharedSectionId, { name: editShared.name, data: editShared.data, ...(editShared.localizations ? { localizations: editShared.localizations } : {}) });
      setEditShared(null);
      reloadShared();
      toast.success(t('sharedSaved'));
    } catch (e) { toast.error(apiErrMsg(e, t('sharedSaveFailed'))); }
  }, [orgId, editShared, sharedImpact, sharedImpactFailed, sharedSections, kept, reloadShared, t, apiErrMsg]);

  const removeShared = useCallback(async (shared: SharedSection) => {
    if (!(await confirm({ title: t('sharedDeleteConfirm', { name: shared.name }), body: t('common:cannotBeUndone'), danger: true, confirmLabel: t('common:delete') }))) return;
    try {
      await deleteSharedSection(orgId, shared.sharedSectionId);
      reloadShared();
    } catch (e) { toast.error(apiErrMsg(e, t('sharedDeleteFailed'))); }
  }, [orgId, reloadShared, t, apiErrMsg]);

  // ── Preview links (ADR 0204 C3 — sharing owns the token lifecycle) ──
  const loadPreviewLinks = useCallback((pageId: string) => {
    setPreviewLinksFailed(false);
    void listLinks(orgId)
      .then((links) => setPreviewLinks(links.filter((l) => l.resourceType === 'cms_page' && l.resourceId === pageId && !l.revoked)))
      .catch(() => { setPreviewLinksFailed(true); setPreviewLinks([]); });
  }, [orgId]);

  const createPreviewLink = useCallback(async () => {
    if (!selected) return;
    try {
      const link = await createLink(orgId, { resourceType: 'cms_page', resourceId: selected.pageId, label: t('previewLinkLabel', { title: selected.title }), expiresInDays: 7 });
      loadPreviewLinks(selected.pageId);
      await copyToClipboard(sharedPageUrl(link.token), null);
      toast.success(t('previewLinkCreated'));
    } catch (e) {
      // The sharing toggle OFF surfaces as a 404 — explain instead of a bare error.
      toast.error(e instanceof Error && /404/.test(e.message) ? t('previewNeedsSharing') : e instanceof Error ? e.message : t('previewLinkFailed'));
    }
  }, [orgId, selected, loadPreviewLinks, t]);

  // ── Scheduled publish (ADR 0204 C2) ──
  // Schedule writes only touch the schedule fields — MERGE the server result
  // into local state so unsaved title/section/tag edits survive (review
  // finding: replacing `selected` wholesale discarded dirty edits).
  const applyScheduleResult = useCallback((server: Page) => {
    const merge = (prev: Page | null): Page => {
      if (!prev) return server;
      const next: Page = { ...prev, version: server.version, updatedAt: server.updatedAt };
      if (server.scheduledPublishAt) next.scheduledPublishAt = server.scheduledPublishAt;
      else delete next.scheduledPublishAt;
      if (server.scheduledUnpublishAt) next.scheduledUnpublishAt = server.scheduledUnpublishAt;
      else delete next.scheduledUnpublishAt;
      return next;
    };
    setSavedPage(merge);
    setSelected(merge);
  }, []);

  const schedule = useCallback(async () => {
    if (!selected || !scheduleAt) return;
    try {
      const p = await schedulePublish(orgId, selected.pageId, new Date(scheduleAt).toISOString());
      applyScheduleResult(p); setScheduleAt('');
      const at = formatDateTime(p.scheduledPublishAt ?? '');
      // The time stands either way; what would stop the page is said while there is time to finish it.
      const left = p.blockers?.length ? cmsErrorInfo(new CmsApiError('', 'validation_error', 422, { reason: 'publish_blocked', blockers: p.blockers })) : null;
      if (left) toast.warning(t('scheduleSetBlocked', { at, what: t(left.key, left.options ?? {}) }), 0); else toast.success(t('scheduleSet', { at }));
    } catch (e) { toast.error(apiErrMsg(e, t('scheduleFailed'))); }
  }, [orgId, selected, scheduleAt, applyScheduleResult, t, apiErrMsg]);

  const unschedule = useCallback(async () => {
    if (!selected) return;
    try {
      const p = await cancelSchedule(orgId, selected.pageId);
      applyScheduleResult(p);
      toast.success(t('scheduleCleared'));
    } catch (e) { toast.error(apiErrMsg(e, t('scheduleFailed'))); }
  }, [orgId, selected, applyScheduleResult, t, apiErrMsg]);

  // ── Scheduled unpublish (ADR 0204 C2b — embargo end) ──
  const doScheduleUnpublish = useCallback(async () => {
    if (!selected || !unpublishAt) return;
    try {
      const p = await scheduleUnpublish(orgId, selected.pageId, new Date(unpublishAt).toISOString());
      applyScheduleResult(p); setUnpublishAt('');
      toast.success(t('scheduleUnpublishSet', { at: formatDateTime(p.scheduledUnpublishAt ?? '') }));
    } catch (e) { toast.error(apiErrMsg(e, t('scheduleFailed'))); }
  }, [orgId, selected, unpublishAt, applyScheduleResult, t, apiErrMsg]);

  const doCancelScheduleUnpublish = useCallback(async () => {
    if (!selected) return;
    try {
      const p = await cancelScheduleUnpublish(orgId, selected.pageId);
      applyScheduleResult(p);
      toast.success(t('scheduleUnpublishCleared'));
    } catch (e) { toast.error(apiErrMsg(e, t('scheduleFailed'))); }
  }, [orgId, selected, applyScheduleResult, t, apiErrMsg]);

  // ADR 0748 correction (2026-09-27) — deleting a page that is not a draft takes
  // live content down, which the server reserves for admins (like unpublish).
  // The UI offers the action to everyone, as it does publish/unpublish (authority
  // is enforced server-side), but it SAYS so before and after: the confirm names
  // the consequence for a live page, and an editor's 403 explains the remedy
  // instead of a generic "no permission".
  const remove = useCallback(async (p: Pick<Page, 'pageId' | 'title' | 'status' | 'slug' | 'kind'>) => {
    // A list read before the page went live says "draft": the server refuses the delete that was
    // asked for a draft, and it is asked again with what is true now.
    for (let status = p.status; ;) {
      const live = status !== 'draft';
      if (!(await confirm({ title: t('deletePageConfirm', { name: p.title }), body: live ? t('deleteLivePageBody') : t('common:cannotBeUndone'), danger: true, confirmLabel: t('common:delete') }))) return;
      try {
        await deletePage(orgId, p.pageId, status);
        if (selected?.pageId === p.pageId) { setSelected(null); setSavedPage(null); navigate(indexPath); }
        loadPages(orgId);
        if (status === 'published' && maySendOn) await offerRedirect(orgId, p, navigate); // ADR 1315
        return;
      } catch (e) {
        const moved = movedStatus(e);
        if (moved && moved !== status) {
          if (selected?.pageId === p.pageId) adoptStatus(p.pageId, moved); else loadPages(orgId);
          if (moved === 'draft' || !knownNotAdmin) { status = moved; continue; }
          toast.error(t('deleteLivePageForbidden')); return;
        }
        toast.error(live && (e as { code?: unknown } | null)?.code === 'forbidden_scope' ? t('deleteLivePageForbidden') : apiErrMsg(e, t('deleteFailed')));
        return;
      }
    }
  }, [orgId, selected, loadPages, navigate, adoptStatus, knownNotAdmin, t, apiErrMsg, indexPath, maySendOn]);

  // Dirty while the editor's title/sections diverge from the loaded/saved page.
  // Workflow transitions replace both `selected` and `savedPage`, so a status
  // change is never "unsaved". UX CONT-6.
  const dirty = hasUnsavedEdits(selected, savedPage) || seoDirty;

  // ADR 1356 (PAG-07) — draft changes beside the live page. "Edit as draft" opens
  // (or returns) the live page's one draft; visitors keep the live page while it is
  // edited. "Publish changes" writes the draft into the live page, which stays live;
  // under the approval gate the draft is submitted instead, and approval publishes it.
  const liveTitleOfDraft = selected?.draftOf ? (pages ?? []).find((p) => p.pageId === selected.draftOf)?.title ?? '' : '';
  // `kept`: the changes this browser kept for the live page go in, instead of what is typed.
  const editAsDraft = useCallback(async (kept?: UnsavedCopy) => {
    if (!selected || selected.status !== 'published' || selected.draftOf) return;
    // The address, tags and search settings belong to the live page; its draft has none to
    // carry them. Compared with the words left out.
    if (!kept && (seoDirty || (savedPage && hasUnsavedEdits({ ...selected, title: savedPage.title, sections: savedPage.sections }, savedPage)))) { toast.error(t('draftSeoFirst')); return; }
    setBusy(true);
    try {
      const d = await openLiveDraft(orgId, selected.pageId);
      // Words typed before choosing the draft go into it. A draft somebody already changed
      // keeps its own, so the person stays here with what they typed.
      const words = kept ? { ...selected, title: kept.content.title, sections: kept.content.sections } : selected;
      const typed = hasUnsavedEdits(words, savedPage);
      const stored = typed && d.title === words.title && JSON.stringify(d.sections) === JSON.stringify(words.sections);
      if (typed && !stored && savedPage && hasUnsavedEdits({ ...savedPage, title: d.title, sections: d.sections }, savedPage)) { loadPages(orgId); toast.error(t('draftHasOtherEdits')); return; }
      const shown = typed ? { ...d, title: words.title, sections: words.sections } : d;
      if (typed) carriedRef.current = { draft: d, typed: shown };
      // What a draft has no place for stays kept with the live page.
      if (typed && !(kept && beyondWords(kept, selected))) {
        copyOwedRef.current = { draftId: d.pageId, livePageId: selected.pageId, who: opened.current.who };
        if (stored) settleCopy(d.pageId);
      }
      loadPages(orgId); setSelected(shown); setSavedPage(d); openPage(d.pageId);
    } catch (e) { toast.error(apiErrMsg(e, t('draftOpenFailed'))); }
    finally { setBusy(false); }
  }, [orgId, selected, savedPage, seoDirty, loadPages, openPage, settleCopy, t, apiErrMsg]);
  const publishDraft = useCallback(async () => {
    if (!selected?.draftOf) return;
    if (dirty) { toast.error(t('draftSaveFirst')); return; }
    if (!(await confirm({ title: t('draftPublishConfirmTitle'), body: t('draftPublishConfirmBody', { title: liveTitleOfDraft }), confirmLabel: t('draftPublish') }))) return;
    setBusy(true);
    try {
      const done = await publishLiveDraft(orgId, selected.pageId, selected.version).catch(async (e: unknown) => {
        if (!isLiveMoved(e)) throw e;
        const kept = await keepOverLive(e, selected.pageId);
        return kept ? publishLiveDraft(orgId, kept.pageId, kept.version) : null;
      });
      if (!done) return;
      const { draftKept, ...live } = done;
      loadPages(orgId); setSelected(live); setSavedPage(live); openPage(live.pageId);
      // It asks for something, so it stays until dismissed.
      if (draftKept) toast.warning(t('draftPublishedKept'), 0);
      else toast.success(t('draftPublished'));
    } catch (e) {
      const reason = e instanceof CmsApiError ? e.details?.reason : undefined;
      if (e instanceof CmsApiError && e.code === 'conflict' && e.details?.gate) toast.error(t('draftPublishGated'));
      else if (reason === 'live_page_gone') toast.error(t('draftLiveGone'));
      else if (e instanceof CmsApiError && e.code === 'conflict') toast.error(t('restoreConflict'));
      else toast.error(apiErrMsg(e, t('draftPublishFailed')));
    } finally { setBusy(false); }
  }, [orgId, selected, dirty, liveTitleOfDraft, loadPages, openPage, keepOverLive, t, apiErrMsg]);
  useUnsavedChangesWarning(dirty);
  // ADR 0592 §6 (CMSLU-2) — the IN-APP half of the dirty guard: the exits THIS
  // page renders ("Back to pages", the org picker) confirm before discarding.
  // The sidebar/browser-back path stays uncovered by design (no data router →
  // no useBlocker; the hook's docblock owns that disclosure), and tab-close
  // keeps the beforeunload prompt above.
  const confirmDiscardAsk = useConfirmDiscardUnsaved(dirty);

  // ── PAG-01 — unsaved changes are kept in this browser ──
  // A copy of the editor's content is written while there are unsaved changes, and
  // removed when they are saved or deliberately discarded. Reopening the page offers
  // it; nothing reaches the page until Save. Not on the translator surface (its
  // edits are overlays this copy does not hold).
  // Whose copy it is. Fixed when the page is opened: should somebody else sign in while it
  // is open, what is on screen is not kept as theirs, and nothing of the first is offered.
  const authSubject = useStorageSubject();
  const who = copyOwner(useBackendSession(), authSubject);
  const [offered, setOffered] = useState<{ who: string; copy: UnsavedCopy } | null>(null);
  const recovery = offered && offered.who === who ? offered.copy : null;
  const opened = useRef<{ page: string | null; who: string | null }>({ page: null, who: null });
  const hadUnsaved = useRef(false);
  const selectedPageId = selected?.pageId ?? null;
  useEffect(() => {
    if (opened.current.page !== selectedPageId) {
      opened.current = { page: selectedPageId, who: null };
      hadUnsaved.current = false;
      setOffered(null);
    }
    if (!who || opened.current.who !== null) return;
    opened.current.who = who;
    if (!selectedPageId || !selected || translatorSurface) return;
    forgetOldCopies(Date.now());
    const copy = readUnsavedCopy(who, orgId, selectedPageId, Date.now());
    // A copy that says what the page already says is nothing to offer.
    const differs = copy !== null && (copy.seo !== null || JSON.stringify(copy.content) !== JSON.stringify(editableContent(selected)));
    if (copy && !differs) dropUnsavedCopy(who, orgId, selectedPageId);
    setOffered(differs ? { who, copy } : null);
  }, [selectedPageId, selected, orgId, translatorSurface, who]);
  // Nobody known while a page is open: ask again (a returning person's session is bound after
  // the first look, and one read may have failed), when the page opens and when editing starts.
  const nobodyKnown = who === null;
  const authSettled = authSubject.status !== 'pending';
  useEffect(() => {
    if (selectedPageId && nobodyKnown && authSettled) void refreshBackendSession();
  }, [selectedPageId, nobodyKnown, authSettled, dirty]);
  useEffect(() => {
    if (!selected || !savedPage || translatorSurface || !who || opened.current.who !== who) return undefined;
    if (!dirty) {
      // Saved, or reloaded: the copy has done its job.
      if (hadUnsaved.current) { hadUnsaved.current = false; dropUnsavedCopy(who, orgId, selected.pageId); }
      return undefined;
    }
    hadUnsaved.current = true;
    // An unanswered offer is older work: new edits do not overwrite it.
    if (recovery) return undefined;
    const handle = setTimeout(() => {
      keepUnsavedCopy(who, orgId, selected.pageId, { baseVersion: savedPage.version, content: editableContent(selected), seo: seoDirty ? seo : null, seoBase: seoDirty ? savedSeo : null }, Date.now());
    }, UNSAVED_COPY_MS);
    return () => clearTimeout(handle);
  }, [dirty, selected, savedPage, seo, savedSeo, seoDirty, orgId, translatorSurface, recovery, who]);
  const restoreRecovery = useCallback(() => {
    if (!recovery) return;
    setSelected((cur) => (cur ? withKeptCopy(cur, recovery) : cur));
    // Only the search fields this person changed: the record may have been saved since.
    const kept = recovery.seo;
    if (kept) setSeo((cur) => (cur ? mergeSeo(kept, recovery.seoBase ?? null, cur).value : cur));
    setOffered(null);
  }, [recovery]);
  /** The kept search changes touch a field that was saved since they were made. */
  const recoverySeoOlder = !!recovery?.seo && savedSeo !== null && recovery.seoBase?.etag !== savedSeo.etag
    && mergeSeo(recovery.seo, recovery.seoBase ?? null, savedSeo).both.length > 0;
  /** The kept search changes can be put back only once the current record was read. */
  const recoveryWaits = !!recovery?.seo && savedSeo === null;
  /** On a page shown and not edited: the kept words may go into its draft. */
  const keptFitsDraft = !!recovery && !!selected && mayWrite && selected.status === 'published' && !selected.draftOf
    && (recovery.content.title !== selected.title || JSON.stringify(recovery.content.sections) !== JSON.stringify(selected.sections));
  const discardRecovery = useCallback(() => {
    if (selectedPageId) dropUnsavedCopy(who, orgId, selectedPageId);
    setOffered(null);
  }, [orgId, selectedPageId, who]);
  /** Leaving with unsaved changes, confirmed: the person chose to lose them, so the
   *  browser's copy goes too. */
  const confirmDiscard = useCallback(async (): Promise<boolean> => {
    const ok = await confirmDiscardAsk();
    if (ok && dirty && selectedPageId) {
      hadUnsaved.current = false;
      if (opened.current.who === who) dropUnsavedCopy(who, orgId, selectedPageId); // never somebody else's
    }
    return ok;
  }, [confirmDiscardAsk, dirty, orgId, selectedPageId, who]);
  const leaveTo = (to: string): void => { void confirmDiscard().then((ok) => { if (ok) navigate(to); }); };
  // The parts of the site beside its pages: buttons in the header, and rows in the ⌘K search.
  const places = [
    ...(domainsAccess.enabled && !translatorSurface && orgId && !notTheirs && !isSystemScope ? [{ to: stylesPath(orgId), label: t('siteStylesLink') }] : []),
    ...(componentsAccess.enabled && !translatorSurface && orgId && !notTheirs ? [{ to: componentsPath(orgId), label: t('componentsTitle') }] : []),
    ...(releasesAccess.enabled && !translatorSurface && !isSystemScope && orgId && !notTheirs ? [{ to: releasesPath(orgId), label: t('releasesTitle') }] : []),
    ...(!translatorSurface && !isSystemScope && orgId && !notTheirs ? [{ to: redirectsPath(orgId), label: t('redirectsTitle') }] : []),
  ];
  const siteTitle = t(byRight ? 'nav:websiteLabel' : 'headerTitle');
  const leaveRef = useRef(leaveTo);
  leaveRef.current = leaveTo;
  const placesKey = JSON.stringify(places);
  useEffect(() => registerCommandSource('cms', () => [
    ...(JSON.parse(placesKey) as typeof places).map((p) => ({ id: `cms-${p.to}`, label: p.label, hint: siteTitle, group: siteTitle, icon: FileTextIcon, run: () => leaveRef.current(p.to) })),
    ...(pages ?? []).filter((p) => !p.draftOf).map((p) => ({
      id: `cms-page-${p.pageId}`, label: p.title, hint: `/${p.slug}`, group: t('cmdkPagesGroup'), icon: FileTextIcon, onSearch: true as const,
      run: () => leaveRef.current(pagePath(p.pageId)),
    })),
  ]), [pages, placesKey, pagePath, siteTitle, t]);

  // ── Page workspace: section selection and structure ──
  // Keep a valid selection: the first section when the page opens, the
  // neighbour when the selected one is removed, none on an empty page. An
  // editor whose section is gone closes.
  useEffect(() => {
    if (!selected) { if (selectedSectionId !== null) setSelectedSectionId(null); return; }
    if (editingSectionId && !selected.sections.some((x) => x.sectionId === editingSectionId)) setEditingSectionId(null);
    if (selectedSectionId && selected.sections.some((x) => x.sectionId === selectedSectionId)) return;
    setSelectedSectionId(selected.sections[0]?.sectionId ?? null);
  }, [selected, selectedSectionId, editingSectionId]);

  const sectionIdsKey = (selected?.sections ?? []).map((s) => s.sectionId).join('\n');
  /** A section's element inside the preview frame (attribute comparison, no
   *  selector escaping). */
  const sectionNode = useCallback((sectionId: string): HTMLElement | null => (
    frameDoc ? sectionInFrame(frameDoc, sectionId) : null
  ), [frameDoc]);
  // ADR 1368 D2 — the text last chosen on the page, for the assistant beside it.
  useEffect(() => {
    if (!frameDoc || !assistantOpen) return undefined;
    const onPick = (e: Event): void => {
      const at = e.target as Element | null;
      const sectionId = sectionIdAt(at, sectionIdsKey.split('\n'));
      if (!sectionId) return;
      setSelectedSectionId(sectionId);
      setPickedPart({ sectionId, path: at?.closest('[data-cms-field]')?.getAttribute('data-cms-field') ?? undefined });
    };
    frameDoc.addEventListener('focusin', onPick);
    frameDoc.addEventListener('click', onPick);
    return () => { frameDoc.removeEventListener('focusin', onPick); frameDoc.removeEventListener('click', onPick); };
  }, [frameDoc, assistantOpen, sectionIdsKey]);
  /** Open a section for editing in place, on the Edit tab. */
  const [openLocale, setOpenLocale] = useState<string | undefined>(undefined);
  const selectSection = useCallback((sectionId: string, locale?: string) => {
    setOpenLocale(locale); setSelectedSectionId(sectionId); setEditingSectionId(sectionId); setWorkspaceMode('edit');
  }, []);
  /** Close the open editor and return focus to that section's Edit button. */
  const closeEditor = useCallback(() => {
    const id = editingSectionId;
    setEditingSectionId(null);
    if (id) setTimeout(() => sectionNode(id)?.querySelector<HTMLElement>('[data-edit-for]')?.focus(), 0);
  }, [editingSectionId, sectionNode]);
  /** The Sections menu: scroll to a section and select it, without opening it. */
  const jumpToSection = useCallback((sectionId: string) => {
    setSelectedSectionId(sectionId); setWorkspaceMode('edit');
    setTimeout(() => {
      const node = sectionNode(sectionId);
      const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (typeof node?.scrollIntoView === 'function') node.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
      node?.querySelector<HTMLElement>('[data-edit-for]')?.focus({ preventScroll: true });
    }, 0);
  }, [sectionNode]);
  // `?section=<id>` opens that section once its page is here (ADR 1377 item 20), and then goes from the address.
  const askedSection = urlParams.get('section');
  useEffect(() => {
    if (!askedSection || !selected || selected.pageId !== routePageId) return;
    if (selected.sections.some((s) => s.sectionId === askedSection)) { jumpToSection(askedSection); setEditingSectionId(askedSection); }
    setUrlParams((p) => { p.delete('section'); return p; }, { replace: true });
  }, [askedSection, selected, routePageId, jumpToSection, setUrlParams]);
  const moveSection = useCallback((sectionId: string, dir: -1 | 1) => {
    setSelected((p) => {
      if (!p) return p;
      const i = p.sections.findIndex((x) => x.sectionId === sectionId);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= p.sections.length) return p;
      const next = [...p.sections];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return { ...p, sections: next };
    });
    setSelectedSectionId(sectionId);
  }, []);
  const reorderSection = useCallback((sectionId: string, overId: string) => {
    setSelected((p) => {
      if (!p) return p;
      const from = p.sections.findIndex((x) => x.sectionId === sectionId);
      const to = p.sections.findIndex((x) => x.sectionId === overId);
      if (from < 0 || to < 0 || from === to) return p;
      const next = [...p.sections];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved!);
      return { ...p, sections: next };
    });
    setSelectedSectionId(sectionId);
  }, []);
  const duplicateSection = useCallback((sectionId: string) => {
    const id = `new:${Math.random().toString(36).slice(2)}`;
    setSelected((p) => {
      if (!p) return p;
      const i = p.sections.findIndex((x) => x.sectionId === sectionId);
      if (i < 0) return p;
      const copy: Section = JSON.parse(JSON.stringify(p.sections[i])) as Section;
      return { ...p, sections: [...p.sections.slice(0, i + 1), { ...copy, sectionId: id }, ...p.sections.slice(i + 1)] };
    });
    setSelectedSectionId(id);
  }, []);
  const removeSection = useCallback(async (sectionId: string) => {
    if (!selected) return;
    const i = selected.sections.findIndex((x) => x.sectionId === sectionId);
    if (i < 0) return;
    if (!(await confirm({ title: t('removeSectionConfirmTitle'), body: t('removeSectionConfirmBody'), danger: true, confirmLabel: t('removeSection') }))) return;
    const neighbour = selected.sections[i + 1] ?? selected.sections[i - 1];
    setSelected((p) => (p ? { ...p, sections: p.sections.filter((x) => x.sectionId !== sectionId) } : p));
    setSelectedSectionId(neighbour?.sectionId ?? null);
    if (editingSectionId === sectionId) setEditingSectionId(null);
  }, [selected, editingSectionId, t]);
  /** Insert a new section at `index` and open it for editing. */
  const insertSection = useCallback((index: number, picked: Section) => {
    // ADR 1365 D5 — a new section starts plain where design is locked.
    const section = designLocked && !picked.ref ? { ...picked, data: withoutDesign(picked.type, picked.data) } : picked;
    setSelected((p) => {
      if (!p) return p;
      const at = Math.max(0, Math.min(index, p.sections.length));
      return { ...p, sections: [...p.sections.slice(0, at), section, ...p.sections.slice(at)] };
    });
    setSelectedSectionId(section.sectionId); setEditingSectionId(section.sectionId); setWorkspaceMode('edit');
  }, [designLocked]);

  // Compare and take (ADR 0828 phase 3): copy one section from a past version,
  // or a seeded update, into the draft. The draft autosaves as usual, and Undo
  // takes it back.
  const takeFromVersion = useCallback((version: PageVersion, entry: SectionDiffEntry) => {
    const src = version.snapshot.sections.find((x) => x.sectionId === entry.sectionId);
    if (!src) return;
    if (entry.kind === 'removed') {
      const at = version.snapshot.sections.indexOf(src);
      const id = `new:${Math.random().toString(36).slice(2)}`;
      setSelected((p) => (p ? { ...p, sections: [...p.sections.slice(0, at), { ...src, sectionId: id }, ...p.sections.slice(at)] } : p));
      setSelectedSectionId(id);
    } else {
      const target = entry.toSectionId ?? entry.sectionId;
      setSelected((p) => (p ? { ...p, sections: p.sections.map((x) => (x.sectionId === target ? { ...src, sectionId: target } : x)) } : p));
      setSelectedSectionId(target);
    }
    toast.success(t('diffTaken'));
  }, [t]);

  // ── Undo and redo ──
  // Records the editor's content (page fields and the search record) as it
  // changes. A server reply that only bumps the version, and the search
  // record's first load, update the baseline without adding a step. Opening
  // another page starts a fresh history.
  const history = useRef<{ pageId: string | null; past: EditSnapshot[]; future: EditSnapshot[]; last: EditSnapshot | null; lastKey: string; lastAt: number; applying: boolean }>(
    { pageId: null, past: [], future: [], last: null, lastKey: '', lastAt: 0, applying: false },
  );
  const [historyTick, setHistoryTick] = useState(0);
  useEffect(() => {
    const h = history.current;
    if (!selected) { if (h.pageId !== null) { history.current = { pageId: null, past: [], future: [], last: null, lastKey: '', lastAt: 0, applying: false }; setHistoryTick((n) => n + 1); } return; }
    const snap: EditSnapshot = { content: editableContent(selected), seo };
    const key = contentKey(selected) + JSON.stringify(seo);
    const seoJustLoaded = h.last !== null && h.last.seo === null && seo !== null && h.lastKey.startsWith(contentKey(selected));
    if (h.pageId !== selected.pageId || h.last === null || seoJustLoaded) {
      if (h.pageId !== selected.pageId) { h.past = []; h.future = []; }
      h.pageId = selected.pageId; h.last = snap; h.lastKey = key; h.applying = false;
      setHistoryTick((n) => n + 1);
      return;
    }
    if (key === h.lastKey) { h.last = snap; return; }
    if (h.applying) { h.applying = false; h.last = snap; h.lastKey = key; return; }
    const now = Date.now();
    if (!(now - h.lastAt < UNDO_COALESCE_MS && h.past.length > 0)) h.past = [...h.past, h.last].slice(-UNDO_LIMIT);
    h.future = []; h.last = snap; h.lastKey = key; h.lastAt = now;
    setHistoryTick((n) => n + 1);
  }, [selected, seo]);
  const applySnapshot = useCallback((snap: EditSnapshot) => {
    history.current.applying = true;
    setSelected((cur) => {
      if (!cur) return cur;
      const next: Page = { ...cur, ...snap.content };
      for (const k of ['tags', 'kind', 'category', 'authorId', 'siteNav'] as const) if (!(k in snap.content)) delete next[k];
      return next;
    });
    if (snap.seo) setSeo(snap.seo);
  }, []);
  const undo = useCallback(() => {
    const h = history.current;
    const prev = h.past[h.past.length - 1];
    if (!prev || !h.last) return;
    h.past = h.past.slice(0, -1); h.future = [...h.future, h.last]; h.lastAt = 0;
    applySnapshot(prev); setHistoryTick((n) => n + 1);
  }, [applySnapshot]);
  const redo = useCallback(() => {
    const h = history.current;
    const next = h.future[h.future.length - 1];
    if (!next || !h.last) return;
    h.future = h.future.slice(0, -1); h.past = [...h.past, h.last]; h.lastAt = 0;
    applySnapshot(next); setHistoryTick((n) => n + 1);
  }, [applySnapshot]);
  const canUndo = historyTick >= 0 && history.current.past.length > 0;
  const canRedo = historyTick >= 0 && history.current.future.length > 0;
  // ⌘Z / ⇧⌘Z (Ctrl on other systems; Ctrl+Y redoes too). Inside a text field
  // the browser's own undo applies to that field instead.
  useEffect(() => {
    if (!selected) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k !== 'z' && k !== 'y') return;
      const el = e.target as HTMLElement | null;
      if (el && (el.closest('input, textarea, select, [contenteditable]'))) return;
      e.preventDefault();
      if (k === 'y' || e.shiftKey) redo(); else undo();
    };
    // Bound inside the preview frame too: with focus in the page (an open
    // section's editor), the outer window never sees the key.
    window.addEventListener('keydown', onKey);
    frameDoc?.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); frameDoc?.removeEventListener('keydown', onKey); };
  }, [selected, undo, redo, frameDoc]);

  // Autosave, drafts only. Saving a published page changes the live site, and
  // saving a page under review makes its pending approval stale, so those keep
  // the explicit Save. A conflict pauses autosave until the person chooses.
  // A failed autosave is not retried until the next edit: the save already
  // showed its error, and a timer loop would repeat it every few seconds.
  const autosaveFailedOn = useRef<Page | null>(null);
  // ADR 0836 D3 — not on a SCHEDULED draft unless the caller is known to be an
  // admin: a non-admin save cancels the schedule, and that must be a decision
  // (the confirm in `save`), never a keystroke pause.
  // CMS-HERO-AUTOSAVE-1: a newly inserted section is unfinished, and the server refuses a
  // page that holds one. The page stays local until it is ready; explicit Save and every
  // server rule remain authoritative.
  const long = selected?.sections.find((s) => tooLong(s, kept));
  const unfinished = selected?.sections.find(isUnfinished) ?? long;
  const autosaveDraft = selected?.status === 'draft' && !translatorSurface && !(selected.scheduledPublishAt && canAdmin !== true);
  useEffect(() => {
    if (!dirty || !autosaveDraft || unfinished || busy || saveConflict || seoConflict || autosaveFailedOn.current === selected) return;
    const attempt = selected;
    const handle = setTimeout(() => {
      void save({ silent: true }).then((ok) => { autosaveFailedOn.current = ok ? null : attempt; });
    }, AUTOSAVE_MS);
    return () => clearTimeout(handle);
  }, [dirty, autosaveDraft, unfinished, busy, saveConflict, seoConflict, save, selected, seo]);
  // ADR 0836 D6 — what a non-admin may not change (the server's live tier): a
  // live or scheduled page's search fields, and a shared section a live or
  // scheduled page renders. Shown read-only with the reason, not offered and 403'd.
  const seoLocked = knownNotAdmin && !!selected && (selected.status !== 'draft' || !!selected.scheduledPublishAt);
  const sharedLocked = !mayWrite || knownNotAdmin && (sharedImpact ?? []).some((p) => (p.status !== undefined && p.status !== 'draft') || !!p.scheduledPublishAt);
  const saveState: 'saving' | 'unsaved' | 'unsavedLive' | 'saved' = saving
    ? 'saving'
    : dirty ? (selected?.status === 'published' ? 'unsavedLive' : 'unsaved') : 'saved';

  // ADR 1365 — read where they can be placed, or where this page already has one.
  const components = useComponentsOf(orgId, componentsAccess.enabled || (selected?.sections.some((s) => s.type === 'component') ?? false) || sharedSections.some((s) => s.type === 'component'));
  // Preview honesty (ADR 0204 C4): resolve shared-section refs the way delivery
  // does, so a ref block never previews blank. Shared by the Outline + Public views.
  // CMS2-B5 — the three-case rule (resolved / genuinely gone / READ FAILED)
  // lives in `resolveSharedRefs`, where it can be tested. Inline in this memo it
  // could not be, and the missing third case shipped.
  const resolvedSections = useMemo<Section[]>(
    () => resolveSharedRefs(selected?.sections ?? [], sharedSections, sharedFailed, components.designs),
    [selected, sharedSections, sharedFailed, components.designs],
  );
  // ADR-1317 D6 (PAG-16) — comments on the page and on its sections, on the ONE comments
  // feature (`cms_page`). The controls are absent while `comments` is off, on the
  // translator surface (a locale grant is not comment access) and on the front page,
  // which belongs to no organization.
  const commentsAccess = useFeatureAccess('comments');
  const commentsOn = commentsAccess.enabled && !translatorSurface && !isSystemScope;
  const pageComments = usePageComments(orgId, selected?.pageId ?? '', commentsOn);
  const [commentsAt, setCommentsAt] = useState<string | null>(null);
  const commentSections = useMemo<CommentableSection[]>(() => {
    const saved = new Set((savedPage?.sections ?? []).map((s) => s.sectionId));
    return resolvedSections.map((s, i) => ({
      sectionId: s.sectionId,
      name: `${String(i + 1).padStart(2, '0')} · ${sectionLabel(s) || t(`sectionType_${s.type}`, { defaultValue: s.type })}`,
      saved: saved.has(s.sectionId),
    }));
  }, [resolvedSections, savedPage, t]);
  /** Focus goes back to the section's own button: it lives in the preview frame, which
   *  the dialog's focus restore cannot reach. The page button is restored by the dialog. */
  const closeComments = useCallback(() => {
    const id = commentsAt;
    setCommentsAt(null);
    if (id && id !== 'all') setTimeout(() => sectionNode(id)?.querySelector<HTMLElement>('[data-comments-for]')?.focus(), 0);
  }, [commentsAt, sectionNode]);
  // ADR 1351 (PAG-10) — dynamic text: what the page's tokens use, token-shaped
  // text that would show as written, and the values the public preview tries out.
  const dynamicScan = useMemo(
    () => scanDynamicText({ title: selected?.title ?? '', sections: resolvedSections.map((s) => s.data) }),
    [selected?.title, resolvedSections],
  );
  const [previewTry, setPreviewTry] = useState<Partial<Record<DynamicParam, string>>>({});
  const previewDynamic = useMemo<DynamicValues>(() => {
    const out: DynamicValues = {};
    for (const [k, v] of Object.entries(previewTry) as Array<[DynamicParam, string]>) {
      const safe = safeDynamicValue(v);
      if (safe) out[k] = safe;
    }
    return out;
  }, [previewTry]);
  // ADR 1100 D3 — the accessibility panel names the section (and, when a section
  // has several pictures, which one) each issue is in, and says when it is shared.
  const describeA11yRef = useCallback((nodeRef: string): string | undefined => {
    const pos = a11yRefPosition(resolvedSections, nodeRef);
    if (!pos) return undefined;
    const { n, section: s, item } = pos;
    const type = sectionLabel(s) || t(`sectionType_${s.type}`, { defaultValue: s.type });
    const where = item === undefined
      ? t('a11y:issueLocationSection', { n, type })
      : t('a11y:issueLocationSectionItem', { n, type, item });
    return s.ref ? t('a11y:issueLocationShared', { where }) : where;
  }, [resolvedSections, t]);
  // Shared sections not read (still loading, or the read failed) while the page has
  // references: those were not checked, so the check is incomplete, not clean.
  const a11ySharedUnread = a11ySharedUnreadOf(sharedFailed, sharedLoaded, selected?.sections ?? []);
  // PAG-12 — whether each form section's form is published; read only while the
  // pre-publish checklist is open, from the resolved sections (a shared form too).
  const formStates = useFormSectionStates(orgId, resolvedSections, pendingAction !== null && selected !== null);
  // PAG-12 — the workspace's pages, unfiltered, for where each button leads.
  const sitePages = useSitePagesForChecks(orgId, pendingAction !== null && selected !== null);
  const redirectsFrom = useRedirectsForChecks(orgId, pendingAction !== null && selected !== null);
  const runA11yCheck = useCallback(() => {
    const issues = checkContentA11y(cmsPageToA11yModel(resolvedSections));
    setA11yIssues(issues);
    // The result is a snapshot: whether it was complete is recorded WITH it, so a
    // load that finishes while the modal is open cannot turn it into an all-clear.
    setA11yIncomplete(a11ySharedUnread);
    announce(a11yCheckAnnouncement(issues.length, a11ySharedUnread).map((m) => t(`a11y:${m.key}`, m.params ?? {})).join(' '));
  }, [resolvedSections, a11ySharedUnread, t]);

  // ADR 0592 §5 — the Public preview resolved for the chosen locale via the
  // client-side mirror of the normative exact→family→base merge, so the editor
  // can SEE the localized page (draft overlays included) before shipping it.
  // The fallback count feeds the honesty badge — a mixed-language page is
  // exactly what a visitor would get, so the preview says so instead of
  // pretending the locale is complete.
  const effectivePreviewLocale = previewLocale || baseLocale;
  // Review F5 (ADR 0592 §Corrections) — withheld locales resolve in the
  // preview exactly as delivery serves them: overlays stripped pre-merge.
  const withheldLocales = useMemo(
    () => Object.entries(selected?.localePublishState ?? {}).filter(([, v]) => v === 'draft').map(([l]) => l),
    [selected],
  );
  const previewingWithheld = effectivePreviewLocale !== baseLocale && withheldLocales.includes(effectivePreviewLocale);
  const previewResolved = useMemo(
    () => resolvePreviewSections(resolvedSections, effectivePreviewLocale, baseLocale, { withheld: withheldLocales }),
    [resolvedSections, effectivePreviewLocale, baseLocale, withheldLocales],
  );

  // ADR 1364 D3 — a text typed on the page: one undo step, in the language shown. It looks at
  // the page as it is NOW, which may have been saved or changed by somebody else since the
  // text box was opened, and says true only when the text has a place.
  const pageNow = useRef(previewResolved);
  pageNow.current = previewResolved;
  const commitField = useCallback<CommitField>((sectionId, path, value, expected) => {
    const drawn = pageNow.current.sections.find((x) => isSection(x.sectionId, sectionId));
    const own = latest.current.selected?.sections.find((x) => isSection(x.sectionId, sectionId));
    const next = drawn && own && getField(drawn.data, path) === expected ? setField(drawn.data, path, value) : null;
    const field = drawn && fieldAt(drawn.type, path);
    const tooLong = typeof value === 'string' && (field?.kind === 'text' || field?.kind === 'rich') && value.length > field.max;
    if (!drawn || !own || !next || tooLong || (effectivePreviewLocale === baseLocale && !setField(own.data, path, value))) {
      toast.error(t('inlineChanged'));
      const page = latest.current.selected;
      const from = drawn ?? previewResolved.sections.find((x) => isSection(x.sectionId, sectionId));
      if (typeof value === 'string' && page) setStrayWords((w) => [...w, { pageId: page.pageId, section: from ? sectionLabel(from) || t(`sectionType_${from.type}`, { defaultValue: from.type }) : '', words: value }]);
      return false;
    }
    // A translation holds whole top-level fields, so a list item brings its list.
    const top = path.split('/')[0]!;
    history.current.lastAt = 0;
    setSelected((p) => (p ? { ...p, sections: p.sections.map((x) => {
      if (!isSection(x.sectionId, sectionId)) return x;
      if (effectivePreviewLocale === baseLocale) return withoutStaleMarks(x, { ...x, data: setField(x.data, path, value) ?? x.data });
      const { [top]: _was, ...overlay } = x.localizations?.[effectivePreviewLocale] ?? {};
      return withoutStaleMarks(x, { ...x, localizations: { ...x.localizations, [effectivePreviewLocale]: next[top] === undefined ? overlay : { ...overlay, [top]: next[top] } } });
    }) } : p));
    setSelectedSectionId(own.sectionId);
    history.current.lastAt = 0;
    return true;
  }, [previewResolved, effectivePreviewLocale, baseLocale, isSection, t]);
  // ADR 1364 D4 — a picture replaced on the page goes through the media library, like one
  // chosen in the form: its scan, its quota and the alt text kept there (ADR 1100 D2).
  // The author may have typed since the picker opened, so the page is read again.
  const replaceImage = useCallback<PickImage>((sectionId, path, file) => {
    const drawn = (): Record<string, unknown> | undefined => pageNow.current.sections.find((x) => isSection(x.sectionId, sectionId))?.data;
    const before = getField(drawn(), path);
    const picked = file
      ? uploadAsset(orgId, file).then((uploaded) => withSizes(orgId, uploaded, file)).then((asset) => { upsertPickedAsset(asset); return asset.serveToken ?? null; })
      : pickMedia();
    picked.then((token) => {
      const data = drawn();
      if (!token || !data || token === before) return;
      const placed = getField(data, path) === before ? setField(data, path, token) : null;
      if (!placed) { toast.error(t('inlineChanged')); return; }
      const next = fillAltFromLibrary(data, placed, libraryAlt);
      const inside = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
      setSelected((p) => (p ? { ...p, sections: p.sections.map((x) => (isSection(x.sectionId, sectionId) ? withoutStaleMarks(x, { ...x, data: next }) : x)) } : p));
      setSelectedSectionId(givenIds.current.get(sectionId) ?? sectionId);
      history.current.lastAt = 0;
      const alt = (inside ? getField(next, inside) as Record<string, unknown> : next).alt;
      if (typeof alt === 'string' && alt.trim()) announce(t('inlineImageDone'));
      else toast.info(t('inlineImageNeedsAlt'));
    }).catch((e: unknown) => toast.error(e instanceof Error ? e.message : t('inlineImageFailed')));
  }, [orgId, pickMedia, upsertPickedAsset, libraryAlt, isSection, t]);
  // The base text is not a translator's to change, and a withheld translation is not
  // what the page shows: both keep the form.
  const typeOnPage = !readOnly && inlineAccess.enabled && !previewingWithheld && !(translatorSurface && effectivePreviewLocale === baseLocale);
  const sharedIds = useMemo(() => new Set((selected?.sections ?? []).filter((x) => x.ref).map((x) => x.sectionId)), [selected]);

  // ADR 1364 D6 — with every size on the screen, the form of one section needs a whole
  // width, so opening it shows that size alone until it is closed.
  const allSizes = previewDevice === 'all' && roomForAll && !(workspaceMode === 'edit' && editingSectionId);
  const oneDevice: SizeDevice = previewDevice === 'all' ? (roomForAll ? sizeDevice : 'desktop') : previewDevice;
  const pageFrame = (device: SizeDevice, takesEdits: boolean): JSX.Element | null => (!selected ? null : (
    <SitePreview
      active={workspaceMode === 'preview' && !translatorSurface && !Object.values(previewTry).some((v) => v.trim() !== '')}
      orgId={orgId}
      pageId={selected.pageId}
      title={selected.title}
      sections={selected.sections}
      locale={effectivePreviewLocale}
      // ADR 1364 D7 — with every size on the screen, only the chosen one takes edits.
      edit={typeOnPage && takesEdits ? {
        sections: previewResolved.sections, formOnly: sharedIds, nameOf: (s) => sectionLabel(s) || t(`sectionType_${s.type}`, { defaultValue: s.type }), keyOf: sectionKey, onField: commitField, onDocument: setFrameDoc,
        ...(effectivePreviewLocale === baseLocale ? { onImage: replaceImage } : {}),
      } : undefined}
    >
      <PublicPreviewFrame title={allSizes ? `${t('previewModePublic')} — ${t(SIZES.find((x) => x.device === device)!.label)}` : t('previewModePublic')} onDocument={takesEdits ? setFrameDoc : undefined}>
        {workspaceMode !== 'edit' ? (
          <RenderSections sections={previewResolved.sections} mode="public" dynamicValues={previewDynamic} />
        ) : takesEdits ? (
          <CmsCanvas
            sections={previewResolved.sections}
            keyOf={sectionKey}
            editingId={editingSectionId}
            selectedId={selectedSectionId}
            structure={!translatorSurface && !structureLocked}
            formOnly={sharedIds}
            renderEditor={renderSectionEditor}
            openComments={pageComments.openBySection}
            handlers={{
              ...(commentsOn ? { onComments: setCommentsAt } : {}),
              onEdit: selectSection,
              onCloseEditor: closeEditor,
              onMove: moveSection,
              onReorder: reorderSection,
              onDuplicate: duplicateSection,
              onRemove: (id) => void removeSection(id),
              onInsertAt: setInsertAt,
              onField: typeOnPage ? commitField : undefined,
              onImage: typeOnPage && !translatorSurface && effectivePreviewLocale === baseLocale ? replaceImage : undefined,
            }}
          />
        ) : <FollowingPage sections={previewResolved.sections} />}
      </PublicPreviewFrame>
    </SitePreview>
  ));

  // ADR 1366 — a page held by a release goes live with it, so its own launch buttons step aside.
  const livePageId = selected ? selected.draftOf ?? selected.pageId : undefined;
  const pageRelease = usePageRelease(orgId, livePageId, releasesAccess.enabled && !translatorSurface && !isSystemScope);
  const canJoinRelease = mayWrite && releasesAccess.enabled && !translatorSurface && !isSystemScope && !pageRelease.held && (selected?.status === 'draft' || selected?.status === 'published');
  const heldAction = (a: string): boolean => pageRelease.held !== null && ['publish', 'submit', 'unpublish'].includes(a);

  // ADR 1368 D1 — with the assistant beside the page there is no reason to leave it. What it
  // proposes is accepted into this page, so it is off where this person cannot save it.
  const assistantHere = !readOnly && assistantAccess.enabled && !assistantAccess.locked && !translatorSurface && !isSystemScope && !!selected && selected.status !== 'archived';

  // The header's "More" menu: occasional actions.
  const headerMoreItems = !selected ? [] : [
    ...(canJoinRelease ? [{
      id: 'release',
      label: <><PackageIcon size={13} /> {t('releaseAddMenu')}</>,
      onSelect: () => { if (dirty) toast.error(t('draftSaveFirst')); else setReleaseDialog(true); },
    }] : []),
    ...(visitorsAccess.enabled && !visitorsAccess.locked && !translatorSurface && !isSystemScope ? [{
      id: 'visitors',
      label: <><SparklesIcon size={13} /> {t('visitorsTitle')}</>,
      onSelect: () => { if (dirty) toast.error(t('draftSaveFirst')); else void navigate(visitorsPath(orgId, selected.pageId)); },
    }] : []),
    ...(!translatorSurface && !assistantHere && !readOnly && selected.status === 'draft' ? [{ // its edit tool takes drafts only
      id: 'assistant',
      label: <><SparklesIcon size={13} /> {t('askContentEditor')}</>,
      onSelect: () => { stageComposerDraft(t('askContentEditorSeed', { title: selected.title })); void navigate(`/?agent=${encodeURIComponent(CMS_CONTENT_EDITOR_AGENT)}`); },
    }] : []),
    ...(locales.length > 1 ? [{
      id: 'localizer',
      label: <><SparklesIcon size={13} /> {t('askLocalizer')}</>,
      onSelect: () => void navigate(`/?agent=${encodeURIComponent(CMS_LOCALIZER_AGENT)}`),
    }] : []),
    ...(!translatorSurface ? [{
      id: 'a11y',
      label: <><ShieldIcon size={13} /> {t('a11y:panelCheck')}</>,
      onSelect: runA11yCheck, // ADR 1100 D3 — shared sections included
    }] : []),
    // ADR 1100 D4 — the Reviewer reads the page itself; the seed names it by id.
    ...(!translatorSurface && a11yAccess.enabled && !a11yAccess.locked ? [{
      id: 'a11y-reviewer',
      label: <><SparklesIcon size={13} /> {t('a11y:askReviewer')}</>,
      // Through the unsaved-changes guard, like the page's other exits: the Reviewer
      // reads the SAVED page, so unsaved edits would be lost and not reviewed.
      onSelect: () => void confirmDiscard().then((ok) => {
        if (!ok) return;
        stageComposerDraft(t('a11y:askReviewerSeed', { title: selected.title, pageId: selected.pageId }));
        void navigate(`/?agent=${encodeURIComponent(A11Y_REVIEWER_AGENT)}`);
      }),
    }] : []),
  ];

  // The editing card of one section, drawn in place on the Edit tab: its name,
  // Done, AI actions (not on the translator surface or a shared reference) and
  // the section's fields, translations and locale state.
  const renderSectionEditor = (sectionId: string): JSX.Element | null => {
    if (!selected) return null;
    const sec = selected.sections.find((x) => x.sectionId === sectionId);
    if (!sec) return null;
    return (
      <div className="cms-cv-editor-body">
        <div className="cms-cv-editor-head">
          <strong className="u-flex-1">{sectionLabel(sec) || t(`sectionType_${sec.type}`, { defaultValue: sec.type })}</strong>
          <span className="u-label-sm">{t('canvasEscHint')}</span>
          <Button variant="primary" size="sm" onClick={closeEditor}>{t('canvasDone')}</Button>
        </div>
        {translatorSurface ? null : (
          <AgentEditsNote
            orgId={orgId}
            pageId={selected.pageId}
            section={sec}
            sections={selected.sections}
            onUndo={(sections) => setSelected((p) => (p ? { ...p, sections } : p))}
          />
        )}
                                <DesignLock.Provider value={designLocked}><Components.Provider value={components}>
                                <SectionsEditor
                                  key={`${sectionId}:${openLocale ?? ''}`}
                                  sections={[sec]}
                                  openLocale={openLocale}
                                  structureElsewhere
                                  assets={assets}
                                  baseLocale={baseLocale}
                                  locales={locales}
                                  translatorMode={translatorSurface}
                                  onPickMedia={pickMedia}
                                  libraryAlt={libraryAlt}
                                  sharedSections={sharedSections}
                                  sharedFailed={sharedFailed}
                                  {...(translatorSurface ? {} : { onSaveShared: (s: Section) => void saveAsShared(s) })}
                                  localeState={selected.localePublishState ?? {}}
                                  translationStatus={trStatus?.sections}
                                  // CMSL2UX-6 — a translator may confirm only on a draft (the server's tier).
                                  onConfirmSource={!localizationAccess.enabled || (translatorSurface && selected.status !== 'draft') ? undefined : confirmSource}
                                  {...(translatorSurface || knownNotAdmin || !localizationAccess.enabled ? {} : { onSetLocaleState: // before visitors, so whoever may publish
                                    (locale: string, state: 'published' | 'draft') => {
                                    void setLocalePublish(orgId, selected.pageId, locale, state)
                                      .then((p) => {
                                        // Merge like the schedule result — locale state is a
                                        // server-owned field; local edits stay intact.
                                        const mergeState = (prev: Page | null): Page => {
                                          if (!prev) return p;
                                          const next: Page = { ...prev, version: p.version, updatedAt: p.updatedAt };
                                          if (p.localePublishState) next.localePublishState = p.localePublishState;
                                          else delete next.localePublishState;
                                          return next;
                                        };
                                        setSelected(mergeState); setSavedPage(mergeState);
                                        toast.success(p.alsoWithheld?.length ? t('localeWithheldAlsoToast', { language: localeLabel(locale), also: p.alsoWithheld.map(localeLabel).join(', ') })
                                          : state === 'draft' ? t('localeWithheldToast', { locale }) : t('localePublishedToast', { locale }));
                                      })
                                      .catch((e) => toast.error(apiErrMsg(e, t('actionFailed', { action: 'locale-publish' }))));
                                  } })}
                                  onChange={(slice) => setSelected((p) => {
                                    if (!p) return p;
                                    const i = p.sections.findIndex((x) => x.sectionId === sectionId);
                                    if (i < 0) return p;
                                    return { ...p, sections: [...p.sections.slice(0, i), ...slice, ...p.sections.slice(i + 1)] };
                                  })}
                                  {...(!localizationAccess.enabled ? {} : { onTranslate: async (sectionType: Section['type'], data: Record<string, unknown>, targetLocale: string) => {
                                    try {
                                      const overlay = await translateSection(orgId, { sectionType, data, targetLocale });
                                      if (!overlay || Object.keys(overlay).length === 0) {
                                        toast.error(t('translateEmpty'));
                                        return null;
                                      }
                                      return overlay;
                                    } catch (e) {
                                      toast.error(apiErrMsg(e, t('translateUnavailable')));
                                      return null;
                                    }
                                  } })}
                                />
                                </Components.Provider></DesignLock.Provider>
        {!translatorSurface && !sec.ref ? (
                                  <SectionAiBar
                                    key={`ai-${sectionId}`}
                                    orgId={orgId}
                                    section={sec}
                                    errorMessage={(e) => apiErrMsg(e, t('aiFailed'))}
                                    onApply={(data) => setSelected((p) => (p ? { ...p, sections: p.sections.map((x) => (x.sectionId === sectionId ? withoutStaleMarks(x, { ...x, data }) : x)) } : p))}
                                  />
                                ) : null}
      </div>
    );
  };

  // The per-page "…" overflow menu on the collection landing (grid + list).
  const pageMenu = (p: Page): JSX.Element => (
    <Menu
      label={t('pageMenuLabel', { title: p.title })}
      triggerClassName="btn-ghost btn-sm"
      triggerContent={<MoreHorizontalIcon size={16} />}
      align="end"
      portal
      items={[
        mayWrite && !(knownNotAdmin && p.status !== 'draft')
          ? { id: 'edit', label: <><PencilIcon size={13} /> {t('menuEdit')}</>, onSelect: () => openPage(p.pageId) }
          : { id: 'open', label: <><EyeIcon size={13} /> {t('menuOpen')}</>, onSelect: () => openPage(p.pageId) },
        ...(mayWrite ? [{ id: 'clone', label: <><CopyIcon size={13} /> {t('menuClone')}</>, onSelect: () => void clone(p) }] : []),
        // A page past its draft is taken away by whoever may publish.
        ...(mayWrite && !(knownNotAdmin && p.status !== 'draft') ? [{ id: 'sep', separator: true as const },
        { id: 'delete', label: <><TrashIcon size={13} /> {t('menuDelete')}</>, onSelect: () => void remove(p) }] : []),
      ]}
    />
  );

  const orgPicker = pickerOrgs.length > 0 ? (
    <select
      value={notTheirs ? '' : orgId}
      onChange={(e) => {
        const next = e.target.value;
        // CMSLU-2 — an org switch closes the editor; confirm a dirty discard
        // first (the controlled select snaps back when declined).
        void confirmDiscard().then((ok) => { if (ok) { setOrgId(next); navigate(indexPath); } });
      }}
      className="u-w-auto" aria-label={t('ui:orgPickerLabel')}>
      {notTheirs ? <option value="" disabled>{t('ui:orgPickerLabel')}</option> : null}
      {isSiteAdmin ? (
        <>
          <optgroup label={t('systemScopeGroup')}>
            <option value={SYSTEM_SITE_ORG}>{t('frontPageScope')}</option>
          </optgroup>
          {orgs && orgs.length > 0 ? (
            <optgroup label={t('ui:orgPickerGroupLabel')}>
              {orgs.map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
            </optgroup>
          ) : null}
        </>
      ) : (
        pickerOrgs.map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)
      )}
    </select>
  ) : undefined;

  // A translator's own work is on their own surface: the same page there.
  if (translator && canManage === false && localizationAccess.enabled && !notTheirs) {
    return <Navigate replace to={routeOrgId && routePageId ? `/cms/translate/${encodeURIComponent(routeOrgId)}/${encodeURIComponent(routePageId)}` : `/cms/translate?org=${encodeURIComponent(orgId)}`} />;
  }

  return (
    <KeptTexts.Provider value={kept}>
    <PreviewDeviceContext.Provider value={oneDevice}>
    <div data-walkthrough="cms.page">
      <PageHeader {...(byRight ? {} : { eyebrow: t('headerEyebrow') })} title={translatorSurface ? t('translatorHeaderTitle') : siteTitle} lede={translatorSurface ? t('translatorHeaderLede') : t(byRight ? 'nav:websiteHint' : 'headerLede')} actions={<>{places.map((p) => <Button key={p.to} variant="secondary" onClick={() => leaveTo(p.to)}>{p.label}</Button>)}{orgPicker}</>} />
      {error && !notTheirs ? <Notice variant="error">{error}</Notice> : null}

      {/* A failed ORGANIZATION read is disclosed even when the page still WORKS.
          For a site admin `pickerOrgs` is non-empty regardless (the Front-page
          scope is synthetic), so without this the page renders perfectly while
          every real organization is missing from the picker — the failure would
          be invisible by construction. The Front-page scope stays usable:
          blocking it would be a bigger lie than the one being fixed.

          HG-4 round 2 — this Notice used to say "The workspace list could not be
          read … it does not mean you have no organizations": the wrong
          collection, three lines above a shared card saying "organizations", and
          then the same clause twice (§4.6 rule 2). One noun, one consequence. */}
      {orgsFailed ? (
        <Notice variant="warning" announce={t('orgsFailedBody')}>
          {t('orgsFailedBody')}{' '}
          <Button variant="link" onClick={retryOrgs}>{t('orgsRetry')}</Button>
        </Notice>
      ) : null}

      {/* HG-4 — the noun and the ORDER are `OrgSelectionState`'s. The title, the
          body, and the body's own second clause all disagreed on this page
          before; now there is one voice and no local branch to reorder.
          `orgs=` is the SITE-ADMIN adjustment, not a clever prop: for a site
          admin the picker is never empty (the Front-page scope is synthetic and
          always offered), so the zero-org card must not fire and the failure
          card must not lock them out of the public homepage editor — the
          warning Notice above is their disclosure. For everyone else it is the
          plain org list, `null` while reading, so the skeleton below stays the
          loading state. */}
      {frontPageUnread ? (
        <StateCard icon={<FileTextIcon size={20} />} title={t('frontPageUnreadTitle')} body={t('frontPageUnreadBody')} announce
          action={<Button variant="secondary" size="sm" onClick={() => setSiteAttempt((n) => n + 1)}>{t('orgsRetry')}</Button>} />
      ) : (
      <OrgSelectionState
        orgs={isSiteAdmin ? pickerOrgs : orgs}
        orgsFailed={orgsFailed && !isSiteAdmin}
        retry={retryOrgs}
        emptyBody={t('orgsEmptyClause')} failedBody={t('orgsFailedClause')}
        icon={<FileTextIcon />}
      >
      {notTheirs ? <SiteNoAccess others={pickerOrgs.length > 0} /> : translatorSurface && orgId && myGrantFailed ? (
        <StateCard icon={<ShieldIcon size={20} />} title={t('translatorGrantFailedTitle')} body={t('translatorGrantFailedBody')} announce />
      ) : translatorSurface && orgId && myGrant === undefined ? <Skeleton /> : translatorSurface && orgId && myGrant === null ? (
        /* Honest empty state — an ACCESS statement, not a content statement:
           it makes no claim about what pages exist or whether localization is
           configured; it names the one next action (an admin grants locales). */
        <StateCard icon={<GlobeIcon size={20} />} title={t('translatorNoGrantTitle')} body={t('translatorNoGrantBody')}
          action={<Link className="secondary btn-sm" to={`/cms?org=${encodeURIComponent(orgId)}`}>{t('translatorNoGrantPages')}</Link>} />
      ) : orgs === null && !isSiteAdmin ? <Skeleton /> : (
        <>
        {/* Front-page collapse (ADR 0027): when the reserved system scope is
            selected, lead with a clear notice + the "show at /" switch — this is
            the public homepage, not an org workspace. Replaces the standalone
            Front-page admin panel. */}
        {!selected && isSystemScope && siteConfig ? (
          <section className="surface-card u-grid u-gap-2 u-mb-2">
            <h2 className="u-fs-16 u-m-0">{t('frontPageScope')}</h2>
            <p className="u-m-0">{t('frontPageBanner')}</p>
            <label className="u-flex u-gap-2 u-items-center">
              <input
                type="checkbox"
                checked={siteConfig.enabled}
                disabled={siteBusy}
                onChange={(e) => void toggleSiteEnabled(e.target.checked)}
              />
              <span className="u-label-sm">{t('frontPageEnabledLabel')}</span>
            </label>
          </section>
        ) : null}
        {/* Org-level content settings (CMSUX-2): ONE disclosure for the
            org-scoped config — languages (ADR 0064) + shared sections
            (ADR 0204 C4) — so the page-level panels (History, Preview links)
            stay visually distinct from org configuration. */}
        {orgId && !selected && !translatorSurface ? (
        <details className="surface-card u-gap-2 u-mb-2">
          <summary className="u-label-sm">{t('orgSettingsHeading')}{settings && settings.supportedLocales.length > 0 ? ` · ${t('orgSettingsLocaleCount', { count: settings.supportedLocales.length })}` : ''}{sharedSections.length > 0 ? ` · ${t('sharedHeading', { count: sharedSections.length })}` : ''}</summary>
          <div className="u-mt-2 u-grid u-gap-3">
            <CmsLanguageSettings key={orgId} orgId={orgId} readOnly={canManage === false} onChange={setSettings} />
            <DesignPolicySettings state={designPolicy} />
            {/* CMS2-B5 — the fourth consequence of the one swallowed read: with
                `sharedSections` at `[]` this whole section simply vanished, so
                the org config screen quietly asserted there are no shared
                sections to manage. */}
            {sharedFailed ? (
              <Notice variant="warning" announce={t('sharedListFailed')}>{t('sharedListFailed')}</Notice>
            ) : null}
            {sharedSections.length > 0 ? (
              <div className="u-grid u-gap-1">
                <span className="u-label-sm">{t('sharedHeading', { count: sharedSections.length })}</span>
                {sharedSections.map((sh) => (
                  <div key={sh.sharedSectionId} className="u-flex u-gap-2 u-items-center u-wrap">
                    <span className="chip chip--accent">{t(`sectionType_${sh.type}`, { defaultValue: sh.type })}</span>
                    <span className="u-flex-1">{sh.name}</span>
                    <span className="u-label-sm">v{sh.version}</span>
                    {mayWrite ? <><IconButton label={t('sharedEditLabel', { name: sh.name })} icon={<PencilIcon />} className="btn-ghost" onClick={() => openSharedEditor(sh)} />
                    <IconButton label={t('sharedDeleteLabel', { name: sh.name })} icon={<TrashIcon />} className="btn-ghost" onClick={() => void removeShared(sh)} /></> : null}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </details>
        ) : null}

        {!selected ? (
          /* ── Collection landing: list / grid + per-item "…" menu (§4.5 rule 11) ── */
          <>
            {translatorSurface ? null : !mayWrite ? <Notice variant="info">{t(lookOnly)}</Notice> : (
            <div className="action-bar u-mb-3">
              <input value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder={t('newPageTitlePlaceholder')} aria-label={t('newPageTitlePlaceholder')} className="u-w-auto" onKeyDown={(e) => { if (e.key === 'Enter') void create(); }} />
              <Button variant="primary" size="sm" disabled={busy || !newTitle.trim()} onClick={() => void create()}><PlusIcon size={14} /> {t('newPageAction')}</Button>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => setTemplatesOpen(true)}>{t('templatesOpen')}</Button>
              <Button variant="secondary" size="sm" disabled={busy || !orgId} onClick={() => setImportOpen(true)}>{t('importOpen')}</Button>
              {/* ADR 1369 D4 — each opens that workflow's own start form. All three end in a release. */}
              {releasesAccess.enabled && !isSystemScope && canRun !== false ? (
                <Menu label={t('manyPagesMenu')} triggerClassName="secondary btn-sm" triggerContent={t('manyPagesMenu')} portal items={MANY_PAGE_CHAINS.map(([id, key]) => ({
                  id, label: t(key), onSelect: () => navigate(`/builder?template=${encodeURIComponent(id)}&orgId=${encodeURIComponent(orgId)}`),
                }))} />
              ) : null}
            </div>
            )}
            <div className="u-flex u-gap-2 u-items-center u-wrap u-mb-3">
              <SearchIcon size={14} aria-hidden />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('filterSearchPlaceholder')} aria-label={t('filterSearchPlaceholder')} className="ui-input filterbar-search" />
              <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as '' | PageStatus)} aria-label={t('filterStatusAria')} className="u-w-auto">
                <option value="">{t('filterStatusAll')}</option>
                {PAGE_STATUSES.map((s) => <option key={s} value={s}>{t(`status_${s}`)}</option>)}
              </select>
              <input value={tagFilter} onChange={(e) => setTagFilter(e.target.value.trim().toLowerCase())} placeholder={t('filterTagPlaceholder')} aria-label={t('filterTagPlaceholder')} className="u-w-auto" />
              {pages && pages.length > 0 ? <ViewToggle value={view} onChange={setView} /> : null}
            </div>
            {!pages ? <Skeleton /> : pages.length === 0 ? (
              <StateCard
                icon={<FileTextIcon />}
                title={q || tagFilter || statusFilter ? t('noPagesMatch') : t('noPagesYet')}
                body={q || tagFilter || statusFilter || translatorSurface || !mayWrite ? undefined : t('noPagesYetBody')}
                {...(q || tagFilter || statusFilter
                  ? { action: <Button variant="secondary" size="sm" onClick={() => { setQ(''); setStatusFilter(''); setTagFilter(''); }}>{t('clearFilters')}</Button> }
                  : {})}
              />
            ) : view === 'grid' ? (
              <div className="card-grid">
                {pages.map((p) => (
                  <article key={p.pageId} className="surface-card u-grid u-gap-2">
                    <div className="u-flex u-gap-2 u-items-center">
                      <button type="button" className="linklike u-flex-1 u-minw-0 u-truncate u-fs-14" title={p.title} onClick={() => openPage(p.pageId)}><strong>{p.title}</strong></button>
                      {translatorSurface ? null : pageMenu(p)}
                    </div>
                    <div className="u-flex u-gap-2 u-items-center u-wrap">
                      <span className={statusChipClass(p.status)}>{t(`status_${p.status}`)}</span>
                      <span className="u-label-sm">/{p.slug} · v{p.version}</span>
                    </div>
                    {(p.tags ?? []).length > 0 ? <div className="u-flex u-gap-1 u-wrap">{(p.tags ?? []).map((tg) => <span key={tg} className="chip chip--muted">{tg}</span>)}</div> : null}
                    <span className="u-label-sm">{t('updatedAt', { at: formatDateTime(p.updatedAt) })}</span>
                  </article>
                ))}
              </div>
            ) : (
              <div className="surface-card list-view">
                {pages.map((p) => (
                  <div key={p.pageId} className="list-row">
                    <button type="button" className="list-row-id" title={p.title} onClick={() => openPage(p.pageId)}>
                      <span className="list-row-name-wrap">
                        <span className="list-row-name-line">
                          <span className="list-row-name u-truncate">{p.title}</span>
                          <span className={statusChipClass(p.status)}>{t(`status_${p.status}`)}</span>
                        </span>
                        <span className="u-label-sm">/{p.slug} · v{p.version}</span>
                      </span>
                    </button>
                    <span className="list-row-meta u-label-sm">{t('updatedAt', { at: formatDateTime(p.updatedAt) })}</span>
                    <span className="list-row-actions">{translatorSurface ? null : pageMenu(p)}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          /* ── Detail / edit ── */
          <div className="u-grid u-gap-4">
            <div className="u-flex u-gap-2 u-items-center u-wrap">
              <Button variant="quiet" className="u-w-auto" onClick={() => void confirmDiscard().then((ok) => { if (ok) navigate(indexPath); })}><ArrowLeftIcon size={14} /> {t('backToPages')}</Button>
              <strong className="u-fs-16 u-m-0">{selected.title}</strong>
              <span className={statusChipClass(selected.status)}>{t(`status_${selected.status}`)}</span>
              <span className="u-label-sm">/{selected.slug} · v{selected.version}</span>
              {selected.status === 'published' && selected.publishedVersion !== undefined && selected.publishedVersion !== selected.version
                ? <span className="u-label-sm" data-testid="cms-live-version">{t('headerLiveIs', { n: selected.publishedVersion })}</span>
                : null}
              <span className="u-flex-1" />
              {translatorSurface ? null : (
                <Button variant="quiet" className="u-w-auto" aria-expanded={historyOpen} onClick={openHistory}>
                  <ClockIcon size={13} /> {t('versionsOpen')}
                </Button>
              )}
              {/* Workflow actions live in the header so publish/unpublish are
                  reachable from any view (Public / Outline / Editor), not only
                  the Editor form. Authority is enforced server-side. */}
              {/* CFP C1 — the content-editor copilot had no surface entry point.
                  Offered while the page is editable (draft / in review), where its
                  governed draft-patch + submit verbs apply; publishing stays human.
                  Seed the ONE chat with the page context, then deep-link the agent. */}
              <span className="u-label-sm cms-save-state" role="status" data-state={saveState}>{t(`saveState_${saveState}`)}</span>
              {dirty && autosaveDraft && unfinished ? <span className="u-label-sm" role="status">{t(unfinished === long ? 'autosaveTooLong' : 'autosaveSectionUnfinished', { section: nameSection(unfinished) })}</span> : null}
              {(dirty || saveConflict) && !readOnly ? (
                // A draft saves itself, so Save is secondary there; on a live page
                // it is the action that matters.
                <Button variant={selected.status === 'published' ? 'primary' : 'secondary'} size="sm" disabled={busy} onClick={() => void save()}><SaveIcon /> {t('saveAction')}</Button>
              ) : null}
              {assistantHere ? (
                <Button variant="secondary" size="sm" ref={assistantBtnRef} aria-expanded={assistantOpen} onClick={() => setAssistantOpen((v) => !v)}><SparklesIcon size={14} /> {t('assistantOpen')}</Button>
              ) : null}
              {/* The assistant links and the accessibility check are occasional:
                  one "More" menu instead of three more equal-weight buttons. */}
              {headerMoreItems.length > 0 ? (
                <Menu
                  label={t('headerMoreActions')}
                  triggerClassName="btn-ghost btn-sm"
                  triggerContent={<MoreHorizontalIcon size={16} />}
                  align="end"
                  items={headerMoreItems}
                  portal
                />
              ) : null}
              {/* ADR 1356 — a live page is changed through its draft; a draft of a live
                  page is published INTO it, never at its own address. */}
              {!translatorSurface && mayWrite && selected.status === 'published' && !selected.draftOf ? (
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => void editAsDraft()}>{t('draftEditAsDraft')}</Button>
              ) : null}
              {!translatorSurface && !knownNotAdmin && selected.draftOf && selected.status === 'draft' && !pageRelease.held ? (
                <Button variant="primary" size="sm" disabled={busy} aria-busy={busy} onClick={() => void publishDraft()}>{t('draftPublish')}</Button>
              ) : null}
              {!translatorSurface ? orderedActions(selected.status)
                // ADR 0859 D4 — never offer the submitter an Approve the server refuses;
                // the pending notice below says who has to decide instead.
                .filter((a) => !(a === 'approve' && (!reviewLoaded || (review?.status === 'pending' && review.awaitingAnotherApprover))))
                .filter((a) => !(a === 'publish' && selected.draftOf))
                .filter((a) => (a === 'submit' ? mayWrite : !knownNotAdmin))
                .filter((a) => !heldAction(a))
                .map((a) => (
                <Button
                  key={a}
                  variant={a === PRIMARY_ACTION[selected.status] ? 'primary' : 'secondary'}
                  size="sm"
                  disabled={busy}
                  aria-busy={busy}
                  // ADR 0593 (CMSAU-3) — on `in_review`, `submit` is a RE-submit:
                  // it re-pins the approval to what the reviewer will now read.
                  {...(a === 'reject' ? { ref: rejectBtnRef } : {})}
                  onClick={() => { if (a === 'reject') setRejectNote(''); else if (CHECKED_ACTIONS.has(a)) setPendingAction(a); else void runAction(a); }}
                >
                  {a === 'submit' && selected.status === 'in_review' ? t('action_resubmit')
                    // ADR 0859 D4 (CMSA2UX-4) — for the submitter, Reject is a withdrawal.
                    : a === 'reject' && review?.status === 'pending' && review.awaitingAnotherApprover ? t('action_withdraw')
                    : t(`action_${a}`, { defaultValue: a })}
                </Button>
              )) : null}
            </div>
            {settingsFailed ? (
              <Notice variant="warning" announce={t('langSettingsUnknown')}>{t('langSettingsUnknown')}</Notice>
            ) : null}
            {pageRelease.held && livePageId ? <PageReleaseNotice orgId={orgId} pageId={livePageId} release={pageRelease.held} mayWrite={mayWrite} onChanged={pageRelease.reload} /> : null}
            {selected.draftOf ? (
              <Notice
                variant="info"
                title={t('draftOfTitle')}
                actions={(
                  <>
                    <Button variant="quiet" size="sm" onClick={() => openPage(selected.draftOf!)}>{t('draftOpenLive')}</Button>
                    {readOnly ? null : <Button variant="quiet" size="sm" disabled={busy} onClick={() => void remove(selected)}>{t('draftDiscard')}</Button>}
                  </>
                )}
              >
                {liveTitleOfDraft ? t('draftOfBody', { title: liveTitleOfDraft }) : t('draftOfBodyUntitled')}
              </Notice>
            ) : null}
            {/* ADR 0593 D4 (CMSAU-5 / CMSA-9) — a rejection collects a REASON.
                This lane sent no body at all, so a reason typed anywhere here
                vanished while the inbox lane persisted one. */}
            {rejectNote !== null ? (
              <div className="surface-card u-grid u-gap-2">
                <label className="u-grid u-gap-1 u-fs-12">
                  <span className="u-label-sm">{t('rejectReasonLabel')}</span>
                  <textarea
                    className="input" rows={2} autoFocus maxLength={2000}
                    value={rejectNote}
                    placeholder={t('rejectReasonPlaceholder')}
                    onChange={(e) => setRejectNote(e.target.value)}
                  />
                </label>
                <span className="action-bar">
                  {/* F7(5) — the reason step used to unmount BEFORE the request
                      resolved, so a failed reject swapped the UI out from under
                      its own error toast and the typed reason was gone from the
                      screen. It now closes only on success.
                      F7(4) — and focus returns to the Reject button rather than
                      dropping to <body> (WCAG 2.4.3). */}
                  <Button variant="secondary" size="sm" disabled={busy} aria-busy={busy}
                    onClick={() => {
                      const note = rejectNote.trim() || undefined;
                      void runAction('reject', note).then((ok) => { if (ok) { setRejectNote(null); rejectBtnRef.current?.focus(); } });
                    }}
                  >{t('rejectSendLabel')}</Button>
                  <Button variant="quiet" size="sm" disabled={busy}
                    onClick={() => { setRejectNote(null); rejectBtnRef.current?.focus(); }}
                  >{t('rejectCancelLabel')}</Button>
                </span>
              </div>
            ) : null}
            {/* ADR 0593 D4 (CMSAU-5) — the rejected state is DISTINGUISHABLE
                from a fresh draft, and carries the reason. Without this a
                rejection was invisible: the page simply read `draft`. */}
            {/* ADR 0593 CORRECTION (review F4/F6/F7) — branch on `decidedBy`, not
                only on status. D2's whole attribution argument is that an
                AUTHORLESS closure says "the system did it"; that only holds if
                something READS the absent actor. This was the one new reader and
                it rendered `decidedBy` nowhere, so a routine `restoreVersion`, a
                `deletePage` cascade and the decide-arm backstop all read to the
                author as a human reviewer sending their page back.
                The announce carries the REASON — announcing the title alone left
                the entire point of CMSAU-5 unspoken. */}
            {selected.status === 'draft' && review?.status === 'rejected' ? (
              review.decidedBy ? (
                <Notice
                  variant="warning"
                  announce={`${t('reviewRejectedTitle')} ${review.note ?? t('reviewRejectedNoReason')}`}
                >
                  <strong>{t('reviewRejectedTitle')}</strong>
                  {review.note ? <div className="u-mt-1">{review.note}</div> : <div className="u-mt-1 muted">{t('reviewRejectedNoReason')}</div>}
                  <div className="u-mt-1 u-fs-12 muted">
                    {t('reviewRejectedMeta', { when: review.resolvedAt ? formatDateTime(review.resolvedAt) : '' })}
                    {' '}
                    {t('reviewRejectedBy', { who: review.decidedBy })}
                  </div>
                </Notice>
              ) : (
                <Notice variant="info" announce={`${t('reviewClosedTitle')} ${review.note ?? ''}`}>
                  <strong>{t('reviewClosedTitle')}</strong>
                  {review.note ? <div className="u-mt-1">{review.note}</div> : null}
                  <div className="u-mt-1 u-fs-12 muted">{t('reviewClosedMeta')}</div>
                </Notice>
              )
            ) : null}
            {selected.status === 'in_review' && review?.status === 'pending' ? (
              // F7(3) — a live region mounted WITH content announces nothing.
              <Notice
                variant="info"
                // ADR 0859 D4 (CMSA2UX-5) — the submitter's next step is spoken, not only shown.
                announce={`${t('reviewPendingBody', { version: review.pageVersion ?? selected.version })}${review.awaitingAnotherApprover ? ` ${t('reviewAwaitingOtherApprover')}` : ''}`}
              >
                {t('reviewPendingBody', { version: review.pageVersion ?? selected.version })}
                {review.awaitingAnotherApprover ? <div className="u-mt-1">{t('reviewAwaitingOtherApprover')}</div> : null}
                {/* ADR 0859 D5 (ADR 0594 D1) — what an approval here does not freeze. */}
                {review.liveReferenceSections?.length ? (
                  <div className="u-mt-1 u-fs-12 muted">{t('reviewLiveData', { count: review.liveReferenceSections.length })}</div>
                ) : null}
              </Notice>
            ) : null}
            {translatorSurface && myGrant ? (
              <div className="u-flex u-gap-1 u-items-center u-wrap">
                <span className="u-label-sm">{t('translatorAccessLine')}</span>
                {myGrant.locales.map((l) => <span key={l} className="chip">{l}</span>)}
              </div>
            ) : null}
                {/* Save conflict (ADR 0592 §1 / CMSLU-3): the page changed under
                    this editor. Their save survived; nothing local is discarded
                    until the user chooses. */}
                {translatorSurface ? null : readOnly ? (
                  <Notice variant="info">{t(!mayWrite ? lookOnly : selected.status === 'published' ? 'readOnlyLive' : 'readOnlyPast')}</Notice>
                ) : knownNotAdmin && selected.status === 'draft' && !pageRelease.held ? <p className="u-label-sm u-m-0">{t('publisherPublishes')}</p> : null}
                {selected.scheduledPublishAt && canAdmin !== true && !translatorSurface && !readOnly ? (
                  <Notice variant="warning">{t('scheduledEditWarning', { at: formatDateTime(selected.scheduledPublishAt) })}</Notice>
                ) : null}
                {recovery && readOnly ? (
                  // The page went on without them: a page past its draft is shown, not edited.
                  <Notice variant="warning" announce={t('unsavedCopyTitle')}>
                    <div className="u-grid u-gap-1" data-testid="unsaved-copy">
                      <strong>{t('unsavedCopyTitle')}</strong>
                      <span>{t(keptFitsDraft ? 'unsavedCopyToDraft' : 'unsavedCopyToCopy', { at: formatDateTime(new Date(recovery.at).toISOString()) })}</span>
                      {recovery.baseVersion !== selected.version ? <span>{t('unsavedCopyOlderPage', { then: recovery.baseVersion, now: selected.version })}</span> : null}
                      {keptFitsDraft && beyondWords(recovery, selected) ? <span>{t('unsavedCopyBeyondWords')}</span> : null}
                      <div className="u-flex u-wrap u-gap-2 u-items-center">
                        {keptFitsDraft ? <Button variant="secondary" size="sm" disabled={busy} onClick={() => void editAsDraft(recovery)}>{t('statusMovedToDraft')}</Button> : null}
                        <Button variant="secondary" size="sm" onClick={() => void copyToClipboard(keptWords(recovery, selected), t('unsavedCopyCopied'))}>{t('unsavedCopyCopy')}</Button>
                        <Button variant="secondary" size="sm" disabled={busy} onClick={discardRecovery}>{t('unsavedCopyDiscard')}</Button>
                      </div>
                    </div>
                  </Notice>
                ) : recovery ? (
                  <Notice variant="warning" announce={t('unsavedCopyTitle')}>
                    <div className="u-grid u-gap-1" data-testid="unsaved-copy">
                      <strong>{t('unsavedCopyTitle')}</strong>
                      <span>{t('unsavedCopyBody', { at: formatDateTime(new Date(recovery.at).toISOString()) })}</span>
                      {recovery.baseVersion !== selected.version ? <span>{t('unsavedCopyOlder', { then: recovery.baseVersion, now: selected.version })}</span> : null}
                      {recoverySeoOlder ? <span>{t('unsavedCopySeoOlder')}</span> : null}
                      <div className="u-flex u-gap-2 u-items-center">
                        <Button variant="secondary" size="sm" disabled={busy || recoveryWaits} onClick={restoreRecovery}>{t('unsavedCopyRestore')}</Button>
                        <Button variant="secondary" size="sm" disabled={busy} onClick={discardRecovery}>{t('unsavedCopyDiscard')}</Button>
                      </div>
                    </div>
                  </Notice>
                ) : null}
                {strayWords.map((w, i) => (w.pageId !== selected.pageId ? null : (
                  <Notice key={`${i}:${w.words}`} variant="warning" announce={t('strayWordsTitle')}>
                    <div className="u-grid u-gap-1" data-testid="stray-words">
                      <strong>{t('strayWordsTitle')}</strong>
                      <span>{t('strayWordsBody', { section: w.section })}</span>
                      <blockquote className="u-m-0">{w.words}</blockquote>
                      <div className="u-flex u-gap-2 u-items-center">
                        <Button variant="secondary" size="sm" onClick={() => void copyToClipboard(w.words)}>{t('strayWordsCopy')}</Button>
                        <Button variant="secondary" size="sm" onClick={() => setStrayWords((all) => all.filter((x) => x !== w))}>{t('strayWordsDismiss')}</Button>
                      </div>
                    </div>
                  </Notice>
                )))}
                {statusMoved && statusMoved === selected.status && dirty ? (
                  <Notice variant="warning" announce={t(`statusMoved_${statusMoved}`)}>
                    <div className="u-grid u-gap-1" data-testid="status-moved">
                      <strong>{t(`statusMoved_${statusMoved}`)}</strong>
                      <span>{t('statusMovedKept')} {knownNotAdmin && (statusMoved !== 'published' || selected.draftOf || translatorSurface) ? t('statusMovedAsk') : statusMoved === 'archived' ? '' : t(`statusMovedBody_${statusMoved}`)}</span>
                      <div className="u-flex u-wrap u-gap-2 u-items-center">
                        {statusMoved === 'published' && !selected.draftOf && !translatorSurface ? <Button variant="secondary" size="sm" disabled={busy} onClick={() => void editAsDraft()}>{t('statusMovedToDraft')}</Button> : null}
                        {knownNotAdmin ? null : <Button variant="secondary" size="sm" disabled={busy} onClick={() => void save()}>{t(statusMoved === 'published' ? 'statusMovedSaveLive' : 'saveAction')}</Button>}
                        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void conflictReload()}>{t('unsavedCopyDiscard')}</Button>
                      </div>
                    </div>
                  </Notice>
                ) : null}
                {saveConflict ? (
                  <Notice variant="warning" announce={t('saveConflictTitle')}>
                    <div className="u-grid u-gap-1">
                      <strong>{t('saveConflictTitle')}</strong>
                      <span>{t(readOnly ? 'saveConflictBodyReadOnly' : 'saveConflictBody', { version: saveConflict.currentVersion })}</span>
                      <div className="u-flex u-gap-2 u-items-center">
                        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void conflictReload()}>{t('saveConflictReload')}</Button>
                        {readOnly ? null : <Button variant="secondary" size="sm" disabled={busy} onClick={() => void conflictOverwrite()}>{t('saveConflictOverwrite')}</Button>}
                      </div>
                    </div>
                  </Notice>
                ) : null}
                {seoConflict ? (
                  <Notice variant="warning" announce={t('seoConflictTitle')}>
                    <div className="u-grid u-gap-1" data-testid="seo-conflict">
                      <strong>{t('seoConflictTitle')}</strong>
                      <span>{t(readOnly || seoLocked ? 'seoConflictBodyReadOnly' : 'seoConflictBody')}</span>
                      <div className="u-flex u-gap-2 u-items-center">
                        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void seoConflictResolve('reload')}>{t('saveConflictReload')}</Button>
                        {readOnly || seoLocked ? null : <Button variant="secondary" size="sm" disabled={busy} onClick={() => void seoConflictResolve('overwrite')}>{t('saveConflictOverwrite')}</Button>}
                      </div>
                    </div>
                  </Notice>
                ) : null}
            <div className={assistantHere && assistantOpen ? 'cms-beside' : undefined}>
            <div className="u-minw-0 u-grid u-gap-4">
            <div className="cms-mode-bar">
              <Tabs
                items={translatorSurface
                  ? [{ id: 'edit', label: t('workspaceModeEdit') }, { id: 'preview', label: t('workspaceModePreview') }]
                  : [...(readOnly ? [] : [{ id: 'edit' as const, label: t('workspaceModeEdit') }]), { id: 'preview', label: t('workspaceModePreview') }, { id: 'page', label: t('workspaceModePage') }]}
                value={workspaceMode}
                onChange={setWorkspaceMode}
                label={t('workspaceModeAria')}
                idBase="cms-mode"
                className="cms-mode-tabs"
              />
              {workspaceMode === 'edit' && resolvedSections.length > 0 ? (
                <Menu
                  label={t('sectionsMenuLabel')}
                  triggerClassName="secondary btn-sm"
                  triggerContent={<><ListIcon size={14} /> {t('sectionsMenu')}</>}
                  items={resolvedSections.map((s, i) => ({
                    id: s.sectionId,
                    label: `${String(i + 1).padStart(2, '0')} · ${sectionLabel(s) || t(`sectionType_${s.type}`, { defaultValue: s.type })}`,
                    onSelect: () => jumpToSection(s.sectionId),
                  }))}
                  portal
                />
              ) : null}
              {workspaceMode === 'edit' || (workspaceMode === 'preview' && typeOnPage) ? (
                <span className="u-flex u-gap-1">
                  <IconButton label={t('undoAction')} icon={<UndoIcon size={16} />} className="btn-ghost btn-sm" disabled={!canUndo} onClick={undo} />
                  <IconButton label={t('redoAction')} icon={<RedoIcon size={16} />} className="btn-ghost btn-sm" disabled={!canRedo} onClick={redo} />
                </span>
              ) : null}
              {commentsOn ? (
                <Button
                  variant="quiet" size="sm"
                  aria-label={pageComments.openTotal === null ? t('comments:pageComments') : t('comments:pageCommentsOpenAria', { open: pageComments.openTotal })}
                  onClick={() => setCommentsAt('all')}
                >
                  <MessageSquareIcon size={14} /> {t('comments:pageComments')}{pageComments.openTotal ? ` ${pageComments.openTotal}` : ''}
                </Button>
              ) : null}
              <span className="u-flex-1" />
              {outdatedSummary.length > 0 ? (
                /* ADR 0861 D6 — page-level: which locales hold translations of
                   text that has since changed. */
                <span className="chip chip--warning">{t('translationOutdatedSummary', { list: outdatedSummary.join(', ') })}</span>
              ) : trFailed ? (
                <span className="chip">{t('translationStatusUnavailable')}</span>
              ) : null}
              {workspaceMode !== 'page' && locales.length > 1 ? (
                <label className="u-flex u-gap-1 u-items-center">
                  <span className="u-label-sm">{t('previewLocaleLabel')}</span>
                  <select
                    className="u-w-auto"
                    value={previewLocale}
                    onChange={(e) => setPreviewLocale(e.target.value)}
                    aria-label={t('previewLocaleLabel')}
                  >
                    {locales.map((l) => (
                      <option key={l} value={l === baseLocale ? '' : l}>
                        {l === baseLocale
                          ? t('previewLocaleBase', { locale: l })
                          : withheldLocales.includes(l) ? t('previewLocaleWithheldOption', { locale: l }) : l}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {workspaceMode !== 'page' ? (
                <span className="u-flex u-gap-1 u-items-center" role="group" aria-label={t('previewDeviceLabel')}>
                  {/* The board's Desktop / Tablet / Phone segmented control. */}
                  {(roomForAll ? (['desktop', 'tablet', 'mobile', 'all'] as const) : (['desktop', 'tablet', 'mobile'] as const)).map((d) => (
                    <Button key={d} variant="primary" className="chip" aria-pressed={(previewDevice === 'all' && !roomForAll ? 'desktop' : previewDevice) === d} onClick={() => setPreviewDevice(d)}>
                      {t(d === 'desktop' ? 'deviceDesktop' : d === 'tablet' ? 'deviceTablet' : d === 'mobile' ? 'deviceMobile' : 'deviceAll')}
                    </Button>
                  ))}
                </span>
              ) : null}
            </div>
            <TabPanel idBase="cms-mode" tabId={workspaceMode}>
            {workspaceMode === 'page' ? (
                <div className="cms-page-settings">
                <fieldset className="cms-as-is" disabled={readOnly}>
                <section className="cms-page-group" aria-labelledby="cms-pg-basics">
                  <h2 id="cms-pg-basics" className="u-fs-16 u-m-0">{t('pageGroupBasics')}</h2>
                  {/* Review F1 — title/tags are BASE page chrome: immutable to a
                                            grant-holder (server 403s on field PRESENCE), so translator
                                            mode renders neither editor (capability ≠ permission). */}
                                        {translatorSurface ? null : (
                                        <label className="u-grid u-gap-1">
                                          <span className="u-label-sm">{t('titleLabel')}</span>
                                          <input value={selected.title} onChange={(e) => setSelected((p) => (p ? { ...p, title: e.target.value } : p))} />
                                          <LimitNote value={selected.title} max={PAGE_TITLE_MAX} kept={selected.title === savedPage?.title} />
                                        </label>
                                        )}

                                        {/* The page's address. The server applies the same slug rules and
                                            adds a suffix if another page has it; a published page keeps
                                            a redirect from the old address. */}
                                        {translatorSurface ? null : (
                                        <label className="u-grid u-gap-1">
                                          <span className="u-label-sm">{t('pageAddressLabel')}</span>
                                          <span className="cms-address">
                                            <span className="cms-address-prefix" aria-hidden="true">{selected.kind === 'post' ? '/blog/' : '/'}</span>
                                            <input
                                              value={selected.slug}
                                              spellCheck={false}
                                              onChange={(e) => { const slug = typedSlug(e.target.value); setSelected((p) => (p ? { ...p, slug } : p)); }}
                                            />
                                          </span>
                                          {selected.status === 'published' && savedPage && selected.slug !== savedPage.slug ? (
                                            <span className="u-label-sm">{t('pageAddressRedirectNote')}</span>
                                          ) : null}
                                        </label>
                                        )}

                                        {/* Tags (ADR 0206 B3) — chips + add input; saved with the page. */}
                                        {translatorSurface ? null : (
                                        <div className="u-grid u-gap-1">
                                          <span className="u-label-sm">{t('tagsLabel')}</span>
                                          <div className="u-flex u-gap-1 u-items-center u-wrap">
                                            {(selected.tags ?? []).map((tag) => (
                                              <button
                                                key={tag}
                                                type="button"
                                                className="chip"
                                                aria-label={t('removeTagLabel', { tag })}
                                                title={t('removeTagLabel', { tag })}
                                                onClick={() => setSelected((p) => (p ? { ...p, tags: (p.tags ?? []).filter((x) => x !== tag) } : p))}
                                              >
                                                {tag} <XIcon size={11} />
                                              </button>
                                            ))}
                                            <input
                                              value={newTag}
                                              onChange={(e) => setNewTag(e.target.value)}
                                              placeholder={t('tagsPlaceholder')}
                                              aria-label={t('tagsPlaceholder')}
                                              className="u-w-auto"
                                              onKeyDown={(e) => {
                                                if (e.key !== 'Enter') return;
                                                e.preventDefault();
                                                const tag = newTag.trim().toLowerCase();
                                                if (!tag) return;
                                                setSelected((p) => (p && !(p.tags ?? []).includes(tag) ? { ...p, tags: [...(p.tags ?? []), tag] } : p));
                                                setNewTag('');
                                              }}
                                            />
                                          </div>
                                        </div>
                                        )}
                </section>
                {translatorSurface || selected.kind === 'post' ? null : (
                <section className="cms-page-group" aria-labelledby="cms-pg-menu">
                  <h2 id="cms-pg-menu" className="u-fs-16 u-m-0">{t('pageGroupMenu')}</h2>
                  {/* A draft of a live page carries content only (ADR 1356): its menu place is the live page's. */}
                  {selected.draftOf ? <p className="u-label-sm">{t('menuOnLivePage')}</p> : (
                    <PageMenuFields
                      savedLabel={savedPage?.siteNav?.label}
                      value={selected.siteNav}
                      isHome={selected.slug === 'home'}
                      onChange={(siteNav) => setSelected((p) => (p ? { ...p, siteNav } : p))}
                    />
                  )}
                </section>
                )}
                <section className="cms-page-group" aria-labelledby="cms-pg-post">
                  <h2 id="cms-pg-post" className="u-fs-16 u-m-0">{t('pageGroupPost')}</h2>
                  {/* ADR 0813 — post settings: list the page on the public blog,
                                            its category, and the byline (`'me'` resolves server-side). */}
                                        {translatorSurface ? null : (
                                        <div className="u-grid u-gap-2">
                                          <label className="u-flex u-gap-2 u-items-center">
                                            <input
                                              type="checkbox"
                                              checked={selected.kind === 'post'}
                                              onChange={(e) => setSelected((p) => (p ? { ...p, kind: e.target.checked ? 'post' : 'page' } : p))}
                                            />
                                            <span>{t('postKindToggle')}</span>
                                          </label>
                                          {selected.kind === 'post' ? (
                                            <>
                                              <label className="u-grid u-gap-1">
                                                <span className="u-label-sm">{t('postCategoryLabel')}</span>
                                                <input
                                                  value={selected.category ?? ''}
                                                  placeholder={t('postCategoryPlaceholder')}
                                                  onChange={(e) => setSelected((p) => (p ? { ...p, category: e.target.value } : p))}
                                                />
                                              </label>
                                              <div className="u-grid u-gap-1">
                                                <span className="u-label-sm">{t('postAuthorLabel')}</span>
                                                <div className="u-flex u-gap-2 u-items-center u-wrap">
                                                  <span className="u-label-sm">
                                                    {selected.authorId === 'me' ? t('postAuthorPendingMe') : selected.authorId ? t('postAuthorSet') : t('postAuthorUnset')}
                                                  </span>
                                                  <Button size="sm" variant="secondary" onClick={() => setSelected((p) => (p ? { ...p, authorId: 'me' } : p))}>{t('postAuthorSetMe')}</Button>
                                                  {selected.authorId ? (
                                                    <Button size="sm" variant="quiet" onClick={() => setSelected((p) => (p ? { ...p, authorId: null } : p))}>{t('postAuthorClear')}</Button>
                                                  ) : null}
                                                </div>
                                              </div>
                                            </>
                                          ) : null}
                                        </div>
                                        )}
                </section>
                <section className="cms-page-group">
                  {/* Search and social: what search results and link previews show. */}
                                        {translatorSurface ? null : (
                                        <section className="u-grid u-gap-2" aria-labelledby="cms-seo-heading">
                                          <h3 id="cms-seo-heading" className="u-fs-14 u-m-0">{t('seoHeading')}</h3>
                                          {seoFailed ? (
                                            <Notice variant="warning" announce={t('seoReadFailed')}>{t('seoReadFailed')}</Notice>
                                          ) : !seo ? <Skeleton /> : (
                                            <>
                                              {seoLocked ? <Notice variant="info">{t('seoLiveTierReadOnly')}</Notice> : null}
                                              <label className="u-grid u-gap-1">
                                                <span className="u-flex u-gap-2 u-items-center">
                                                  <span className="u-label-sm u-flex-1">{t('seoDescriptionLabel')}</span>
                                                  <span className="u-label-sm" aria-live="polite">{t('seoDescriptionCount', { count: (seo.metaDescription ?? '').length })}</span>
                                                </span>
                                                <textarea
                                                  rows={3}
                                                  value={seo.metaDescription ?? ''}
                                                  readOnly={seoLocked}
                                                  aria-describedby="cms-seo-description-hint"
                                                  onChange={(e) => { const metaDescription = e.target.value; setSeo((cur) => (cur ? { ...cur, metaDescription } : cur)); }}
                                                />
                                                <span id="cms-seo-description-hint" className="u-label-sm">{t('seoDescriptionHint')}</span>
                                              </label>
                                              <div className="u-grid u-gap-1">
                                                <span className="u-label-sm">{t('seoImageLabel')}</span>
                                                <div className="u-flex u-gap-2 u-items-center u-wrap">
                                                  {seo.ogImageToken ? (
                                                    <img className="cms-seo-thumb" src={assetUrl(seo.ogImageToken)} alt="" />
                                                  ) : (
                                                    <span className="u-label-sm">{t('seoImageNone')}</span>
                                                  )}
                                                  {seoLocked ? null : <Button size="sm" variant="secondary" onClick={() => { void pickMedia().then((token) => { if (token) setSeo((cur) => (cur ? { ...cur, ogImageToken: token } : cur)); }); }}>{t('seoImageChoose')}</Button>}
                                                  {seo.ogImageToken && !seoLocked ? (
                                                    <Button size="sm" variant="quiet" onClick={() => setSeo((cur) => { if (!cur) return cur; const { ogImageToken: _drop, ...rest } = cur; return rest; })}>{t('seoImageRemove')}</Button>
                                                  ) : null}
                                                </div>
                                              </div>
                                            </>
                                          )}
                                        </section>
                                        )}
                </section>
                </fieldset>
                <section className="cms-page-group" aria-labelledby="cms-pg-publishing">
                  <h2 id="cms-pg-publishing" className="u-fs-16 u-m-0">{t('pageGroupPublishing')}</h2>
                  <div className="action-bar">
                                          {/* Scheduled publish (ADR 0204 C2): admin-set one-shot; the
                                              backend 409s when the approval gate is ON. Hidden on the
                                              translator surface (admin authority; would only 403). */}
                                          {!translatorSurface && (selected.status === 'draft' || selected.status === 'in_review') ? (
                                            selected.scheduledPublishAt ? (
                                              <span className="u-flex u-gap-1 u-items-center">
                                                <span className="chip chip--warning"><ClockIcon size={12} /> {t('scheduledChip', { at: formatDateTime(selected.scheduledPublishAt) })}</span>
                                                {knownNotAdmin ? null : <Button variant="quiet" className="u-w-auto" onClick={() => void unschedule()}>{t('scheduleCancel')}</Button>}
                                              </span>
                                            ) : knownNotAdmin || pageRelease.held !== null ? null : (
                                              <label className="u-flex u-gap-1 u-items-center">
                                                <span className="u-label-sm">{t('scheduleAtLabel')}</span>
                                                <input
                                                  type="datetime-local"
                                                  value={scheduleAt}
                                                  onChange={(e) => setScheduleAt(e.target.value)}
                                                  className="u-w-auto"
                                                />
                                                <Button variant="quiet" className="u-w-auto" disabled={!scheduleAt} onClick={() => void schedule()}>
                                                  <ClockIcon size={13} /> {t('scheduleSetAction')}
                                                </Button>
                                              </label>
                                            )
                                          ) : null}
                                          {/* Scheduled unpublish (ADR 0204 C2b): legal while published,
                                              or paired with a pending publish (then it must be later —
                                              the backend validates the ordering). Ungated: removing
                                              content is the fail-safe direction. */}
                                          {!translatorSurface && (selected.status === 'published' || selected.scheduledUnpublishAt || ((selected.status === 'draft' || selected.status === 'in_review') && selected.scheduledPublishAt)) ? (
                                            selected.scheduledUnpublishAt ? (
                                              <span className="u-flex u-gap-1 u-items-center">
                                                <span className="chip chip--warning"><ClockIcon size={12} /> {t('scheduledUnpublishChip', { at: formatDateTime(selected.scheduledUnpublishAt) })}</span>
                                                {/* Distinct accessible name: with the embargo pair pending, TWO
                                                    cancel buttons render — SR users need to know which lane. */}
                                                {knownNotAdmin ? null : <Button variant="quiet" className="u-w-auto" aria-label={t('scheduleUnpublishCancelAria')} onClick={() => void doCancelScheduleUnpublish()}>{t('scheduleCancel')}</Button>}
                                              </span>
                                            ) : knownNotAdmin ? null : (
                                              <label className="u-flex u-gap-1 u-items-center">
                                                <span className="u-label-sm">{t('scheduleUnpublishAtLabel')}</span>
                                                <input
                                                  type="datetime-local"
                                                  value={unpublishAt}
                                                  onChange={(e) => setUnpublishAt(e.target.value)}
                                                  className="u-w-auto"
                                                />
                                                <Button variant="quiet" className="u-w-auto" disabled={!unpublishAt} onClick={() => void doScheduleUnpublish()}>
                                                  <ClockIcon size={13} /> {t('scheduleUnpublishSetAction')}
                                                </Button>
                                              </label>
                                            )
                                          ) : null}
                                        </div>
                                      {/* Preview links (ADR 0204 C3) — sharing owns mint/revoke/expiry;
                                          this panel is the CMS affordance over it. Keyed by page (same
                                          remount rule as History). */}
                                      {translatorSurface ? null : (
                                      <details
                                        key={`pl-${selected.pageId}`}
                                        className="surface-card u-gap-2"
                                        onToggle={(e) => { if ((e.target as HTMLDetailsElement).open && previewLinks === null) loadPreviewLinks(selected.pageId); }}
                                      >
                                        <summary className="u-label-sm"><LinkIcon size={13} /> {t('previewLinksHeading')}</summary>
                                        <div className="u-grid u-gap-1 u-mt-2">
                                          <div className="u-flex u-gap-1 u-items-center">
                                            <span className="u-label-sm u-flex-1">{t('previewLinksLede')}</span>
                                            {mayWrite ? <Button variant="quiet" className="u-w-auto" onClick={() => void createPreviewLink()}><PlusIcon size={13} /> {t('previewLinkCreate')}</Button> : null}
                                          </div>
                                          {!previewLinks ? <Skeleton /> : previewLinksFailed ? (
                                            <span className="u-label-sm">{t('previewLinksFailed')}</span>
                                          ) : previewLinks.length === 0 ? (
                                            <span className="u-label-sm">{t('previewLinksEmpty')}</span>
                                          ) : previewLinks.map((l) => (
                                            // ADR 0448 P2 — hashed at rest: the URL was copied at mint and
                                            // cannot be re-read; the fingerprint identifies the link.
                                            <div key={l.tokenHash} className="u-flex u-gap-2 u-items-center u-wrap">
                                              <span className="u-label-sm u-flex-1">{l.label ?? l.tokenHash.slice(0, 8)}{l.expiresAt ? ` · ${t('previewLinkExpires', { at: formatDateTime(l.expiresAt) })}` : ''}</span>
                                              {!mayWrite ? null : <Button
                                                variant="quiet" className="u-w-auto"
                                                onClick={() => { void revokeLink(orgId, l.tokenHash).then(() => { loadPreviewLinks(selected.pageId); toast.success(t('previewLinkRevoked')); }).catch((e) => toast.error(apiErrMsg(e, t('previewLinkFailed')))); }}
                                              >{t('previewLinkRevoke')}</Button>}
                                            </div>
                                          ))}
                                        </div>
                                      </details>
                                      )}
                </section>
                <section className="cms-page-group">
                  {/* Version history (ADR 0206 B1) — lazy; one read per open. Keyed
                                          by page so switching pages remounts it CLOSED (an open panel
                                          would otherwise strand on a skeleton — versions reset lazily). */}
                                      {translatorSurface ? null : (
                                      <details
                                        key={selected.pageId}
                                        ref={historyRef}
                                        open={historyOpen}
                                        className="surface-card u-gap-2"
                                        onToggle={(e) => { const open = (e.target as HTMLDetailsElement).open; setHistoryOpen(open); if (open && versions === null) loadVersions(selected.pageId); }}
                                      >
                                        <summary className="u-label-sm"><ClockIcon size={13} /> {t('historyHeading')}</summary>
                                        <div className="u-grid u-gap-1 u-mt-2">
                                          {versionsFailed ? (
                                            <span className="u-label-sm">{t('historyFailed')}</span>
                                          ) : !versions ? <Skeleton /> : versions.length === 0 ? (
                                            <span className="u-label-sm">{t('historyEmpty')}</span>
                                          ) : versions.map((v) => (
                                            <div key={v.versionId} className="u-flex u-gap-2 u-items-center u-wrap">
                                              {v.origin === 'seed'
                                                ? <span className="chip chip--accent" title={t('historySeedOfferHint')}>{t('historySeedOffer')}</span>
                                                : v.origin === 'agent'
                                                  ? <span className="chip chip--ai" title={t('historyBeforeAgentHint')}>{t('historyBeforeAgent')}</span>
                                                  : <span className="chip chip--muted">v{v.version}</span>}
                                              <span className="u-label-sm">{formatDateTime(v.publishedAt)}{v.origin === 'agent' ? null : <> · {v.publishedBy}</>}</span>
                                              {liveVersion === v.version && v.origin !== 'seed' && v.origin !== 'agent'
                                                ? <span className="chip chip--success" title={t('historyLiveHint')}>{t('historyLiveChip')}</span>
                                                : null}
                                              <span className="u-flex-1" />
                                              <Button variant="quiet" className="u-w-auto" loading={comparingId === v.versionId} disabled={comparingId !== null} onClick={(e) => void compareVersion(v.versionId, e.currentTarget)}>{t('historyDiff')}</Button>
                                              {knownNotAdmin || selected.status !== 'published' || liveVersion === v.version ? null : (
                                                <Button variant="quiet" className="u-w-auto" onClick={() => void rollback(v.versionId, v.version)}>
                                                  <RotateCcwIcon size={13} /> {t('historyRollback')}
                                                </Button>
                                              )}
                                              {knownNotAdmin ? null : (
                                                <Button variant="quiet" className="u-w-auto" onClick={() => void restore(v.versionId, v.version)}>
                                                  <RotateCwIcon size={13} /> {t('historyRestore')}
                                                </Button>
                                              )}
                                            </div>
                                          ))}
                                        </div>
                                      </details>
                                      )}
                </section>
                <section className="cms-page-group">
                  {/* Page experiments (ADR 0236 — campaign gap D1): variants over the
                                          page's captured versions, consent-gated visitor assignment on
                                          the public read, promote-winner via restore→publish. */}
                                      {translatorSurface ? null : (
                                      <PageExperimentsPanel
                                        orgId={orgId}
                                        pageId={selected.pageId}
                                        mayWrite={mayWrite}
                                        mayManage={canManage !== false}
                                        versions={versions}
                                        onLoadVersions={() => loadVersions(selected.pageId)}
                                        onPageChanged={() => { open(selected.pageId); loadPages(orgId); }}
                                      />
                                      )}
                </section>
                </div>

            ) : (
              <div className="cms-ws-canvas">
                {effectivePreviewLocale !== baseLocale && resolvedSections.length > 0 ? (
                  <div className="u-flex u-gap-1 u-items-center u-wrap">
                    <span className="chip chip--accent">{t('previewLocaleChip', { locale: effectivePreviewLocale })}</span>
                    {previewingWithheld ? (
                      /* Review F5 — a withheld locale must never read as "complete":
                         visitors currently get base; the preview says so. */
                      <span className="chip chip--warning">{t('previewLocaleWithheldBadge', { locale: effectivePreviewLocale, base: baseLocale })}</span>
                    ) : previewResolved.fallbackCount > 0 ? (
                      <span className="u-label-sm">{t('previewLocaleFallback', { count: previewResolved.fallbackCount, total: resolvedSections.length, base: baseLocale })}</span>
                    ) : (
                      <span className="u-label-sm">{t('previewLocaleComplete')}</span>
                    )}
                  </div>
                ) : null}
                {dynamicScan.invalid.length > 0 ? (
                  <Notice variant="warning">{t('dynamicInvalid', { tokens: dynamicScan.invalid.join(', '), example: '{{utm_term|Default text}}' })}</Notice>
                ) : null}
                {workspaceMode === 'preview' && dynamicScan.used.length > 0 ? (
                  <fieldset className="u-flex u-gap-2 u-items-center u-wrap">
                    <legend className="u-label-sm">{t('dynamicPreviewLegend')}</legend>
                    {dynamicScan.used.map((param) => {
                      const raw = previewTry[param] ?? '';
                      const refused = raw.trim() !== '' && !safeDynamicValue(raw);
                      return (
                        <label key={param} className="u-flex u-gap-1 u-items-center">
                          <span className="u-label-sm">{param}</span>
                          <input
                            className="ui-input u-w-auto"
                            value={raw}
                            maxLength={DYNAMIC_VALUE_MAX * 2}
                            placeholder={t('dynamicPreviewPlaceholder')}
                            aria-invalid={refused || undefined}
                            onChange={(e) => setPreviewTry((prev) => ({ ...prev, [param]: e.target.value }))}
                          />
                          {refused ? <span className="u-label-sm">{t('dynamicPreviewRefused', { max: DYNAMIC_VALUE_MAX })}</span> : null}
                        </label>
                      );
                    })}
                  </fieldset>
                ) : null}
                {resolvedSections.length === 0 ? (
                  <StateCard
                    icon={<FileTextIcon />}
                    title={t('previewEmpty')}
                    {...(workspaceMode === 'edit' && !translatorSurface && !structureLocked
                      ? { action: <Button variant="primary" size="sm" onClick={() => setInsertAt(0)}><PlusIcon size={14} /> {t('canvasAddFirst')}</Button> }
                      : {})}
                  />
                ) : (
                  allSizes ? (
                    <AllSizes
                      selected={sizeDevice}
                      onSelect={setSizeDevice}
                      page={previewResolved}
                      nameOf={(id) => { const x = previewResolved.sections.find((y) => y.sectionId === id); return x ? sectionLabel(x) || t(`sectionType_${x.type}`, { defaultValue: x.type }) : ''; }}
                      onOpen={workspaceMode === 'edit' ? (device, id) => { setSizeDevice(device); selectSection(id); } : undefined}
                      renderFrame={pageFrame}
                    />
                  ) : (
                    <div className="cms-preview-stage">
                      <div className="cms-preview-device" style={DEVICE_MAXW[oneDevice] ? { maxWidth: DEVICE_MAXW[oneDevice] } : undefined}>
                        {pageFrame(oneDevice, true)}
                      </div>
                    </div>
                  )
                )}
              </div>
            )}
            </TabPanel>
            </div>
            {assistantHere && assistantOpen ? (
              <PageAssistant
                key={selected.pageId}
                agentId={CMS_CONTENT_EDITOR_AGENT}
                orgId={orgId}
                page={selected}
                sections={selected.sections}
                selected={chosenPart}
                unsavedLive={selected.status === 'published' && hasUnsavedEdits(selected, savedPage)}
                save={async () => (hasUnsavedEdits(selected, savedPage) ? save({ silent: true }) : true)}
                onPage={adoptAccepted}
                onClose={() => { setAssistantOpen(false); assistantBtnRef.current?.focus(); }}
                errorMessage={(e) => apiErrMsg(e, t('saveFailed'))}
              />
            ) : null}
            </div>
          </div>
        )}
        </>
      )}
      </OrgSelectionState>
      )}

      {commentsOn && commentsAt !== null && selected && savedPage ? (
        <PageComments
          orgId={orgId}
          pageId={selected.pageId}
          version={savedPage.version}
          sections={commentSections}
          thread={pageComments.thread}
          openAt={commentsAt}
          onThread={pageComments.setThread}
          onClose={closeComments}
        />
      ) : null}

      {/* PAG-06 — start a page from a template; mounted (and read) only when opened. */}
      {releaseDialog && selected && livePageId ? (
        <AddToReleaseDialog orgId={orgId} pageId={livePageId} live={selected.status === 'published'} state={pageRelease} onClose={() => setReleaseDialog(false)}
          onAdded={() => { setReleaseDialog(false); pageRelease.reload(); toast.success(t('releaseAdded')); }} />
      ) : null}
      {importOpen && orgId ? <PageImportDialog orgId={orgId} errorMessage={apiErrMsg} onCreated={importCreated} onClose={() => setImportOpen(false)} /> : null}
      {templatesOpen && orgId ? <PageTemplatePicker orgId={orgId} busy={busy} onUse={(tpl) => void createFromTemplate(tpl)} onClose={() => setTemplatesOpen(false)} /> : null}
      {/* Add a section at an insertion point on the Edit tab. */}
      {insertAt !== null ? (
        <Components.Provider value={components}>
          <SectionPicker
            sharedSections={sharedSections}
            onPick={(section) => insertSection(insertAt, section)}
            onClose={() => setInsertAt(null)}
          />
        </Components.Provider>
      ) : null}

      {/* Review before Publish / Approve / Submit (ADR 0828 phase 3). */}
      {pendingAction && selected ? (
        <PublishChecklist
          page={selected}
          sharedName={(id) => sharedSections.find((x) => x.sharedSectionId === id)?.name}
          action={pendingAction}
          checks={publishChecks(selected, seo, { baseLocale, locales, resolvedSections, sharedUnread: a11ySharedUnread, ...(selected.draftOf || selected.publishedVersion !== undefined || selected.status === 'published' || selected.status === 'archived' ? {} : { livePictures: NOT_LIVE }), ...(visitsMeasured === undefined ? {} : { measured: visitsMeasured }), ...(formStates ? { formStates } : {}), ...(sitePages ? { sitePages } : {}), ...(redirectsFrom ? { redirectsFrom } : {}) })}
          busy={busy}
          onConfirm={() => { const a = pendingAction; void runAction(a).then((ok) => { if (ok) setPendingAction(null); }); }}
          onFix={(c) => {
            setPendingAction(null);
            const shared = c.sharedSectionId ? sharedSections.find((x) => x.sharedSectionId === c.sharedSectionId) : undefined;
            if (shared) openSharedEditor(shared, c.locale);
            else if (c.sectionId) selectSection(c.sectionId, c.locale);
            else setWorkspaceMode('page');
          }}
          onClose={() => setPendingAction(null)}
        />
      ) : null}

      {/* Media picker (ADR 0206 B4) — resolves the in-flight pick. */}
      {pickerResolve ? (
        <MediaPickerDialog
          orgId={orgId}
          onSelect={(asset) => { upsertPickedAsset(asset); pickerResolve(asset.serveToken ?? null); setPickerResolve(null); }}
          onClose={() => { pickerResolve(null); setPickerResolve(null); }}
        />
      ) : null}

      {/* Field-level version diff (ADR 0206 B1) — snapshot vs the CURRENT editor content. */}
      {diffVersion && selected ? (
        <Modal onClose={closeDiff} label={t('diffTitle', { version: diffVersion.version })} className="surface-card hire-modal cms-diff" showClose>
          <VersionDiff
            from={diffVersion}
            to={selected}
            onTake={readOnly ? undefined : (entry) => takeFromVersion(diffVersion, entry)}
            onUseWhole={knownNotAdmin ? undefined : () => { const v = diffVersion; setDiffVersion(null); void restore(v.versionId, v.version); }}
          />
        </Modal>
      ) : null}

      {/* Accessibility checker (ADR 0363 P2) — the shared authored-content check. */}
      {a11yIssues !== null ? (
        <Modal onClose={() => setA11yIssues(null)} label={t('a11y:panelTitle')} showClose>
          <A11yIssuesPanel
            issues={a11yIssues}
            incomplete={a11yIncomplete ? t('a11y:panelIncompleteShared') : undefined}
            describeRef={describeA11yRef}
            // Close, then scroll to the section and focus its Edit button (after the
            // modal's own focus restore, which jumpToSection's timeout follows).
            // From another tab the canvas is not mounted yet, so open the section's
            // editor there instead (it focuses its first field as it opens).
            onLocate={(ref) => {
              setA11yIssues(null);
              const id = splitA11yRef(ref).sectionId;
              if (a11yLocateAction(workspaceMode) === 'jump') jumpToSection(id); else selectSection(id);
            }}
          />
        </Modal>
      ) : null}

      {/* Shared-section editor (ADR 0204 C4) — the impact list ("these pages
          change") shows BEFORE save; save confirms when pages are impacted. */}
      {editShared ? (
        <Modal onClose={() => setEditShared(null)} label={t('sharedEditTitle', { name: editShared.name })}>
          <div className="u-grid u-gap-2">
            <label className="u-grid u-gap-1">
              <span className="u-label-sm">{t('sharedNameLabel')}</span>
              <input value={editShared.name} onChange={(e) => setEditShared((s) => (s ? { ...s, name: e.target.value } : s))} />
            </label>
            {editShared.localizations && Object.keys(editShared.localizations).length > 0 ? (
              <SelectField label={t('sharedLanguageLabel')} value={sharedLocale} onChange={(e) => setSharedLocale(e.target.value)}>
                <option value="">{t('localeTabBase', { locale: localeLabel(baseLocale) })}</option>
                {Object.keys(editShared.localizations).map((loc) => <option key={loc} value={loc}>{localeLabel(loc)}</option>)}
              </SelectField>
            ) : null}
            <SectionFields
              key={sharedLocale}
              section={{ sectionId: editShared.sharedSectionId, type: editShared.type, data: sharedLocale ? editShared.localizations?.[sharedLocale] ?? {} : editShared.data }}
              {...(sharedLocale ? { baseData: editShared.data } : {})}
              assets={assets}
              onChange={(data) => setEditShared((s) => (!s ? s : sharedLocale ? { ...s, localizations: { ...s.localizations, [sharedLocale]: data } } : { ...s, data }))}
              onPickMedia={pickMedia}
              libraryAlt={libraryAlt}
            />
            {sharedImpactFailed ? (
              <Notice variant="warning" announce={t('sharedImpactUnknown')}>{t('sharedImpactUnknown')}</Notice>
            ) : !sharedImpact ? <Skeleton /> : (
              <Notice variant={sharedImpact.length > 0 ? 'warning' : 'info'}>
                {sharedImpact.length > 0
                  ? t('sharedImpactWarning', { count: sharedImpact.length, pages: sharedImpact.map((p) => p.title).join(' · ') })
                  : t('sharedImpactNone')}
              </Notice>
            )}
            {sharedLocked ? <Notice variant="info">{t(mayWrite ? 'sharedLiveTierReadOnly' : lookOnly)}</Notice> : null}
            <div className="action-bar">
              <span className="u-flex-1" />
              <Button variant="primary" disabled={sharedLocked} onClick={() => void saveShared()}><SaveIcon /> {t('common:save')}</Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
    </PreviewDeviceContext.Provider>
    </KeptTexts.Provider>
  );
}

/** The rendered diff body: title change + per-section field changes. */
function VersionDiff({ from, to, onTake, onUseWhole }: {
  from: PageVersion;
  to: Page;
  onTake?: ((entry: SectionDiffEntry) => void) | undefined;
  onUseWhole?: (() => void) | undefined;
}): JSX.Element {
  const { t } = useTranslation(['cms', 'cms-fields']);
  // `heading`, or `pt-BR · heading` for a translation.
  const fieldLabel = (key: string): string => { const at = key.lastIndexOf(' · '); return at < 0 ? fieldName(t, key) : `${key.slice(0, at)} · ${fieldName(t, key.slice(at + 3))}`; };
  // A seeded update's sections carry freshly minted ids: pair them by position.
  const entries = diffSections(from.snapshot.sections, to.sections, { pairByPosition: from.origin === 'seed' });
  const titleChanged = from.snapshot.title !== to.title;
  const kindChip = (kind: string): string => {
    switch (kind) {
      case 'added': return 'chip chip--success';
      case 'removed': return 'chip chip--warning';
      case 'moved': return 'chip chip--muted';
      default: return 'chip chip--accent'; // changed
    }
  };
  const nameOf = (e: SectionDiffEntry): string => {
    const s = from.snapshot.sections.find((x) => x.sectionId === e.sectionId) ?? to.sections.find((x) => x.sectionId === (e.toSectionId ?? e.sectionId));
    return (s && sectionLabel(s)) || t(`sectionType_${e.type}`, { defaultValue: e.type });
  };
  return (
    <div className="u-grid u-gap-3">
      <div className="u-grid u-gap-1">
        <h2 className="u-fs-16 u-m-0">{from.origin === 'seed' ? t('diffSeedTitle') : t('diffTitle', { version: from.version })}</h2>
        <p className="u-label-sm u-m-0">{t('diffLede')}</p>
      </div>
      {!titleChanged && entries.length === 0 ? (
        <span className="u-label-sm">{t('diffNoChanges')}</span>
      ) : null}
      {titleChanged ? (
        <div className="u-grid u-gap-1">
          <span className="u-label-sm">{t('titleLabel')}</span>
          <div className="cms-diff-cols">
            <div className="cms-diff-col"><span className="u-label-sm">{t('diffVersionCol')}</span><span>{from.snapshot.title}</span></div>
            <div className="cms-diff-col"><span className="u-label-sm">{t('diffDraftCol')}</span><span>{to.title}</span></div>
          </div>
        </div>
      ) : null}
      {entries.map((e) => (
        <section key={e.sectionId} className="cms-diff-entry" aria-label={nameOf(e)}>
          <div className="u-flex u-gap-2 u-items-center u-wrap">
            <strong className="u-flex-1">{nameOf(e)}</strong>
            <span className={kindChip(e.kind)}>{t(`diffKind_${e.kind}`)}</span>
            {!onTake ? null : e.kind === 'changed' ? (
              <Button variant="secondary" size="sm" aria-label={t('diffTakeAria', { section: nameOf(e) })} onClick={() => onTake(e)}>{t('diffTake')}</Button>
            ) : e.kind === 'removed' ? (
              <Button variant="secondary" size="sm" aria-label={t('diffPutBackAria', { section: nameOf(e) })} onClick={() => onTake(e)}>{t('diffPutBack')}</Button>
            ) : null}
          </div>
          {e.kind === 'added' ? <span className="u-label-sm">{t('diffOnlyInDraft')}</span> : null}
          {e.kind === 'removed' ? <span className="u-label-sm">{t('diffOnlyInVersion')}</span> : null}
          {e.fields.map((f) => (
            <div key={f.key} className="u-grid u-gap-1">
              <span className="u-label-sm">{fieldLabel(f.key)}</span>
              <div className="cms-diff-cols">
                <div className="cms-diff-col" data-side="version"><span className="u-label-sm">{t('diffVersionCol')}</span><span className="cms-diff-text">{f.from || t('diffEmptyValue')}</span></div>
                <div className="cms-diff-col" data-side="draft"><span className="u-label-sm">{t('diffDraftCol')}</span><span className="cms-diff-text">{f.to || t('diffEmptyValue')}</span></div>
              </div>
            </div>
          ))}
        </section>
      ))}
      {onTake || onUseWhole ? (
        <div className="action-bar">
          <span className="u-label-sm u-flex-1">{t('diffUndoHint')}</span>
          {onUseWhole ? <Button variant="secondary" onClick={onUseWhole}>{t('diffUseWhole')}</Button> : null}
        </div>
      ) : null}
    </div>
  );
}

// The section editor + preview now live in the shared `SectionsEditor` /
// `SectionRenderer` (ADR 0027) so the org CMS editor and the host-level home-page
// editor use the same controls.
