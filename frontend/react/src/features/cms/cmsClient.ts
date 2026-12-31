/**
 * CMS API client (ADR 0009). Org-scoped under /host/openwop-app/cms/orgs/:orgId.
 * Section assets are Media-Library tokens (the editor offers the org's media
 * assets via `listMediaAssets`).
 */
import { localeLabel } from './contentLocale.js';
import i18n from '../../i18n/index.js';
import type { GateReport } from '../experiments/GateChecklist.js';
import { authedHeaders, config, fetchOpts } from '../../client/config.js';

export interface Org { orgId: string; name: string }

/**
 * The reserved system-site org id (ADR 0027). The public front page is a real
 * CMS page living here; a super admin edits it through the standard CMS routes
 * (the backend's `requireCmsScope` grants host authority for this one org). It's
 * a well-known, non-secret id — it appears in the public page URL
 * (`/public/host-site/pages/home`) — so the SPA may reference it directly.
 */
export { SYSTEM_SITE_ORG } from './siteOrg.js';
export type PageStatus = 'draft' | 'in_review' | 'published' | 'archived';
export const PAGE_STATUSES: readonly PageStatus[] = ['draft', 'in_review', 'published', 'archived'];
export type SectionType = 'component' | 'hero' | 'richText' | 'image' | 'cta' | 'columns' | 'productGrid' | 'form' | 'pricing' | 'entityList' | 'entityDetail' | 'comparison' | 'faq' | 'quotes' | 'fields' | 'video' | 'statusTable' | 'dateCalc' | 'conversation' | 'featureIndex' | 'decisionTree' | 'scheduleSim' | 'films' | 'marginCalc' | 'allowanceGap' | 'partyViews' | 'stageChart' | 'downtimeCalc' | 'embed'; // ADR 1080, ADR 1105
// The `comparison` matrix (ADR 0485) is HOST-AUTHORED (seeded via code), not built
// through the visual editor — so it is a member of the type union (the renderer
// handles it) but deliberately absent from the editor's add-section picker below.
// `fields` (ADR 0748) is the same: created through the RFC 0103 content API,
// editable here once it exists, not offered as a blank block. `component` (ADR 1365) is
// added from the organisation's own components, which the picker lists by name.
export const SECTION_TYPES: readonly SectionType[] = ['hero', 'richText', 'image', 'cta', 'columns', 'productGrid', 'form', 'pricing', 'entityList', 'entityDetail', 'faq', 'quotes', 'video', 'statusTable', 'dateCalc', 'conversation', 'featureIndex', 'decisionTree', 'scheduleSim', 'films', 'marginCalc', 'allowanceGap', 'partyViews', 'stageChart', 'downtimeCalc', 'embed'];
export interface Section {
  sectionId: string;
  type: SectionType;
  data: Record<string, unknown>;
  /** Sparse per-locale overrides (RFC 0103 / ADR 0064); absent on non-localized sections. */
  localizations?: Record<string, Record<string, unknown>>;
  /** Shared-section reference (ADR 0204 C4) — the section inherits the shared
   *  content at delivery; its own data stays empty until detached. */
  ref?: { sharedSectionId: string };
  /** ADR 0592 §3 — AI-authorship provenance: locale → ISO instant the overlay
   *  was machine-drafted. Absent = human-authored (or a pre-fix row — no
   *  backfill). Cleared when a human edits the overlay. */
  aiDrafted?: Record<string, string>;
  /** ADR 1368 D4 — fields a run or an agent wrote last (`heading`, `@fr/heading`).
   *  Server-owned: what a client sends is ignored. */
  agentEdits?: { at: string; source: 'run' | 'accepted'; runId?: string; agentId?: string; acceptedBy?: string; paths: string[] }[];
  /** ADR 0861 D6 — server-owned translation-status stamp (opaque here; the
   *  verdicts come from `getTranslationStatus`). */
  sourceDigest?: Record<string, string>;
}

/** ADR 0861 D6 — one overlay's status: `outdated` = the base text it translates
 *  changed since it was written; `unknown` = written before status existed. */
export type TranslationStatus = 'missing' | 'current' | 'outdated' | 'unknown';
export interface PageTranslationStatus {
  locales: string[];
  sections: Record<string, Record<string, TranslationStatus>>;
  counts: Record<string, Record<TranslationStatus, number>>;
}

/** A reusable org-owned section pages inherit by reference (ADR 0204 C4). */
export interface SharedSection {
  sharedSectionId: string;
  name: string;
  type: SectionType;
  data: Record<string, unknown>;
  localizations?: Record<string, Record<string, unknown>>;
  version: number;
  updatedAt: string;
}

/** Per-org content-locale settings (ADR 0064). Invariant: baseLocale ∉ supportedLocales. */
export interface LanguageSettings {
  baseLocale: string;
  supportedLocales: string[];
  autoTranslateOnPublish: boolean;
}
export interface Page {
  pageId: string;
  /** The workspace the page is in; the workspace's own pages have it as their organisation too. */
  tenantId?: string;
  title: string;
  slug: string;
  status: PageStatus;
  sections: Section[];
  /** Editor-facing labels for list filtering (ADR 0206 B3). */
  tags?: string[];
  /** ADR 0391 — `'post'` lists the page on the public blog; absent = a page. */
  kind?: 'page' | 'post';
  /** ADR 0391 — the post byline principal (opaque). ADR 0813: the editor sends
   *  `'me'` (the server resolves it to the caller) or `null` (clear). */
  authorId?: string | null;
  /** ADR 0391 — the post's primary category (slugified server-side). */
  category?: string;
  /** One-shot scheduled publish time (ISO, ADR 0204 C2); absent when none. */
  scheduledPublishAt?: string;
  /** ADR 0836 D3 — the version the scheduled publish will ship. */
  scheduledPublishVersion?: number;
  /** In the answer to setting that time: what would stop the page going live today. */
  blockers?: unknown[];
  scheduledUnpublishAt?: string;
  /** Per-locale publish state (ADR 0205 D2) — absent key = published with the
   *  page; 'draft' = withheld from delivery (falls back per RFC 0103). */
  localePublishState?: Record<string, 'draft' | 'published'>;
  /** List items a run's draft had no room for. */
  leftOut?: Array<{ field: string; count: number; max: number; sectionId?: string }>;
  /** ADR 1356 — on a draft of changes to a live page: that page's id. */
  draftOf?: string;
  /** ADR 1049 — where the page sits in the site's menu. `null` clears it. */
  siteNav?: PageSiteNav | null;
  version: number;
  publishedVersion?: number;
  updatedAt: string;
}

/** ADR 1049 — the server's closed list (`cmsService.ts` `SITE_NAV_GROUPS`). */
export type SiteNavGroup = 'product' | 'audience' | 'resources' | 'trust' | 'company' | 'legal';
/** ADR 1049 — a page's menu placement. A save replaces the whole object, so keys the
 *  editor has no control for (`links`, `cta`, `featured`, …) must be passed through. */
export interface PageSiteNav {
  group?: SiteNavGroup;
  label?: string;
  order?: number;
  primary?: boolean;
  groupLabel?: string;
  /** ADR 1362 — draw the page without the site's menu and footer. */
  frame?: 'none';
  [other: string]: unknown;
}

/** A translator's locale grant (ADR 0205 D1) — narrows the member's CMS write
 *  to the granted locales' overlays. */
export interface CmsLocaleGrant { subject: string; locales: string[]; updatedAt: string }
/** A content capture (one per DISTINCT content version — ADR 0206 B1).
 *  `publishedAt/publishedBy` read as capturedAt/capturedBy (names kept for
 *  stored-row compatibility). */
export interface PageVersion {
  versionId: string;
  version: number;
  snapshot: { title: string; slug: string; sections: Section[] };
  publishedAt: string;
  publishedBy: string;
  /** Why the row exists. `'seed'` (ADR 0817): newer content from the code that
   *  created the page, offered instead of overwriting a page a person edited;
   *  Restore adopts it into the draft. `'variant'` (ADR 1290): the live page with
   *  one section changed, made as a test arm; it is not page history. */
  origin?: 'publish' | 'submit' | 'seed' | 'variant' | 'agent';
  /** ADR 1290 — what a `'variant'` row changed. */
  variantOf?: { baseVersion: number; sectionId: string; fields: string[] };
}
/** UXG-1112-14 — a history entry without its sections (`?summary=1`). Compare reads
 *  the whole capture with `getVersion`. */
export type PageVersionSummary = Omit<PageVersion, 'snapshot'> & { snapshot: { title: string; slug: string } };
/** Per-locale counts of AI-drafted overlays a submit produced (ADR 0064
 *  amendment — autoTranslateOnPublish). Absent when nothing was drafted. */
export type AutoTranslated = Record<string, number>;
/** ADR 0592 §9 (CMSL-5) — how the submit-time sweep DEGRADED, when it did:
 *  call cap hit / provider failed mid-sweep / N unusable translations. Absent
 *  = the sweep completed (or never ran). */
export interface AutoTranslateDegraded { capped?: boolean; errored?: boolean; timedOut?: boolean; invalid?: number; conflict?: boolean }
/** ADR 1100 D2 — `altText`/`altTextSource` (media's ADR 0363 fields) let a
 *  placed picture take the library's description. */
export interface MediaAssetRef { assetId: string; name: string; serveUrl: string; serveToken?: string; altText?: string; altTextSource?: 'human' | 'ai' | 'decorative' }
export type WorkflowAction = 'submit' | 'approve' | 'reject' | 'publish' | 'archive' | 'unpublish';

const root = `${config.baseUrl}/host/openwop-app`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

/**
 * ADR 0592 §1/§6 — a typed API error carrying the backend envelope's stable
 * `error` CODE + `details`, not only the English `message`. Callers branch on
 * `code` (machine-stable, locale-independent) and keep `message` as the raw
 * detail — never the other way round (the `/not enabled/i` regex family this
 * replaces broke the moment the envelope localized).
 */
export class CmsApiError extends Error {
  constructor(
    message: string,
    /** The envelope's stable error code (`conflict`, `not_found`, …) or null when the body was not an envelope. */
    public readonly code: string | null,
    public readonly status: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'CmsApiError';
  }
}

/** ADR 1366 — the refusals of a site release. The server names the pages; the page says it in
 *  the reader's language. */
function releaseErrorInfo(d: Record<string, unknown> | undefined): { key: string; options?: Record<string, unknown> } | null {
  const list = Array.isArray(d?.problems) ? d.problems : Array.isArray(d?.edited) ? d.edited : [];
  const pages = (list as Array<{ pageId?: unknown; title?: unknown }>).map((p) => (p?.pageId === 'site-style' ? i18n.t('cms:releaseStyles') : `“${String(p?.title ?? '')}”`)).join(', ');
  switch (d?.reason) {
    case 'in_release': return { key: 'errInRelease', options: { release: typeof d.releaseName === 'string' ? d.releaseName : '' } };
    case 'release_switching': return { key: 'errReleaseSwitching' };
    case 'release_state': case 'release_changed': return { key: 'errReleaseChanged' };
    case 'release_blocked': return { key: 'errReleaseBlocked', options: { pages } };
    case 'approval_needed': return { key: 'errReleaseNeedsApproval' };
    case 'edited_since': return { key: 'errReleaseEditedSince', options: { pages } };
    case 'undo_expired': return { key: 'errReleaseUndoExpired' };
    case 'nothing_to_undo': return { key: 'errReleaseNothingToUndo' };
    case 'page_in_review': return { key: 'errReleasePageInReview' };
    case 'page_scheduled': return { key: 'errReleasePageScheduled' };
    case 'style_no_changes': case 'style_moved': case 'style_brand_gone': case 'style_brand_changed': case 'style_brand_locked': case 'other_release': return { key: `releaseProblem_${d.reason}` };
    case 'no_changes': return { key: 'releaseProblem_no_changes' };
    case 'component_in_use': return { key: 'errComponentInUse' }; // ADR 1365
    case 'component_changed': return { key: 'errComponentChanged' };
    default: return null;
  }
}

/** Bytes from an error's details, in whole kB as the server's own message rounds them. */
const kB = (v: unknown): number | string => (typeof v === 'number' && Number.isFinite(v) ? Math.ceil(v / 1000) : '?');

/** Where the notes a refusal found stand: the section, its language, or the shared section. */
function notesLeftInfo(details: Record<string, unknown> | undefined): { key: string; options?: Record<string, unknown> } {
  const all = (Array.isArray(details?.blockers) ? (details.blockers as Array<{ name?: unknown; locale?: unknown; sharedSectionId?: unknown; words?: unknown }>) : []).filter((b) => typeof b?.name === 'string');
  // Notes first; a page with none left may still show a picture nobody has described.
  const notes = all.filter((b) => b.words !== true);
  const say = (list: typeof notes): string => list.map((b) => `“${String(b.name)}”${typeof b.locale === 'string' ? ` (${localeLabel(b.locale)})` : ''}`).join(', ');
  if (notes.length === 0 && all.length > 0) return { key: 'errPictureWords', options: { places: say(all) } };
  const [shared, own] = [notes.filter((b) => b.sharedSectionId !== undefined), notes.filter((b) => b.sharedSectionId === undefined)];
  if (typeof details?.pageTitle === 'string' && shared.length > 0) return { key: 'errSharedHasNotes', options: { shared: say(shared), title: details.pageTitle } };
  if (shared.length > 0) return own.length > 0 ? { key: 'errPublishBlockedBoth', options: { places: say(own), shared: say(shared) } } : { key: 'errPublishBlockedShared', options: { shared: say(shared) } };
  return own.length > 0 ? { key: 'errPublishBlockedAt', options: { places: say(own) } } : { key: 'errPublishBlocked' };
}

/** The live pages a new language would show unfinished, and where each text is changed: a shared
 *  section has its own editor, and the page's editor shows no languages for it. */
function languageNotReadyInfo(d: Record<string, unknown>, pages: readonly unknown[]): { key: string; options: Record<string, unknown> } {
  const quoted = (names: readonly unknown[]): string => [...new Set(names.map((n) => `“${String(n ?? '')}”`))].join(', ');
  const found = (Array.isArray(d.blockers) ? d.blockers : []) as Array<{ locale?: unknown; name?: unknown; sharedSectionId?: unknown } | null>;
  const live = pages as Array<{ title?: unknown; onlyShared?: unknown } | null>;
  const shared = quoted(found.filter((b) => b?.sharedSectionId !== undefined).map((b) => b?.name));
  const options = { pages: quoted(live.map((p) => p?.title)), languages: [...new Set(found.flatMap((b) => (typeof b?.locale === 'string' ? [localeLabel(b.locale)] : [])))].join(', ') };
  if (!shared) return { key: 'errLanguageNotReady', options };
  const own = live.filter((p) => p?.onlyShared !== true);
  return own.length === 0 ? { key: 'errLanguageNotReadyShared', options: { ...options, shared } } : { key: 'errLanguageNotReadyBoth', options: { ...options, shared, own: quoted(own.map((p) => p?.title)) } };
}

/** A text or a list over its limit: which section, in which language, and which item of its list. */
function overLimitInfo(d: Record<string, unknown>): { key: string; options?: Record<string, unknown> } | null {
  const { max, count, length, path, field } = d;
  const long = d.reason === 'too_long';
  const size = long ? length : count;
  if (typeof max !== 'number' || typeof size !== 'number') return null;
  if (field === 'sections') return { key: 'errTooManySections', options: { count: size, max } };
  if (long && field === 'title') return { key: 'saveTitleTooLong', options: { max } };
  const options = long ? { length: size, max, over: size - max } : { count: size, max };
  if (typeof d.section !== 'string') return { key: long ? 'errTextTooLong' : 'errTooManyItems', options };
  const section = `${d.section}${typeof d.locale === 'string' ? ` (${localeLabel(d.locale)})` : ''}`;
  const item = typeof path === 'string' ? /\/(\d+)/.exec(path)?.[1] : undefined;
  return item === undefined
    ? { key: long ? 'errTextTooLongIn' : 'errTooManyItemsIn', options: { ...options, section } }
    : { key: long ? 'errTextTooLongItem' : 'errTooManyItemsItem', options: { ...options, section, item: Number(item) + 1 } };
}

/**
 * ADR 0592 §6 (CMSLU-7) — map a KNOWN backend error CODE to a cms-namespace
 * i18n key (+ interpolation options), so the primary error surface speaks the
 * user's language and survives envelope localization. Conservative on
 * purpose: codes whose raw `message` carries load-bearing specificity a
 * generic string would DESTROY (validation details) return null and keep the raw
 * message. It RESTORES what `localizeErrorEnvelope` flattens where `details`
 * carries it: the translator grant denial (`details.grantedLocales`) and the
 * approval-gate 409 (`details.gate`, `pages`, `status`).
 *
 * CORRECTED 2026-11-14 (CMS-UX-1, measured on prod): this comment used to keep the
 * approval-gate 409 on its raw message for its specificity. Under a non-English
 * editor the envelope replaces that message with the generic conflict text ("La
 * solicitud entra en conflicto…"), so the page names and the remedy never reached
 * the person. They are rebuilt from `details` below.
 */
export function cmsErrorInfo(e: unknown): { key: string; options?: Record<string, unknown> } | null {
  if (!(e instanceof CmsApiError) || !e.code) return null;
  switch (e.code) {
    case 'not_found':
      // The toggle-gate 404 (`requireFeatureEnabled` stamps details.feature) —
      // the case the old English `/not enabled/i` regex tried to catch and
      // lost the moment the envelope localized.
      return e.details?.feature === 'cms-localization' ? { key: 'langNotEnabled' } : null;
    case 'forbidden_scope': {
      const granted = e.details?.grantedLocales;
      if (Array.isArray(granted) && granted.length > 0) return { key: 'errTranslatorScope', options: { locales: granted.join(', ') } };
      // ADR 0836 D6 — a change to a live or scheduled page is admin tier. Keyed
      // on the server's `reason`, not the scope: publish, schedule and grants are
      // admin tier too, and are not "this page is live".
      if (e.details?.reason === 'design_locked') return { key: e.details.field === 'sections' ? 'errStructureLocked' : 'errDesignLocked' }; // ADR 1365 D5
      return e.details?.reason === 'live_tier' ? { key: 'errLiveTier' } : { key: 'errForbidden' };
    }
    case 'forbidden':
      // ADR 0859 D4 — the submitter's own Approve, refused while another manager can.
      return e.details?.reason === 'separation-of-duties' ? { key: 'errSelfApproval' } : null;
    case 'validation_error': {
      // ADR 0836 D9 — the server half of the publish checklist; ADR 1112 D5 — the byte
      // limits, keyed off `details.reason` so the editor speaks its own language (UXG-1112-12).
      const sizes = { kb: kB(e.details?.bytes), limit: kB(e.details?.limit) };
      switch (e.details?.reason) {
        case 'publish_blocked': {
          const big = Array.isArray(e.details?.blockers) ? (e.details.blockers as Array<{ rule?: unknown; bytes?: unknown; limit?: unknown }>).find((b) => b?.rule === 'too_large') : undefined;
          // A language added to the organisation, refused for the live pages it would show unfinished.
          if (Array.isArray(e.details?.pages)) return languageNotReadyInfo(e.details, e.details.pages);
          if (!big) return notesLeftInfo(e.details);
          const options = { kb: kB(big.bytes), limit: kB(big.limit) };
          // ADR 1112 Phase E — a shared-section edit refused for a published page that uses it.
          return typeof e.details?.pageTitle === 'string'
            ? { key: 'errSharedGrowsPage', options: { ...options, title: e.details.pageTitle } }
            : { key: 'errPublishTooLarge', options };
        }
        case 'component_not_found': return { key: 'errComponentNotFound' }; // ADR 1365
        case 'too_long': case 'too_many': return overLimitInfo(e.details);
        case 'section_too_large': return { key: 'errSectionTooLarge', options: sizes };
        case 'page_too_large': return { key: 'errPageTooLarge', options: sizes };
        case 'too_large': return { key: 'errAiTooLarge' }; // the rewrite lane's refusal
        default: return null;
      }
    }
    case 'conflict': {
      const release = releaseErrorInfo(e.details);
      if (release) return release;
      // The page's search settings were saved elsewhere since they were read.
      if (e.details?.reason === 'stale_write') return { key: 'errSeoChanged' };
      if (e.details?.gate !== 'cms-approval-gate') return null;
      const pages = Array.isArray(e.details.pages) ? (e.details.pages as Array<{ title?: unknown; status?: unknown }>) : null;
      if (pages) {
        const titles = (status: string): string => pages.filter((p) => p?.status === status).map((p) => `“${String(p.title ?? '')}”`).join(', ');
        const live = titles('published');
        const reviewing = titles('in_review');
        if (live && reviewing) return { key: 'errGateLiveAndReview', options: { live, reviewing } };
        if (live) return { key: 'errGateLive', options: { pages: live } };
        if (reviewing) return { key: 'errGateReview', options: { pages: reviewing } };
      }
      if (e.details.status === 'published' || e.details.status === 'in_review') return { key: 'errGatePageLive' };
      return { key: 'errGateApproval' };
    }
    case 'host_capability_missing':
      return { key: 'translateUnavailable' };
    case 'translation_invalid':
      // ADR 0592 §7 — unusable model output after the bounded repair.
      return e.details?.reason === 'too_large' ? { key: 'errAiTooLarge' } : e.details?.reason === 'timeout' ? { key: 'errAiTimeout' } : { key: 'translateInvalid' };
    case 'rewrite_invalid':
      return e.details?.reason === 'timeout' ? { key: 'errAiTimeout' } : null;
    default:
      return null;
  }
}

export async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let code: string | null = null;
    let detail = '';
    let details: Record<string, unknown> | undefined;
    try {
      const body = (await res.json()) as { error?: unknown; message?: unknown; details?: unknown };
      if (typeof body?.error === 'string') code = body.error;
      if (typeof body?.message === 'string') detail = body.message;
      if (body?.details && typeof body.details === 'object') details = body.details as Record<string, unknown>;
    } catch { /* non-JSON */ }
    throw new CmsApiError(detail || `${ctx} returned ${res.status}`, code, res.status, details);
  }
  return (await res.json()) as T;
}

const readOrgs = async (query: string): Promise<Org[]> =>
  (await asJson<{ orgs: Org[] }>(await fetch(`${root}/orgs${query}`, fetchOpts({ headers: authedHeaders() })), 'listOrgs')).orgs;
/** The sites this person may look at: a role in one organization shows only that one. */
export async function listOrgs(): Promise<Org[]> { return readOrgs('?holding=workspace:read'); }
/** Every one they can see, for a translator, whose right is per language. */
export async function listTranslatorOrgs(): Promise<Org[]> { return readOrgs(''); }

export const base = (orgId: string): string => `${root}/cms/orgs/${encodeURIComponent(orgId)}`;

export interface PageListFilter { q?: string; tag?: string; status?: PageStatus }

export async function listPages(orgId: string, filter: PageListFilter = {}): Promise<Page[]> {
  const params = new URLSearchParams();
  if (filter.q) params.set('q', filter.q);
  if (filter.tag) params.set('tag', filter.tag);
  if (filter.status) params.set('status', filter.status);
  const qs = params.toString();
  const res = await fetch(`${base(orgId)}/pages${qs ? `?${qs}` : ''}`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ pages: Page[] }>(res, 'listPages')).pages;
}
export async function getPage(orgId: string, pageId: string): Promise<Page> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}`, fetchOpts({ headers: authedHeaders() }));
  return asJson<Page>(res, 'getPage');
}
/**
 * CMS-R2-3 — the AUTHORIZED by-slug read, used by the public page's
 * "Edit this page" affordance as BOTH the permission probe and the pageId
 * lookup: the route is org-RBAC'd (`workspace:read`), so a 200 proves the
 * caller can reach this page in the CMS, and a 403/404 proves they cannot.
 *
 * Returns null on ANY non-200 — this is an enrichment probe, so absence
 * renders NO affordance and makes NO claim (never an error surface).
 */
export async function getAuthoredPageBySlug(orgId: string, slug: string): Promise<Page | null> {
  try {
    const res = await fetch(`${base(orgId)}/pages/by-slug/${encodeURIComponent(slug)}`, fetchOpts({ headers: authedHeaders() }));
    if (!res.ok) return null;
    const body = (await res.json()) as { page?: Page };
    return body.page ?? null;
  } catch {
    return null;
  }
}

export async function createPage(orgId: string, title: string, sections?: Array<{ type: string; data: Record<string, unknown> }>): Promise<Page> {
  const res = await fetch(`${base(orgId)}/pages`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ title, ...(sections ? { sections } : {}) }) }));
  return asJson<Page>(res, 'createPage');
}

// ── ADR-1320 P2 — bring in a page by its address. Two calls: read and propose (stores
// nothing), then accept what the person kept. Both need the rights confirmation. ──
export type PageImportLeftOutKind = 'form' | 'price' | 'testimonial' | 'menu' | 'embed' | 'picture' | 'secret' | 'unused';
export interface PageImportProposal {
  source: { url: string };
  title: string;
  sections: Section[];
  pictures: Array<{ url: string; alt: string; afterSection?: string }>;
  leftOut: Array<{ kind: PageImportLeftOutKind; count: number; examples: string[] }>;
  arranged: 'by_ai' | 'in_order';
  arrangedReason?: 'no_ai' | 'too_long';
}
export type PageImportPictureResult = { url: string; status: 'added'; assetId: string } | { url: string; status: 'failed'; reason: string };
export async function proposePageImport(orgId: string, url: string): Promise<PageImportProposal> {
  const res = await fetch(`${base(orgId)}/page-import`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ url, rightsConfirmed: true }) }));
  return asJson<PageImportProposal>(res, 'proposePageImport');
}
export async function acceptPageImport(orgId: string, body: { url: string; title: string; sections: Section[]; pictures: PageImportProposal['pictures'] }): Promise<{ page: Page; pictures: PageImportPictureResult[]; repeated?: true }> {
  const res = await fetch(`${base(orgId)}/page-import/accept`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ ...body, rightsConfirmed: true }) }));
  return asJson<{ page: Page; pictures: PageImportPictureResult[]; repeated?: true }>(res, 'acceptPageImport');
}

// ── Campaign Studio PAG-06 — ready page templates ──
export interface PageTemplate { templateId: string; name: string; description: string; goal: string; industry: string; sections: Array<{ type: string; data: Record<string, unknown> }> }
export interface PageTemplateLibrary { goals: string[]; industries: string[]; templates: PageTemplate[] }
export async function listPageTemplates(orgId: string): Promise<PageTemplateLibrary> {
  const res = await fetch(`${base(orgId)}/page-templates`, fetchOpts({ headers: authedHeaders() }));
  return asJson<PageTemplateLibrary>(res, 'listPageTemplates');
}
/** ADR 0592 §1 — `expectedVersion` is the optimistic-concurrency pin (the
 *  loaded `Page.version`). The editor ALWAYS sends it; a stale pin 409s with
 *  code `conflict` + `{currentVersion, expectedVersion}` instead of silently
 *  clobbering a sibling writer's locale overlays. `expectedStatus` is the status the
 *  editor shows: publishing moves no version, so without it a draft's save goes live. */
export async function savePage(orgId: string, pageId: string, patch: { title?: string; slug?: string; sections?: Section[]; tags?: string[]; kind?: 'page' | 'post'; authorId?: string | null; category?: string | null; siteNav?: PageSiteNav | null; expectedVersion?: number; expectedStatus?: PageStatus }): Promise<Page> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch) }));
  return asJson<Page>(res, 'savePage');
}
/** `expectedStatus` is the status the person was told: a page that went live since is refused
 *  (409 `status_changed`), not deleted as a draft. */
export async function deletePage(orgId: string, pageId: string, expectedStatus?: PageStatus): Promise<void> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}${expectedStatus ? `?expectedStatus=${expectedStatus}` : ''}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) await asJson<unknown>(res, 'deletePage');
}
/** ADR 0593 (CMSA-9) — `note` is the reviewer's reason on a `reject`. The CMS
 *  header lane sent no body at all while the inbox lane persisted one, so the
 *  two decide surfaces recorded different things for the same decision. */
export async function transition(orgId: string, pageId: string, action: WorkflowAction, note?: string): Promise<Page & { autoTranslated?: AutoTranslated; autoTranslateDegraded?: AutoTranslateDegraded }> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/${action}`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(note ? { note } : {}) }));
  return asJson<Page & { autoTranslated?: AutoTranslated; autoTranslateDegraded?: AutoTranslateDegraded }>(res, action);
}
/**
 * ADR 0593 D4 (CMSAU-5) — the page's LATEST editorial review outcome.
 *
 * The submitter's half of the gate had no surface at all: a rejection notified
 * nobody, and the page silently read `draft` — indistinguishable from
 * never-submitted — while `note` / `decidedBy` / `resolvedAt` sat on the
 * resolved row with zero readers. Returns null when the page was never
 * submitted. Enrichment only: any failure yields null and renders nothing,
 * never an error surface over the editor.
 */
export interface PageReview {
  approvalId: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  resolvedAt?: string;
  decidedBy?: string;
  note?: string;
  pageVersion?: number;
  aiDraftedLocales?: string[];
  /** ADR 0859 D5 — sections that resolve live (an approval does not freeze them). */
  liveReferenceSections?: Array<{ sectionId: string; type: string }>;
  /** ADR 0859 D4 — the CALLER submitted this pending review and another manager can
   *  approve it, so the server would refuse their Approve (`separation-of-duties`). */
  awaitingAnotherApprover?: boolean;
}
export async function getPageReview(orgId: string, pageId: string): Promise<PageReview | null> {
  try {
    const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/review`, fetchOpts({ headers: authedHeaders() }));
    if (!res.ok) return null;
    return ((await res.json()) as { review: PageReview | null }).review;
  } catch {
    return null;
  }
}

/** ADR 1368 D5 — one field a run wrote, and what stood there before. */
export interface AgentRunChange { sectionId: string; locale?: string; field: string; before?: unknown; editedSince: boolean }
export interface AgentRunChanges { at: string; agentName?: string; changes: AgentRunChange[] }
/** Null when nothing was kept from before the run. */
export async function getAgentRunChanges(orgId: string, pageId: string, runId: string): Promise<AgentRunChanges | null> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/agent-runs/${encodeURIComponent(runId)}/changes`, fetchOpts({ headers: authedHeaders() }));
  return res.status === 404 ? null : asJson<AgentRunChanges>(res, 'getAgentRunChanges');
}

export async function listVersions(orgId: string, pageId: string): Promise<PageVersionSummary[]> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/versions?summary=1`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ versions: PageVersionSummary[] }>(res, 'listVersions')).versions;
}
export async function getVersion(orgId: string, pageId: string, versionId: string): Promise<PageVersion> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/versions/${encodeURIComponent(versionId)}`, fetchOpts({ headers: authedHeaders() }));
  return asJson<PageVersion>(res, 'getVersion');
}
/** ADR 1290 (EXP-02) — a test version of the live page with one section's fields changed. */
export async function createOneChangeVersion(orgId: string, pageId: string, body: { sectionId: string; fields: Record<string, string | number | boolean> }): Promise<{ versionId: string; version: number; sectionId: string; fields: string[] }> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/one-change-versions`, fetchOpts({
    method: 'POST',
    headers: authedHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  }));
  return asJson(res, 'createOneChangeVersion');
}

export async function restoreVersion(orgId: string, pageId: string, versionId: string, expectedVersion?: number): Promise<Page> {
  // ADR 0836 D8 — pinned to the version the editor is looking at (409 otherwise).
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/restore/${encodeURIComponent(versionId)}`, fetchOpts({
    method: 'POST',
    headers: authedHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(expectedVersion !== undefined ? { expectedVersion } : {}),
  }));
  return asJson<Page>(res, 'restoreVersion');
}

/** ADR 1280 D2 (PAG-07) — put a stored version back on a LIVE page; it stays live.
 *  Pinned like restore. A 409 with `details.gate` means the approval gate is on. */
export async function rollbackLiveVersion(orgId: string, pageId: string, versionId: string, expectedVersion?: number): Promise<Page> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/rollback/${encodeURIComponent(versionId)}`, fetchOpts({
    method: 'POST',
    headers: authedHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(expectedVersion !== undefined ? { expectedVersion } : {}),
  }));
  return asJson<Page>(res, 'rollbackLiveVersion');
}

/** ADR 1356 (PAG-07) — open (or return) the one draft of changes to a LIVE page.
 *  Visitors keep the live page while the draft is edited. */
export async function openLiveDraft(orgId: string, pageId: string): Promise<Page> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/draft`, fetchOpts({
    method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: '{}',
  }));
  return asJson<Page>(res, 'openLiveDraft');
}

/** ADR 1356 correction — keep a draft although the live page changed since it was
 *  opened. `liveVersion` is the one the refusal named; a newer one is refused again. */
export async function keepLiveDraft(orgId: string, draftId: string, liveVersion: number): Promise<Page> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(draftId)}/keep-draft`, fetchOpts({
    method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ liveVersion }),
  }));
  return asJson<Page>(res, 'keepLiveDraft');
}

/** ADR 1356 — publish a draft's changes INTO its live page (it stays live); the draft
 *  is removed and the answer is the live page. Pinned to the draft version on screen.
 *  `draftKept`: the changes are live but the draft could not be removed.
 *  A 409 with `details.gate` means the approval gate is on (submit the draft instead). */
export async function publishLiveDraft(orgId: string, draftId: string, expectedVersion?: number): Promise<Page & { draftKept?: boolean }> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(draftId)}/publish-draft`, fetchOpts({
    method: 'POST',
    headers: authedHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(expectedVersion !== undefined ? { expectedVersion } : {}),
  }));
  return asJson<Page & { draftKept?: boolean }>(res, 'publishLiveDraft');
}

// ── Scheduled publishing (ADR 0204 C2) ──────────────────────────────────────
export async function schedulePublish(orgId: string, pageId: string, at: string): Promise<Page> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/schedule`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ at }) }));
  return asJson<Page>(res, 'schedulePublish');
}
export async function cancelSchedule(orgId: string, pageId: string): Promise<Page> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/schedule`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  return asJson<Page>(res, 'cancelSchedule');
}
export async function scheduleUnpublish(orgId: string, pageId: string, at: string): Promise<Page> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/schedule-unpublish`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ at }) }));
  return asJson<Page>(res, 'scheduleUnpublish');
}
export async function cancelScheduleUnpublish(orgId: string, pageId: string): Promise<Page> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/schedule-unpublish`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  return asJson<Page>(res, 'cancelScheduleUnpublish');
}

// ── Translator locale grants (ADR 0205 D1) ──────────────────────────────────
/**
 * Admin-tier list. Returns **`null` for exactly one condition** — a 403, meaning
 * the caller may not manage locale grants — and **throws** on everything else.
 *
 * The panel's comment already claimed this distinction ("a 403 (non-admin) keeps
 * `grants` null and the panel hidden"), but `asJson` throws a plain Error with no
 * status, so the caller could not tell 403 from 500 and hid the panel for both.
 * An admin whose read merely failed was shown the same thing as a non-admin:
 * nothing, which reads as "you don't have permission". Same `null`-means-one-
 * thing contract as `memoryExtractionClient.getExtractionGrant`.
 */
export async function listLocaleGrants(orgId: string): Promise<CmsLocaleGrant[] | null> {
  const res = await fetch(`${base(orgId)}/locale-grants`, fetchOpts({ headers: authedHeaders() }));
  if (res.status === 403) return null;
  return (await asJson<{ grants: CmsLocaleGrant[] }>(res, 'listLocaleGrants')).grants;
}
/** ADR 0592 §2 — the CALLER's own translator grant (workspace:read, self-
 *  scoped, NOT toggle-gated). `null` = no grant. The translator surface's
 *  visibility probe. */
export async function getMyLocaleGrant(orgId: string): Promise<CmsLocaleGrant | null> {
  const res = await fetch(`${base(orgId)}/locale-grants/mine`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ grant: CmsLocaleGrant | null }>(res, 'getMyLocaleGrant')).grant;
}
/** Empty `locales` removes the grant. */
export async function putLocaleGrant(orgId: string, subject: string, locales: string[]): Promise<CmsLocaleGrant | null> {
  const res = await fetch(`${base(orgId)}/locale-grants`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ subject, locales }) }));
  return (await asJson<{ grant: CmsLocaleGrant | null }>(res, 'putLocaleGrant')).grant;
}

// ── Per-locale publish state (ADR 0205 D2) ──────────────────────────────────
/** `alsoWithheld` — languages that went with a withheld one: its readers would have got a note in them (ADR 1377). */
export async function setLocalePublish(orgId: string, pageId: string, locale: string, state: 'published' | 'draft'): Promise<Page & { alsoWithheld?: string[] }> {
  const verb = state === 'published' ? 'publish' : 'unpublish';
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/locales/${encodeURIComponent(locale)}/${verb}`, fetchOpts({ method: 'POST', headers: authedHeaders() }));
  return asJson<Page & { alsoWithheld?: string[] }>(res, 'setLocalePublish');
}

// ── Translation status (ADR 0861 D6) ────────────────────────────────────────
export async function getTranslationStatus(orgId: string, pageId: string): Promise<PageTranslationStatus> {
  const res = await fetch(`${base(orgId)}/pages/${encodeURIComponent(pageId)}/translation-status`, fetchOpts({ headers: authedHeaders() }));
  return asJson<PageTranslationStatus>(res, 'getTranslationStatus');
}
/** "Still accurate" — re-stamps one overlay's source without changing it. */
export async function confirmTranslationSource(orgId: string, pageId: string, sectionId: string, locale: string, expectedVersion: number): Promise<Page> {
  // `expectedVersion` = the version the editor HOLDS (CMSL2UX-1): a confirm must
  // never land over a save this editor has not seen.
  const res = await fetch(
    `${base(orgId)}/pages/${encodeURIComponent(pageId)}/sections/${encodeURIComponent(sectionId)}/locales/${encodeURIComponent(locale)}/confirm-source`,
    fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ expectedVersion }) }),
  );
  return asJson<Page>(res, 'confirmTranslationSource');
}

// ── Shared sections (ADR 0204 C4) ───────────────────────────────────────────
export async function listSharedSections(orgId: string): Promise<SharedSection[]> {
  const res = await fetch(`${base(orgId)}/shared-sections`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ sharedSections: SharedSection[] }>(res, 'listSharedSections')).sharedSections;
}
export async function createSharedSection(orgId: string, input: { name: string; type: SectionType; data: Record<string, unknown>; localizations?: Record<string, Record<string, unknown>> }): Promise<SharedSection> {
  const res = await fetch(`${base(orgId)}/shared-sections`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return asJson<SharedSection>(res, 'createSharedSection');
}
export async function updateSharedSection(orgId: string, sharedSectionId: string, patch: { name?: string; data?: Record<string, unknown>; localizations?: Record<string, Record<string, unknown>> }): Promise<SharedSection> {
  const res = await fetch(`${base(orgId)}/shared-sections/${encodeURIComponent(sharedSectionId)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch) }));
  return asJson<SharedSection>(res, 'updateSharedSection');
}
export async function deleteSharedSection(orgId: string, sharedSectionId: string): Promise<void> {
  const res = await fetch(`${base(orgId)}/shared-sections/${encodeURIComponent(sharedSectionId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok && res.status !== 204) await asJson<unknown>(res, 'deleteSharedSection');
}
/** Pages referencing a shared section — the "impacted pages" list an editor
 *  sees BEFORE changing shared content. */
export async function listSharedSectionPages(orgId: string, sharedSectionId: string): Promise<Array<{ pageId: string; title: string; slug: string; status: PageStatus; scheduledPublishAt?: string }>> {
  const res = await fetch(`${base(orgId)}/shared-sections/${encodeURIComponent(sharedSectionId)}/pages`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ pages: Array<{ pageId: string; title: string; slug: string; status: PageStatus; scheduledPublishAt?: string }> }>(res, 'listSharedSectionPages')).pages;
}

/** Translate a section's base data into a target locale (ADR 0064 Phase 3) via
 *  the managed provider. Returns the sanitized draft overlay to review before
 *  saving. Throws if translation is unavailable (managed provider not
 *  configured / capped) — the caller degrades to manual editing. */
/** ADR 0828 phase 3 — rewrite one section's text with AI. Returns the proposed
 *  data (links, media tokens and ids unchanged); nothing is saved. */
export type RewriteAction = 'improve' | 'shorten' | 'expand' | 'friendlier' | 'formal' | 'fix' | 'custom';
export async function rewriteSection(
  orgId: string,
  input: { sectionType: SectionType; data: Record<string, unknown>; action: RewriteAction; instruction?: string },
): Promise<Record<string, unknown>> {
  const res = await fetch(`${base(orgId)}/rewrite-section`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return (await asJson<{ data: Record<string, unknown> }>(res, 'rewriteSection')).data;
}
export async function translateSection(
  orgId: string,
  input: { sectionType: SectionType; data: Record<string, unknown>; targetLocale: string },
): Promise<Record<string, unknown>> {
  const res = await fetch(`${base(orgId)}/translate-section`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return (await asJson<{ overlay: Record<string, unknown> }>(res, 'translateSection')).overlay;
}

/** Content-locale settings for the org (ADR 0064). GET is always available
 *  (returns a default skeleton); PUT requires the `cms-localization` toggle +
 *  the admin tier. */
export async function getLanguageSettings(orgId: string): Promise<LanguageSettings> {
  const res = await fetch(`${base(orgId)}/language-settings`, fetchOpts({ headers: authedHeaders() }));
  return asJson<LanguageSettings>(res, 'getLanguageSettings');
}
export async function putLanguageSettings(
  orgId: string,
  patch: { baseLocale?: string; supportedLocales?: string[]; autoTranslateOnPublish?: boolean },
): Promise<LanguageSettings> {
  const res = await fetch(`${base(orgId)}/language-settings`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify(patch) }));
  return asJson<LanguageSettings>(res, 'putLanguageSettings');
}

// ── "Only designers change design" (ADR 1365 D5) ──
export interface DesignPolicy { designersOnly: boolean; lockStructure: boolean; mayDesign: boolean; mayManage: boolean }
export async function getDesignPolicy(orgId: string): Promise<DesignPolicy> {
  const res = await fetch(`${base(orgId)}/design-policy`, fetchOpts({ headers: authedHeaders() }));
  return asJson<DesignPolicy>(res, 'getDesignPolicy');
}
export async function putDesignPolicy(orgId: string, next: { designersOnly: boolean; lockStructure: boolean }): Promise<DesignPolicy> {
  const res = await fetch(`${base(orgId)}/design-policy`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify(next) }));
  return asJson<DesignPolicy>(res, 'putDesignPolicy');
}

// ── Page experiments (ADR 0236 — campaign gap D1) ───────────────────────────
export type ExperimentStatus = 'draft' | 'running' | 'stopped' | 'promoted';
export interface ExperimentVariant {
  key: string;
  /** A PageVersion id, or null = the holdout (live published content). */
  versionId: string | null;
  weight: number;
}
export interface PageExperiment {
  experimentId: string;
  pageId: string;
  name: string;
  status: ExperimentStatus;
  variants: ExperimentVariant[];
  createdAt: string;
  startedAt?: string;
  stoppedAt?: string;
}
export interface ExperimentVariantResult {
  key: string;
  versionId: string | null;
  weight: number;
  sessions: number;
  conversions: number;
  conversionRate: number;
  zScore: number | null;
  significant: boolean | null;
  insufficientSample: boolean;
}
export interface ExperimentResults {
  experimentId: string;
  status: ExperimentStatus;
  baselineKey: string;
  minSessionsPerVariant: number;
  variants: ExperimentVariantResult[];
  /** ANL-UX-29 / ANL-18 — stamps this projection did NOT count: `legacy` = rows
   *  stamped before stamps were server-derived (ADR 0651 D3), `dropped` = rows whose
   *  stamp was refused at ingest (stopped/unknown experiment, no session). */
  unattributed?: { legacy: number; dropped: number };
  /** ADR 0949 P0 — optional so a response from an older backend still renders. */
  health?: LegacyResultHealth;
  /** ADR 0949 P0 — every `significant` was withheld because the split is broken. */
  significanceWithheld?: 'srm';
}
/** ADR 0949 P0 — the split check and the fixed-horizon notice on a legacy result. */
export interface LegacyResultHealth {
  srm: { chiSquare: number; pValue: number; mismatch: boolean; alpha: number } | null;
  stopEarly: 'fixed_horizon_do_not_stop_early';
}

export interface PromoteResult { experiment: PageExperiment; pendingApproval: boolean; page: Page | null }

const expBase = (orgId: string, pageId: string): string => `${base(orgId)}/pages/${encodeURIComponent(pageId)}/experiments`;

export async function listExperiments(orgId: string, pageId: string): Promise<PageExperiment[]> {
  const res = await fetch(expBase(orgId, pageId), fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ experiments: PageExperiment[] }>(res, 'listExperiments')).experiments;
}
export async function createExperiment(orgId: string, pageId: string, input: { name: string; variants: ExperimentVariant[] }): Promise<PageExperiment> {
  const res = await fetch(expBase(orgId, pageId), fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return asJson<PageExperiment>(res, 'createExperiment');
}
export async function deleteExperiment(orgId: string, pageId: string, experimentId: string): Promise<void> {
  const res = await fetch(`${expBase(orgId, pageId)}/${encodeURIComponent(experimentId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok && res.status !== 204) await asJson<unknown>(res, 'deleteExperiment');
}
export async function startExperiment(orgId: string, pageId: string, experimentId: string): Promise<PageExperiment> {
  const res = await fetch(`${expBase(orgId, pageId)}/${encodeURIComponent(experimentId)}/start`, fetchOpts({ method: 'POST', headers: authedHeaders() }));
  return asJson<PageExperiment>(res, 'startExperiment');
}
export async function stopExperiment(orgId: string, pageId: string, experimentId: string): Promise<PageExperiment> {
  const res = await fetch(`${expBase(orgId, pageId)}/${encodeURIComponent(experimentId)}/stop`, fetchOpts({ method: 'POST', headers: authedHeaders() }));
  return asJson<PageExperiment>(res, 'stopExperiment');
}
export async function promoteExperiment(orgId: string, pageId: string, experimentId: string, variantKey: string): Promise<PromoteResult> {
  const res = await fetch(`${expBase(orgId, pageId)}/${encodeURIComponent(experimentId)}/promote`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ variantKey }) }));
  return asJson<PromoteResult>(res, 'promoteExperiment');
}
/** ADR 0950 P0 — the promotion gate checklist (read-only). */
export async function experimentGates(orgId: string, pageId: string, experimentId: string): Promise<GateReport> {
  const res = await fetch(`${expBase(orgId, pageId)}/${encodeURIComponent(experimentId)}/gates`, fetchOpts({ headers: authedHeaders() }));
  return asJson<GateReport>(res, 'experimentGates');
}
export async function experimentResults(orgId: string, pageId: string, experimentId: string): Promise<ExperimentResults> {
  const res = await fetch(`${expBase(orgId, pageId)}/${encodeURIComponent(experimentId)}/results`, fetchOpts({ headers: authedHeaders() }));
  return asJson<ExperimentResults>(res, 'experimentResults');
}

// NOTE: the org-asset list for the token picker now comes from the media
// feature's OWN client (`features/media/mediaClient.ts` `listAssets`) — the
// thin duplicate fetch that used to live here was helper-duplication drift
// (ADR 0206 B4 architecture ruling: media owns media browsing/upload).

/** Absolute serve URL for an asset's token (for section image previews). */
export function assetUrl(token: string): string {
  return `${config.baseUrl}/host/openwop-app/assets/${encodeURIComponent(token)}`;
}
