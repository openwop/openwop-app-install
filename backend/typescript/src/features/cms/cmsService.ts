/**
 * CMS pages + sections (ADR 0009). Org-scoped, tenant+org IDOR-guarded. Owns
 * page content (typed sections), versions (Phase 3), and slug redirects
 * (Phase 3). Section assets are media-asset TOKENS (ADR 0007), stored as opaque
 * references. Section `html`/`url` are sanitized on write (no stored XSS via
 * page content — the media-review lesson applied to content).
 *
 * @see docs/adr/0009-cms-page-builder.md
 */

import { createHash, randomUUID } from 'node:crypto';
import { acceptedAnyOf, agentRunChanges, changedPaths, cleanAgentEdits, eraseAcceptedBy, stampAgentEdits, type AgentEdit, type AgentRunChange, type AgentWriter } from './agentEdits.js';
import { cleanResponsive } from './sectionDevices.js';
import { DurableCollection, hostExtStorage } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { registerTenantIndexAdoption } from '../../host/tenantIndexAdoption.js';
import type { EntityFieldUse } from '../../host/entityUsagePort.js';
import { OpenwopError } from '../../types.js';
import { isValidUploadDate } from '../../host/videoUploadDate.js';
// Same-feature sibling (cms/). Used only inside `deletePage` (call-time), so the
// pageExperiments→cms import cycle stays runtime-safe — never referenced at module init.
import { listExperiments, deleteExperiment, erasePageExperimentSubject, findRunningExperiment } from './pageExperimentsService.js';
import { cleanOpaqueToken, cleanString, cleanTagList, optionalCleanString } from '../../host/boundedStrings.js';
import { picturesOf, pictureWords, withoutWords } from './pictureAlt.js';
import { asSeed, asStored, cleanContent, contentUrl, keeping, leftOut, listsFit, longTexts, optionalCleanContent, inLanguage, tooLongAt, tooLongIn, translating, type LeftOut, type LongText } from './cmsText.js';
import { uniqueSlug, slugify } from '../../host/slug.js';
import { LOCALE_RE, negotiateLocale, resolveSection, servedLocalizationTags } from '../../host/i18n/index.js';
import { registerFieldKindValidator } from '../../host/customFields/index.js';
// ADR 0408 Phase C — the CMS façade composes the CONTENT KERNEL (the entities
// engine) for page storage. A DECLARED one-directional feature dependency
// (cms → entities): the kernel is the app's single content store and never
// imports cms back (guard-tested in cms-kernel-pages.test.ts).
import { listAllSystemRowsBounded, mintSystemType } from '../../host/contentKernel/entitiesService.js';
import { makeKernelAdapter } from '../../host/contentKernel/kernelAdapter.js';
import { assertNotHeld, clearUsageForRef, syncUsageRefs } from '../media/mediaService.js';
// ADR 0592 §4 (CMSLWF-1) — CMS lifecycle events ride the ADR 0208 dispatcher
// (`emitHostEvent`), NOT `deliverHostExtEvent` directly: the dispatcher's
// webhook leg rides the same delivery seam (delivery stays single), and its
// binding-match + startWorkflowRun leg is what makes an operator's
// "on host.cms.page.published → start my workflow" binding actually fire.
// CMS was the ONLY feature emitting around the dispatcher (class enumerated
// 2026-08-20: every other emitter already calls emitHostEvent).
import { emitHostEvent } from '../../host/hostEventDispatcher.js';
// ADR 0593 D2 — the pending-review cascade. Direction is feature → core (core
// never imports back), the same edge `contentApproval.ts` already uses.
import { ERASED_SUBJECT_SENTINEL, contentApprovalIdsOfPage, deleteResolvedContentApprovalsForPage, rejectPendingApprovalForPage } from '../../host/approvalService.js';
import type { PageChecks } from '../../host/pageCheckPort.js';
import { fireCmsPageLifecycle, type CmsContentCollection } from '../../host/cmsPageLifecycle.js';
import { bumpSiteContent } from '../../host/siteState.js';
import { publicAssetGrantsActive, schedulePublicAssetResync } from '../../host/assetGrants.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import type { SubjectEraseReport } from '../../host/subjectErasure.js';
import type { SubjectExportSections } from '../../host/subjectExport.js';
import { readDesignPolicy, type MayDesign } from '../../host/designPolicy.js';
import { assertDesignKept } from './designLock.js';
import { longLists, withoutDesign } from './cmsSectionFields.js';
import { assertComponentsExist, componentDesignOf, componentsOfSubject, eraseComponentSubject } from './componentStore.js';
import { deleteProposalsWhere, proposalsOfSubject } from './proposalStore.js';
import { deleteSimulatedVisitsWhere } from './simulatedVisitStore.js';
import { assertNotInRelease, assertNotSwitching, committedReleases, eraseReleaseSubject, frozenOf, pageAfter, pagesForVisitors, releasesOfSubject, versionAfter, type FrozenItem, type PageContent } from './releaseStore.js';
import { contentLanguageSettingsUpdatedBy, eraseContentLanguageSettingsSubject } from '../../host/contentLocales.js';
import { createLogger } from '../../observability/logger.js';
import { isFragmentHref, isInternalHref } from '../../host/internalHref.js';
import { stripSourceMarkersDeep } from '../../host/contentRules/sourceMarkers.js';
import { eraseRedirectSubject, followPageRename, isPathRedirect, isSlugRedirect, listRedirectsForSubjectExport, orgRedirects, redirects } from './redirectStore.js';
import { cleanAllHeroArt, ITEM_BASE_KEYS } from './heroArt.js';
import { alignDowntimeOverlay, alignSimOverlay, assertSimSectionBytes, buildDesignSectionData, cleanHeroQueue, cleanRichTextCard, DESIGN_SECTION_TYPES, SECTION_ITEM_BASE_KEYS, VIDEO_LENGTH_RE, youtubeVideoId, type DesignSectionType } from './designSections.js';
export { VIDEO_LENGTH_RE };

const log = createLogger('feature.cms');

const MAX = {
  // How many items a list holds is in the field table (`cmsSectionFields.ts`). The two counts below
  // are what the page import fills a section to before it starts the next one.
  columns: 16, // ADR 1080 D11 — was 12
  faqItems: 20, // UX_UPGRADE-site R2-G10
  title: 160,
  tag: 40,
  tags: 12,
  heading: 200,
  text: 5000,
  markdown: 20_000, // richText body (plain text / markdown, not HTML)
  url: 2048,
  label: 120,
  alt: 200,
  token: 256,
  eyebrow: 80,    // mono overline above a section heading (ADR 0027 front page)
  caption: 240,
  lede: 280,      // one-line orienting blurb under a section heading (ADR 0027)
  slugChars: 64,  // ADR 0748 — `slugify`'s own cap, stated so the protocol 400 can name it
  slug: 40,       // a short opaque token, e.g. a card `icon` slug (ADR 0027)
  sections: 50,
  answer: 2000,     // one FAQ answer (plain text, richText model)
  quote: 600,       // one testimonial quote (plain text)
  cell: 80,         // one comparison cell — a short authored status token, e.g. "✓" / "Leaders only" (ADR 0485)
  fieldKeys: 40,    // named fields a `fields` section may hold (ADR 0748)
  videoDescription: 1000, // a `video` section's screen-reader description + VideoObject description (ADR 0843)
  // ADR 0920 — section styles. Every string is bounded like its neighbours.
  heroNote: 200,    // fine print under the hero CTAs (D3)
  sectionNote: 280, // a footnote under a `columns` grid (D4)
  badge: 40,        // a short card badge (D4)
  itemMeta: 80,     // a `list` row's right-aligned meta, e.g. "12 min" (D4); also a bento inset card's detail line (ADR 1032)
  planText: 80,     // every hero `plan` string except `lines[].text` (D3)
  planLine: 160,    // one hero `plan` line's text (D3)
  activityText: 80,   // an activity card's title, a row's actor and meta (ADR 1029 D5)
  activityAction: 160, // one activity row's action text (ADR 1029 D5)
  chatText: 120,    // every `chat` string except a message body (D5)
  chatMessage: 400, // one `chat` message's text (D5)
  // ADR 1047 — the `features` card layout and the hero `hub` picture.
  featureTag: 60,       // one pill's label
  featureMore: 2000,    // a card's "How you use it" disclosure body (markdown)
  hubText: 40,          // the centre label/eyebrow and each spoke's label
  hubIndex: 8,          // a spoke's short index, e.g. "01"
  flowNodes: 6,         // nodes in a flow (ADR 1038 D8): six fit one row at desktop width
  flowLabel: 40,        // a node's label and status word
  flowText: 120,        // a node's line of text
  flowCaption: 80,      // the hero flow's accessible caption
  perOrgPages: 2000,
  // ADR 1069 D4 — authored `pricing.plans` (named plans, no prices).
  planName: 80,     // a plan's name, e.g. "Pilot"
  planBlurb: 600,   // a plan's one-paragraph description
} as const;
/** The same limits, for the section contract a model is given (ADR-1292 D2). */
export const CMS_FIELD_LIMITS: Readonly<typeof MAX> = MAX;

/** Section layout for `columns` — how the public renderer lays the items out. */
const COLUMN_LAYOUTS = ['cards', 'steps', 'stats', 'showcase', 'rows', 'prompts', 'dives', 'ruled', 'progress', 'list', 'tiles', 'panels', 'timeline', 'bento', 'marquee', 'features', 'flow', 'incidents', 'board', 'gallery', 'split', 'logos'] as const; // ADR 1063 D3 — incidents; P2d — board; P2e — gallery; ADR 1150 D1 — split
/** Optional hero art direction. Absent preserves the original workflow motif. */
export const HERO_VISUALS = ['workflow', 'journey', 'run', 'film', 'image', 'video', 'none', 'plan', 'activity', 'hub', 'flow', 'receipt', 'apps', 'versus', 'fanout', 'phone', 'wall', 'tally', 'log', 'queue', 'form'] as const; // ADR 1080 D7 — queue; ADR 1150 D3 — video
/** ADR 1047 — a feature card pill's state. Presentation of authored text: the
 *  pill's `label` is the words; the state's legend words render beside it. */
const FEATURE_TAG_STATES = ['now', 'soon'] as const;
/** ADR 1029 D5 — the styling state of an activity row. Presentation only: the
 *  row's `status` is authored text, so it localizes and reaches crawlers. */
const ACTIVITY_STATES = ['done', 'waiting', 'approved', 'flagged'] as const;
/** ADR 1067 D3 — an activity card's look. Absent = the approval list (ADR 1029 D5). */
const ACTIVITY_STYLES = ['checklist'] as const;
/** ADR 1038 D8 — a flow node's styling state. The words are the node's own
 *  `status`; the state only picks the mark's shape and colour. */
const FLOW_STATES = ['idle', 'done', 'waiting'] as const;
/** ADR 0920 D1 — a full-bleed section band, painted from tokens only. */
const SECTION_TONES = ['default', 'muted', 'inverse', 'accent'] as const;
/** ADR 0920 D2 — heading left / lede right on wide screens. */
const SECTION_HEADS = ['stacked', 'split'] as const;
/** ADR 1068 D3 — a section head's size: `sm` is the 44px clamp (absent: the default). */
const SECTION_HEAD_SIZES = ['sm'] as const;
/** ADR 0920 D3 — an icon on the hero's second CTA. */
const HERO_CTA_ICONS = ['play'] as const;
/** ADR 1066 D1 — where a hero's picture sits. Absent = beside the copy (the
 *  grid); `below` = after the copy, the full width of the shell. */
// ADR 1080 D6 — `band`, `card` and `panel` place a photo hero's picture.
// ADR 1243 D9 — `cover`: an image or video hero's media fills the section, the copy on it.
const HERO_PLACEMENTS = ['below', 'band', 'card', 'panel', 'cover'] as const;
/** ADR 1072 D2 — a gallery's arrangement. Absent = the even grid. */
const GALLERY_LAYOUTS = ['lead'] as const;
/** ADR 1073 D2 — where a timeline's head and picture sit. Absent = head on top, picture beside the rail. */
const TIMELINE_SHOT_SIDES = ['start'] as const;
/** ADR 1073 D3 — a timeline's rail markers. Absent = dots. */
const TIMELINE_MARKERS = ['badge'] as const;
/** ADR 1069 D2 — how a columns footnote is drawn. Absent = a quiet line under the grid. */
const COLUMN_NOTE_STYLES = ['callout'] as const;
/** ADR 1063 P2c + ADR 1070 D1 — a column item's own tone: a dark tile or a muted one. */
const COLUMN_ITEM_TONES = ['inverse', 'mist'] as const;
/** ADR 1070 D3 — where a bento tile's picture sits. Absent = at its foot. */
const COLUMN_IMAGE_POSITIONS = ['top'] as const;
/** ADR 1029 D2 — how a section moves as it scrolls into view. Absent keeps the
 *  page-load rise; `none` opts out of all motion. Presentation, not content: kept
 *  on the base layer only, and never on `fields` (the protocol's open body). */
/** ADR 1038 D6 adds `slide-start`, `slide-end` (from the reading start or end) and `zoom`. */
export const SECTION_MOTIONS = ['none', 'reveal', 'stagger', 'rise', 'slide-start', 'slide-end', 'zoom'] as const;
/** ADR 1038 D1 — whether the hero's card plays once on load. Presentation, like
 *  `motion`: base layer only, so an overlay (which replaces `activity` whole,
 *  RFC 0103 §C) can never drop or change it, and it never moves a digest. */
export const HERO_PLAYS = ['still', 'once'] as const;
/** ADR 1038 D2 — how the hero heading's `*emphasized*` words are marked: the
 *  clay accent (absent, today's look), or a line or wash drawn once on load.
 *  Presentation: base layer only, like `motion` and `play`. */
export const HERO_EMPHASES = ['accent', 'strike', 'underline', 'highlight'] as const;

/**
 * Build a section's cleaned field set (see `buildTypedSectionData`), plus the
 * ADR 1029 `motion`, ADR 1038 hero `play`/`emphasis` and stats `count` presentation fields on the base layer. Here rather than in
 * `validateSection` so every lane that builds base data (pages, shared sections)
 * keeps it; a locale overlay never carries it, so the base value stands.
 */
function buildSectionData(type: SectionType, d: Record<string, unknown>, partial: boolean, { stored = false, base }: { stored?: boolean; base?: Record<string, unknown> | undefined } = {}): Record<string, unknown> {
  const data = buildTypedSectionData(type, d, partial, stored);
  // Counted here and nowhere before: the cleaners have dropped the empty entries, so a row
  // nobody wrote in never fills a list, and one that holds something is never cut unseen.
  listsFit(longLists(type, data, base));
  if (partial || type === 'fields') return data;
  const motion = pickEnum(SECTION_MOTIONS, d.motion);
  // Only the activity card plays today; a leftover `play` on another visual would be
  // invisible in the editor and start playing again on a switch back, so it is dropped.
  const play = type === 'hero' && data.visual === 'activity' ? pickEnum(HERO_PLAYS, d.play) : undefined;
  const emphasis = type === 'hero' ? pickEnum(HERO_EMPHASES, d.emphasis) : undefined;
  // ADR 1038 D3 — a stats band's figures count up as they arrive. Only the stats
  // layout has figures, so a leftover flag on another layout is dropped.
  const count = type === 'columns' && data.layout === 'stats' && d.count === true ? true : undefined;
  const loop = type === 'hero' && data.visual === 'run' && d.loop === true ? true : undefined;
  // PAG-04 (ADR 1287) — the section's settings per kind of screen. Presentation, so on
  // the base layer only (an overlay never carries it, and it never moves a digest).
  const responsive = cleanResponsive(d.responsive);
  return defined({ ...data, motion, play, emphasis, count, loop, responsive });
}
/** ADR 0920 D4 — a small drawing in place of a card icon (`panels`). */
const COLUMN_ART = ['full-week', 'feed', 'solo'] as const;
/** ADR 0920 D4 — `steps` numeral style. */
const STEP_NUMBERS = ['circle'] as const;
/** ADR 1032 — an `image` section's frame: a plain figure, or browser chrome (a
 *  window bar with an address label) around a product screenshot. */
const IMAGE_FRAMES = ['browser'] as const;
/** ADR 0920 D5 — a `richText` picture beside the copy. */
const RICH_TEXT_VISUALS = ['chat', 'image', 'card'] as const; // ADR 1080 D8 — card
/** ADR 1080 D5 — which side of the copy a richText picture sits on. */
const RICH_TEXT_SIDES = ['start'] as const;
/** ADR 1247 — a `video` section's layouts: absent = the film under its head; `split` = copy beside the film. */
const VIDEO_LAYOUTS = ['split'] as const;
const CHAT_FROM = ['person', 'guide'] as const;
/** ADR 0920 D6 — `cta` alignment. */
const CTA_ALIGNS = ['center', 'start', 'split'] as const; // ADR 1062 D4 — `split`: copy at the start, button at the end (stacks when narrow)

/** A value from a CLOSED set, or undefined — an unknown value is DROPPED, never
 *  thrown (ADR 0920: presentation options degrade to the stock look). */
function pickEnum<T extends string>(set: readonly T[], v: unknown): T | undefined {
  return typeof v === 'string' && (set as readonly string[]).includes(v) ? (v as T) : undefined;
}

/** A 0..1 fraction (progress bars), clamped; non-numbers and non-finite values dropped. */
function unitFraction(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : undefined;
}

/** A plain object or undefined (arrays and scalars are not a nested field object). */
function asObject(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** Copy only the defined entries — keeps the "absent ⇒ no key" shape of every builder. */
function defined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/**
 * ADR 0920 D3 — the hero's example plan card. CLOSED: only the named fields
 * survive; every string is scrubbed and capped (80, `lines[].text` 160);
 * `progress` is a clamped 0..1 fraction; `lines` ≤ 3 and `chips` ≤ 5, empty
 * entries filtered. Undefined when nothing survives (so the key is omitted).
 * A per-locale overlay replaces the object whole (shallow `resolveSection`).
 */
function cleanHeroPlan(v: unknown): Record<string, unknown> | undefined {
  const p = asObject(v);
  if (!p) return undefined;
  const t = (x: unknown): string | undefined => optionalCleanContent(x, MAX.planText, 'plan');
  const lines = (Array.isArray(p.lines) ? p.lines : []).map((l) => {
    const ll = asObject(l) ?? {};
    return defined({ label: t(ll.label), text: optionalCleanContent(ll.text, MAX.planLine, 'text') });
  }).filter((l) => l.text !== undefined || l.label !== undefined);
  const chips = (Array.isArray(p.chips) ? p.chips : []).map((c) => (typeof c === 'string' ? cleanContent(c, MAX.planText, 'chips') : ''))
    .filter((c) => c.length > 0);
  const out = defined({
    eyebrow: t(p.eyebrow),
    title: t(p.title),
    meta: t(p.meta),
    progress: unitFraction(p.progress),
    progressNote: t(p.progressNote),
    stepEyebrow: t(p.stepEyebrow),
    stepTitle: t(p.stepTitle),
    lines: lines.length > 0 ? lines : undefined,
    action: t(p.action),
    chips: chips.length > 0 ? chips : undefined,
    note: t(p.note),
    initial: t(p.initial),
    bubble: t(p.bubble),
  });
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * ADR 1029 D5 — the hero's activity (approval) card. CLOSED: `title` ≤ 80; up to
 * six `items`, each an `actor` (≤ 80) and an `action` (≤ 160), with an optional
 * `meta` and `status` (≤ 80, authored text) and a closed styling `state`. A row
 * with no action is dropped. Inert text only: no links. Undefined when no row
 * survives. ADR 1038 D1 adds a `result` line (≤ 80) that lands last when the
 * hero plays its card (the hero-level `play`, base layer only).
 */
function cleanActivity(v: unknown): Record<string, unknown> | undefined {
  const a = asObject(v);
  if (!a) return undefined;
  const t = (x: unknown): string | undefined => optionalCleanContent(x, MAX.activityText, 'activity');
  const items = (Array.isArray(a.items) ? a.items : []).map((i) => {
    const ii = asObject(i) ?? {};
    return defined({
      actor: t(ii.actor),
      action: optionalCleanContent(ii.action, MAX.activityAction, 'action'),
      meta: t(ii.meta),
      status: t(ii.status),
      state: pickEnum(ACTIVITY_STATES, ii.state),
      // ADR 1067 D3 — a row's icon slug (the column icon set; unknown slugs draw no glyph).
      icon: optionalCleanString(ii.icon, MAX.slug),
    });
  }).filter((i) => i.action !== undefined);
  if (items.length === 0) return undefined;
  // ADR 1067 D3 — the checklist look, and the words in its browser bar.
  return defined({ title: t(a.title), items, result: t(a.result), style: pickEnum(ACTIVITY_STYLES, a.style), barLabel: t(a.barLabel) });
}

/**
 * ADR 1047 — the hero's hub picture: one centre and the places around it.
 * CLOSED: `center.label` (required, ≤ 40), an optional `center.eyebrow` (≤ 40)
 * and an optional centre picture (`center.imageToken`, an opaque media
 * reference, which always carries its `alt`, like ADR 1037); 2–8 `spokes`, each
 * a `label` (≤ 40), an optional `index` (≤ 8) and an optional `icon` slug (the
 * column icon set; unknown slugs render no glyph). A spoke with no label is
 * dropped. Inert text only. Undefined unless a centre label and at least two
 * spokes survive. Distinct from ADR-1038 D8 `flow` (a directed graph with a
 * gate): a hub is strictly radial, one centre, no edges between places.
 */
function cleanHub(v: unknown): Record<string, unknown> | undefined {
  const h = asObject(v);
  if (!h) return undefined;
  const t = (x: unknown): string | undefined => optionalCleanContent(x, MAX.hubText, 'hub');
  const c = asObject(h.center) ?? {};
  const label = t(c.label);
  const imageToken = cleanOpaqueToken(c.imageToken, MAX.token) || undefined;
  const words = pictureWords(imageToken, c, 'alt', 'hub.center.alt is required when hub.center.imageToken is set.');
  const spokes = (Array.isArray(h.spokes) ? h.spokes : []).map((sp) => {
    const ss = asObject(sp) ?? {};
    return defined({ label: t(ss.label), index: optionalCleanContent(ss.index, MAX.hubIndex, 'index'), icon: optionalCleanString(ss.icon, MAX.slug) });
  }).filter((sp) => sp.label !== undefined);
  if (!label || spokes.length < 2) return undefined;
  return { center: defined({ eyebrow: t(c.eyebrow), label, ...(imageToken ? { imageToken, ...words } : {}) }), spokes };
}

/**
 * ADR 1038 D8 — the hero's flow picture: a short process, in order. CLOSED: an
 * optional `label` (≤ 80, the figure's caption); up to six `nodes`, each a
 * `label` (≤ 40), an optional `text` (≤ 120) and `status` word (≤ 40, the
 * author's own, so the state is never colour alone) and a closed styling
 * `state`. Inert text only. Undefined when there are no nodes; it shows only
 * with two labelled nodes.
 * Content, like the activity card: an overlay replaces it whole (RFC 0103 §C).
 */
function cleanFlow(v: unknown): Record<string, unknown> | undefined {
  const f = asObject(v);
  if (!f) return undefined;
  // A node with no label is KEPT (as an empty label), so a step being written
  // survives the editor's autosave round trip; renderers show only labelled
  // nodes, and only when two are labelled.
  const nodes = (Array.isArray(f.nodes) ? f.nodes : []).map((n) => {
    const nn = asObject(n) ?? {};
    return defined({
      label: optionalCleanContent(nn.label, MAX.flowLabel, 'label') ?? '',
      text: optionalCleanContent(nn.text, MAX.flowText, 'text'),
      status: optionalCleanContent(nn.status, MAX.flowLabel, 'status'),
      state: pickEnum(FLOW_STATES, nn.state),
    });
  });
  if (nodes.length === 0) return undefined;
  // ADR 1064 P3c — a numbered rail, and marks that light in turn (a loop with
  // a pause control). Only `true` is kept.
  return defined({ label: optionalCleanContent(f.label, MAX.flowCaption, 'label'), nodes, numbered: f.numbered === true ? true : undefined, run: f.run === true ? true : undefined });
}

/**
 * ADR 0920 D5 — a `richText` conversation picture. CLOSED: `title`, `subtitle`,
 * `badge`, `placeholder` and every `proposal` string ≤ 120; each
 * `messages[].text` ≤ 400; `messages` ≤ 6, each needs a known `from`
 * (`person` | `guide`) AND text, or it is dropped. Undefined when nothing survives.
 */
function cleanChat(v: unknown): Record<string, unknown> | undefined {
  const c = asObject(v);
  if (!c) return undefined;
  const t = (x: unknown): string | undefined => optionalCleanContent(x, MAX.chatText, 'chat');
  const messages = (Array.isArray(c.messages) ? c.messages : []).map((m) => {
    const mm = asObject(m) ?? {};
    return { from: pickEnum(CHAT_FROM, mm.from), text: typeof mm.text === 'string' ? cleanContent(mm.text, MAX.chatMessage, 'text') : '' };
  }).filter((m): m is { from: typeof CHAT_FROM[number]; text: string } => m.from !== undefined && m.text.length > 0);
  const pr = asObject(c.proposal);
  const proposal = pr
    ? defined({ label: t(pr.label), text: t(pr.text), accept: t(pr.accept), decline: t(pr.decline) })
    : undefined;
  const out = defined({
    title: t(c.title),
    subtitle: t(c.subtitle),
    badge: t(c.badge),
    messages: messages.length > 0 ? messages : undefined,
    proposal: proposal && Object.keys(proposal).length > 0 ? proposal : undefined,
    placeholder: t(c.placeholder),
  });
  return Object.keys(out).length > 0 ? out : undefined;
}

export type PageStatus = 'draft' | 'in_review' | 'published' | 'archived';
export const PAGE_STATUSES: PageStatus[] = ['draft', 'in_review', 'published', 'archived'];

/** The `expectedStatus` a save may send: the status its writer believes the page has. */
export function expectedStatusOf(raw: unknown): PageStatus | undefined {
  if (raw === undefined) return undefined;
  const status = PAGE_STATUSES.find((s) => s === raw);
  if (!status) throw new OpenwopError('validation_error', `\`expectedStatus\` must be one of: ${PAGE_STATUSES.join(', ')}.`, 400, { expectedStatus: raw });
  return status;
}

/** Publishing, submitting and archiving move a page's status and leave its `version` alone, so
 *  a version check cannot see them: a draft's autosave went into the page that had just gone
 *  live. A save that says which status it means is refused when the page has another. */
export function assertExpectedStatus(page: Page, expected: PageStatus | undefined): void {
  if (expected === undefined || page.status === expected) return;
  throw new OpenwopError(
    'conflict',
    `The page is now ${page.status}, not ${expected}. Reload it, or save again with its current status.`,
    409,
    { reason: 'status_changed', pageId: page.pageId, currentStatus: page.status, expectedStatus: expected, currentVersion: page.version },
  );
}

export type SectionType = 'hero' | 'richText' | 'image' | 'cta' | 'columns' | 'productGrid' | 'form' | 'pricing' | 'entityList' | 'entityDetail' | 'comparison' | 'faq' | 'quotes' | 'fields' | 'video' | 'component' | DesignSectionType;
// ADR 1080 — statusTable, dateCalc, conversation and featureIndex (features/cms/designSections.ts).
const LIST_LAYOUTS = ['cards', 'rows', 'table'] as const;
export const SECTION_TYPES: SectionType[] = ['hero', 'richText', 'image', 'cta', 'columns', 'productGrid', 'form', 'pricing', 'entityList', 'entityDetail', 'comparison', 'faq', 'quotes', 'fields', 'video', 'component', ...DESIGN_SECTION_TYPES];

/** ADR 0748 — a `fields` section's key grammar and ceiling (the protocol's open
 *  section body, held as flat named text fields). */
export const FIELDS_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** ADR 0391 (b) — the closed set of plan tiers a `pricing` section may name (a
 *  subset of the billing `PlanTier` catalog; the section carries only WHICH
 *  tiers to show — never prices, which the client reads live from billing). */
const PRICING_TIER_IDS = ['free', 'pro', 'team', 'enterprise'] as const;

export interface Section {
  sectionId: string;
  type: SectionType;
  /** Base/default-locale fields. */
  data: Record<string, unknown>;
  /**
   * Sparse per-locale field overrides (RFC 0103 / ADR 0064). Keys are BCP-47
   * tags (RFC 0206 grammar — `host/i18n/locale.ts` LOCALE_RE), never the base locale; each value is a
   * partial overlay of `data`, sanitized identically to `data`. Optional +
   * backward-compatible: a section without it deserializes unchanged.
   */
  localizations?: Record<string, Record<string, unknown>>;
  /**
   * Shared-section reference (ADR 0204 C4, inherit-only v1): when set, this
   * section renders the SHARED section's content at delivery time; its own
   * `data`/`localizations` are ignored (kept empty). Detach = copy the shared
   * content into `data` and drop the ref (an editor action, not a state).
   */
  ref?: { sharedSectionId: string };
  /**
   * ADR 0592 §3 (CMSL-10/CMSLU-4/CMSLWF-8) — durable AI-authorship provenance:
   * locale → ISO instant the overlay was MACHINE-drafted (the submit-time
   * auto-translate sweep, the editor's translate-from-base, or a run/agent
   * `updateSectionDraft`). Absent key = human-authored (or pre-fix row — NO
   * backfill; absence makes no claim). Cleared when a human edits the overlay.
   * ADVISORY metadata for reviewers/audit, not a security boundary — the
   * mandatory human gate remains the control; a stamp entry is kept only while
   * the overlay it describes exists (validate drops orphaned keys).
   */
  aiDrafted?: Record<string, string>;
  /** ADR 1368 D4 — the fields a run or an agent wrote last. SERVER-OWNED (`agentEdits.ts`). */
  agentEdits?: AgentEdit[];
  /**
   * ADR 0861 D6 (CMSL2WF-6) — translation status: locale → a 16-hex digest of the
   * BASE values at the keys that locale's overlay overrides, taken when the overlay
   * was last written or confirmed. Base text moved since ⇒ `outdated`. SERVER-OWNED:
   * `stampSourceDigests` recomputes it from the stored row on every write, so a
   * client value is never trusted; validation only cleans the shape (the kernel
   * re-validates every write and would otherwise strip it). Absent key = no claim
   * (`unknown` — legacy overlays are never backfilled). Never on a delivery shape.
   */
  sourceDigest?: Record<string, string>;
}

/** ADR 0950: content pointer and phase move in the same primary-row CAS.
 * The immutable baseline lives in the existing page-version owner. */
export interface PagePromotionReceipt {
  winnerRef: string | null;
  baselineRef: string | null;
  restoreRef: string;
  baselinePublished: boolean;
  ownedVersion: number;
  ownedStatus: PageStatus;
  phase: 'prepared' | 'restored' | 'submitted' | 'finalized' | 'rolling_back' | 'rollback_restored' | 'rollback_submitted' | 'rolled_back' | 'superseded';
  pendingApproval?: boolean;
  /** Who asked for what is under way: first the one who began, then whoever is behind them or went on with it.
   *  The review names them all, whoever files it. Gone once there is a review, or nothing left to ask. */
  askedBy?: string[];
}
/** A receipt with nothing under way names nobody. */
const settled = ({ askedBy: _over, ...receipt }: PagePromotionReceipt): PagePromotionReceipt => receipt;
const UNDER_WAY = { finalize: ['prepared', 'restored', 'submitted'], rollback: ['rolling_back', 'rollback_restored', 'rollback_submitted'] };
export interface PagePromotionGuard {
  experimentId: string;
  from: PagePromotionReceipt['phase'];
  to: PagePromotionReceipt['phase'];
  pendingApproval?: boolean;
  /** The receipt the writer decided on. A review that was answered since leaves the phase as it was. */
  read?: PagePromotionReceipt;
  /** Set by the write that begins something else than what the receipt was asked for. */
  askedBy?: readonly string[];
}

export interface PageImportSource { url: string; confirmedBy: string; at: string }

export interface Page {
  pageId: string;
  tenantId: string;
  orgId: string;
  promotionReceipts?: Record<string, PagePromotionReceipt>;
  title: string;
  slug: string;
  status: PageStatus;
  sections: Section[];
  /** Editor-facing labels for list filtering (ADR 0206 / gap-analysis B3) —
   *  cleaned via the shared tag cleaner (media-asset precedent), capped. */
  tags?: string[];
  /** ADR 0391 (a) — post-type discriminator. Absent ⇒ an ordinary `page`
   *  (backward compatible, the ADR 0383 additive-KV pattern). `'post'` makes
   *  the page a blog post: it appears in the public blog list + blog feed. */
  kind?: 'page' | 'post';
  /** ADR 0391 (a) — byline principal (a user id resolved to a profile display
   *  name at read time; falls back to `createdBy`). Posts only; never a
   *  freeform author string (profiles stay the one owner of display names).
   *
   *  SOFT REF, deliberately NOT existence-checked at write (P0PUB-1): CMS does
   *  not reach into the identity directory to validate a user id — the same
   *  posture as the never-validated `createdBy`. It is display-only and resolves
   *  best-effort through the TENANT-SCOPED `subjectDisplay` seam, which degrades
   *  an unknown or foreign-tenant principal to a humanized id (a cross-tenant id
   *  cannot resolve to another tenant's name — no leak). The value is still
   *  bounded + sanitized as an opaque token by `cleanPostFacets`. A hard check
   *  would couple cms→user-directory for a cosmetic byline; not worth it. */
  authorId?: string;
  /** ADR 0391 (a) — the single primary section (slugified), powering the
   *  `/blog/category/:cat` archive. Distinct from the many cross-cutting tags. */
  category?: string;
  /** One-shot scheduled publish time (ISO, ADR 0204 C2) — set only while the
   *  page is draft/in_review and the approval gate is OFF; cleared on publish
   *  or cancel. The publish sweep fires it. */
  scheduledPublishAt?: string;
  /** ADR 0836 D3 — the page `version` the scheduled publish was set against. The
   *  sweep publishes only that version; any other content cancels the schedule.
   *  Absent on a schedule set before ADR 0836 (fires unpinned, logged). */
  scheduledPublishVersion?: number;
  /** Who set that time: the person who is told when it could not be kept. */
  scheduledPublishBy?: string;
  /** One-shot scheduled UNPUBLISH time (ISO, ADR 0204 C2b — the embargo-end
   *  half of the Contentful/Sanity publish-at/unpublish-at pair). Set while
   *  published, or alongside a pending publish schedule (then it must be
   *  later). Cleared when the page leaves `published` (manual unpublish /
   *  archive) or on cancel. The sweep's unpublish lane fires it. */
  scheduledUnpublishAt?: string;
  /**
   * Per-locale publish state (ADR 0205 D2). ONLY non-base locales appear; an
   * ABSENT key means published-with-the-page (backward compatible — existing
   * pages behave exactly as before). A `'draft'` locale is withheld from
   * delivery: its overlay is skipped and negotiation falls through the
   * existing RFC 0103 chain (already-normative fallback — no wire change).
   */
  localePublishState?: Record<string, 'draft' | 'published'>;
  /** ADR 1377 item 27 — list items a run's draft had no room for. The checklist says so. */
  leftOut?: LeftOut[];
  /**
   * Content collection discriminator (ADR 0392). Absent = a regular marketing/
   * site page (the default, backward-compatible). `'docs'` marks a reference-docs
   * page: authored + published through the SAME editorial state machine, served
   * publicly, but EXCLUDED from the marketing sitemap/RSS/nav and instead
   * enumerated by the docs feature's own nav tree. An additive blob field — no
   * migration (the DurableCollection<Page> KV store tolerates it).
   */
  collection?: CmsContentCollection;
  /** Ordering key within the docs nav tree (ADR 0392); a slash path allows
   *  grouping later (`getting-started/10`). Only meaningful when collection='docs'. */
  docsNav?: string;
  /** ADR 1049 — where this page sits in the PUBLIC SITE navigation (the public
   *  shell's menu + footer). Absent = today's ADR 0486 placement (curated
   *  Product slugs, every other page under Pages). Base-locale display text,
   *  like `title` in the nav list. Validated by {@link cleanSiteNav}. */
  siteNav?: PageSiteNav;
  /** ADR-1320 D1 — the page was brought in from this address (no query, no fragment)
   *  by a person who confirmed the right to copy it. Server-written, never delivered. */
  importedFrom?: PageImportSource;
  /** ADR 1356 (PAG-07) — set on a draft of changes to a LIVE page: that page's id.
   *  Such a draft is never published at its own address; publishing it writes its
   *  title and sections into the live page (`publishLiveDraft`). */
  draftOf?: string;
  /** ADR 1356 correction (2026-12-23) — what the live page said when this draft was
   *  opened (or when its author last chose to keep the draft over newer live
   *  content). Absent on drafts opened before the field existed: those publish as
   *  they always did. */
  draftBase?: LiveDraftBase;
  /** ADR 1377 — on such a draft: the promotion (its receipt on the live page) that asks for this content. */
  promotes?: string;
  version: number;
  /** ADR-1316 D3 — the last pre-publish check result; it names the version it checked. */
  checks?: PageChecks;
  publishedVersion?: number;
  /** ADR 0859 D2 — which submission this is: bumped ONLY by `submit` from `draft`,
   *  the one edge the page CAS serialises, so two racing submits agree on it and
   *  the review row's id derived from it is the same for both. Absent until the
   *  first submit after ADR 0859 (a legacy in_review page keeps the scan path). */
  reviewCycle?: number;
  /** ADR 0391 (a) — the timestamp of the LAST publish transition (approve /
   *  publish). Additive-KV: ABSENT on legacy rows + never-published pages, so
   *  public-surface ordering falls back to `updatedAt` (`publishedAt ?? updatedAt`).
   *  Stamped ONLY on the status→published transition, so editing a published
   *  page (an `updatePage` that bumps `updatedAt`) does NOT re-float the post in
   *  the blog list or reset its RSS `<pubDate>`. */
  publishedAt?: string;
  /** ADR 1366 — the release this page goes live with. `locked`: it is going live now. */
  release?: { releaseId: string; locked?: true };
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * ADR 0408 Phase C — pages live in the CONTENT KERNEL (the entities engine).
 * `cms.page` is a system-reserved entity type; this adapter is the façade's
 * page store (id-preserving: pageId = entityId, so versions/redirects/
 * experiments keep their keys). Mapping:
 *   - queryable scalars → kernel `values` (orgId/title/slug/workflowStatus/
 *     kind/authorUserId) — the convergence payoff: entityList/query see pages;
 *   - sections → `ext.blocks` (validated by the registered `blocks` kind —
 *     the SAME validateSections sanitizer, second line of defense);
 *   - the remaining Page fields → `ext.page` (façade-owned domain metadata,
 *     stored blind by the kernel; the façade owns page semantics).
 * Kernel entry `status` derives from the workflow status (published ⇒ live),
 * so every kernel consumer sees pages through the same publish gate as any
 * other type. The LEGACY `cms:page` collection remains declared read-dark for
 * one release (the migration's rollback window) — nothing reads it here.
 */
const legacyPages = new DurableCollection<Page>('cms:page', (p) => p.pageId);
declareCollection('cms:page', { // ADR 1169 P2
  owner: 'cms', description: 'A legacy CMS page row from before pages moved to the content kernel: title, slug, sections, status, schedule, author and editors', tenantKey: 'field', pii: ['authorId', 'createdBy', 'updatedBy'], erasure: 'tenant-only', retention: { kind: 'permanent', reason: 'read-dark rollback copy of the kernel migration; nothing writes or deletes it and the CMS eraser reaches only the kernel pages' },
});
export const CMS_PAGE_TYPE = 'cms.page';

// Kernel field keys are seam-normalized (lowercase + underscores) — the
// snake_case here IS the queryable vocabulary (entityList/query over pages).
const PAGE_TYPE_FIELDS = [
  { key: 'org_id', label: 'Org', type: 'string', required: true },
  { key: 'title', label: 'Title', type: 'string', required: true },
  { key: 'slug', label: 'Slug', type: 'string', required: true },
  { key: 'workflow_status', label: 'Workflow status', type: 'enum', required: true, options: ['draft', 'in_review', 'published', 'archived'] },
  { key: 'kind', label: 'Kind', type: 'enum', required: false, options: ['page', 'post'] },
  { key: 'author_user_id', label: 'Author', type: 'string', required: false },
  { key: 'blocks', label: 'Blocks', type: 'blocks', required: false },
];

// ADR 0408 D2 — cms registers the `blocks` extension kind INTO the core
// field-kind registry at MODULE SCOPE (features register into core, never the
// reverse; module scope so the kernel page store has it wherever cmsService
// loads — bare-harness tests and the boot migration included). validate = the
// SAME validateSections sanitizer the routes use (the kernel's second line of
// defense on system-row writes; baseLocale '' keeps this a STRUCTURE check —
// org-aware locale semantics are the façade's first-line validation).
// ADR 0861 D1 (review L1) — no `resolveLocale`: the one it had was never called
// and resolved overlays WITHOUT the page's withheld set, a second delivery
// resolver waiting for a caller. Delivery is `localizePage`, only.
registerFieldKindValidator('blocks', {
  validate: (value) => asStored(() => validateSections(value, '')),
});

async function ensurePageType(tenantId: string): Promise<void> {
  // No process-level memo: storage can reset under a live process (test
  // harnesses); the mint is idempotent and one point-read when present.
  await mintSystemType({
    tenantId,
    name: CMS_PAGE_TYPE,
    displayName: 'Page',
    description: 'CMS pages (system type — managed by the CMS façade; ADR 0408).',
    fields: PAGE_TYPE_FIELDS,
    extensionKinds: ['blocks'],
    actor: 'system:cms',
  });
}

/** Page → kernel row (lossless: everything non-scalar rides ext.page). */
function pageToKernel(page: Page): { values: Record<string, unknown>; ext: Record<string, unknown>; status?: 'draft' } {
  const { sections, ...rest } = page;
  return {
    values: {
      org_id: page.orgId,
      title: page.title,
      slug: page.slug,
      workflow_status: page.status,
      ...(page.kind !== undefined ? { kind: page.kind } : {}),
      ...(page.authorId !== undefined ? { author_user_id: page.authorId } : {}),
    },
    ext: { blocks: sections, page: rest },
    ...(page.status === 'published' ? {} : { status: 'draft' as const }),
  };
}

/** Kernel row → Page (ext.page is the domain truth; blocks reattach). */
function kernelToPage(rec: { ext?: Record<string, unknown> }): Page {
  const base = (rec.ext?.page ?? {}) as Omit<Page, 'sections'>;
  const sections = (rec.ext?.blocks ?? []) as Section[];
  return { ...base, sections } as Page;
}

/** ADR 1104 — every tenant's pages (at most `perTenantCap` each), for the daily
 *  integrity gauge ONLY; never a request path. */
export async function listAllPagesForIntegrityGauge(perTenantCap: number): Promise<{ pages: Page[]; truncatedTenants: number }> {
  const { rows, truncatedTenants } = await listAllSystemRowsBounded(CMS_PAGE_TYPE, perTenantCap);
  return { pages: rows.map((rec) => kernelToPage(rec)), truncatedTenants };
}

/** ADR 1038 D8 — the most steps a flow holds (the validator's cap, for the gauge). */
export const FLOW_MAX_NODES: number = MAX.flowNodes;

/** The kernel-backed page store (KERNEL-5 shared factory). `toKernel` forwards
 *  a concrete `status` ('draft' when the page isn't published, else 'live') —
 *  reproducing the previous `mapped.status ?? 'live'` default. Top-level
 *  `orgId` is stamped so the RI-7 org-delete guard (`jsonOrgId`, which probes
 *  the TOP-LEVEL `orgId`) sees the row — parity with crm.company / crm.deal /
 *  commerce.product. `cas` comes along as a capability (unused by cms today). */
const pages = makeKernelAdapter<Page>({
  typeName: CMS_PAGE_TYPE,
  ensureType: ensurePageType,
  toKernel: (page) => {
    const mapped = pageToKernel(page);
    return { values: mapped.values, ext: mapped.ext, status: mapped.status ?? 'live' };
  },
  fromKernel: (rec) => kernelToPage(rec),
  idOf: (p) => p.pageId,
  tenantOf: (p) => p.tenantId,
  orgOf: (p) => p.orgId,
  actorOf: (p) => p.updatedBy,
  updatedAtOf: (p) => p.updatedAt,
  legacy: legacyPages,
});

/**
 * ADR 0836 D1 — the ONE page write that honours a precondition. `expected` is the
 * row this write was decided on (every authority, gate and version check ran
 * against it); the swap lands only if storage still holds exactly that row. Before
 * this, every lane did read → check → `pages.put`, and `put` retries against
 * whatever it re-reads, so a check ran on one row and the write landed on another.
 * A miss is a typed 409 (or a 404 when the row is gone) — the honest outcome of a
 * race `put` used to hide.
 */
async function casPage(expected: Page, next: Page, opts?: { throughLock?: boolean }): Promise<void> {
  keepPromotions(expected, next);
  if (!opts?.throughLock) await assertNotSwitching(expected);
  if (await pages.cas(expected, next)) return;
  let cur = await pages.get(expected.tenantId, expected.pageId);
  // ADR-1316 D3 — a check result kept in between is not a change to the page, so it
  // must not refuse this one: swap against the row that has it, keeping it. Any other
  // difference is a real change and falls through to the 409. Bounded, like every retry here.
  for (let i = 0; i < 3 && cur && samePageButChecks(cur, expected); i += 1) {
    if (await pages.cas(cur, { ...next, ...(cur.checks ? { checks: cur.checks } : {}) })) return;
    cur = await pages.get(expected.tenantId, expected.pageId);
  }
  if (!cur || cur.orgId !== expected.orgId) {
    throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: expected.pageId });
  }
  throw new OpenwopError(
    'conflict',
    `The page changed while this change was being saved (now version ${cur.version}) — reload and try again.`,
    409,
    { pageId: expected.pageId, currentVersion: cur.version },
  );
}

/** A receipt speaks of the words on the page. A write that leaves them alone (a tag, an address) takes it along. */
function keepPromotions(page: Page, next: Page): void {
  if (!next.promotionReceipts || next.version === page.version || next.status !== page.status || contentDigest(next) !== contentDigest(page)) return;
  next.promotionReceipts = Object.fromEntries(Object.entries(next.promotionReceipts).map(([id, r]) => [id, r.ownedVersion === page.version ? { ...r, ownedVersion: next.version } : r]));
}

function samePageButChecks(a: Page, b: Page): boolean {
  const { checks: _a, ...restA } = a;
  const { checks: _b, ...restB } = b;
  return JSON.stringify(restA) === JSON.stringify(restB);
}

/** ADR-1316 D3 — keep a check result on the page it was run on. No version bump, and
 *  dropped (false) when the page changed while the checks ran. */
export async function recordPageChecks(checked: Page, checks: PageChecks): Promise<boolean> {
  return pages.cas(checked, { ...checked, checks });
}

/**
 * ADR 0408 D5 — the id-preserving APP_MIGRATION body: every legacy `cms:page`
 * row becomes a `cms.page` kernel row (pageId = entityId; versions/redirects/
 * experiments keys untouched). Idempotent + concurrency-tolerant: an already-
 * migrated page is skipped; the kernel write is CAS-guarded. Legacy rows stay
 * READ-DARK for one release (the rollback window) — nothing reads them; the
 * following release's cleanup migration removes them. Also seeds scheduled
 * MARKERS for pages with a pending scheduled publish.
 */
export async function migratePagesToKernel(): Promise<{ migrated: number; skipped: number }> {
  let migrated = 0;
  let skipped = 0;
  for (const page of await legacyPages.list()) {
    // Custom loop (not the factory's migrate) because pages ALSO seed a
    // scheduled-publish marker on the move. pages.get ensures the type + reads
    // the kernel; skip-if-present is id-preserving + idempotent.
    if (await pages.get(page.tenantId, page.pageId)) {
      skipped += 1;
      continue;
    }
    await pages.put(page);
    warnLongTexts(page);
    if (page.scheduledPublishAt && (page.status === 'draft' || page.status === 'in_review')) {
      await scheduledMarkers.put({ pageId: page.pageId, tenantId: page.tenantId, orgId: page.orgId, at: page.scheduledPublishAt });
    }
    migrated += 1;
  }
  if (migrated > 0) log.info('cms_pages_migrated_to_kernel', { migrated, skipped });
  return { migrated, skipped };
}

/** ADR 0408 — scheduled-publish MARKER rows so the minute sweep reads a tiny
 *  dedicated set instead of scanning pages (cheaper than the pre-kernel
 *  cross-tenant page scan; markers self-heal on read). */
interface ScheduledMarker { pageId: string; tenantId: string; orgId: string; at: string }
/** ADR 0836 D4 — page ids are per TENANT (and `/v1/content` lets a caller choose
 *  one), so a marker keyed by `pageId` alone let tenant B overwrite tenant A's
 *  schedule. Both ids may contain `:`, so each is encoded; NO NUL separator —
 *  Postgres `TEXT` rejects it (the pre-code review's Blocker). */
function markerKey(tenantId: string, pageId: string): string {
  return `${encodeURIComponent(tenantId)}/${encodeURIComponent(pageId)}`;
}
const scheduledMarkers = new DurableCollection<ScheduledMarker>('cms:scheduled', (m) => markerKey(m.tenantId, m.pageId));
declareCollection('cms:scheduled', { // ADR 1169 P2
  owner: 'cms', description: 'A scheduled-publish marker for one page: tenant, org and due time', tenantKey: 'id-prefix', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'dropped when the schedule fires or is cleared, and by the sweep when its page is gone' },
});
/** ADR 0204 C2b — a SEPARATE marker lane for scheduled unpublish. The publish
 *  markers are keyed by pageId alone, so the embargo pair (publish 09:00 +
 *  unpublish 17:00 on ONE page) would collide in one collection — two lanes,
 *  same shape, same self-heal discipline. No subject data (pageId/tenant/org/
 *  at only), same DSAR class as `cms:scheduled`. */
const scheduledUnpublishMarkers = new DurableCollection<ScheduledMarker>('cms:scheduled-unpublish', (m) => markerKey(m.tenantId, m.pageId));
declareCollection('cms:scheduled-unpublish', { // ADR 1169 P2
  owner: 'cms', description: 'A scheduled-unpublish marker for one page: tenant, org and due time', tenantKey: 'id-prefix', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'dropped when the schedule fires or is cleared, and by the sweep when its page is gone' },
});

/** Remove a page's marker — the tenant-qualified key, and a pre-ADR-0836 row
 *  stored under the bare `pageId`, but ONLY after reading it back and confirming
 *  it is this tenant's (a blind legacy delete would drop another tenant's
 *  schedule for a page that shares the id). Legacy rows drain through here. */
async function dropMarker(coll: DurableCollection<ScheduledMarker>, tenantId: string, orgId: string, pageId: string): Promise<void> {
  await coll.delete(markerKey(tenantId, pageId));
  const legacy = await coll.get(pageId);
  if (legacy && legacy.tenantId === tenantId && legacy.orgId === orgId && legacy.pageId === pageId) await coll.delete(pageId);
}

function nowIso(): string {
  return new Date().toISOString();
}

// ── Content sanitization ─────────────────────────────────────────────────────

/** ADR 1064 — the form card's person: a name, a short note ("Read by a person,
 *  not a bot") and an optional picture with required alt text. Null when it
 *  has neither a name nor a note. */
function cleanFormPerson(raw: unknown): { name?: string; note?: string; imageToken?: string; alt?: string; decorative?: true } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const p = raw as Record<string, unknown>;
  const name = optionalCleanContent(p.name, MAX.label, 'person.name');
  const note = optionalCleanContent(p.note, MAX.label, 'person.note');
  const imageToken = cleanOpaqueToken(p.imageToken, MAX.token);
  const words = pictureWords(imageToken, p, 'person.alt', 'form.person.alt is required when form.person.imageToken is set.');
  if (!name && !note) return undefined;
  return { ...(name ? { name } : {}), ...(note ? { note } : {}), ...(imageToken ? { imageToken, ...words } : {}) };
}

const CHIP_CORNERS = ['tl', 'tr', 'bl', 'br'] as const;
/** ADR 1064 P3f(d) — the hero picture's annotation chips: up to four, each a
 *  short text (≤ 40) at a closed corner. A chip without text or a corner is
 *  dropped; a fifth is refused. Decoration: the hero copy carries the words. */
function heroImageChips(raw: unknown): { chips?: Array<{ text: string; at: string }> } {
  if (!Array.isArray(raw)) return {};
  const chips = raw.map((c) => {
    const cc = asObject(c) ?? {};
    const text = optionalCleanContent(cc.text, 40, 'chips.text');
    const at = pickEnum(CHIP_CORNERS, cc.at);
    return text && at ? { text, at: at as string } : null;
  }).filter((c): c is { text: string; at: string } => c !== null);
  if (chips.length > 4) throw new OpenwopError('validation_error', 'hero.chips holds at most 4 chips.', 400, { field: 'chips' });
  return chips.length > 0 ? { chips } : {};
}

/** ADR 1064 P3f — a `timeline` section's picture beside the rail: an opaque
 *  media token with required alt text and an optional browser-frame label.
 *  Nothing on any other layout. */
/** ADR 1071 D1 — a columns section's headline number: a whole number 0–9,999,999
 *  and its words (≤ the badge cap). Both or nothing. */
function cleanSectionStat(v: unknown): { value: number; label: string } | undefined {
  const o = asObject(v);
  if (!o) return undefined;
  const value = typeof o.value === 'number' && Number.isInteger(o.value) && o.value >= 0 && o.value <= 9_999_999 ? o.value : undefined;
  const label = optionalCleanContent(o.label, MAX.badge, 'stat');
  return value !== undefined && label ? { value, label } : undefined;
}

/** ADR 1074 D1 — a richText's screenshot: a token, its alt (required with it),
 *  the frame's window-bar label and a caption. */
function richTextShot(d: Record<string, unknown>): Record<string, string | true> {
  const imageToken = cleanOpaqueToken(d.imageToken, MAX.token);
  if (!imageToken) return {};
  const words = pictureWords(imageToken, d, 'alt', 'richText.alt is required when it has an imageToken.');
  const frameUrl = optionalCleanContent(d.frameUrl, MAX.label, 'frameUrl');
  const caption = optionalCleanContent(d.caption, MAX.caption, 'caption');
  return { imageToken, ...words, ...(frameUrl ? { frameUrl } : {}), ...(caption ? { caption } : {}) };
}

/** #6150 — a photo behind a `cta` band. Alt text is required with a token. */
function ctaPicture(d: Record<string, unknown>): Record<string, string | true> {
  const imageToken = cleanOpaqueToken(d.imageToken, MAX.token);
  if (!imageToken) return {};
  const words = pictureWords(imageToken, d, 'alt', 'cta.alt is required when it has an imageToken.');
  return { imageToken, ...words };
}

/** ADR 1243 D5 — a `cta` band's background film: `videoSrc` + `posterSrc`, both paths on
 *  this site. A film without a poster is a 400 on the base (dropped on an overlay). */
function ctaVideo(d: Record<string, unknown>, partial: boolean): { videoSrc?: string; posterSrc?: string } {
  const v = heroVideoFields(d, partial, 'cta');
  if (v.videoSrc && !v.posterSrc) {
    if (partial) return {};
    throw new OpenwopError('validation_error', 'cta.posterSrc is required with a videoSrc (a path on this site, such as /media/band.jpg).', 400, { field: 'posterSrc' });
  }
  return v.videoSrc ? v : {};
}

/** ADR 1080 D12 — a photo beside a `card` form. Alt text is required with a token. */
function formPicture(d: Record<string, unknown>): Record<string, string | true> {
  if (d.layout !== 'card') return {};
  const imageToken = cleanOpaqueToken(d.imageToken, MAX.token);
  if (!imageToken) return {};
  const words = pictureWords(imageToken, d, 'alt', 'form.alt is required when it has an imageToken.');
  return { imageToken, ...words };
}

function timelineShot(layout: string, d: Record<string, unknown>, featureHead = false): Record<string, string | true> {
  // ADR 1071 D1 — a section with a headline stat may carry the same picture, beside its head.
  if (layout !== 'timeline' && !featureHead) return {};
  const imageToken = cleanOpaqueToken(d.imageToken, MAX.token);
  if (!imageToken) return {};
  const words = pictureWords(imageToken, d, 'alt', layout === 'timeline' ? 'columns.alt is required when a timeline has an imageToken.' : 'columns.alt is required when a section with a stat has an imageToken.');
  const frameUrl = optionalCleanContent(d.frameUrl, MAX.label, 'frameUrl');
  return { imageToken, ...words, ...(frameUrl ? { frameUrl } : {}) };
}

/** A CTA target: a same-page fragment (`#faq`, ADR 0920 D6), an internal app path (`/agents`) — a single leading slash, NOT
 *  `//` or `/\` (both normalize to a protocol-relative EXTERNAL URL in a browser →
 *  open-redirect shape) — OR an EXPLICIT-scheme http(s)/mailto URL. `safeUrl`
 *  alone is too loose: it accepts protocol-relative `//host`, so require an
 *  explicit scheme on the non-internal branch. */
function safeLink(v: unknown, max: number): string {
  // ADR 0920 D6 — a same-page fragment (`#section-id`), returned unchanged. The
  // grammar is closed (letter first, then [A-Za-z0-9_-], ≤ 80 after `#`), so a
  // bare `#`, `#a b`, `#<x>` and `#javascript:…` all fall through and are refused.
  if (typeof v === 'string' && isFragmentHref(v.trim())) return v.trim();
  // A published link is CONTENT: never rewritten (a signed or long-slug URL
  // survives byte for byte), and a credential in it is a typed refusal.
  const s = (optionalCleanContent(v, max, 'link') ?? '').trim();
  if (isInternalHref(s)) return s;
  if (s.startsWith('/')) return ''; // a `/…` that is not a safe internal path is never an external URL either
  const u = contentUrl(v, max, 'link');
  return /^(https?:|mailto:)/i.test(u) ? u : '';
}

/** A `comparison` section's optional `style` (absent = the mark matrix). */
export const COMPARISON_STYLES: ReadonlySet<string> = new Set(['text']);
// `VIDEO_LENGTH_RE` (ADR 0843) now lives in designSections.ts, shared with `films`.
/** ADR 0843 — the hosts a `youtubeUrl` may name (the link reads "Watch on YouTube"). */
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be']);

/**
 * ADR 1150 D3 — the `video` hero's film and poster: a path on THIS site's own
 * origin (`/media/reel.mp4`), never another origin. A background film autoplays
 * on every visit, so an arbitrary URL from page content would make each visitor
 * fetch from a host the operator never chose (tracking, hot-linking, mixed
 * trust), and the SPA's `media-src 'self'` would block it anyway. Media-library
 * tokens are deferred: `/assets/:token` serves no Range, which iOS Safari needs
 * to play video (the podcasts precedent, `features/podcasts/publicRoutes.ts`).
 * Anything else is a 400 on the base layer and dropped on a partial overlay.
 */
function heroVideoFields(d: Record<string, unknown>, partial: boolean, section: 'hero' | 'cta' = 'hero'): { videoSrc?: string; posterSrc?: string } {
  const sameOrigin = (v: unknown, field: 'videoSrc' | 'posterSrc'): string | undefined => {
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return undefined;
    const path = typeof v === 'string' ? v.trim() : '';
    if (path.length <= MAX.url && isInternalHref(path)) return path;
    if (partial) return undefined;
    throw new OpenwopError('validation_error', `${section}.${field} must be a path on this site, such as /media/reel.mp4 (another origin is refused).`, 400, { field });
  };
  const videoSrc = sameOrigin(d.videoSrc, 'videoSrc');
  const posterSrc = sameOrigin(d.posterSrc, 'posterSrc');
  return { ...(videoSrc ? { videoSrc } : {}), ...(posterSrc ? { posterSrc } : {}) };
}

/**
 * ADR 0843 — a media URL a `video` section loads or links: https ONLY (never
 * http, protocol-relative, `data:` or `javascript:`), no credentials, within
 * `MAX.url`. Built on the shared `safeUrl` scheme screen, then parsed.
 *
 * Absent ⇒ undefined (the caller decides whether that is a missing required
 * field). Present but invalid ⇒ a 400 on the base layer; on a partial overlay
 * (a stored localization or an AI translation's output) it is DROPPED instead —
 * the translate path logs a dropped key, and a model echoing a mangled URL must
 * not fail the whole overlay.
 */
function httpsMediaUrl(v: unknown, field: string, partial: boolean, hosts?: ReadonlySet<string>, section = 'video'): string | undefined {
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return undefined;
  const reject = (why: string): undefined => {
    if (partial) return undefined;
    throw new OpenwopError('validation_error', `${section}.${field} ${why}`, 400, { field });
  };
  if (typeof v !== 'string') return reject('must be a URL string.');
  if (v.trim().length > MAX.url) return reject(`must be at most ${MAX.url} characters.`);
  const u = contentUrl(v, MAX.url, `${section}.${field}`);
  let parsed: URL;
  try { parsed = new URL(u); } catch { return reject('must be an absolute https:// URL.'); }
  if (parsed.protocol !== 'https:' || !/^https:\/\//i.test(u)) return reject('must be an absolute https:// URL.');
  if (parsed.username || parsed.password) return reject('must not carry credentials.');
  if (hosts && !hosts.has(parsed.hostname.toLowerCase())) return reject(`must be a ${[...hosts].join(' / ')} URL.`);
  return u;
}

/** ADR 1032 — a `video` section's second film. Absent, or an empty object, is
 *  no second film. On the base every field the first film requires is required
 *  here too (the pair is two real films, never a half-filled card); an overlay
 *  (`partial`) may carry only the translatable text. */
function cleanSecondFilm(raw: unknown, partial: boolean): Record<string, string> | undefined {
  const f = asObject(raw);
  if (!f || Object.keys(f).length === 0) return undefined;
  const src = httpsMediaUrl(f.src, 'film2.src', partial);
  const poster = httpsMediaUrl(f.poster, 'film2.poster', partial);
  const captions = httpsMediaUrl(f.captions, 'film2.captions', partial);
  const youtubeUrl = httpsMediaUrl(f.youtubeUrl, 'film2.youtubeUrl', partial, YOUTUBE_HOSTS);
  const title = optionalCleanContent(f.title, MAX.title, 'film2.title');
  const description = optionalCleanContent(f.description, MAX.videoDescription, 'film2.description');
  // ADR 1068 D1 — the play chip's own words and a visible caption (see the first film).
  const chipLabel = optionalCleanContent(f.chipLabel, MAX.label, 'film2.chipLabel');
  const caption = optionalCleanContent(f.caption, MAX.caption, 'film2.caption');
  const lengthRaw = typeof f.length === 'string' ? f.length.trim() : '';
  const length = VIDEO_LENGTH_RE.test(lengthRaw) ? lengthRaw : undefined;
  // The second film's VideoObject needs its own uploadDate (Google treats it as
  // required), held to the first film's uploadDate rule.
  const uploadRaw = typeof f.uploadDate === 'string' ? f.uploadDate.trim() : '';
  const uploadDate = isValidUploadDate(uploadRaw) ? uploadRaw : undefined;
  if (uploadRaw && !uploadDate) throw new OpenwopError('validation_error', 'video.film2.uploadDate must be YYYY-MM-DD or an ISO 8601 datetime with a timezone.', 400, { field: 'film2.uploadDate' });
  if (!partial) {
    if (!src) throw new OpenwopError('validation_error', 'video.film2.src is required (an https:// URL to the video file).', 400, { field: 'film2.src' });
    if (!poster) throw new OpenwopError('validation_error', 'video.film2.poster is required (an https:// URL to the poster image).', 400, { field: 'film2.poster' });
    if (!title) throw new OpenwopError('validation_error', 'video.film2.title is required.', 400, { field: 'film2.title' });
    if (!description) throw new OpenwopError('validation_error', 'video.film2.description is required.', 400, { field: 'film2.description' });
    if (!length) throw new OpenwopError('validation_error', 'video.film2.length is required as m:ss (e.g. 1:57).', 400, { field: 'film2.length' });
  }
  const out: Record<string, string> = {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(chipLabel ? { chipLabel } : {}),
    ...(caption ? { caption } : {}),
    ...(src ? { src } : {}),
    ...(poster ? { poster } : {}),
    ...(captions ? { captions } : {}),
    ...(length ? { length } : {}),
    ...(youtubeUrl ? { youtubeUrl } : {}),
    ...(uploadDate ? { uploadDate } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** ADR 1032 — a `rows` section's try-it panel: a title and up to six labelled
 *  switches with a starting position. Presentation only: flipping one changes
 *  nothing anywhere, so it carries text and booleans and nothing else. */
function cleanToggles(raw: unknown): { title?: string; items: { label: string; on?: true }[] } | undefined {
  const t = asObject(raw);
  if (!t) return undefined;
  const items = (Array.isArray(t.items) ? t.items : []).map((it) => {
    const ii = asObject(it) ?? {};
    const label = typeof ii.label === 'string' ? cleanContent(ii.label, MAX.label, 'label') : '';
    return { label, ...(ii.on === true ? { on: true as const } : {}) };
  }).filter((it) => it.label.length > 0);
  if (items.length === 0) return undefined;
  const title = optionalCleanContent(t.title, MAX.label, 'toggles.title');
  return { ...(title ? { title } : {}), items };
}

/** ADR 1068 D2 — a `rows` section's workflow diagram: up to eight boxes in
 *  order (a mono label, one line of text), at most ONE flagged `waiting` (the
 *  step that waits for a person; a later flag is dropped), and a caption.
 *  Presentation only: text and one boolean. Fewer than two boxes is no diagram. */
function cleanDiagram(raw: unknown): { nodes: { label: string; text?: string; waiting?: true }[]; caption?: string } | undefined {
  const g = asObject(raw);
  if (!g) return undefined;
  let waitingSeen = false;
  const nodes = (Array.isArray(g.nodes) ? g.nodes : []).map((n) => {
    const nn = asObject(n) ?? {};
    const label = typeof nn.label === 'string' ? cleanContent(nn.label, MAX.eyebrow, 'diagram.label') : '';
    const text = optionalCleanContent(nn.text, MAX.label, 'diagram.text');
    const waiting = nn.waiting === true && !waitingSeen;
    if (waiting) waitingSeen = true;
    return { label, ...(text ? { text } : {}), ...(waiting ? { waiting: true as const } : {}) };
  }).filter((n) => n.label.length > 0);
  if (nodes.length < 2) return undefined;
  const caption = optionalCleanContent(g.caption, MAX.caption, 'diagram.caption');
  return { nodes, ...(caption ? { caption } : {}) };
}

/**
 * Build a section's cleaned field set from a raw object. `partial: false` (the
 * base `data`) enforces required fields; `partial: true` (a per-locale overlay,
 * ADR 0064) skips required-field throws and includes only the fields PRESENT —
 * but cleans/bounds/safe-links every field IDENTICALLY, so a localization can
 * never become a stored-XSS or open-redirect vector that the base couldn't.
 */
function buildTypedSectionData(type: SectionType, d: Record<string, unknown>, partial: boolean, stored = false): Record<string, unknown> {
  // Optional `eyebrow`/`heading` shared by the marketing blocks (ADR 0027).
  const opt = (k: 'eyebrow' | 'heading' | 'lede', max: number): Record<string, string> => {
    const v = optionalCleanContent(d[k], max, k);
    return v ? { [k]: v } : {};
  };
  const has = (k: string): boolean => d[k] !== undefined;
  // ADR 0920 D1/D2 — closed presentation enums. Present and known ⇒ kept; absent
  // or unknown ⇒ no key at all (so a page that sets none is byte-identical).
  const tone = (): Record<string, string> => {
    const v = pickEnum(SECTION_TONES, d.tone);
    return v ? { tone: v } : {};
  };
  const headStyle = (): Record<string, string> => {
    const v = pickEnum(SECTION_HEADS, d.head);
    const size = pickEnum(SECTION_HEAD_SIZES, d.headSize);
    return { ...(v ? { head: v } : {}), ...(size ? { headSize: size } : {}) };
  };
  switch (type) {
    case 'hero': {
      const heading = cleanContent(d.heading, MAX.heading, 'heading');
      if (!partial && !heading) throw new OpenwopError('validation_error', 'hero.heading is required.', 400, {});
      const cta1 = optionalCleanContent(d.ctaLabel, MAX.label, 'ctaLabel');
      const cta2 = optionalCleanContent(d.ctaLabel2, MAX.label, 'ctaLabel2');
      const visual = HERO_VISUALS.includes(d.visual as typeof HERO_VISUALS[number])
        ? (d.visual as typeof HERO_VISUALS[number])
        : undefined;
      // ADR 0920 D3 — the example plan card, fine print, and the 2nd-CTA icon.
      const plan = cleanHeroPlan(d.plan);
      // ADR 1029 D5 — the activity (approval) card, the `plan` card's sibling.
      const activity = cleanActivity(d.activity);
      // ADR 1047 — the hub picture (centre + places), content like the activity card.
      const hub = cleanHub(d.hub);
      // ADR 1038 D8 — the flow picture, content like the activity card.
      const flow = cleanFlow(d.flow);
      // ADR 1060 — the illustrated visuals (receipt, …), each closed by its spec.
      const art = cleanAllHeroArt(d);
      const note = optionalCleanContent(d.note, MAX.heroNote, 'note');
      const ctaIcon2 = pickEnum(HERO_CTA_ICONS, d.ctaIcon2);
      // ADR 1066 D1/D2 — the picture's placement, and a second, quieter paragraph.
      const placement = pickEnum(HERO_PLACEMENTS, d.placement);
      const body = optionalCleanContent(d.body, MAX.text, 'body');
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...(heading ? { heading } : {}),
        // ADR 1061: reuse the public form reference, never copied fields or a new submit rail.
        ...(visual === 'form' && cleanOpaqueToken(d.formId, 128) ? { formId: cleanOpaqueToken(d.formId, 128) } : {}),
        ...(visual === 'form' && optionalCleanString(d.orgId, 120) ? { orgId: optionalCleanString(d.orgId, 120) } : {}),
        ...(visual === 'form' && optionalCleanContent(d.formHeading, MAX.heading, 'formHeading') ? { formHeading: optionalCleanContent(d.formHeading, MAX.heading, 'formHeading') } : {}),
        ...(optionalCleanContent(d.subheading, MAX.text, 'subheading') ? { subheading: optionalCleanContent(d.subheading, MAX.text, 'subheading') } : {}),
        ...(body ? { body } : {}),
        ...(placement ? { placement } : {}),
        // Opaque media REFERENCE — charset-validated, NOT secret-scrubbed
        // (cleanString redacts 40+-char blobs, destroying serve tokens; ADR 0206).
        ...(cleanOpaqueToken(d.imageToken, MAX.token) ? { imageToken: cleanOpaqueToken(d.imageToken, MAX.token) } : {}),
        ...pictureWords(d.imageToken, d, 'alt'),
        ...(visual ? { visual } : {}),
        // ADR 1064 P3f(d) — up to four short notes pinned to the picture's corners.
        ...heroImageChips(d.chips),
        // ADR 1150 D3 — a `video` visual's muted, looping background film and its
        // poster, same-origin paths only. Kept only for that visual.
        ...(visual === 'video' ? heroVideoFields(d, partial) : {}),
        ...(cta1 ? { ctaLabel: cta1, ctaUrl: safeLink(d.ctaUrl, MAX.url) } : {}),
        ...(cta2 ? { ctaLabel2: cta2, ctaUrl2: safeLink(d.ctaUrl2, MAX.url) } : {}),
        ...(ctaIcon2 ? { ctaIcon2 } : {}),
        ...(note ? { note } : {}),
        ...(plan ? { plan } : {}),
        ...(activity ? { activity } : {}),
        ...(hub ? { hub } : {}),
        ...(flow ? { flow } : {}),
        ...art,
        // ADR 1080 D7 — the queue picture.
        ...(cleanHeroQueue(d.queue) ? { queue: cleanHeroQueue(d.queue) } : {}),
      };
    }
    case 'productGrid': {
      // C7 (ecommerce gap plan) — content-commerce composition: VALIDATED PRODUCT
      // REFERENCES, never copied product data. The renderer resolves live
      // name/price/image through the public-store read at view time; a missing/
      // archived product renders the fallback (skipped), never stale data.
      // Structural validation here (bounded id list, one org's storefront);
      // existence is a render-time concern by design (products churn under pages).
      const productIds = Array.isArray(d.productIds)
        ? (d.productIds as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 80)
        : [];
      if (!partial && productIds.length === 0) throw new OpenwopError('validation_error', 'productGrid.productIds needs at least one product id.', 400, {});
      const storeOrgId = optionalCleanString(d.storeOrgId, 120);
      if (!partial && !storeOrgId) throw new OpenwopError('validation_error', 'productGrid.storeOrgId is required (whose storefront to resolve against).', 400, {});
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...(productIds.length > 0 ? { productIds } : {}),
        ...(storeOrgId ? { storeOrgId } : {}),
      };
    }
    case 'form': {
      // ADR 0331 §D2 — content-capture composition: a VALIDATED FORM REFERENCE
      // ({ formId }; orgId kept as editor convenience), never copied fields.
      // The renderer resolves the public render schema live at view time; a
      // missing/unpublished/toggled-off form renders nothing (uniform 404
      // honesty) — existence is a render-time concern (the productGrid model).
      const formId = cleanOpaqueToken(d.formId, 128);
      if (!partial && !formId) throw new OpenwopError('validation_error', 'form.formId is required (which form to render).', 400, {});
      const formOrgId = optionalCleanString(d.orgId, 120);
      // ADR 1064 — `layout: 'card'`: the copy beside the form, which sits in a
      // card; an optional `person` (who reads the message) heads the card. A
      // person picture always carries its alt text; anything else is dropped.
      const person = d.layout === 'card' ? cleanFormPerson(d.person) : undefined;
      // ADR 1068 D3 — a short note under the form card ("Read by a person.
      // We answer within a day.").
      // An overlay names no layout, so it keeps the note's words (the base decides whether it shows).
      const formNote = partial || d.layout === 'card' ? optionalCleanContent(d.note, MAX.sectionNote, 'note') : undefined;
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...opt('lede', MAX.lede),
        ...(formId ? { formId } : {}),
        ...(formOrgId ? { orgId: formOrgId } : {}),
        ...(d.layout === 'card' ? { layout: 'card' } : {}),
        ...(person ? { person } : {}),
        ...(formNote ? { note: formNote } : {}),
        // ADR 1080 D12 — a photo beside the form card, and the button's words.
        ...formPicture(d),
        ...(optionalCleanContent(d.submitLabel, MAX.badge, 'submitLabel') ? { submitLabel: optionalCleanContent(d.submitLabel, MAX.badge, 'submitLabel') } : {}),
      };
    }
    case 'entityList': {
      // ADR 0407 D1 — entity-backed section: a VALIDATED QUERY REFERENCE
      // (tenant + type + bounded presentation config), never copied entity
      // data. The renderer resolves live rows through the ANONYMOUS
      // public-entities read at view time (publicRead types only — the section
      // can never surface anything the anonymous wire wouldn't); a missing/
      // non-public type renders the fallback. Structural validation here;
      // existence is a render-time concern (the productGrid model). The
      // stored query spec EXECUTES only in the entities feature (ADR 0386
      // correction-note boundary) — cms never grows a query engine.
      const tenantId = optionalCleanString(d.tenantId, 120);
      if (!partial && !tenantId) throw new OpenwopError('validation_error', 'entityList.tenantId is required (whose workspace to resolve against).', 400, {});
      const typeName = optionalCleanString(d.typeName, 120);
      if (!partial && !typeName) throw new OpenwopError('validation_error', 'entityList.typeName is required (which entity type to list).', 400, {});
      const titleField = optionalCleanString(d.titleField, 80);
      if (!partial && !titleField) throw new OpenwopError('validation_error', 'entityList.titleField is required (which field titles each card).', 400, {});
      const limitRaw = typeof d.limit === 'number' && Number.isFinite(d.limit) ? Math.floor(d.limit) : undefined;
      const metaFields = (Array.isArray(d.metaFields) ? d.metaFields : []).flatMap((k) => optionalCleanString(k, 80) ?? []);
      const filters = (Array.isArray(d.filters) ? d.filters : []).flatMap((f) => {
        const { key, value } = (f ?? {}) as { key?: unknown; value?: unknown };
        const k = optionalCleanString(key, 80);
        const v = optionalCleanString(value, 200);
        return k && v ? [{ key: k, value: v }] : [];
      });
      const sortDir = d.sortDir === 'asc' || d.sortDir === 'desc' ? d.sortDir : undefined;
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...(tenantId ? { tenantId } : {}),
        ...(typeName ? { typeName } : {}),
        ...(titleField ? { titleField } : {}),
        ...(optionalCleanString(d.bodyField, 80) ? { bodyField: optionalCleanString(d.bodyField, 80) } : {}),
        ...(limitRaw !== undefined ? { limit: Math.min(Math.max(limitRaw, 1), 24) } : {}),
        ...(optionalCleanString(d.sortKey, 80) ? { sortKey: optionalCleanString(d.sortKey, 80) } : {}),
        ...(sortDir ? { sortDir } : {}),
        // ADR 0407 Phase 3 — optional taxonomy-term narrowing (an opaque term
        // reference; membership resolves in the entities feature at render).
        ...(cleanOpaqueToken(d.termId, 128) ? { termId: cleanOpaqueToken(d.termId, 128) } : {}),
        // ADR 0408 Phase D — ONE bounded equality pair (e.g. kind=post for an
        // entityList over cms.page). Still a carried spec: the query executes
        // in the entities feature, validated closed-world against the type.
        ...(optionalCleanString(d.filterKey, 80) && optionalCleanString(d.filterValue, 200)
          ? { filterKey: optionalCleanString(d.filterKey, 80), filterValue: optionalCleanString(d.filterValue, 200) }
          : {}),
        // ADR 1367 D3 — how the list looks, up to three "and" filters, pages, and what an
        // empty list shows. Without them the section is drawn as before.
        ...(pickEnum(LIST_LAYOUTS, d.layout) ? { layout: pickEnum(LIST_LAYOUTS, d.layout) } : {}),
        ...(optionalCleanString(d.imageField, 80) ? { imageField: optionalCleanString(d.imageField, 80) } : {}),
        ...(optionalCleanString(d.linkField, 80) ? { linkField: optionalCleanString(d.linkField, 80) } : {}),
        ...(metaFields.length > 0 ? { metaFields } : {}),
        ...(filters.length > 0 ? { filters } : {}),
        ...(d.paged === true ? { paged: true } : {}),
        ...(optionalCleanContent(d.emptyText, 200, 'emptyText') ? { emptyText: optionalCleanContent(d.emptyText, 200, 'emptyText') } : {}),
        ...(d.hideEmpty === true ? { hideEmpty: true } : {}),
      };
    }
    case 'entityDetail': {
      // ADR 0407 D1 — a single-entity reference (the entityList rules, one row).
      const tenantId = optionalCleanString(d.tenantId, 120);
      if (!partial && !tenantId) throw new OpenwopError('validation_error', 'entityDetail.tenantId is required.', 400, {});
      const typeName = optionalCleanString(d.typeName, 120);
      if (!partial && !typeName) throw new OpenwopError('validation_error', 'entityDetail.typeName is required.', 400, {});
      const entityId = cleanOpaqueToken(d.entityId, 128);
      if (!partial && !entityId) throw new OpenwopError('validation_error', 'entityDetail.entityId is required (which entity to render).', 400, {});
      const titleField = optionalCleanString(d.titleField, 80);
      if (!partial && !titleField) throw new OpenwopError('validation_error', 'entityDetail.titleField is required.', 400, {});
      const metaFields = (Array.isArray(d.metaFields) ? d.metaFields : []).flatMap((k) => optionalCleanString(k, 80) ?? []);
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...(tenantId ? { tenantId } : {}),
        ...(typeName ? { typeName } : {}),
        ...(entityId ? { entityId } : {}),
        ...(titleField ? { titleField } : {}),
        ...(optionalCleanString(d.bodyField, 80) ? { bodyField: optionalCleanString(d.bodyField, 80) } : {}),
        ...(optionalCleanString(d.imageField, 80) ? { imageField: optionalCleanString(d.imageField, 80) } : {}),
        ...(metaFields.length > 0 ? { metaFields } : {}),
      };
    }
    case 'richText': {
      // Stored as PLAIN TEXT / markdown — NOT raw HTML. The renderer treats it as
      // text, so there is no stored-XSS surface to sanitize. Bounded + scrubbed.
      // ADR 0920 D5 — the conversation picture beside the copy.
      const rtVisual = pickEnum(RICH_TEXT_VISUALS, d.visual);
      const chat = cleanChat(d.chat);
      // ADR 1074 D1 — the screenshot beside the copy (`visual: 'image'`), always
      // in a browser frame. Kept like `chat` when the author switches visuals.
      const rtShot = richTextShot(d);
      const labels = Array.isArray(d.sourceLabels) ? d.sourceLabels : Array.isArray(d.sources) ? d.sources : [];
      const sourceLabels = labels
        .map((value: unknown) => typeof value === 'string' ? optionalCleanContent(value, MAX.label, 'sourceLabels') : undefined)
        .filter((value): value is string => Boolean(value));
      // `sources` is the older name of this list; a refusal names what was sent.
      if (labels === d.sources && sourceLabels.length > 6) {
        listsFit([{ field: 'sources', count: sourceLabels.length, max: 6, items: sourceLabels }]);
      }
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...(!partial || has('text') ? { text: cleanContent(d.text, MAX.markdown, 'text') } : {}),
        ...tone(),
        ...headStyle(),
        ...(rtVisual ? { visual: rtVisual } : {}),
        ...(chat ? { chat } : {}),
        ...rtShot,
        // ADR 1080 D5/D8 — the picture on the copy's start side, and the card picture.
        ...(pickEnum(RICH_TEXT_SIDES, d.side) ? { side: pickEnum(RICH_TEXT_SIDES, d.side) } : {}),
        ...(cleanRichTextCard(d.card, safeLink) ? { card: cleanRichTextCard(d.card, safeLink) } : {}),
        // ADR 1064 P3f — inline code spans render as <cite> source pills.
        ...(d.sources === true ? { sources: true } : {}),
        // ADR 1073 D1 — a pull quote under the heading (plain text, like a testimonial).
        ...(optionalCleanContent(d.quote, MAX.caption, 'quote') ? { quote: optionalCleanContent(d.quote, MAX.caption, 'quote') } : {}),
        ...opt('lede', MAX.lede),
        ...(sourceLabels.length ? { sourceLabels } : {}),
      };
    }
    case 'image': {
      // Opaque media REFERENCE — charset-validated, NOT secret-scrubbed (see hero).
      const token = cleanOpaqueToken(d.token, MAX.token);
      if (!partial && !token) throw new OpenwopError('validation_error', 'image.token is required.', 400, {});
      // ADR 1032 — an optional head over the figure, and a browser frame whose
      // address label is plain text (a label, never a link).
      const frame = pickEnum(IMAGE_FRAMES, d.frame);
      const frameUrl = optionalCleanContent(d.frameUrl, MAX.label, 'frameUrl');
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...opt('lede', MAX.lede),
        ...(frame ? { frame } : {}),
        ...(frameUrl ? { frameUrl } : {}),
        ...(token ? { token } : {}),
        ...pictureWords(token, d, 'alt'),
        ...(optionalCleanContent(d.caption, MAX.caption, 'caption') ? { caption: optionalCleanContent(d.caption, MAX.caption, 'caption') } : {}),
        ...tone(), // ADR 1050 D5 — the same band as the other sections
      };
    }
    case 'cta': {
      const label = cleanContent(d.label, MAX.label, 'label');
      if (!partial && !label) throw new OpenwopError('validation_error', 'cta.label is required.', 400, {});
      const align = pickEnum(CTA_ALIGNS, d.align); // ADR 0920 D6
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...(optionalCleanContent(d.subheading, MAX.text, 'subheading') ? { subheading: optionalCleanContent(d.subheading, MAX.text, 'subheading') } : {}),
        ...(label ? { label } : {}),
        ...(!partial || has('url') ? { url: safeLink(d.url, MAX.url) } : {}),
        ...tone(),
        ...(align ? { align } : {}),
        // ADR 1062 D4 — a short line under the button ("No card needed").
        ...(optionalCleanContent(d.note, MAX.caption, 'note') ? { note: optionalCleanContent(d.note, MAX.caption, 'note') } : {}),
        // #6150 — a photo behind the band (alt required), and the hero's queue card
        // (ADR 1080 D7, same closed shape) beside the copy.
        ...ctaPicture(d),
        // ADR 1243 D5 — a muted, looping film behind the band, under the hero's
        // same-origin rule (ADR 1150 D3). A film needs its poster: the poster is what
        // a reader who prefers reduced motion sees, and what shows before it plays.
        ...ctaVideo(d, partial),
        ...(cleanHeroQueue(d.queue) ? { queue: cleanHeroQueue(d.queue) } : {}),
      };
    }
    case 'columns': {
      const cols = Array.isArray(d.columns) ? d.columns : [];
      const layout = COLUMN_LAYOUTS.includes(d.layout as typeof COLUMN_LAYOUTS[number]) ? (d.layout as string) : 'cards';
      const mapped = cols.map((c) => {
        const cc = c as { status?: unknown; state?: unknown; title?: unknown; text?: unknown; href?: unknown; icon?: unknown; optional?: unknown; eyebrow?: unknown; progress?: unknown; badge?: unknown; future?: unknown; partial?: unknown; count?: unknown; tone?: unknown; gauge?: unknown; art?: unknown; items?: unknown; wide?: unknown; imageToken?: unknown; alt?: unknown; frameUrl?: unknown; highlight?: unknown; callout?: unknown; tags?: unknown; more?: unknown; unit?: unknown; ctaLabel?: unknown; ctaUrl?: unknown; tall?: unknown; countLabel?: unknown; imagePosition?: unknown; tag?: unknown };
        const title = optionalCleanContent(cc.title, MAX.label, 'title');
        // Optional per-card link target → the whole card renders as a link
        // (cards layout, #414). `safeLink` guards open-redirect / non-http(s).
        const href = safeLink(cc.href, MAX.url);
        // Optional per-card icon slug (ADR 0027) — an opaque token the public
        // renderer maps to a glyph (ICON_BY_SLUG), unknown slugs falling back to
        // the node motif. Bounded + cleaned; never interpreted server-side.
        const icon = optionalCleanString(cc.icon, MAX.slug);
        // ADR 0920 D4 — per-item label line, progress bar, badge, "not yet"
        // card, drawing, and `list` rows (name + right-aligned length).
        const itemEyebrow = optionalCleanContent(cc.eyebrow, MAX.eyebrow, 'eyebrow');
        const progress = unitFraction(cc.progress);
        const badge = optionalCleanContent(cc.badge, MAX.badge, 'badge');
        const art = pickEnum(COLUMN_ART, cc.art);
        const items = (Array.isArray(cc.items) ? cc.items : []).map((it) => {
          const ii = asObject(it) ?? {};
          const meta = optionalCleanContent(ii.meta, MAX.itemMeta, 'meta');
          // ADR 1071 D3 — a short note on the row's other side ("your-app.com").
          const aside = optionalCleanContent(ii.aside, MAX.itemMeta, 'aside');
          return { label: typeof ii.label === 'string' ? cleanContent(ii.label, MAX.label, 'label') : '', ...(meta ? { meta } : {}), ...(aside ? { aside } : {}) };
        }).filter((it) => it.label.length > 0);
        // ADR 1037 — a picture on the item (a bento tile's foot, a marquee app
        // card). An opaque media REFERENCE like `image.token` (charset-checked,
        // never secret-scrubbed). A picture always carries its alt text: an
        // image without one is refused, never published unlabelled. `frameUrl`
        // is the ADR 1032 browser frame's plain-text address label (never a link).
        const imageToken = cleanOpaqueToken(cc.imageToken, MAX.token);
        const words = pictureWords(imageToken, cc, 'alt', 'columns[].alt is required when columns[].imageToken is set.');
        const frameUrl = imageToken ? optionalCleanContent(cc.frameUrl, MAX.label, 'frameUrl') : undefined;
        // ADR 1047 — a feature card's callout ("The problem it solves"), its
        // status pills, and its folded "How you use it". Kept on any layout (a
        // locale overlay may not name one); only `features` draws them. A
        // callout or disclosure needs its text; a pill needs its label.
        const co = asObject(cc.callout) ?? {};
        const calloutText = optionalCleanContent(co.text, MAX.lede, 'callout');
        const callout = calloutText ? defined({ label: optionalCleanContent(co.label, MAX.eyebrow, 'callout'), text: calloutText }) : undefined;
        const tags = (Array.isArray(cc.tags) ? cc.tags : []).map((tg) => {
          const tt = asObject(tg) ?? {};
          return defined({ label: optionalCleanContent(tt.label, MAX.featureTag, 'tag'), state: pickEnum(FEATURE_TAG_STATES, tt.state) });
        }).filter((tg) => tg.label !== undefined);
        const mo = asObject(cc.more) ?? {};
        const moreText = optionalCleanContent(mo.text, MAX.featureMore, 'more');
        const more = moreText ? defined({ label: optionalCleanContent(mo.label, MAX.label, 'more'), text: moreText }) : undefined;
        // ADR 1038 D8 — a flow node's status word and styling state.
        // On the base layer they are kept only on a flow (an overlay names no
        // layout, so it keeps them and the base sync corrects the state).
        const flowItem = partial || layout === 'flow';
        const status = flowItem ? optionalCleanContent(cc.status, MAX.flowLabel, 'status') : undefined;
        const state = flowItem ? pickEnum(FLOW_STATES, cc.state) : undefined;
        return {
          ...(title ? { title } : {}),
          text: cleanContent(cc.text, MAX.text, 'text'),
          ...(href ? { href } : {}),
          ...(icon ? { icon } : {}),
          ...(cc.optional === true ? { optional: true } : {}),
          ...(itemEyebrow ? { eyebrow: itemEyebrow } : {}),
          ...(progress !== undefined ? { progress } : {}),
          ...(badge ? { badge } : {}),
          ...(cc.future === true ? { future: true } : {}),
          // A status list's middle state ("partly there"). `future` wins if both are set.
          ...(cc.partial === true && cc.future !== true ? { partial: true } : {}),
          // ADR 1029 D5 — a `bento` tile two columns wide.
          ...(cc.wide === true ? { wide: true } : {}),
          // ADR 1070 D1 — a bento tile two rows tall.
          ...(cc.tall === true ? { tall: true } : {}),
          // ADR 1063 P2c — a tile's headline number (counts up from 0) and a
          // dark tile. An integer 0–9,999,999; anything else is dropped.
          ...(typeof cc.count === 'number' && Number.isInteger(cc.count) && cc.count >= 0 && cc.count <= 9_999_999 ? { count: cc.count } : {}),
          // ADR 1070 D1 — `mist` joins `inverse`: a muted tile.
          ...(pickEnum(COLUMN_ITEM_TONES, cc.tone) ? { tone: pickEnum(COLUMN_ITEM_TONES, cc.tone) } : {}),
          // ADR 1070 D2 — the words under a tile's headline number ("features, already built").
          ...(optionalCleanContent(cc.countLabel, MAX.badge, 'countLabel') ? { countLabel: optionalCleanContent(cc.countLabel, MAX.badge, 'countLabel') } : {}),
          // ADR 1070 D3 — a bento tile's picture at its top instead of its foot.
          ...(pickEnum(COLUMN_IMAGE_POSITIONS, cc.imagePosition) ? { imagePosition: pickEnum(COLUMN_IMAGE_POSITIONS, cc.imagePosition) } : {}),
          // ADR 1064 P3d — a card's ring gauge: its words ("415/415"), the
          // ring's fill from the item's own `progress`. Content, never computed.
          ...(optionalCleanContent(cc.gauge, MAX.badge, 'gauge') ? { gauge: optionalCleanContent(cc.gauge, MAX.badge, 'gauge') } : {}),
          ...(art ? { art } : {}),
          ...(items.length > 0 ? { items } : {}),
          ...(imageToken ? { imageToken, ...words } : {}),
          ...(frameUrl ? { frameUrl } : {}),
          // ADR 1037 — the item the section singles out (a featured plan, a
          // standout tile). Presentation only.
          ...(cc.highlight === true ? { highlight: true } : {}),
          // ADR 1069 D1 — a plan card's price unit ("a month, per app") and its
          // own button. The link is guarded like every other; no label, no link.
          ...(optionalCleanContent(cc.unit, MAX.badge, 'unit') ? { unit: optionalCleanContent(cc.unit, MAX.badge, 'unit') } : {}),
          ...(optionalCleanContent(cc.ctaLabel, MAX.label, 'ctaLabel') ? { ctaLabel: optionalCleanContent(cc.ctaLabel, MAX.label, 'ctaLabel'), ctaUrl: safeLink(cc.ctaUrl, MAX.url) } : {}),
          ...(callout ? { callout } : {}),
          ...(tags.length > 0 ? { tags } : {}),
          ...(more ? { more } : {}),
          ...(status ? { status } : {}),
          ...(state ? { state } : {}),
          // ADR 1080 D9 — a short mono tag over a gallery caption ("Powder room").
          ...(optionalCleanContent(cc.tag, MAX.badge, 'tag') ? { tag: optionalCleanContent(cc.tag, MAX.badge, 'tag') } : {}),
        };
      });
      // ADR 1038 D8 — a flow holds at most six nodes; refuse rather than cut an
      // author's seventh step silently (a longer process is a timeline).
      // ADR 1243 D6 — a logo strip is its pictures: a mark without one is a 400 on the base.
      if (!partial && layout === 'logos' && mapped.some((c) => !c.imageToken || c.decorative)) {
        throw new OpenwopError('validation_error', 'columns: every item of a logos strip needs an imageToken and its alt text.', 400, {});
      }
      // A row nobody wrote in is not a step.
      const steps = !partial && layout === 'flow' && mapped.length > MAX.flowNodes ? mapped.filter((c) => Object.values(c).some((x) => x !== '')) : mapped;
      if (!partial && layout === 'flow' && steps.length > MAX.flowNodes) {
        throw new OpenwopError('validation_error', `columns: a flow holds at most ${MAX.flowNodes} steps; use the timeline layout for a longer process.`, 400, {});
      }
      const colNote = optionalCleanContent(d.note, MAX.sectionNote, 'note');
      // ADR 1243 D10 — ONE section-level button under the grid (distinct from an
      // item's own ctaLabel/ctaUrl, which live on columns[]). Both or neither: a label
      // without a usable link, or a link without a label, is a 400 on the base.
      const sectionCtaLabel = optionalCleanContent(d.ctaLabel, MAX.label, 'ctaLabel');
      const sectionCtaUrl = d.ctaUrl === undefined ? '' : safeLink(d.ctaUrl, MAX.url);
      if (!partial && Boolean(sectionCtaLabel) !== Boolean(sectionCtaUrl)) {
        throw new OpenwopError('validation_error', 'columns.ctaLabel and columns.ctaUrl go together: set both (a safe link) or neither.', 400, { field: sectionCtaLabel ? 'ctaUrl' : 'ctaLabel' });
      }
      const sectionStat = cleanSectionStat(d.stat);
      const numbers = pickEnum(STEP_NUMBERS, d.numbers);
      const toggles = cleanToggles(d.toggles);
      const diagram = layout === 'rows' ? cleanDiagram(d.diagram) : undefined;
      // ADR 1047 — the words each pill state means ("Available now", "Rolling
      // out"), shown as a legend over a `features` grid and read with each pill.
      const lg = asObject(d.tagLegend) ?? {};
      const tagLegend = defined({ now: optionalCleanContent(lg.now, MAX.badge, 'tagLegend'), soon: optionalCleanContent(lg.soon, MAX.badge, 'tagLegend') });
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...opt('lede', MAX.lede),
        ...(!partial || has('layout') ? { layout } : {}),
        ...(!partial || has('columns') ? { columns: steps } : {}),
        ...(colNote ? { note: colNote } : {}),
        // ADR 1243 D10 — the label is copy (an overlay may translate it); the link is the base's.
        ...(sectionCtaLabel && (partial || sectionCtaUrl) ? { ctaLabel: sectionCtaLabel } : {}),
        ...(!partial && sectionCtaLabel && sectionCtaUrl ? { ctaUrl: sectionCtaUrl } : {}),
        // ADR 1069 D2 — the footnote as a boxed callout.
        ...(colNote && pickEnum(COLUMN_NOTE_STYLES, d.noteStyle) ? { noteStyle: pickEnum(COLUMN_NOTE_STYLES, d.noteStyle) } : {}),
        ...(numbers ? { numbers } : {}),
        ...(toggles ? { toggles } : {}),
        ...(diagram ? { diagram } : {}),
        ...(Object.keys(tagLegend).length > 0 ? { tagLegend } : {}),
        // ADR 1064 P3b — status filter chips over a `tiles` grid.
        ...(d.filter === true ? { filter: true } : {}),
        // ADR 1072 D1 — steps drawn as boxed cards with an arrow between them.
        ...(layout === 'steps' && d.cards === true ? { cards: true } : {}),
        // ADR 1072 D2 — a gallery led by one tall picture, the rest stacked beside it.
        ...(layout === 'gallery' && pickEnum(GALLERY_LAYOUTS, d.galleryLayout) ? { galleryLayout: pickEnum(GALLERY_LAYOUTS, d.galleryLayout) } : {}),
        // ADR 1080 D9 — a gallery that runs edge to edge.
        ...(layout === 'gallery' && d.bleed === true ? { bleed: true } : {}),
        // ADR 1064 P3c — a flow's marks light in turn (a loop with a pause control).
        ...(layout === 'flow' && d.run === true ? { run: true } : {}),
        // ADR 1243 D6 — a logo strip in grey, each mark in colour on hover or focus.
        ...(layout === 'logos' && d.monochrome === true ? { monochrome: true } : {}),
        // ADR 1064 P3f — a timeline's picture beside the rail (alt required).
        // ADR 1071 D1 — the section's headline number, and its picture beside the head.
        ...(sectionStat ? { stat: sectionStat } : {}),
        ...timelineShot(layout, d, sectionStat !== undefined),
        // ADR 1073 D2 — a timeline's head and picture on the start side, the rail beside them.
        ...(layout === 'timeline' && pickEnum(TIMELINE_SHOT_SIDES, d.shotSide) ? { shotSide: pickEnum(TIMELINE_SHOT_SIDES, d.shotSide) } : {}),
        // ADR 1073 D3 — numbered badges on the rail instead of dots.
        ...(layout === 'timeline' && pickEnum(TIMELINE_MARKERS, d.markers) ? { markers: pickEnum(TIMELINE_MARKERS, d.markers) } : {}),
        ...tone(),
        ...headStyle(),
      };
    }
    case 'pricing': {
      // ADR 0391 (b) — a marketing wrapper around the plan tiers. It names WHICH
      // tiers to show (a closed-enum subset) + copy + a CTA; it carries NO prices
      // (the client resolves the display-safe tier catalog live from the
      // `/public/pricing` billing read). All fields optional — an empty pricing
      // section still renders the tier grid client-side.
      const tiers = Array.isArray(d.tiers)
        ? [...new Set((d.tiers as unknown[]).filter((t): t is typeof PRICING_TIER_IDS[number] => PRICING_TIER_IDS.includes(t as typeof PRICING_TIER_IDS[number])))]
        : [];
      const ctaLabel = optionalCleanContent(d.ctaLabel, MAX.label, 'ctaLabel');
      // ADR 1069 D4 — `plans`: AUTHORED named plans for a site with no billing
      // tiers yet (DeckTalk: "Pilot · Open now"). Present ⇒ it REPLACES the live
      // billing read, and still carries no price: there is no price field, and
      // nothing renders a number. A new field, because `tiers` already means
      // billing tier ids and an overlay must never read one field two ways.
      // A locale overlay (partial) drops a nameless plan instead of failing,
      // like every other overlay field; a saved section refuses it.
      const plans = (Array.isArray(d.plans) ? d.plans : []).flatMap((p, i) => {
        const pp = (p ?? {}) as Record<string, unknown>;
        const name = optionalCleanContent(pp.name, MAX.planName, 'name');
        if (!name) {
          if (partial) return [];
          throw new OpenwopError('validation_error', `pricing.plans[${i}].name is required.`, 400, {});
        }
        const status = optionalCleanContent(pp.status, MAX.badge, 'status');
        const blurb = optionalCleanContent(pp.blurb, MAX.planBlurb, 'blurb');
        const planCta = optionalCleanContent(pp.ctaLabel, MAX.label, 'ctaLabel');
        return [{
          name,
          ...(status ? { status } : {}),
          ...(blurb ? { blurb } : {}),
          ...(planCta ? { ctaLabel: planCta, ctaUrl: safeLink(pp.ctaUrl, MAX.url) } : {}),
          ...(pp.highlight === true ? { highlight: true } : {}),
        }];
      });
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...(optionalCleanContent(d.blurb, MAX.text, 'blurb') ? { blurb: optionalCleanContent(d.blurb, MAX.text, 'blurb') } : {}),
        ...(tiers.length > 0 ? { tiers } : {}),
        ...(plans.length > 0 ? { plans } : {}),
        ...(ctaLabel ? { ctaLabel, ctaUrl: safeLink(d.ctaUrl, MAX.url) } : {}),
        // ADR 0820 §7 — where an UNPRICED plan's "Contact us" goes (same link guard).
        ...(safeLink(d.contactUrl, MAX.url) ? { contactUrl: safeLink(d.contactUrl, MAX.url) } : {}),
      };
    }
    case 'comparison': {
      // ADR 0485 — a capability comparison MATRIX (rows = capabilities, columns =
      // named products/families). Every cell is a SHORT authored status string
      // ("✓" / "~" / "✗" / "Leaders only"); the renderer treats each cell as TEXT
      // (no HTML, no links) so there is no stored-XSS surface — the richText model.
      // Bounded on both axes; all authored, in-repo content (no live references to
      // resolve). `highlightColumn` marks the column the renderer emphasizes
      // (our own column); `legend`/`note` carry the key + a dated methodology line.
      const rawCols = Array.isArray(d.columns) ? d.columns : [];
      const columns = rawCols
        .map((c) => cleanContent(c, MAX.label, 'columns'))
        .filter((c) => c.length > 0);
      if (!partial && columns.length === 0) {
        throw new OpenwopError('validation_error', 'comparison.columns needs at least one column header.', 400, {});
      }
      const rawRows = Array.isArray(d.rows) ? d.rows : [];
      const rows = rawRows.map((r) => {
        const rr = r as { label?: unknown; cells?: unknown };
        const cells = (Array.isArray(rr.cells) ? rr.cells : [])
          // Non-string cells coerce to empty (never "[object Object]"): cells are
          // short authored status tokens, not arbitrary data.
          .map((x) => (typeof x === 'string' ? cleanContent(x, MAX.cell, 'cell') : ''));
        return { label: cleanContent(rr.label, MAX.label, 'label'), cells };
      }).filter((r) => r.label.length > 0);
      if (!partial && rows.length === 0) {
        throw new OpenwopError('validation_error', 'comparison.rows needs at least one capability row.', 400, {});
      }
      const hcRaw = typeof d.highlightColumn === 'number' && Number.isFinite(d.highlightColumn) ? Math.floor(d.highlightColumn) : undefined;
      const highlightColumn = hcRaw !== undefined && hcRaw >= 0 && hcRaw < columns.length ? hcRaw : undefined;
      const legend = optionalCleanContent(d.legend, MAX.text, 'legend');
      const note = optionalCleanContent(d.note, MAX.text, 'note');
      // How the matrix reads. Absent: a MARK matrix (✓ / ~ / ✗ glyphs, the site
      // default). 'text': a TEXT matrix whose cells are sentences (the compare
      // page): roomier cells, mono row heads, a mono footnote. A closed set; an
      // unknown value is refused on the base and dropped from an overlay.
      const styleRaw = typeof d.style === 'string' ? d.style.trim() : '';
      const style = COMPARISON_STYLES.has(styleRaw) ? styleRaw : undefined;
      if (styleRaw && !style && !partial) {
        throw new OpenwopError('validation_error', `comparison.style must be one of: ${[...COMPARISON_STYLES].join(', ')}.`, 400, { field: 'style' });
      }
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...opt('lede', MAX.lede),
        ...(legend ? { legend } : {}),
        ...(note ? { note } : {}),
        ...(!partial || has('columns') ? { columns } : {}),
        ...(!partial || has('rows') ? { rows } : {}),
        ...(highlightColumn !== undefined ? { highlightColumn } : {}),
        ...(style ? { style } : {}),
      };
    }
    case 'faq': {
      // R2-G10 (UX_UPGRADE-site round 2) — an authored Q/A block (2026 pricing/
      // compare/home practice; named-competitor FAQs are what LLM search cites).
      // Plain-text Q/A pairs on the richText model: no HTML, no links, bounded
      // on both axes. The public renderer uses native <details>/<summary>, and
      // the prerender additionally emits a FAQPage JSON-LD block from the SAME
      // validated data.
      const rawItems = Array.isArray(d.items) ? d.items : [];
      const items = rawItems.map((it) => {
        const ii = it as { q?: unknown; a?: unknown };
        // Non-string fields coerce to empty (never "[object Object]") — the
        // comparison-cell rule.
        return {
          q: typeof ii.q === 'string' ? cleanContent(ii.q, MAX.heading, 'q') : '',
          a: typeof ii.a === 'string' ? cleanContent(ii.a, MAX.answer, 'a') : '',
        };
      }).filter((it) => it.q.length > 0 && it.a.length > 0);
      if (!partial && items.length === 0) {
        throw new OpenwopError('validation_error', 'faq.items needs at least one question with an answer.', 400, {});
      }
      // ADR 1063 D2 — two columns on wide screens, the first answer open, and
      // an optional picture under the head. A picture always carries its alt
      // text (the columns rule): an image without one is refused.
      const faqImage = cleanOpaqueToken(d.imageToken, MAX.token);
      const words = pictureWords(faqImage, d, 'alt', 'faq.alt is required when faq.imageToken is set.');
      const faqFrame = faqImage ? optionalCleanContent(d.frameUrl, MAX.label, 'frameUrl') : undefined;
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...opt('lede', MAX.lede),
        ...(!partial || has('items') ? { items } : {}),
        ...(d.columns === 2 ? { columns: 2 } : {}),
        ...(d.openFirst === true ? { openFirst: true } : {}),
        ...(faqImage ? { imageToken: faqImage, ...words, ...(faqFrame ? { frameUrl: faqFrame } : {}) } : {}),
        ...tone(),
        ...headStyle(),
      };
    }
    case 'component': {
      // ADR 1365 D2 — one design, used up to twelve times. Whether it exists is checked by
      // the write (`assertComponentsExist`); what it draws, by the design itself.
      const componentRef = cleanOpaqueToken(d.ref, 120);
      const version = Number.isInteger(d.version) && (d.version as number) >= 1 && (d.version as number) <= 9999 ? d.version : undefined;
      if (!partial && (!componentRef || version === undefined)) throw new OpenwopError('validation_error', 'component.ref and component.version are required (which component to draw).', 400, { field: 'ref' });
      const each = <T>(raw: unknown, make: (key: string, o: Record<string, unknown>) => T | null): T[] => (Array.isArray(raw) ? raw : []).flatMap((x) => {
        const o = asObject(x) ?? {};
        const key = cleanOpaqueToken(o.key, 40);
        const made = key ? make(key, o) : null;
        return made ? [made] : [];
      });
      const words = (raw: unknown): { key: string; text: string }[] => each(raw, (key, o) => {
        const text = cleanContent(typeof o.text === 'string' ? o.text : '', MAX.text, 'text');
        return text ? { key, text } : null;
      });
      const items = (Array.isArray(d.items) ? d.items : []).map((raw) => {
        const it = asObject(raw) ?? {};
        const variant = cleanOpaqueToken(it.variant, 40);
        const lists = {
          texts: words(it.texts),
          prose: words(it.prose),
          links: each(it.links, (key, o) => {
            const label = optionalCleanContent(o.label, MAX.label, 'label');
            const href = safeLink(o.href, MAX.url);
            return href ? { key, ...(label ? { label } : {}), href } : null;
          }),
          images: each(it.images, (key, o) => {
            const imageToken = cleanOpaqueToken(o.imageToken, MAX.token);
            const alt = imageToken ? cleanContent(typeof o.alt === 'string' ? o.alt : '', MAX.alt, 'alt') : '';
            if (imageToken && !alt) throw new OpenwopError('validation_error', 'A component picture needs a description (alt).', 400, { field: 'alt' });
            return imageToken ? { key, imageToken, alt } : null;
          }),
        };
        return { ...(variant ? { variant } : {}), ...Object.fromEntries(Object.entries(lists).filter(([, l]) => l.length > 0)) };
      });
      if (!partial && items.length === 0) throw new OpenwopError('validation_error', 'component.items needs at least one item.', 400, { field: 'items' });
      const columns = Number.isInteger(d.columns) && (d.columns as number) >= 1 && (d.columns as number) <= 4 ? d.columns : undefined;
      return {
        ...opt('eyebrow', MAX.eyebrow), ...opt('heading', MAX.heading), ...opt('lede', MAX.lede), ...tone(), ...headStyle(),
        ...(componentRef ? { ref: componentRef } : {}), ...(version !== undefined ? { version } : {}), ...(columns !== undefined ? { columns } : {}),
        ...(!partial || has('items') ? { items } : {}),
      };
    }
    case 'statusTable': case 'dateCalc': case 'conversation': case 'featureIndex': case 'decisionTree': case 'scheduleSim': case 'films': case 'marginCalc': case 'allowanceGap': case 'partyViews': case 'stageChart': case 'downtimeCalc': case 'embed':
      // ADR 1080 D1–D4, D15, D16; ADR 1082 `films` (held to the `video` URL rule).
      return { ...opt('eyebrow', MAX.eyebrow), ...opt('heading', MAX.heading), ...opt('lede', MAX.lede), ...tone(), ...headStyle(),
        ...buildDesignSectionData(type, d, partial, (v, field) => httpsMediaUrl(v, field, partial, undefined, 'films'), stored) };
    case 'quotes': {
      // R2-G10 — attributed social proof (testimonials). Every 2026 leader puts
      // quantified, ATTRIBUTED quotes near the hero; the fields push authors
      // toward attribution (name/role) without inventing it — an unattributed
      // quote still renders, it just carries no byline. Plain text, bounded.
      const rawItems = Array.isArray(d.items) ? d.items : [];
      const items = rawItems.map((it) => {
        const ii = it as { quote?: unknown; name?: unknown; role?: unknown };
        const name = typeof ii.name === 'string' ? optionalCleanContent(ii.name, MAX.label, 'name') : undefined;
        const role = typeof ii.role === 'string' ? optionalCleanContent(ii.role, MAX.label, 'role') : undefined;
        return {
          // Non-string quote coerces to empty (never "[object Object]").
          quote: typeof ii.quote === 'string' ? cleanContent(ii.quote, MAX.quote, 'quote') : '',
          ...(name ? { name } : {}),
          ...(role ? { role } : {}),
        };
      }).filter((it) => it.quote.length > 0);
      if (!partial && items.length === 0) {
        throw new OpenwopError('validation_error', 'quotes.items needs at least one quote.', 400, {});
      }
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...opt('lede', MAX.lede),
        ...(!partial || has('items') ? { items } : {}),
        // ADR 1064 P3f — one large quote on the accent colour.
        ...(d.style === 'pull' ? { style: 'pull' } : {}),
        ...tone(),
      };
    }
    case 'video': {
      // ADR 0843 — a narrated film: click-to-play, poster first, nothing loads
      // until asked. Every URL is https-only (httpsMediaUrl); every text field
      // is plain text (never HTML). `title`/`description` also feed the
      // prerender's VideoObject JSON-LD, so both are required on the base.
      const src = httpsMediaUrl(d.src, 'src', partial);
      const poster = httpsMediaUrl(d.poster, 'poster', partial);
      const captions = httpsMediaUrl(d.captions, 'captions', partial);
      const youtubeUrl = httpsMediaUrl(d.youtubeUrl, 'youtubeUrl', partial, YOUTUBE_HOSTS);
      const title = optionalCleanContent(d.title, MAX.title, 'title');
      const description = optionalCleanContent(d.description, MAX.videoDescription, 'description');
      // ADR 1068 D1 — `chipLabel` is the corner play chip's visible words ("Watch
      // the tour"), so `title` can stay the film's name for screen readers and the
      // VideoObject; `caption` is a visible line under the film, also with the chip.
      const chipLabel = optionalCleanContent(d.chipLabel, MAX.label, 'chipLabel');
      const caption = optionalCleanContent(d.caption, MAX.caption, 'caption');
      const lengthRaw = typeof d.length === 'string' ? d.length.trim() : '';
      const length = VIDEO_LENGTH_RE.test(lengthRaw) ? lengthRaw : undefined;
      const uploadRaw = typeof d.uploadDate === 'string' ? d.uploadDate.trim() : '';
      const uploadDate = isValidUploadDate(uploadRaw) ? uploadRaw : undefined;
      // ADR 1032 — an optional second film beside the first, held to the same
      // rules, and a footnote under the pair.
      const film2 = cleanSecondFilm(d.film2, partial);
      const videoNote = optionalCleanContent(d.note, MAX.sectionNote, 'note');
      // ADR 1247 — `layout: 'split'`: the copy (head, a markdown body, one button)
      // in one column and the film in the other; `side: 'start'` puts the film first.
      const videoLayout = pickEnum(VIDEO_LAYOUTS, d.layout);
      const videoText = optionalCleanContent(d.text, MAX.markdown, 'text');
      const videoCtaLabel = optionalCleanContent(d.ctaLabel, MAX.label, 'ctaLabel');
      const videoCtaUrl = d.ctaUrl === undefined ? '' : safeLink(d.ctaUrl, MAX.url);
      if (!partial && Boolean(videoCtaLabel) !== Boolean(videoCtaUrl)) {
        throw new OpenwopError('validation_error', 'video.ctaLabel and video.ctaUrl go together: set both (a safe link) or neither.', 400, { field: videoCtaLabel ? 'ctaUrl' : 'ctaLabel' });
      }
      // ADR 1243 D1 — a YouTube video may stand in for the file: it plays through the
      // youtube-nocookie facade (nothing loads from YouTube until the reader presses
      // play), and its poster is optional. The URL must name a video.
      if (!partial && youtubeUrl && !youtubeVideoId(youtubeUrl)) throw new OpenwopError('validation_error', 'video.youtubeUrl must be a YouTube video URL (watch, youtu.be, embed or shorts).', 400, { field: 'youtubeUrl' });
      const youtubeOnly = Boolean(youtubeUrl && !src);
      if (!partial) {
        if (!src && !youtubeOnly) throw new OpenwopError('validation_error', 'video.src is required (an https:// URL to the video file), or a youtubeUrl.', 400, { field: 'src' });
        if (!poster && !youtubeOnly) throw new OpenwopError('validation_error', 'video.poster is required (an https:// URL to the poster image).', 400, { field: 'poster' });
        if (!title) throw new OpenwopError('validation_error', 'video.title is required.', 400, { field: 'title' });
        if (!description) throw new OpenwopError('validation_error', 'video.description is required (what the film shows, for screen readers and search).', 400, { field: 'description' });
        if (!length && !youtubeOnly) throw new OpenwopError('validation_error', 'video.length is required as m:ss (e.g. 1:57).', 400, { field: 'length' });
        if (uploadRaw && !uploadDate) throw new OpenwopError('validation_error', 'video.uploadDate must be YYYY-MM-DD or an ISO 8601 datetime with a timezone.', 400, { field: 'uploadDate' });
      }
      return {
        ...opt('eyebrow', MAX.eyebrow),
        ...opt('heading', MAX.heading),
        ...opt('lede', MAX.lede),
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(chipLabel ? { chipLabel } : {}),
        ...(caption ? { caption } : {}),
        ...(src ? { src } : {}),
        ...(poster ? { poster } : {}),
        ...(captions ? { captions } : {}),
        ...(length ? { length } : {}),
        ...(uploadDate ? { uploadDate } : {}),
        ...(youtubeUrl ? { youtubeUrl } : {}),
        ...(film2 ? { film2 } : {}),
        ...(videoNote ? { note: videoNote } : {}),
        ...(videoLayout ? { layout: videoLayout } : {}),
        ...(videoLayout && pickEnum(RICH_TEXT_SIDES, d.side) ? { side: pickEnum(RICH_TEXT_SIDES, d.side) } : {}),
        ...(videoText ? { text: videoText } : {}),
        // The label is copy (an overlay may translate it); the link is the base's (ADR 1243 D10).
        ...(videoCtaLabel && (partial || videoCtaUrl) ? { ctaLabel: videoCtaLabel } : {}),
        ...(!partial && videoCtaLabel && videoCtaUrl ? { ctaUrl: videoCtaUrl } : {}),
        // ADR 1063 P2b — the play control as a bottom-left chip (title + length).
        ...(d.chip === 'corner' ? { chip: 'corner' } : {}),
        ...tone(),
        ...headStyle(),
      };
    }
    case 'fields': {
      // ADR 0748 — the protocol's open section body (`localized-content.md` §B:
      // "body field shapes are host/section-type-defined") held in the one
      // kernel as flat NAMED TEXT fields. Scalars only, rendered as text
      // everywhere (never HTML, never a link), so an open body on a public page
      // is no wider an injection surface than a `faq` answer. A shape outside
      // that is a 400 — never silently dropped, because the caller chose the
      // keys and must learn which ones this host cannot hold.
      const entries = Object.entries(d);
      if (entries.length > MAX.fieldKeys) {
        throw new OpenwopError('validation_error', `A \`fields\` section holds at most ${MAX.fieldKeys} fields.`, 400, { max: MAX.fieldKeys });
      }
      const out: Record<string, string | number | boolean> = {};
      for (const [k, v] of entries) {
        if (!FIELDS_KEY_RE.test(k)) {
          throw new OpenwopError('validation_error', `Field name \`${k.slice(0, 80)}\` is not allowed (letters, digits and _, starting with a letter).`, 400, { field: k.slice(0, 80) });
        }
        if (typeof v === 'string') out[k] = cleanContent(v, MAX.text, `fields.${k}`);
        else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
        else if (typeof v === 'boolean') out[k] = v;
        else {
          throw new OpenwopError('validation_error', `Field \`${k}\` must be text, a number or true/false.`, 400, { field: k });
        }
      }
      return out;
    }
    default:
      throw new OpenwopError('validation_error', 'Unknown section type.', 400, {});
  }
}

/** Validate + sanitize the sparse per-locale overlay map (ADR 0064). Keys must
 *  be BCP-47 tags and MUST NOT equal the base locale; each value is cleaned
 *  through the SAME per-type builder as `data` (partial mode). */
/**
 * ADR 0668 D1 (CMSLWF-13) — `pageTenantId` is REQUIRED, not optional, and that is
 * load-bearing.
 *
 * The ADR 0593 §C9 cross-tenant guard was applied to a section's base `data` and NOT to its
 * localization overlays, two lines apart in `validateSection`. An overlay preserves
 * `tenantId` verbatim in partial mode and `resolveSection` merges `{...base, ...exact}`, so
 * the same foreign value the base axis REFUSED was accepted in an `es` overlay and WON at
 * delivery — a reader sending `Accept-Language: es` was served another workspace's entity
 * query.
 *
 * An OPTIONAL parameter would have fixed the page lane and silently no-opped on the
 * shared-section lane, which calls this function directly and passes no tenant. Requiring it
 * makes the COMPILER enumerate the call sites: the ADR's hand-written audit found two, the
 * type system found four. A caller with genuinely no page tenant passes `undefined`
 * explicitly and says why.
 */
/**
 * ADR 1038 D8 (architect review; corrected by the P8 code review and the grading
 * pass) — every list item's styling `state` comes from the base, never from an
 * overlay.
 *
 * An overlay replaces a nested list whole (RFC 0103 §C), so it carries a copy of
 * each item's state taken when it was written: a model asked to translate VALUES
 * translates the enum too ("waiting" → "en attente", which the cleaner drops),
 * a translator can pick another, and a later base edit never reaches it. `state`
 * is presentation, never prose. This runs on the RAW overlay, before the cleaner
 * drops unlabelled items, so positions still match the base; a list whose length
 * differs from the base's is left alone rather than guessed at. Runs on every
 * write (`validateLocalizations`, the AI translate and rewrite lanes, the agent
 * surface), never at serve time: `resolveSection` is the RFC 0103 §C merge every
 * host must share byte for byte. Returns a copy.
 */
export function restoreItemStates(base: unknown, overlay: Record<string, unknown>, type?: string): Record<string, unknown> {
  // ADR 1112 D6 — a section type's own behaviour keys follow the base whatever their JSON type.
  const own = type ? SECTION_ITEM_BASE_KEYS[type] : undefined;
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  // A scheduleSim translation is aligned to the base by id first (ADR 1112 D6).
  // ADR 1243 D4 — likewise a downtimeCalc list of another length is the base's own copy.
  const copy = type === 'scheduleSim' ? alignSimOverlay(base, structuredClone(overlay))
    : type === 'downtimeCalc' ? alignDowntimeOverlay(base, structuredClone(overlay))
      : structuredClone(overlay);
  const walk = (b: unknown, o: unknown, list = ''): void => {
    if (Array.isArray(b) && Array.isArray(o)) {
      const keys = [...(own?.all ?? []), ...(own?.lists?.[list] ?? [])];
      if (b.length !== o.length) return;
      o.forEach((item, i) => {
        const bi = b[i];
        if (!isObj(item) || !isObj(bi)) return;
        // ADR 1060 widens `state` to every presentation key (ITEM_BASE_KEYS).
        for (const key of ITEM_BASE_KEYS) {
          if (typeof bi[key] === 'string' || typeof bi[key] === 'number') item[key] = bi[key];
          else delete item[key];
        }
        for (const key of keys) {
          if (bi[key] !== undefined) item[key] = structuredClone(bi[key]);
          else delete item[key];
        }
        walk(bi, item);
      });
      return;
    }
    if (isObj(b) && isObj(o)) for (const k of Object.keys(o)) if (Object.hasOwn(b, k)) walk(b[k], o[k], k);
  };
  walk(base, copy);
  return copy;
}

/** An overlay with every list item's `state` removed, for comparing two overlays'
 *  authored content: a state synced from the base is not an author's edit, so it
 *  must not re-stamp an outdated translation as current (ADR 0861 D6). */
function withoutItemStates(v: unknown, type?: string): unknown {
  const own = type ? SECTION_ITEM_BASE_KEYS[type] : undefined;
  const strip = (x: unknown, list = ''): unknown => {
    const synced: readonly string[] = [...ITEM_BASE_KEYS, ...(own?.all ?? []), ...(own?.lists?.[list] ?? [])];
    if (Array.isArray(x)) return x.map((item) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return strip(item);
      return strip(Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([k]) => !synced.includes(k))));
    });
    if (typeof x === 'object' && x !== null) return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, strip(y, k)]));
    return x;
  };
  return strip(v);
}

function validateLocalizations(type: SectionType, raw: unknown, baseLocale: string, pageTenantId: string | undefined, baseData?: Record<string, unknown>): Record<string, Record<string, unknown>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OpenwopError('validation_error', 'section.localizations must be an object.', 400, {});
  }
  const out: Record<string, Record<string, unknown>> = {};
  for (const [locale, overlay] of Object.entries(raw as Record<string, unknown>)) {
    if (!LOCALE_RE.test(locale)) {
      throw new OpenwopError('validation_error', `Invalid localization locale \`${locale}\` (expected BCP-47, e.g. "es", "pt-BR").`, 400, { locale });
    }
    if (locale === baseLocale) {
      throw new OpenwopError('validation_error', 'A localization key MUST NOT be the base locale (the base lives in `data`).', 400, { locale });
    }
    if (typeof overlay !== 'object' || overlay === null || Array.isArray(overlay)) {
      throw new OpenwopError('validation_error', `localizations["${locale}"] must be an object.`, 400, { locale });
    }
    // Same rule as the base axis — equal-or-absent. An overlay naming no `tenantId`
    // inherits the base (the common case, still legal); one that names it must name this
    // page's. Parity, deliberately: a rule stricter than the one it mirrors is its own hazard.
    assertSectionTenant(type, overlay as Record<string, unknown>, pageTenantId);
    // ADR 1038 D8 — list-item states follow the base (see restoreItemStates).
    const raw = baseData ? restoreItemStates(baseData, overlay as Record<string, unknown>, type) : (overlay as Record<string, unknown>);
    out[locale] = inLanguage(locale, () => translating(() => buildSectionData(type, baseData ?? {}, true, { base: baseData }), () => buildSectionData(type, raw, true, { base: baseData })));
  }
  // ADR 1112 D5 — here too, so a shared section's writes are held to the same bytes.
  if (type === 'scheduleSim' && baseData && baseLocale !== '') assertSimSectionBytes(baseData, out);
  return out;
}

/** Sanitize an arbitrary object as a per-locale overlay (ADR 0064 Phase 3) —
 *  the same partial-mode field cleaning as a stored localization, so an AI
 *  translation's output can never carry stored-XSS or an open-redirect. `from` is what it
 *  is made from: `stored` text may come back as it is, and a field of a translation may be
 *  over its limit when its `source` is (`cmsText.ts`). */
export function sanitizeSectionOverlay(type: SectionType, raw: Record<string, unknown>, from: { stored?: Record<string, unknown> | undefined; source?: Record<string, unknown> | undefined } = {}): Record<string, unknown> {
  const read = (d: Record<string, unknown> = {}) => () => buildSectionData(type, d, true, { base: from.source ?? from.stored });
  return keeping(read(from.stored), () => translating(read(from.source), read(raw)));
}

/** Validate + clean one section against its type schema. Throws on an unknown
 *  type or a missing required field. `baseLocale` scopes localization-key
 *  validation (ADR 0064) — defaults to `'en'` for callers without settings. */
export function validateSection(raw: unknown, baseLocale = 'en', pageTenantId?: string): Section {
  if (typeof raw !== 'object' || raw === null) {
    throw new OpenwopError('validation_error', 'Each section must be an object.', 400, {});
  }
  const r = raw as Record<string, unknown>;
  const type = r.type as SectionType;
  if (!SECTION_TYPES.includes(type)) {
    throw new OpenwopError('validation_error', `section.type must be one of: ${SECTION_TYPES.join(', ')}`, 400, { type: r.type });
  }
  const sectionId = typeof r.sectionId === 'string' && r.sectionId.startsWith('sec:') ? r.sectionId : `sec:${randomUUID()}`;
  // Shared-section reference (ADR 0204 C4): a ref section carries NO own
  // content — its data/localizations come from the shared section at delivery.
  const rawRef = r.ref as { sharedSectionId?: unknown } | undefined;
  if (rawRef && typeof rawRef === 'object') {
    const sharedSectionId = cleanOpaqueToken(rawRef.sharedSectionId, MAX.token);
    if (!sharedSectionId.startsWith('shsec:')) {
      throw new OpenwopError('validation_error', 'section.ref.sharedSectionId must be a `shsec:` id.', 400, {});
    }
    return { sectionId, type, data: {}, ref: { sharedSectionId } };
  }
  const d = (typeof r.data === 'object' && r.data !== null ? r.data : {}) as Record<string, unknown>;
  assertSectionTenant(type, d, pageTenantId); // ADR 0593 §C9 (CMSA-12)
  // The kernel's structure check of a stored row (baseLocale '') keeps its references as they are (ADR 1112 D8).
  const data = buildSectionData(type, d, false, { stored: baseLocale === '' });
  const localizations = validateLocalizations(type, r.localizations, baseLocale, pageTenantId, data);
  const hasLoc = !!localizations && Object.keys(localizations).length > 0;
  // ADR 1112 D5 (corrected by the P2 measurement): a page saves as one request under the
  // 1 MB JSON limit, and each locale overlay carries a whole copy of the decisions (RFC 0103
  // §C replaces a nested list whole). So the binding limit is the section's bytes, base and
  // overlays together, refused here with the reason rather than as a bare 413 later.
  // Not in the kernel's structure check (baseLocale ''), which re-validates stored pages on
  // system writes (redaction, erasure): those must not fail on a page saved before the limit.
  // `validateLocalizations` already measured base and overlays together (CG-1112-9).
  if (type === 'scheduleSim' && baseLocale !== '' && localizations === undefined) assertSimSectionBytes(data, localizations);
  const aiDrafted = cleanAiDrafted(r.aiDrafted, hasLoc ? localizations : undefined);
  const sourceDigest = cleanSourceDigest(r.sourceDigest, hasLoc ? localizations : undefined);
  // ADR 1368 D4 — kept only by the kernel's check of a row this service already stamped.
  // On a request the marks are the server's to write, so what the client sent is dropped.
  const agentEdits = baseLocale === '' ? cleanAgentEdits(r.agentEdits) : undefined;
  return {
    sectionId, type, data,
    ...(hasLoc ? { localizations } : {}),
    ...(aiDrafted ? { aiDrafted } : {}),
    ...(sourceDigest ? { sourceDigest } : {}),
    ...(agentEdits ? { agentEdits } : {}),
  };
}

/** ADR 0861 D6 — shape-clean a stored digest map (the `cleanAiDrafted` posture:
 *  invalid entries dropped, never fatal; an entry without its overlay dropped). */
function cleanSourceDigest(
  raw: unknown,
  localizations: Record<string, Record<string, unknown>> | undefined,
): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !localizations) return undefined;
  const out: Record<string, string> = {};
  for (const [locale, d] of Object.entries(raw as Record<string, unknown>)) {
    if (!LOCALE_RE.test(locale) || !localizations[locale]) continue;
    if (typeof d === 'string' && /^[0-9a-f]{16}$/.test(d)) out[locale] = d;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Key-sorted canonical JSON — a digest must not move when only key ORDER does. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** ADR 0861 D6 — the digest of what an overlay TRANSLATES: the base values at the
 *  keys it overrides. An image/URL/number the overlay does not override never
 *  makes it outdated (review M2). */
export function sourceDigestOf(base: Record<string, unknown>, overlay: Record<string, unknown>): string {
  const picked = Object.keys(overlay).sort().map((k) => [k, base[k] ?? null]);
  return createHash('sha256').update(canonicalJson(picked)).digest('hex').slice(0, 16);
}

/** ADR 0861 D6 addendum — an overlay whose every overridden key equals the base
 *  value is a COPY of the base (the editor's "Copy from base", or a translation
 *  that echoed its input). It is evidence of nothing, so it is never stamped
 *  `current`; only an explicit confirm can claim it. One differing key is a
 *  translation — partial translation is the editor's claim to make. */
function copiesBase(base: Record<string, unknown>, overlay: Record<string, unknown>): boolean {
  return Object.keys(overlay).every((k) => canonicalJson(overlay[k]) === canonicalJson(base[k]));
}

export type TranslationStatus = 'missing' | 'current' | 'outdated' | 'unknown';

/** ADR 0861 D6 — one locale's translation status for a section (or shared row). */
export function translationStatus(
  section: Pick<Section, 'data' | 'localizations' | 'sourceDigest'>,
  locale: string,
): TranslationStatus {
  const overlay = section.localizations?.[locale];
  if (!overlay || Object.keys(overlay).length === 0) return 'missing';
  const stamp = section.sourceDigest?.[locale];
  if (!stamp) return 'unknown';
  return stamp === sourceDigestOf(section.data, overlay) ? 'current' : 'outdated';
}

/**
 * ADR 0861 D6 — THE stamp. Runs on every page/shared-section content write AFTER
 * validation, against the STORED previous sections:
 *  - an overlay identical to the stored one keeps whatever stamp it had — INCLUDING
 *    none (review H3: a legacy overlay stays `unknown` until someone writes or
 *    confirms it; stamping it here would mark it current on no evidence);
 *  - a new or changed overlay is stamped from the base it is being saved with —
 *    UNLESS it is a copy of that base (`copiesBase`): "Copy from base" is not a
 *    translation, so it stays `unknown` until the text changes or an editor
 *    confirms it (ADR 0861 D6 addendum, owner decision 2026-10-11);
 *  - `confirm` re-stamps one (section, locale) without changing the overlay.
 * Client-sent digests are discarded: only `prev` is read.
 */
/** A stored overlay put through the write path's restore and cleaner, against a base. */
function realignedOverlay(type: SectionType, base: Record<string, unknown>, overlay: Record<string, unknown>): unknown {
  try {
    return buildSectionData(type, restoreItemStates(base, overlay, type), true, { base });
  } catch {
    return undefined; // an old overlay the cleaner refuses is not "unchanged"
  }
}

export function stampSourceDigests<S extends Pick<Section, 'sectionId' | 'data' | 'localizations' | 'sourceDigest'> & { type?: SectionType }>(
  prev: ReadonlyArray<Pick<Section, 'sectionId' | 'localizations' | 'sourceDigest'>> | undefined,
  next: S[],
  confirm?: { sectionId: string; locale: string },
): S[] {
  const before = new Map((prev ?? []).map((s) => [s.sectionId, s] as const));
  return next.map((s) => {
    const out: S = { ...s };
    delete out.sourceDigest;
    if (!s.localizations) return out;
    const old = before.get(s.sectionId);
    const digests: Record<string, string> = {};
    for (const [locale, overlay] of Object.entries(s.localizations)) {
      const confirming = confirm?.sectionId === s.sectionId && confirm.locale === locale;
      // Item states are synced from the base (ADR 1038 D8), not authored, so they
      // are left out of "did the author change this overlay".
      const stored = old?.localizations?.[locale];
      const same = (a: unknown): boolean => JSON.stringify(withoutItemStates(a, s.type)) === JSON.stringify(withoutItemStates(overlay, s.type));
      // ADR 1112 D6 — a scheduleSim translation is realigned to the base it is saved with,
      // so an untouched one changes when the base does: compare the stored one aligned the
      // same way, or a base edit would mark an outdated translation current.
      const unchanged = !!stored && (same(stored) || (s.type === 'scheduleSim' && same(realignedOverlay(s.type, s.data, stored))));
      if (!confirming && unchanged) {
        const carried = old?.sourceDigest?.[locale];
        if (carried) digests[locale] = carried;
      } else if (confirming || !copiesBase(s.data, overlay)) {
        digests[locale] = sourceDigestOf(s.data, overlay);
      }
    }
    if (Object.keys(digests).length > 0) out.sourceDigest = digests;
    return out;
  });
}

/** ADR 0592 §3 — sanitize the per-locale AI-provenance map: locale keys must be
 *  valid BCP-47 AND describe an overlay that actually exists (an orphaned stamp
 *  is dropped, so clearing an overlay clears its provenance for free); values
 *  are bounded opaque strings (ISO instants in practice — not trusted as
 *  anything more). Invalid shapes are DROPPED, never fatal: provenance is
 *  advisory metadata and must not brick a save. */
function cleanAiDrafted(
  raw: unknown,
  localizations: Record<string, Record<string, unknown>> | undefined,
): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !localizations) return undefined;
  const out: Record<string, string> = {};
  for (const [locale, at] of Object.entries(raw as Record<string, unknown>)) {
    if (!LOCALE_RE.test(locale)) continue;
    if (!localizations[locale]) continue; // stamp without an overlay — meaningless
    const v = cleanOpaqueToken(at, 64);
    if (v) out[locale] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateSections(raw: unknown, baseLocale = 'en', pageTenantId?: string): Section[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new OpenwopError('validation_error', '`sections` must be an array.', 400, { field: 'sections' });
  const given: unknown[] = [...raw];
  if (given.length > MAX.sections) listsFit([{ field: 'sections', count: given.length, max: MAX.sections, items: given }]);
  const sections = given.map((s, i) => placed(`sections[${i}]`, s as Partial<Section> | null, () => validateSection(s, baseLocale, pageTenantId)));
  // ADR 1112 D5 — a page saves as one request under the 1 MB JSON limit. Restoring base keys
  // into translations can make the stored page larger than the request that wrote it, so a
  // page over the limit is refused with its size here, before a later save fails as a bare 413.
  const bytes = Buffer.byteLength(JSON.stringify(sections));
  if (baseLocale !== '' && bytes > PAGE_SECTIONS_MAX_BYTES) { // see validateSection: not in the structure check
    throw new OpenwopError('validation_error', `This page's sections come to ${Math.ceil(bytes / 1000)} kB; a page saves as one request of at most 1 MB. Move a large section to its own page, or remove a translation.`, 400, { reason: 'page_too_large', bytes, limit: PAGE_SECTIONS_MAX_BYTES });
  }
  return sections;
}
/** Read one section; a refusal of its words says which section and which item of which list it is about. */
function placed<T>(at: string, s: Partial<Section> | null, read: () => T): T {
  try { return read(); } catch (err) { throw tooLongAt(err, at, { type: String(s?.type), data: s?.data, localizations: s?.localizations, name: sectionName({ type: s?.type ?? 'fields', data: { ...s?.data } }) }); }
}
/** What a page or a shared section says, for a look at its long texts. */
interface Said { title?: string; name?: string; siteNav?: unknown; tags?: unknown; sections: ReadonlyArray<Pick<Section, 'type' | 'data' | 'localizations'>> }
const sharedSays = (s: SharedSection): Said => ({ name: s.name, sections: [s] });
/** Read stored content back through the checks. A row that fails one for another reason holds no text to keep. */
function readBack(row: Said): void {
  const reads = [
    () => cleanContent(row.title, MAX.title, 'title'),
    () => cleanContent(row.name, MAX.title, 'name'),
    () => cleanSiteNav(row.siteNav),
    () => cleanPageTags(row.tags),
    ...row.sections.map((s) => () => validateSection(s, '')),
  ];
  for (const read of reads) { try { read(); } catch { /* see above */ } }
}
/** The texts of a page that are longer than their fields hold. */
export const longTextsIn = (page: Said): LongText[] => longTexts(() => readBack(page));
/** ADR 1377 item 27 — a seed or a migration keeps its words whole and starts; the log says what to shorten. */
function warnLongTexts(page: Page): void {
  const texts = longTextsIn(page);
  if (texts.length > 0) log.warn('cms_long_text_kept', { page: page.slug, pageId: page.pageId, texts });
  if (page.leftOut) log.warn('cms_list_items_left_out', { page: page.slug, pageId: page.pageId, lists: page.leftOut });
}
/** What a write that keeps what fits left out: by section, in the order they were given. */
function leftOutOf(raw: unknown, kept: readonly Section[], tenantId: string): LeftOut[] {
  if (!Array.isArray(raw)) return [];
  return [
    ...(raw.length > MAX.sections ? [{ field: 'sections', count: raw.length, max: MAX.sections }] : []),
    ...kept.flatMap((s, i) => leftOut(() => validateSection(raw[i], '', tenantId)).map((x) => ({ sectionId: s.sectionId, ...x }))),
  ];
}
/** What was left out of a section is said until somebody changes that section. */
const stillLeftOut = (was: Page, now: readonly Section[]): LeftOut[] => (was.leftOut ?? []).filter((x) => {
  const [before, after] = [was.sections, now].map((all) => (x.sectionId ? all.find((s) => s.sectionId === x.sectionId)?.data : all.map((s) => s.sectionId)));
  return after !== undefined && canonicalJson(before) === canonicalJson(after);
});
/** Read a write. Words the workspace already stores in the same field may stay as long as they
 *  are, wherever they are copied from; other pages are looked at only when a text is too long. */
async function keepingStored<T>(at: { tenantId: string; orgId: string }, own: readonly Said[], read: () => T): Promise<T> {
  try { return keeping(() => own.forEach(readBack), read); } catch (err) {
    if (tooLongIn(err) === null) throw err;
    const all: Said[] = [...await listPages(at.tenantId, at.orgId), ...(await listSharedSections(at.tenantId, at.orgId)).map(sharedSays)];
    return keeping(() => all.forEach(readBack), read);
  }
}
/** `'keep'`: a seed, or a run's new draft. Text over a limit is stored whole and logged, not refused. */
type LongTextRule = 'keep' | undefined;

/** Room under the 1 MB request body for the rest of a page write (title, SEO, settings). */
export const PAGE_SECTIONS_MAX_BYTES = 975_000;

/**
 * ADR 0593 §C9 (`CMSA-12` cross-tenant half) — an entity-reference section may
 * only name its OWN page's tenant.
 *
 * `data.tenantId` is editor-controlled at `workspace:write`, and BOTH delivery
 * lanes take the tenant from it: the prerenderer resolves it server-side into
 * crawler HTML + JSON-LD, and the SPA fetches it client-side straight from the
 * section. A read-side guard alone would therefore close the crawler lane and
 * leave the human one open — crawler ≠ human, which is the cloaking mismatch
 * the resolver's own comment says it exists to avoid. Refusing at the WRITE
 * closes both with one rule, and costs nothing in entity authority: the
 * entities feature keeps every bit of its own published/publicRead gating.
 *
 * Applied only where a page tenant is known (create/update). The ADR 0408
 * kernel field-validator path has no page context and is unchanged — recorded
 * because an unstated exemption is how the last three of these got missed.
 */
function assertSectionTenant(type: SectionType, data: Record<string, unknown>, pageTenantId?: string): void {
  if (!pageTenantId) return;
  if (type !== 'entityList' && type !== 'entityDetail') return;
  const named = data.tenantId;
  if (typeof named !== 'string' || named === '' || named === pageTenantId) return;
  throw new OpenwopError(
    'validation_error',
    `A \`${type}\` section may only reference its own workspace — \`tenantId\` must be this page's workspace.`,
    400,
    { field: 'tenantId', section: type },
  );
}

// ── Pages ─────────────────────────────────────────────────────────────────

export interface PageListFilter {
  /** Case-insensitive substring match on title + slug. */
  q?: string;
  tag?: string;
  status?: PageStatus;
  /** ADR 0391 — narrow to posts (`'post'`) or ordinary pages (`'page'`,
   *  which matches the absent-field legacy rows). Narrows, never widens. */
  kind?: 'page' | 'post';
  /** ADR 0391 — narrow to one primary category (posts). */
  category?: string;
  /** ADR 0391 — narrow to one byline principal (posts). */
  authorId?: string;
  /** ADR 0392 — narrow to a content collection. `'docs'` = docs pages only;
   *  `'site'` = everything that is NOT a docs page (the marketing/site default
   *  set); absent = all pages. Never widens visibility (still tenant+org-scoped). */
  collection?: CmsContentCollection | 'site';
}

/** List an org's pages. `filter` only NARROWS the already tenant+org-scoped set
 *  (ADR 0206 B3) — filtering never widens visibility, so there is no IDOR
 *  surface in the query params. */
export async function listPages(tenantId: string, orgId: string, filter?: PageListFilter): Promise<Page[]> {
  // Kernel-backed: a per-type per-tenant slice, no longer a cross-tenant scan.
  let out = (await pages.listForTenant(tenantId)).filter((p) => p.tenantId === tenantId && p.orgId === orgId);
  if (filter?.status) out = out.filter((p) => p.status === filter.status);
  if (filter?.kind) {
    // Absent `kind` means an ordinary page (legacy rows predate the facet).
    out = out.filter((p) => (p.kind ?? 'page') === filter.kind);
  }
  if (filter?.category) out = out.filter((p) => p.category === filter.category);
  if (filter?.authorId) out = out.filter((p) => (p.authorId ?? p.createdBy) === filter.authorId);
  if (filter?.collection === 'docs') out = out.filter((p) => p.collection === 'docs');
  else if (filter?.collection === 'site') out = out.filter((p) => p.collection !== 'docs');
  if (filter?.tag) {
    const tag = filter.tag.toLowerCase();
    out = out.filter((p) => (p.tags ?? []).includes(tag));
  }
  if (filter?.q) {
    const q = filter.q.toLowerCase();
    out = out.filter((p) => p.title.toLowerCase().includes(q) || p.slug.toLowerCase().includes(q));
  }
  return out;
}

/** ADR 1366 — the live pages of a site as a visitor sees them, also in the seconds while a
 *  release goes live. Every public list reads this, never `listPages`. */
export async function listLivePages(tenantId: string, orgId: string, filter?: Omit<PageListFilter, 'status'>): Promise<Page[]> {
  return (await pagesForVisitors(orgId, await listPages(tenantId, orgId, filter))).filter((p) => p.status === 'published');
}

/** Clean an incoming `tags` value like the media library does (shared cleaner):
 *  lowercased, bounded, deduped, capped. */
export function cleanPageTags(raw: unknown): string[] {
  const tags = cleanTagList(raw, { maxTags: Infinity, maxLen: MAX.tag });
  if (tags.length > MAX.tags) listsFit([{ field: 'tags', count: tags.length, max: MAX.tags, items: tags }]);
  return tags;
}

/** ADR 1049 — the closed set of public-site nav groups a page may join.
 *  `resources` (guides, help, changelog) added 2026-11-10 for DeckTalk. */
export const SITE_NAV_GROUPS = ['product', 'audience', 'resources', 'trust', 'company', 'legal'] as const;
export type SiteNavGroup = (typeof SITE_NAV_GROUPS)[number];

/** ADR 1049 — a page's public-site nav placement (every field optional). */
export interface PageSiteNav {
  group?: SiteNavGroup;
  /** Short menu label overriding the page title (≤ 40). */
  label?: string;
  /** One-line blurb under the label in the mega menu (≤ 90). */
  description?: string;
  /** Integer 0–999; lower sorts first within the group. */
  order?: number;
  /** Promote into the header's always-visible primary nav. */
  primary?: boolean;
  /** ADR 1056 — make this page the grouped footer's call to action: the
   *  button label (≤ 40) under the brand column. The first page (group, then
   *  order) that sets it wins. */
  cta?: string;
  /** ADR 1113 D5 — where that button goes: a `#fragment` on this page or a safe
   *  internal path such as `/discover` (default: the page). Needs `cta`. */
  ctaHref?: string;
  /** ADR 1056 — also list this page among the grouped footer's bottom-bar
   *  utility links (it stays in its group column too). */
  utility?: boolean;
  /** ADR 1062 D2 — feature this page as the mega menu's card: a short eyebrow
   *  ("New film"), a title, a meta line ("3:57") and an optional `href` (a
   *  `#fragment` on this page or a safe internal path; default: the page). The
   *  first published page (home included) that sets it wins. */
  featured?: SiteNavFeatured;
  /** ADR 1105 D11 — the heading of this page's `group` in the menu and the
   *  grouped footer (≤ 40), in place of the stock one ("Product", …). The first
   *  page in the group (by order, then label) that sets it wins. Needs `group`. */
  groupLabel?: string;
  /** ADR 1113 — extra menu entries this page stores for destinations that are
   *  not CMS pages (an app route such as `/discover`, or a `#fragment` on this
   *  page). Each one is a full nav entry in its OWN `group`, so a site with
   *  two published pages can still fill four columns. At most 12 per page. */
  links?: SiteNavLink[];
  /** ADR 1362 D1 — `none` draws this page on a customer's address without the site
   *  menu and footer (a campaign landing page). Absent = shown. */
  frame?: 'none';
}

/** ADR 1113 — one authored nav entry. `href` is a safe internal path or a
 *  `#fragment` on the owning page, never an external URL. */
export interface SiteNavLink { label: string; href: string; group: SiteNavGroup; description?: string; order?: number; groupLabel?: string }

export interface SiteNavFeatured { eyebrow?: string; title: string; meta?: string; href?: string }

const SITE_NAV_MAX = { label: 40, description: 90, cta: 40, groupLabel: 40, order: 999, featuredEyebrow: 30, featuredTitle: 60, featuredMeta: 20, featuredHref: 200, links: 12, linkHref: 200, ctaHref: 200 } as const;

/** ADR 1062 D2 — validate `siteNav.featured`. A title is required; `href` is a
 *  same-page fragment or a safe internal path, never an external URL (the card
 *  sits in the site's own navigation). Anything else is a 400, never coerced. */
function cleanSiteNavFeatured(raw: unknown): SiteNavFeatured | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OpenwopError('validation_error', '`siteNav.featured` must be an object.', 400, { field: 'siteNav.featured' });
  }
  const f = raw as Record<string, unknown>;
  const text = (k: 'eyebrow' | 'title' | 'meta', max: number): string | undefined => {
    const v = f[k];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'string') throw new OpenwopError('validation_error', `\`siteNav.featured.${k}\` must be a string.`, 400, { field: `siteNav.featured.${k}` });
    return optionalCleanContent(v, max, `siteNav.featured.${k}`) || undefined;
  };
  const title = text('title', SITE_NAV_MAX.featuredTitle);
  if (!title) throw new OpenwopError('validation_error', '`siteNav.featured.title` is required.', 400, { field: 'siteNav.featured.title' });
  const eyebrow = text('eyebrow', SITE_NAV_MAX.featuredEyebrow);
  const meta = text('meta', SITE_NAV_MAX.featuredMeta);
  let href: string | undefined;
  if (f.href !== undefined && f.href !== null && f.href !== '') {
    const h = typeof f.href === 'string' ? f.href.trim() : '';
    if (!h || h.length > SITE_NAV_MAX.featuredHref || !(isFragmentHref(h) || isInternalHref(h))) {
      throw new OpenwopError('validation_error', '`siteNav.featured.href` must be a `#fragment` or an internal path.', 400, { field: 'siteNav.featured.href' });
    }
    href = h;
  }
  return { ...(eyebrow ? { eyebrow } : {}), title, ...(meta ? { meta } : {}), ...(href ? { href } : {}) };
}

/** ADR 1113 — validate `siteNav.links`. Each entry needs a label, an href (a
 *  safe internal path or a `#fragment`) and a group; `description`, `order` and
 *  `groupLabel` follow the page-level rules. Anything else is a 400 naming the
 *  entry, never coerced; an empty list is absent. */
function cleanSiteNavLinks(raw: unknown): SiteNavLink[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new OpenwopError('validation_error', '`siteNav.links` must be an array.', 400, { field: 'siteNav.links' });
  if (raw.length > SITE_NAV_MAX.links) {
    throw new OpenwopError('validation_error', `\`siteNav.links\` holds at most ${SITE_NAV_MAX.links} entries.`, 400, { field: 'siteNav.links', max: SITE_NAV_MAX.links });
  }
  const out = raw.map((entry, i): SiteNavLink => {
    const field = `siteNav.links[${i}]`;
    const bad = (k: string, why: string): never => { throw new OpenwopError('validation_error', `\`${field}${k ? `.${k}` : ''}\` ${why}`, 400, { field: `${field}${k ? `.${k}` : ''}` }); };
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) bad('', 'must be an object.');
    const e = entry as Record<string, unknown>;
    const text = (k: 'label' | 'description' | 'groupLabel', max: number): string | undefined => {
      const v = e[k];
      if (v === undefined || v === null) return undefined;
      if (typeof v !== 'string') bad(k, 'must be a string.');
      return optionalCleanContent(v as string, max, `${field}.${k}`) || undefined;
    };
    const label = text('label', SITE_NAV_MAX.label);
    if (!label) bad('label', 'is required.');
    const h = typeof e.href === 'string' ? e.href.trim() : '';
    if (!h || h.length > SITE_NAV_MAX.linkHref || !(isFragmentHref(h) || isInternalHref(h))) bad('href', 'must be a `#fragment` or an internal path.');
    if (typeof e.group !== 'string' || !(SITE_NAV_GROUPS as readonly string[]).includes(e.group)) bad('group', `must be one of ${SITE_NAV_GROUPS.join(', ')}.`);
    let order: number | undefined;
    if (e.order !== undefined && e.order !== null) {
      if (typeof e.order !== 'number' || !Number.isInteger(e.order) || e.order < 0 || e.order > SITE_NAV_MAX.order) bad('order', `must be an integer from 0 to ${SITE_NAV_MAX.order}.`);
      order = e.order as number;
    }
    const description = text('description', SITE_NAV_MAX.description);
    const groupLabel = text('groupLabel', SITE_NAV_MAX.groupLabel);
    return {
      label: label as string, href: h, group: e.group as SiteNavGroup,
      ...(description ? { description } : {}), ...(order !== undefined ? { order } : {}), ...(groupLabel ? { groupLabel } : {}),
    };
  });
  return out.length > 0 ? out : undefined;
}

/** ADR 1049 — validate a `siteNav` value. Unknown keys are dropped; strings are
 *  trimmed + capped through the CONTENT lane (published text, never rewritten —
 *  a credential-shaped token is a refusal); a bad `group`, a non-integer or
 *  out-of-range `order`, or a non-boolean `primary` is a 400 (never coerced);
 *  an object with nothing left is `undefined` (absent = ADR 0486 placement). */
export function cleanSiteNav(raw: unknown): PageSiteNav | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OpenwopError('validation_error', '`siteNav` must be an object.', 400, { field: 'siteNav' });
  }
  const r = raw as Record<string, unknown>;
  const out: PageSiteNav = {};
  if (r.group !== undefined && r.group !== null && r.group !== '') {
    if (typeof r.group !== 'string' || !(SITE_NAV_GROUPS as readonly string[]).includes(r.group)) {
      throw new OpenwopError('validation_error', `\`siteNav.group\` must be one of ${SITE_NAV_GROUPS.join(', ')}.`, 400, { field: 'siteNav.group', allowed: [...SITE_NAV_GROUPS] });
    }
    out.group = r.group as SiteNavGroup;
  }
  if (r.label !== undefined && r.label !== null) {
    if (typeof r.label !== 'string') throw new OpenwopError('validation_error', '`siteNav.label` must be a string.', 400, { field: 'siteNav.label' });
    const label = optionalCleanContent(r.label, SITE_NAV_MAX.label, 'siteNav.label');
    if (label) out.label = label;
  }
  if (r.description !== undefined && r.description !== null) {
    if (typeof r.description !== 'string') throw new OpenwopError('validation_error', '`siteNav.description` must be a string.', 400, { field: 'siteNav.description' });
    const description = optionalCleanContent(r.description, SITE_NAV_MAX.description, 'siteNav.description');
    if (description) out.description = description;
  }
  if (r.order !== undefined && r.order !== null) {
    if (typeof r.order !== 'number' || !Number.isInteger(r.order) || r.order < 0 || r.order > SITE_NAV_MAX.order) {
      throw new OpenwopError('validation_error', `\`siteNav.order\` must be an integer from 0 to ${SITE_NAV_MAX.order}.`, 400, { field: 'siteNav.order' });
    }
    out.order = r.order;
  }
  if (r.primary !== undefined && r.primary !== null) {
    if (typeof r.primary !== 'boolean') throw new OpenwopError('validation_error', '`siteNav.primary` must be a boolean.', 400, { field: 'siteNav.primary' });
    if (r.primary) out.primary = true;
  }
  // ADR 1056 — the footer CTA label and the bottom-bar utility flag, held to
  // the same rules as `label` and `primary`.
  if (r.cta !== undefined && r.cta !== null) {
    if (typeof r.cta !== 'string') throw new OpenwopError('validation_error', '`siteNav.cta` must be a string.', 400, { field: 'siteNav.cta' });
    const cta = optionalCleanContent(r.cta, SITE_NAV_MAX.cta, 'siteNav.cta');
    if (cta) out.cta = cta;
  }
  // ADR 1113 D5 — the button's destination, in the `featured.href` grammar. It
  // only means something with a label, so an href alone is a 400.
  if (r.ctaHref !== undefined && r.ctaHref !== null && r.ctaHref !== '') {
    const h = typeof r.ctaHref === 'string' ? r.ctaHref.trim() : '';
    if (!h || h.length > SITE_NAV_MAX.ctaHref || !(isFragmentHref(h) || isInternalHref(h))) {
      throw new OpenwopError('validation_error', '`siteNav.ctaHref` must be a `#fragment` or an internal path.', 400, { field: 'siteNav.ctaHref' });
    }
    if (!out.cta) throw new OpenwopError('validation_error', '`siteNav.ctaHref` needs `siteNav.cta`: it is where that button goes.', 400, { field: 'siteNav.ctaHref' });
    out.ctaHref = h;
  }
  if (r.utility !== undefined && r.utility !== null) {
    if (typeof r.utility !== 'boolean') throw new OpenwopError('validation_error', '`siteNav.utility` must be a boolean.', 400, { field: 'siteNav.utility' });
    if (r.utility) out.utility = true;
  }
  const featured = cleanSiteNavFeatured(r.featured); // ADR 1062 D2
  if (featured) out.featured = featured;
  // ADR 1105 D11 — an authored group heading. It names the page's group, so a
  // page with no group cannot carry one (a 400, not a silent drop).
  if (r.groupLabel !== undefined && r.groupLabel !== null) {
    if (typeof r.groupLabel !== 'string') throw new OpenwopError('validation_error', '`siteNav.groupLabel` must be a string.', 400, { field: 'siteNav.groupLabel' });
    const groupLabel = optionalCleanContent(r.groupLabel, SITE_NAV_MAX.groupLabel, 'siteNav.groupLabel');
    if (groupLabel) {
      if (!out.group) throw new OpenwopError('validation_error', '`siteNav.groupLabel` needs `siteNav.group`: it names that group.', 400, { field: 'siteNav.groupLabel' });
      out.groupLabel = groupLabel;
    }
  }
  const links = cleanSiteNavLinks(r.links); // ADR 1113
  if (links) out.links = links;
  if (r.frame !== undefined && r.frame !== null && r.frame !== '') { // ADR 1362 D1
    if (r.frame !== 'none') throw new OpenwopError('validation_error', "`siteNav.frame` must be 'none' or absent.", 400, { field: 'siteNav.frame', allowed: ['none'] });
    out.frame = 'none';
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** ADR 0391 — validate the optional post facets. `kind` is a closed enum;
 *  `authorId` an opaque principal token; `category` slugified (it is a URL
 *  segment on the public archive). Invalid values are a 400, never coerced. */
export function cleanPostFacets(raw: { kind?: unknown; authorId?: unknown; category?: unknown }): Pick<Page, 'kind' | 'authorId' | 'category'> {
  const out: Pick<Page, 'kind' | 'authorId' | 'category'> = {};
  if (raw.kind !== undefined) {
    if (raw.kind !== 'page' && raw.kind !== 'post') {
      throw new OpenwopError('validation_error', "`kind` must be 'page' or 'post'.", 400, { kind: raw.kind });
    }
    out.kind = raw.kind;
  }
  if (raw.authorId !== undefined) {
    const cleaned = cleanOpaqueToken(raw.authorId, MAX.token);
    if (cleaned) out.authorId = cleaned;
  }
  if (raw.category !== undefined) {
    const cleaned = slugify(typeof raw.category === 'string' ? raw.category : '');
    if (cleaned) out.category = cleaned;
  }
  return out;
}

/** The organisation a page belongs to, for a caller that holds only the page's id. */
export async function orgOfPage(tenantId: string, pageId: string): Promise<string | null> {
  const p = await pages.get(tenantId, pageId);
  return p && p.tenantId === tenantId ? p.orgId : null;
}

export async function getPage(tenantId: string, orgId: string, pageId: string): Promise<Page | null> {
  const p = await pages.get(tenantId, pageId);
  return p && p.tenantId === tenantId && p.orgId === orgId ? p : null;
}

async function slugSet(tenantId: string, orgId: string, exceptPageId?: string): Promise<Set<string>> {
  const all = await listPages(tenantId, orgId);
  return new Set(all.filter((p) => p.pageId !== exceptPageId).map((p) => p.slug));
}

/** ADR 1365 D5 — the design lock, on every stored write of sections. `mayDesign` absent
 *  means the writer is a run, an agent or a seed, and none of those holds the right. */
async function keepDesign(tenantId: string, orgId: string, before: readonly Section[], after: readonly Section[], mayDesign: MayDesign | undefined): Promise<void> {
  await assertComponentsExist(tenantId, orgId, before, after); // ADR 1365 D2 — on the same writes
  const policy = await readDesignPolicy(tenantId, orgId);
  if (!policy || (mayDesign && (await mayDesign()))) return;
  await assertDesignKept({
    policy, before, after,
    // Asked about the look alone: these words were let in, or are stored, and are not judged again.
    plain: (type, data) => asStored(() => buildSectionData(type, withoutDesign(type, data), true, { base: data })),
    siteSections: async () => [
      ...(await listPages(tenantId, orgId)).flatMap((p) => p.sections),
      ...(await listSharedSections(tenantId, orgId)),
    ],
  });
}

export async function createPage(input: { tenantId: string; orgId: string; title: string; slug?: string; sections?: unknown; tags?: unknown; createdBy: string; pageId?: string; baseLocale?: string; kind?: unknown; authorId?: unknown; category?: unknown; collection?: 'docs'; docsNav?: string; siteNav?: unknown; createOnly?: boolean; agent?: AgentWriter; mayDesign?: MayDesign; longText?: LongTextRule; importedFrom?: PageImportSource; /** ADR-1320 — serve tokens of pictures the caller itself holds for this page. */ ownPictures?: readonly string[] }): Promise<Page> {
  // A FIXED pageId (host-level seeds, ADR 0027) makes creation idempotent: if the
  // row already exists, return it — so a concurrent cross-instance first-boot seed
  // converges on ONE page instead of a `home` + `home-2` duplicate.
  //
  // ADR 0859 D1 (#4515) — the prior read is RAW (tenant + id, the kernel key), never
  // the org-filtered `getPage`. Through `getPage` another org's page read as absent and
  // the write below replaced it: a run in org B could take org A's approved, live page.
  // Another org's id is a uniform 409 that names nobody (the ADR 0848 D1 wording).
  const ownedOrConflict = (prior: Page): Page => {
    if (prior.orgId !== input.orgId) throw new OpenwopError('conflict', 'That id is already in use.', 409, { pageId: input.pageId });
    // ADR 0754 — idempotent-return is for seeds; a create-only caller asked for a
    // NEW page, and handing it a concurrent writer's page as its own is an overwrite
    // by another name.
    if (input.createOnly) throw new OpenwopError('conflict', `A page with id \`${input.pageId}\` already exists.`, 409, { pageId: input.pageId });
    return prior;
  };
  if (input.pageId) {
    const prior = await pages.get(input.tenantId, input.pageId);
    if (prior) return ownedOrConflict(prior);
  }
  const existing = await listPages(input.tenantId, input.orgId);
  if (existing.length >= MAX.perOrgPages) {
    throw new OpenwopError('validation_error', `This org has the maximum ${MAX.perOrgPages} pages.`, 409, { max: MAX.perOrgPages });
  }
  const read = <T>(words: () => T): T | Promise<T> => (input.longText === 'keep' ? asSeed(words) : keepingStored(input, [], words));
  const title = await read(() => cleanContent(input.title, MAX.title, 'title', 'Untitled page'));
  const taken = new Set(existing.map((p) => p.slug));
  const slug = uniqueSlug(input.slug ? slugify(input.slug) : title, taken, 'page');
  const ts = nowIso();
  const tags = await read(() => cleanPageTags(input.tags));
  const facets = cleanPostFacets(input);
  const siteNav = await read(() => cleanSiteNav(input.siteNav)); // ADR 1049
  const sections = await read(() => validateSections(input.sections, input.baseLocale ?? 'en', input.tenantId));
  const left = input.longText === 'keep' ? leftOutOf(input.sections, sections, input.tenantId) : [];
  const page: Page = {
    pageId: input.pageId ?? `page:${randomUUID()}`,
    tenantId: input.tenantId,
    orgId: input.orgId,
    title,
    slug,
    status: 'draft',
    sections: stampAgentEdits(undefined, stampSourceDigests(undefined, sections), input.agent),
    ...(tags.length > 0 ? { tags } : {}),
    ...(left.length > 0 ? { leftOut: left } : {}),
    ...facets,
    ...(input.collection === 'docs' ? { collection: 'docs' as const } : {}),
    ...(input.collection === 'docs' && typeof input.docsNav === 'string' && input.docsNav ? { docsNav: cleanString(input.docsNav, MAX.slug, '') } : {}),
    ...(siteNav ? { siteNav } : {}),
    ...(input.importedFrom ? { importedFrom: input.importedFrom } : {}),
    version: 1,
    createdBy: input.createdBy,
    updatedBy: input.createdBy,
    createdAt: ts,
    updatedAt: ts,
  };
  await assertNotHeld(input.tenantId, collectMediaTokens(page.sections), input.ownPictures ?? []);
  if (page.sections.length > 0) await keepDesign(input.tenantId, input.orgId, [], page.sections, input.mayDesign);
  // ADR 0754 — the protocol lane creates, never overwrites: a row that appeared
  // under this id after the caller's checks is a 409 here, not a silent update.
  // ADR 0859 D1 — and so does every other lane: a create never overwrites. A row
  // that appeared in the window is re-read and judged by the same rule as above,
  // so a same-org seed racing itself still converges on one page.
  try {
    await pages.create(page);
  } catch (err) {
    if (!(err instanceof OpenwopError && err.code === 'conflict') || !input.pageId) throw err;
    const raced = await pages.get(input.tenantId, input.pageId);
    if (!raced) throw err;
    return ownedOrConflict(raced);
  }
  if (input.longText === 'keep') warnLongTexts(page);
  await syncPageUsage(page);
  auditCms('page-created', page, page.pageId, input.createdBy);
  return page;
}

export async function updatePage(
  tenantId: string,
  orgId: string,
  pageId: string,
  patch: { title?: string; slug?: string; sections?: unknown; tags?: unknown; baseLocale?: string; kind?: unknown; authorId?: unknown; category?: unknown; docsNav?: string; siteNav?: unknown },
  updatedBy: string,
  // ADR 0592 §1 (CMSL-1) — OPTIONAL optimistic-concurrency pin, enforced HERE
  // (the service read is the authoritative one, so every caller that sends the
  // pin is covered — route, submit auto-translate merge, workflow surface).
  // Optional on purpose: making it required would break clone/agent/API
  // callers in one move; the SPA editor always sends it. The house pattern is
  // the approval pin (contentApproval.ts) + the commerce order-row CAS.
  //
  // ADR 0836 — `authorize` runs on THIS read, the one the CAS then compares
  // against (D2): status-dependent authority (editor on a draft, admin on a live
  // page, gate refusal, translator narrowing) is decided on the row actually
  // written. `transitionPage` never bumps `version`, so the pin alone cannot see
  // a draft become published in between. `keepSchedule` (D3) re-pins a pending
  // scheduled publish to the new version; without it the edit cancels the
  // schedule, because the schedule was set by someone who saw other content.
  // `keepSchedule` may be a probe, evaluated only when the page HAS a pending
  // schedule, so the common (unscheduled) save pays no extra authority read.
  // `confirmSource` (ADR 0861 D6) — re-stamp one overlay's source digest ("still
  // accurate") in the same validated, version-bumping write.
  // `expectedStatus` is checked before `authorize`, or a writer who may not publish would read
  // "no permission" where the truth is that the page went live while they were writing.
  opts?: { expectedVersion?: number; expectedStatus?: PageStatus | undefined; authorize?: (current: Page) => Promise<void>; keepSchedule?: boolean | ((current: Page) => Promise<boolean>); confirmSource?: { sectionId: string; locale: string }; agent?: AgentWriter; mayDesign?: MayDesign; longText?: LongTextRule },
): Promise<Page | null> {
  const p = await getPage(tenantId, orgId, pageId);
  if (!p) return null;
  assertExpectedStatus(p, opts?.expectedStatus);
  if (opts?.authorize) await opts.authorize(p);
  if (opts?.expectedVersion !== undefined && p.version !== opts.expectedVersion) {
    throw new OpenwopError(
      'conflict',
      `The page changed since it was loaded (version ${p.version}, expected ${opts.expectedVersion}) — reload and reapply your edits, or overwrite explicitly.`,
      409,
      { pageId, currentVersion: p.version, expectedVersion: opts.expectedVersion },
    );
  }
  const read = <T>(words: () => T): T | Promise<T> => (opts?.longText === 'keep' ? asSeed(words) : keepingStored(p, [p], words));
  const next: Page = { ...p, updatedBy, updatedAt: nowIso(), version: p.version + 1 };
  // ADR 0391 post facets — validated; explicit null clears (facet removal).
  const facets = cleanPostFacets(patch);
  if (facets.kind !== undefined) next.kind = facets.kind;
  if (patch.authorId === null) delete next.authorId;
  else if (facets.authorId !== undefined) next.authorId = facets.authorId;
  if (patch.category === null) delete next.category;
  else if (facets.category !== undefined) next.category = facets.category;
  if (patch.title !== undefined) next.title = await read(() => cleanContent(patch.title, MAX.title, 'title', p.title));
  if (patch.slug !== undefined) {
    const desired = slugify(patch.slug);
    const taken = await slugSet(tenantId, orgId, pageId);
    next.slug = uniqueSlug(desired, taken, 'page');
  }
  // ADR 1368 D4 — `agent` marks what a run changed; any other save clears the mark of what it changed.
  if (patch.sections !== undefined) next.sections = stampAgentEdits(p.sections, stampSourceDigests(p.sections, await read(() => validateSections(patch.sections, patch.baseLocale ?? 'en', tenantId)), opts?.confirmSource), opts?.agent);
  if (patch.sections !== undefined) {
    const left = opts?.longText === 'keep' ? leftOutOf(patch.sections, next.sections, tenantId) : stillLeftOut(p, next.sections);
    if (left.length > 0) next.leftOut = left; else delete next.leftOut;
  }
  if (next.sections !== p.sections) await assertNotHeld(tenantId, collectMediaTokens(next.sections), collectMediaTokens(p.sections));
  if (patch.sections !== undefined) await keepDesign(tenantId, orgId, p.sections, next.sections, opts?.mayDesign);
  if (patch.tags !== undefined) {
    const tags = await read(() => cleanPageTags(patch.tags));
    if (tags.length > 0) next.tags = tags;
    else delete next.tags;
  }
  // ADR 0392 — docs nav ordering (only meaningful on a docs-collection page).
  if (patch.docsNav !== undefined && p.collection === 'docs') {
    const nav = cleanString(patch.docsNav, MAX.slug, '');
    if (nav) next.docsNav = nav; else delete next.docsNav;
  }
  // ADR 1049 — public-site nav placement; explicit null (or an object that
  // cleans to nothing) clears it, like `category`.
  if (patch.siteNav !== undefined) {
    const siteNav = await read(() => cleanSiteNav(patch.siteNav));
    if (siteNav) next.siteNav = siteNav; else delete next.siteNav;
  }
  // ADR 0836 D3 — a pending scheduled publish was set against `p.version`.
  let scheduleCleared = false;
  if (p.scheduledPublishAt) {
    const keep = typeof opts?.keepSchedule === 'function' ? await opts.keepSchedule(p) : Boolean(opts?.keepSchedule);
    if (keep) {
      next.scheduledPublishVersion = next.version;
    } else {
      delete next.scheduledPublishAt;
      delete next.scheduledPublishVersion;
      delete next.scheduledPublishBy;
      scheduleCleared = true;
    }
  }
  // An unpublish on a not-yet-live page exists only as the end of the embargo
  // pair (ADR 0204 C2b); with its publish cancelled it is an orphan no lane
  // would fire and no control would show. Cancel it in the same write.
  const pairedUnpublishCleared = scheduleCleared && p.status !== 'published' && Boolean(p.scheduledUnpublishAt);
  if (pairedUnpublishCleared) delete next.scheduledUnpublishAt;
  // ADR 0836 D9 — an in-place edit of a PUBLISHED page is a publish of the new
  // content without a transition, so it meets the same blockers.
  if (p.status === 'published') {
    await assertReadyForReaders(next);
    // ADR 1280 D1 (PAG-07) — these sections are what readers get from now on, so
    // this version IS the published one (a heat map or a rollback names it).
    next.publishedVersion = next.version;
  }
  if (opts?.longText === 'keep') warnLongTexts(next);
  // ADR 1368 D5 — before the write, so no run's change can land without a way back.
  if (opts?.agent?.runId) await keepBeforeAgentRun(p, next, opts.agent.runId);
  await casPage(p, next);
  // ADR 0836 D1 — side effects only after the write landed: a lost race used to
  // leave a redirect to a slug the page never got. The write is committed, so a
  // failure below is logged rather than thrown (the transitionPage reasoning).
  // Renaming a PUBLISHED page's slug leaves a redirect so old links survive.
  // COLLAPSE CHAINS (code-review #4): repoint any redirect that pointed at the
  // OLD slug to the new one (so a multi-rename A→B→C still resolves A in one
  // hop), and drop a stale redirect whose fromSlug now equals the new slug.
  // The path redirects (ADR-1315) follow the page the same way (`followPageRename`).
  if (next.slug !== p.slug) {
    try {
      if (p.status === 'published') {
        for (const r of (await orgRedirects(tenantId, orgId)).filter(isSlugRedirect)) {
          if (r.toSlug === p.slug) await redirects.put({ ...r, toSlug: next.slug });
          if (r.fromSlug === next.slug) await redirects.delete(r.redirectId);
        }
        await redirects.put({
          redirectId: `redir:${randomUUID()}`,
          tenantId,
          orgId,
          fromSlug: p.slug,
          toSlug: next.slug,
          createdAt: nowIso(),
        });
      }
      await followPageRename({ tenantId, orgId, pageId, fromSlug: p.slug, toSlug: next.slug, live: p.status === 'published' });
    } catch (err) {
      log.error('cms_redirect_failed_after_commit', { tenantId, pageId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (scheduleCleared) {
    await dropMarker(scheduledMarkers, tenantId, orgId, pageId).catch((err: unknown) => log.warn('cms_marker_drop_failed', { pageId, error: err instanceof Error ? err.message : String(err) }));
    recordCmsAction('schedule-cleared', next, updatedBy, { reason: 'content-changed' });
  }
  if (pairedUnpublishCleared) {
    await dropMarker(scheduledUnpublishMarkers, tenantId, orgId, pageId).catch((err: unknown) => log.warn('cms_marker_drop_failed', { pageId, error: err instanceof Error ? err.message : String(err) }));
    recordCmsAction('schedule-unpublish-cleared', next, updatedBy, { reason: 'content-changed' });
  }
  // ADR 0392 grade pass D2 — an in-place edit of a PUBLISHED page (an admin
  // capability; editors must unpublish first) changes live public content
  // without a transition, so it must re-fire the lifecycle or derived stores
  // (the docs KB) go stale until the next unpublish→republish cycle.
  if (next.status === 'published') {
    void fireCmsPageLifecycle({
      tenantId: next.tenantId, orgId: next.orgId, pageId: next.pageId, slug: next.slug,
      title: next.title, ...(next.collection ? { collection: next.collection } : {}), event: 'published',
    });
    schedulePublicAssetResync('cms-page', next.tenantId, next.pageId); // ADR 1122 P1 — live content changed
    // ADR 1280 D1 (PAG-07) — every version readers were served is kept, so a live
    // edit can be compared, rolled back to, and drawn under its heat map. Derived
    // state after the commit point: logged, never thrown (the transitionPage rule).
    try { await snapshotPage(next, updatedBy, 'publish'); } catch (err) {
      log.error('cms_snapshot_failed_after_commit', { tenantId, pageId, action: 'live-edit', error: err instanceof Error ? err.message : String(err) });
    }
  }
  await syncPageUsage(next);
  auditCms('page-edited', next, pageId, updatedBy, { version: next.version, live: next.status === 'published', fields: changedFields(p, next) });
  return next;
}

// ── Protocol content façade (ADR 0748, RFC 0103 §D / RFC 0206) ────────────
// The protocol `/content/*` admin ops are a VIEW of these same kernel rows, not
// a second store. Two id spaces meet here, and each rule below exists because
// the CMS convention would otherwise silently change what the caller addressed.

/** A protocol `pageId` / `sectionId`: bounded, and safe as a storage key. */
export const PROTOCOL_CONTENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROTOCOL_SLUG_RE = /^[a-z][a-z0-9-]*$/;

/** A protocol SECTION id: the content-id grammar, minus the CMS `sec:` prefix.
 *  `toCmsSectionId` is idempotent on that prefix, so `hero` and `sec:hero` would
 *  both address `sec:hero` — two protocol ids for one stored section, and a
 *  `sectionOrder` holding both passed the raw-id duplicate check and stored two
 *  sections under one id (ADR 0755, WIT-CNT-7). The projection never emits the
 *  prefix, so no id a client read back from this host is refused. */
export function isProtocolSectionId(id: string): boolean {
  return PROTOCOL_CONTENT_ID_RE.test(id) && !id.startsWith('sec:');
}

/** CMS section ids carry a `sec:` prefix (`validateSection` re-mints any other
 *  id), protocol ids do not: `hero` ↔ `sec:hero`, both directions. */
export function toCmsSectionId(id: string): string {
  return id.startsWith('sec:') ? id : `sec:${id}`;
}
export function toProtocolSectionId(id: string): string {
  return id.startsWith('sec:') ? id.slice(4) : id;
}

/**
 * `POST /content/pages`. Refuses where `createPage` would quietly adapt, because
 * on the protocol the caller chose both keys and the slug IS the delivery
 * address: an existing `pageId` is 409 (never the prior row returned as if
 * created), and a taken slug is 409 (never `slug-2`). `sectionOrder` becomes one
 * empty `fields` section per id, in order, so render order lives in the one CMS
 * order rather than a second field. Always created as a DRAFT; the caller
 * publishes through `transitionPage`, which owns the publish side-effects.
 */
export async function createProtocolPage(input: {
  tenantId: string; orgId: string; pageId: unknown; slug: unknown; name: unknown; sectionOrder: unknown;
  createdBy: string; baseLocale: string;
}): Promise<Page> {
  const pageId = typeof input.pageId === 'string' ? input.pageId : '';
  if (!PROTOCOL_CONTENT_ID_RE.test(pageId)) {
    throw new OpenwopError('validation_error', '`pageId` must be 1–128 characters of letters, digits and `._:-`.', 400, { field: 'pageId' });
  }
  const slug = typeof input.slug === 'string' ? input.slug : '';
  // `slugify` is the CMS normaliser; a slug it would rewrite is not one this host
  // can serve at the address the caller asked for.
  if (!PROTOCOL_SLUG_RE.test(slug) || slugify(slug) !== slug) {
    throw new OpenwopError('validation_error', `\`slug\` must match ^[a-z][a-z0-9-]*$ (at most ${MAX.slugChars} characters, no leading/trailing or doubled hyphen).`, 400, { field: 'slug' });
  }
  if (typeof input.name !== 'string' || input.name.trim().length === 0) {
    throw new OpenwopError('validation_error', '`name` is required.', 400, { field: 'name' });
  }
  if (!Array.isArray(input.sectionOrder)) {
    throw new OpenwopError('validation_error', '`sectionOrder` must be an array of section ids.', 400, { field: 'sectionOrder' });
  }
  const order: string[] = [];
  for (const raw of input.sectionOrder as unknown[]) {
    if (typeof raw !== 'string' || !isProtocolSectionId(raw)) {
      throw new OpenwopError('validation_error', 'Each `sectionOrder` entry must be 1–128 characters of letters, digits and `._:-`, not starting with `sec:`.', 400, { field: 'sectionOrder' });
    }
    if (order.includes(raw)) throw new OpenwopError('validation_error', `Section \`${raw}\` appears twice in \`sectionOrder\`.`, 400, { field: 'sectionOrder' });
    order.push(raw);
  }
  if (order.length > MAX.sections) {
    throw new OpenwopError('validation_error', `A page holds at most ${MAX.sections} sections.`, 400, { max: MAX.sections });
  }
  // TENANT-wide, not org-scoped (ADR 0755, WIT-CNT-1). The kernel row key is
  // (tenant type, pageId) with no org in it, so `getPage`'s org filter read a
  // sibling org's page as absent and `createPage`'s `pages.put` then OVERWROTE it
  // — moved to this org, demoted to draft, sections emptied: a live page in
  // another org taken down by a caller with no authority there. Any row under
  // this id is a 409, whichever org holds it; the message names no org.
  if (await pages.get(input.tenantId, pageId)) {
    throw new OpenwopError('conflict', `A page with id \`${pageId}\` already exists.`, 409, { pageId });
  }
  if ((await slugSet(input.tenantId, input.orgId)).has(slug)) {
    throw new OpenwopError('conflict', `The slug \`${slug}\` is already in use.`, 409, { slug });
  }
  const page = await createPage({
    tenantId: input.tenantId,
    orgId: input.orgId,
    pageId,
    slug,
    title: input.name,
    sections: order.map((id) => ({ sectionId: toCmsSectionId(id), type: 'fields', data: {} })),
    createdBy: input.createdBy,
    baseLocale: input.baseLocale,
    createOnly: true,
  });
  // ADR 0754 — the slug check above is a read; two concurrent creates both pass
  // it. Post-write re-check: if the slug is not ours ALONE (another page holds it,
  // or `createPage` renamed ours because one landed in between), withdraw ours and
  // 409. Both racers may withdraw — a retry then succeeds — but never two pages on
  // one slug and never a silent rename, which is the "409, never renamed" promise.
  const holders = (await listPages(input.tenantId, input.orgId)).filter((p) => p.slug === slug && p.pageId !== page.pageId);
  if (page.slug !== slug || holders.length > 0) {
    await deletePage(input.tenantId, input.orgId, page.pageId);
    throw new OpenwopError('conflict', `The slug \`${slug}\` is already in use.`, 409, { slug });
  }
  return page;
}

/**
 * `PUT /content/pages/{pageId}/sections/{sectionId}` — `locale == baseLocale`
 * REPLACES the section's base `data`, any other locale replaces
 * `localizations[locale]` (PUT semantics). A section the page does not hold is
 * appended as a `fields` section. An existing typed section keeps its closed
 * schema: fields outside it are dropped, as in the editor, and the returned
 * record shows exactly what was kept.
 *
 * `authorize` runs against the FRESH page on every attempt, so the caller's
 * status-dependent authority (draft = editor, live = admin, gated = refused)
 * is decided on the row actually written, not on an earlier read. Version-pinned
 * through `updatePage` with ONE bounded retry — the `updateSectionDraft` shape.
 */
export async function upsertProtocolSection(input: {
  tenantId: string; orgId: string; pageId: string; sectionId: string; locale: string;
  data: Record<string, unknown>; baseLocale: string; actor: string;
  authorize: (page: Page) => Promise<void>;
  mayDesign?: MayDesign;
}): Promise<{ page: Page; section: Section } | null> {
  if (!isProtocolSectionId(input.sectionId)) {
    throw new OpenwopError('validation_error', '`sectionId` must be 1–128 characters of letters, digits and `._:-`, not starting with `sec:`.', 400, { field: 'sectionId' });
  }
  const cmsId = toCmsSectionId(input.sectionId);
  const isBase = input.locale === input.baseLocale;
  for (let attempt = 0; ; attempt += 1) {
    const page = await getPage(input.tenantId, input.orgId, input.pageId);
    if (!page) return null;
    await input.authorize(page);
    const existing = page.sections.find((s) => s.sectionId === cmsId);
    // A shared-section reference carries no content of its own (ADR 0204 C4):
    // `validateSection` would keep the ref and DROP the write, answering 200 for
    // text that never landed. Detaching is an editor decision, not a side effect.
    if (existing?.ref) {
      throw new OpenwopError('conflict', 'This section inherits a shared section; detach it in the editor before writing its content.', 409, { sectionId: input.sectionId, sharedSectionId: existing.ref.sharedSectionId });
    }
    if (!existing && page.sections.length >= MAX.sections) {
      throw new OpenwopError('validation_error', `A page holds at most ${MAX.sections} sections.`, 400, { max: MAX.sections });
    }
    const base: Section = existing ?? { sectionId: cmsId, type: 'fields', data: {} };
    let next: Section;
    if (isBase) {
      next = { ...base, data: input.data };
    } else {
      // The stamp described the overlay being replaced; a stamp is kept only while
      // its overlay exists (ADR 0592 §3), and this write makes no provenance claim.
      const { [input.locale]: _replaced, ...restStamps } = base.aiDrafted ?? {};
      next = {
        ...base,
        localizations: { ...(base.localizations ?? {}), [input.locale]: input.data },
        ...(Object.keys(restStamps).length > 0 ? { aiDrafted: restStamps } : {}),
      };
      if (Object.keys(restStamps).length === 0) delete next.aiDrafted;
    }
    const sections = existing ? page.sections.map((s) => (s.sectionId === cmsId ? next : s)) : [...page.sections, next];
    try {
      const saved = await updatePage(input.tenantId, input.orgId, input.pageId, { sections, baseLocale: input.baseLocale }, input.actor, {
        expectedVersion: page.version,
        // ADR 0836 D2 — re-run on updatePage's OWN read, the one the CAS swaps.
        // `transitionPage` does not bump `version`, so the pin above cannot see a
        // draft published between this loop's read and the write.
        authorize: input.authorize,
        ...(input.mayDesign ? { mayDesign: input.mayDesign } : {}),
      });
      if (!saved) return null;
      const section = saved.sections.find((s) => s.sectionId === cmsId);
      if (!section) throw new OpenwopError('internal_error', 'The section was not stored.', 500, {});
      return { page: saved, section };
    } catch (err) {
      if (attempt === 0 && err instanceof OpenwopError && err.code === 'conflict') continue;
      throw err;
    }
  }
}

export async function deletePage(
  tenantId: string,
  orgId: string,
  pageId: string,
  // ADR 0748 correction (2026-09-27) — a status-dependent authority decision
  // (draft = editor, anything live = admin tier) must be taken on the row this
  // function is about to delete, not on a caller's earlier read. The kernel has
  // no conditional delete, so this is the narrowest window available: the
  // decision runs on THIS read, immediately before `pages.delete`. A throw aborts
  // the delete.
  // `moveCommentsTo` — this page is a draft that was published into that one: a comment
  // posted since its threads were moved goes there too instead of being deleted below.
  // `only` — this very draft: the id is fixed, so another one can stand there by now.
  // `expectedStatus` is what the person was told they delete: a list read before the page went
  // live says "draft". Checked before `authorize`, as in `updatePage`.
  opts?: { authorize?: (page: Page) => Promise<void>; actor?: string; moveCommentsTo?: Page; only?: Page; expectedStatus?: PageStatus | undefined },
): Promise<boolean> {
  const p = await getPage(tenantId, orgId, pageId);
  if (!p) return false;
  assertExpectedStatus(p, opts?.expectedStatus);
  if (opts?.authorize) await opts.authorize(p);
  await assertNotSwitching(p);
  const only = opts?.only;
  const ownVersions = async (): Promise<PageVersion[]> => (await versions.list()).filter((v) => v.tenantId === tenantId && v.orgId === orgId && v.pageId === pageId);
  const [itsReviews, itsVersions] = only ? [await contentApprovalIdsOfPage(tenantId, pageId), await ownVersions()] : [];
  if (!await pages.delete(tenantId, pageId, only ? (cur) => sameDraft(cur, only) : undefined) && only) return false;
  auditCms('page-deleted', p, pageId, opts?.actor ?? 'system:cms', { status: p.status });
  // ADR 1356 — a live page's draft of changes goes with it (a draft of a page that
  // no longer exists could never be published). Best-effort, never silent.
  if (!p.draftOf) {
    try {
      const draft = await pages.get(tenantId, liveDraftIdFor(pageId));
      if (draft && draft.orgId === orgId && draft.draftOf === pageId) await deletePage(tenantId, orgId, draft.pageId);
    } catch (err) {
      log.warn('cms_live_draft_cascade_failed', { pageId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  // WF-SHARE-4 — cascade the public share links that referenced this page.
  // Dynamic import: sharing imports THIS module for its resolver, so a static
  // edge back would cycle (the crm/signService precedent). Best-effort — a
  // cascade failure must not fail the delete, and the link would 404 anyway;
  // what it must not do is leave a row that reports "in use externally".
  try {
    const { purgeLinksForResource } = await import('../sharing/sharingService.js');
    await purgeLinksForResource(tenantId, 'cms_page', pageId);
  } catch { /* best-effort cascade — the link resolves 404 regardless */ }
  // CMNT-2 — cascade the page's comment threads. Comment `body` is declared PII
  // and `listThread` never re-derives visibility from the parent, so an orphaned
  // thread stays API-readable to anyone with `workspace:read` who knows the id,
  // for up to the retention window. `chat_message` / `canvas_document` /
  // `creative_brief` already cascade; `cms_page` did not.
  // Dynamic import for the same reason as the sharing cascade above: comments
  // imports THIS module for its resolver registry, so a static edge would cycle.
  // Best-effort (the delete already succeeded) but never SILENT — CMSGAP-2.
  try {
    const { moveThreads, pruneThreadsForResourceAndComposites } = await import('../comments/commentsService.js');
    // The page row is gone, so no new comment can start. When this fails the prune is skipped.
    if (opts?.moveCommentsTo) await moveThreads(tenantId, orgId, 'cms_page', pageId, opts.moveCommentsTo.pageId, String(opts.moveCommentsTo.version));
    await pruneThreadsForResourceAndComposites(tenantId, 'cms_page', pageId);
  } catch (err) {
    log.warn('comment_thread_cascade_failed', { resourceType: 'cms_page', pageId, error: err instanceof Error ? err.message : String(err) });
  }
  // ADR 0392 grade pass D1 — deleting a page must fire the lifecycle seam so
  // consumers (the docs→KB sync) drop their derived documents; without this a
  // deleted docs page stays citable by the chat forever (an orphan).
  void fireCmsPageLifecycle({
    tenantId: p.tenantId, orgId: p.orgId, pageId: p.pageId, slug: p.slug,
    title: p.title, ...(p.collection ? { collection: p.collection } : {}), event: 'deleted',
  });
  schedulePublicAssetResync('cms-page', p.tenantId, p.pageId); // ADR 1122 P1 — a deleted page shows nothing
  try {
    await clearUsageForRef(tenantId, orgId, 'cms-page', pageId);
  } catch (err) {
    // Best-effort — the delete already succeeded — but never silent (CMSGAP-2).
    log.warn('cms usage cleanup failed', { pageId, error: err instanceof Error ? err.message : String(err) });
  }
  // ADR 1368 D3 — what the assistant suggested for it. Best-effort: they expire anyway.
  await deleteProposalsWhere(tenantId, (p) => p.pageId === pageId).catch((err: unknown) => {
    log.warn('cms_proposal_cascade_failed', { pageId, error: err instanceof Error ? err.message : String(err) });
  });
  // ADR 1377 item 20 — what simulated visitors did on it. Best-effort, for the same reason.
  await deleteSimulatedVisitsWhere(tenantId, (v) => v.pageId === pageId).catch((err: unknown) => {
    log.warn('cms_simulated_visit_cascade_failed', { pageId, error: err instanceof Error ? err.message : String(err) });
  });
  // RI/content-scout — cascade the page's own CMS children (page FIRST so a mid-cascade
  // failure leaves inert orphans, never a live page with half its versions). Best-effort
  // + logged, like the usage clear above. All three live in the cms feature (intra-feature).
  try {
    // The authoritative scan, not the index: a row the index has not marked yet must
    // not outlive its page. Page deletes are rare.
    for (const v of itsVersions ?? await ownVersions()) {
      await versions.delete(v.versionId);
    }
    // Redirects are slug-keyed: a redirect FROM this page's slug is dead, and an inbound
    // redirect TO it now dead-ends — delete both (also prevents a stale redirect resurrecting
    // against a future page that reclaims the freed slug).
    // A path redirect to this page (ADR-1315) names it by id and dead-ends the same way.
    for (const r of (await orgRedirects(tenantId, orgId)).filter((r) => (isPathRedirect(r) ? 'page' in r.target && r.target.page === pageId : r.fromSlug === p.slug || r.toSlug === p.slug))) {
      await redirects.delete(r.redirectId);
    }
    for (const e of await listExperiments(tenantId, orgId, pageId)) {
      await deleteExperiment(tenantId, orgId, pageId, e.experimentId, 'system', { pageCascade: true });
    }
  } catch (err) {
    log.warn('cms page child cascade failed', { pageId, error: err instanceof Error ? err.message : String(err) });
  }
  // ADR 0593 D2 (CMSA-2a / CMSAWF-1) — cascade the page's pending editorial
  // review. It was the one child store `deletePage` never touched, and the
  // consequence was worse than an orphan: the inbox card became UNCLEARABLE
  // (approve and reject both CAS-resolved, failed the transition, compensated
  // and threw, forever — polluting the governance chain on every attempt).
  // Best-effort like every cascade above, but never silent (CMSGAP-2); the
  // decide-arm backstop in `contentApproval.ts` covers a failure here.
  try {
    await rejectPendingApprovalForPage(tenantId, pageId, 'Closed automatically — the page was deleted.', true, itsReviews);
    // ADR 0859 D6 — pruning now keeps each page's newest resolved review; a deleted
    // page must not keep one (the governance chain holds the decision).
    await deleteResolvedContentApprovalsForPage(tenantId, pageId, itsReviews);
  } catch (err) {
    log.warn('cms pending approval cascade failed', { pageId, error: err instanceof Error ? err.message : String(err) });
  }
  return true;
}

// ── Media usage references (ADR 0206 / gap-analysis B4) ─────────────────────

/** Every media serve token a page's sections reference — base data AND per-locale
 *  overlays (locale image variants, ADR 0007). Tokens are opaque here; media
 *  resolves them. */
export function collectMediaTokens(sections: readonly Section[]): string[] {
  const tokens = new Set<string>();
  const grab = (d: Record<string, unknown>): void => {
    for (const key of ['imageToken', 'token'] as const) {
      const v = d[key];
      if (typeof v === 'string' && v.length > 0) tokens.add(v);
    }
    // ADR 1080 — pictures nested in cards, gallery columns and the richText card,
    // so the media "used by" graph sees them too.
    for (const nested of [...(Array.isArray(d.columns) ? d.columns : []), d.card, d.person]) {
      const v = typeof nested === 'object' && nested !== null ? (nested as { imageToken?: unknown }).imageToken : undefined;
      if (typeof v === 'string' && v.length > 0) tokens.add(v);
    }
    // ADR 1122 P1 — the hub's centre picture (`cleanHub`). Missing here, the media
    // "used by" graph left hub pages out, so deleting that picture broke the page
    // without a warning.
    const hub = typeof d.hub === 'object' && d.hub !== null ? (d.hub as { center?: unknown }).center : undefined;
    const hubToken = typeof hub === 'object' && hub !== null ? (hub as { imageToken?: unknown }).imageToken : undefined;
    if (typeof hubToken === 'string' && hubToken.length > 0) tokens.add(hubToken);
    for (const it of Array.isArray(d.items) ? (d.items as { images?: unknown }[]) : []) { // ADR 1365
      for (const img of Array.isArray(it?.images) ? (it.images as { imageToken?: unknown }[]) : []) if (typeof img?.imageToken === 'string' && img.imageToken) tokens.add(img.imageToken);
    }
  };
  for (const s of sections) {
    grab(s.data);
    for (const overlay of Object.values(s.localizations ?? {})) grab(overlay);
  }
  return [...tokens];
}

/** Reconcile the media "used by" graph for this page (best-effort — a save must
 *  never fail because usage bookkeeping did). Media owns the rows + the
 *  token→asset resolution (ADR 0007 boundary). */
async function syncPageUsage(page: Page): Promise<void> {
  try {
    await syncUsageRefs(
      page.tenantId,
      page.orgId,
      { kind: 'cms-page', id: page.pageId, label: page.title },
      collectMediaTokens(page.sections),
    );
  } catch (err) {
    // Best-effort — a save never fails on bookkeeping — but never silent (CMSGAP-2).
    log.warn('cms media-usage reconcile failed', { pageId: page.pageId, error: err instanceof Error ? err.message : String(err) });
  }
}

// ── Versions + redirects (Phase 3) ──────────────────────────────────────────

export interface PageVersion {
  versionId: string;
  tenantId: string;
  orgId: string;
  pageId: string;
  version: number;
  snapshot: { title: string; slug: string; sections: Section[] };
  publishedBy: string;
  publishedAt: string;
  /**
   * ADR 0593 §C3 (CMSA-11) — WHY this snapshot exists. `snapshotPage` fires on
   * SUBMIT as well as on publish (ADR 0206 B1), so "a version row exists" has
   * never meant "this content was ever approved": a submitted-and-then-REJECTED
   * version leaves a durable, addressable snapshot behind, and the page
   * experiment lane will bind it to live traffic.
   *
   * `'publish'` is MONOTONIC — a row captured at submit is PROMOTED in place
   * when that same `page.version` is published (`transitionPage` does not bump
   * `version`, so submit→approve lands on the very row submit captured, and a
   * capture-time-only stamp would mark every legitimately published snapshot
   * `'submit'` forever).
   *
   * OPTIONAL, and absence makes NO claim: rows written before this field
   * existed carry neither value. The experiment gate treats that as
   * unidentifiable and REFUSES rather than falling through (the CMSA-7 rule) —
   * see `pageExperimentsService.assertVariantSnapshotReviewed`.
   *
   * ADR 0817 — `'seed'`: content a code seed would have written, offered
   * instead of overwriting a page a person has edited or published. It was
   * never the page's content, so it is not a capture of the page: the
   * distinct-content dedupe skips it, and the experiment gate refuses it like
   * any unreviewed row. A person adopts it with Restore, which lands in draft.
   */
  origin?: 'publish' | 'submit' | 'seed' | 'variant' | 'agent';
  /** ADR 1368 D5 — an `'agent'` row is the page as it stood before one run first wrote
   *  to it. `writes` are the fields that run has written since. */
  agentRun?: { runId: string; writes: { sectionId: string; path: string }[] };
  /** ADR 1290 (EXP-02) — a `'variant'` row is the live version it copied with one
   *  section's fields changed, made to be a test arm. It never went live by itself,
   *  so the experiment gate treats it like a `'submit'` capture. */
  variantOf?: { baseVersion: number; sectionId: string; fields: string[] };
  /** Internal original-content capture. No approval/publish claim; hidden from editor history. */
  promotionBaseline?: { experimentId: string; wasPublished: boolean };
  /** Monotonic snapshot sequence — a stable newest-first tiebreaker for snapshots
   *  taken in the same millisecond. */
  seq: number;
}

/** DG-1112-11 — what the version list sorts and filters on, without the snapshot. A
 *  snapshot is up to ~975 kB since ADR 1112, so the tenant index marker carries this
 *  projection and a page's history is read without decoding every tenant's snapshots. */
type VersionMeta = {
  versionId: string; tenantId: string; orgId: string; pageId: string; version: number; origin?: PageVersion['origin']; publishedAt: string; seq: number; baseline: boolean;
  /** UXG-1112-14 — what the history list shows. A marker written before these existed lacks them. */
  title?: string; slug?: string; publishedBy?: string;
  /** ADR 1290 — what a one-change version changed, so pickers can name it. */
  variantOf?: PageVersion['variantOf'];
};
/** ADR 1220 P9 — what the `by_page` projection reads off a version row: every field
 *  `versionMeta` uses, with only the title and slug of the snapshot. */
const VERSION_META_PATHS = ['versionId', 'tenantId', 'orgId', 'pageId', 'version', 'origin', 'publishedAt', 'seq', 'promotionBaseline.experimentId', 'snapshot.title', 'snapshot.slug', 'publishedBy', 'variantOf'] as const;
const versionMeta = (v: PageVersion): VersionMeta => ({
  versionId: v.versionId, tenantId: v.tenantId, orgId: v.orgId, pageId: v.pageId, version: v.version,
  ...(v.origin ? { origin: v.origin } : {}), publishedAt: v.publishedAt, seq: v.seq, baseline: !!v.promotionBaseline,
  title: v.snapshot.title, slug: v.snapshot.slug, publishedBy: v.publishedBy,
  ...(v.variantOf ? { variantOf: v.variantOf } : {}),
});
const isVersionMeta = (m: Record<string, unknown>): m is Record<string, unknown> & VersionMeta =>
  typeof m.versionId === 'string' && typeof m.tenantId === 'string' && typeof m.orgId === 'string' && typeof m.pageId === 'string'
  && typeof m.version === 'number' && typeof m.publishedAt === 'string' && typeof m.baseline === 'boolean';
const versions = new DurableCollection<PageVersion>('cms:pageversion', (v) => v.versionId, undefined, (v) => v.tenantId, versionMeta);
declareCollection('cms:pageversion', { // ADR 1169 P2
  owner: 'cms', description: 'One published snapshot of a CMS page: title, slug, sections, origin, publisher and time', tenantKey: 'indexed', pii: ['publishedBy'], erasure: 'eraser', eraser: 'eraseCmsSubject', retention: { kind: 'permanent', reason: 'the newest 50 non-baseline versions per page are kept; every version of a deleted page is deleted' }, references: [{ field: 'pageId', target: 'entity:record', onDelete: 'cascade' }],
  // ADR 1220 P9 — one page's history, as metadata built from the rows (never the
  // snapshot's sections, never a tenant-index marker).
  indexes: [{ name: 'by_page', fields: ['orgId', 'pageId'], projection: [...VERSION_META_PATHS] }],
});
// ADR 0866 — the index gains `tenantOf` in a deploy, so reads stay on the full scan
// until the hourly reconcile has verified it.
registerTenantIndexAdoption('cms:pageversion', versions);

/** ADR 1220 P9 — a `by_page` projection as metadata; `null` when it lacks what
 *  every entry needs. */
function metaFromProjection(p: Record<string, unknown>): VersionMeta | null {
  const snap = (typeof p.snapshot === 'object' && p.snapshot !== null ? p.snapshot : {}) as { title?: unknown; slug?: unknown };
  const m = {
    versionId: p.versionId, tenantId: p.tenantId, orgId: p.orgId, pageId: p.pageId, version: p.version,
    ...(typeof p.origin === 'string' ? { origin: p.origin } : {}), publishedAt: p.publishedAt, seq: p.seq, baseline: p.promotionBaseline !== undefined,
    ...(typeof snap.title === 'string' ? { title: snap.title } : {}), ...(typeof snap.slug === 'string' ? { slug: snap.slug } : {}),
    ...(typeof p.publishedBy === 'string' ? { publishedBy: p.publishedBy } : {}),
    ...(typeof p.variantOf === 'object' && p.variantOf !== null ? { variantOf: p.variantOf } : {}),
  } as Record<string, unknown>;
  return isVersionMeta(m) && typeof m.seq === 'number' ? (m as unknown as VersionMeta) : null;
}

/** DG-1112-11 — one page's history, newest first, as metadata. Once the tenant
 *  index is verified, through the declared `by_page` index (ADR 1220 P9): the
 *  metadata is read off the version rows themselves, so a tenant-index marker
 *  whose row is gone, or is another tenant's, is never listed. The full scan
 *  before that. */
async function pageVersionMetas(tenantId: string, orgId: string, pageId: string): Promise<VersionMeta[]> {
  if (!(await versions.tenantIndexVerified())) {
    return (await versions.list()).filter((v) => v.tenantId === tenantId && v.orgId === orgId && v.pageId === pageId).map(versionMeta).sort(byNewest);
  }
  const all: VersionMeta[] = [];
  let after: string | undefined;
  do {
    const page = await versions.listByIndexProjected('by_page', { tenantId, equals: [orgId, pageId], limit: 500, ...(after ? { after } : {}) });
    for (const p of page.items) { const m = metaFromProjection(p); if (m) all.push(m); }
    after = page.next;
  } while (after);
  return all.filter((m) => m.tenantId === tenantId && m.orgId === orgId && m.pageId === pageId).sort(byNewest);
}

/** The rows behind `metas`, in order. A marker can outlive its row, so a missing
 *  row is skipped, and a row is kept only when it is still this page's. */
async function versionRows(metas: readonly VersionMeta[]): Promise<PageVersion[]> {
  const out: PageVersion[] = [];
  for (const m of metas) {
    const v = await versions.get(m.versionId);
    if (v && v.tenantId === m.tenantId && v.orgId === m.orgId && v.pageId === m.pageId) out.push(v);
  }
  return out;
}

/** The first of `metas` whose row still exists (`put` writes the marker first, so a
 *  crash can leave a marker with no row, and a projected read does not drop it). */
async function firstRow(metas: readonly VersionMeta[]): Promise<PageVersion | undefined> {
  for (const m of metas) {
    const [row] = await versionRows([m]);
    if (row) return row;
  }
  return undefined;
}

/** Drop the oldest of a page's history beyond MAX_VERSIONS (baselines are kept). The
 *  projection only says whether the page is over the cap; what to delete is decided on
 *  the rows, so a marker with no row can never push out a real snapshot. */
async function capPageVersions(tenantId: string, orgId: string, pageId: string): Promise<void> {
  // ADR 1290 — one-change test versions have their own limit (`captureOneChangeVersion`):
  // a run of publishes must never delete the version a running test serves.
  const metas = (await pageVersionMetas(tenantId, orgId, pageId)).filter((m) => !m.baseline && m.origin !== 'variant');
  if (metas.length <= MAX_VERSIONS) return;
  const rows = (await versionRows(metas)).filter((v) => !v.promotionBaseline && v.origin !== 'variant').sort(byNewest);
  for (const old of rows.slice(MAX_VERSIONS)) await versions.delete(old.versionId);
}

/** Every version row of one tenant (erasure). */
/** Every kept version of an organisation's pages. */
export async function listVersionsForOrg(tenantId: string, orgId: string): Promise<PageVersion[]> {
  return (await tenantVersions(tenantId)).filter((v) => v.orgId === orgId);
}
async function tenantVersions(tenantId: string): Promise<PageVersion[]> {
  if (await versions.tenantIndexVerified()) return versions.listForTenantIndexed(tenantId);
  return (await versions.list()).filter((v) => v.tenantId === tenantId);
}
const MAX_VERSIONS = 50;
let versionSeq = 0;

/** Newest-first by `publishedAt` (RESTART-SAFE — persisted), with the in-process
 *  monotonic `seq` as a same-millisecond tiebreaker only (code-review #3). */
function byNewest(a: { publishedAt: string; seq: number }, b: { publishedAt: string; seq: number }): number {
  if (a.publishedAt !== b.publishedAt) return a.publishedAt < b.publishedAt ? 1 : -1;
  return (b.seq ?? 0) - (a.seq ?? 0);
}

/**
 * Capture a content snapshot. DISTINCT-CONTENT-ONLY (ADR 0206 / ADR 0009
 * correction): skip when the newest snapshot already captures this
 * `page.version` — so submit→publish of unchanged content, or a re-submit
 * without edits, never duplicates a capture. Snapshots are content captures
 * keyed by version, not status events; `publishedBy`/`publishedAt` read as
 * "capturedBy/capturedAt" (field names kept for stored-row + editor-API
 * compatibility).
 */
async function snapshotPage(page: Page, publishedBy: string, origin: 'publish' | 'submit'): Promise<void> {
  // ADR 0836 D4 — page ids are per tenant: without the tenant/org filter, tenant
  // B's publish of a same-id page deduped against (and PROMOTED) tenant A's row.
  const newest = await firstRow((await pageVersionMetas(page.tenantId, page.orgId, page.pageId))
    .filter((x) => x.origin !== 'seed' && x.origin !== 'variant' && x.origin !== 'agent' && !x.baseline)); // ADR 0817: an offer, not a capture; ADR 1290: a test arm; ADR 1368: a way back
  if (newest && newest.version === page.version) {
    // ADR 0593 §C3 (CMSA-11) — dedupe, but PROMOTE. `transitionPage` never
    // bumps `version`, so an approve lands on exactly the row submit captured
    // and this early return is the common publish path, not a corner. A
    // capture-time-only stamp would therefore mark the canonical published
    // snapshot `'submit'` on every gated org and the experiment gate would
    // refuse the ONE version it must allow — the prescribed cure, built
    // literally, is the gate-with-no-exit shape. Promotion is one-way.
    // NOTE (review F8): only `origin` is rewritten. `publishedBy`/`publishedAt`
    // keep naming the SUBMITTER and the submit instant, which is correct under
    // this row's own doc ("they read as capturedBy/capturedAt") — the capture
    // really did happen then, by them. Approver attribution lives on the
    // approval row, which is the record that answers "who let this out".
    if (origin === 'publish' && newest.origin !== 'publish') {
      await versions.put({ ...newest, origin: 'publish' });
    }
    return;
  }
  const v: PageVersion = {
    origin,
    versionId: `pver:${randomUUID()}`,
    tenantId: page.tenantId,
    orgId: page.orgId,
    pageId: page.pageId,
    version: page.version,
    snapshot: { title: page.title, slug: page.slug, sections: page.sections },
    publishedBy,
    publishedAt: nowIso(),
    seq: ++versionSeq,
  };
  await versions.put(v);
  await capPageVersions(page.tenantId, page.orgId, page.pageId);
}

const agentVersionId = (page: Pick<Page, 'tenantId' | 'orgId' | 'pageId'>, runId: string): string =>
  `pver:${createHash('sha256').update(JSON.stringify(['agent', page.tenantId, page.orgId, page.pageId, runId])).digest('hex')}`;

/**
 * ADR 1368 D5 — keep the page as it was before a run's first write to it. The id comes
 * from the run and the page, so a run's later writes, and a replay, find the same row.
 * Until the page carries this run's mark the row is taken again: an attempt that lost
 * its race kept a page somebody has since changed.
 */
async function keepBeforeAgentRun(before: Page, after: Page, runId: string): Promise<void> {
  const stored = new Map(before.sections.map((s) => [s.sectionId, s] as const));
  const writes = after.sections.flatMap((s) => changedPaths(stored.get(s.sectionId), s).map((path) => ({ sectionId: s.sectionId, path })));
  if (writes.length === 0) return;
  const versionId = agentVersionId(before, runId);
  const row = before.sections.some((s) => s.agentEdits?.some((e) => e.runId === runId)) ? await versions.get(versionId) : null;
  const kept = row && row.tenantId === before.tenantId && row.pageId === before.pageId ? row : null;
  const known = kept?.agentRun?.writes ?? [];
  await versions.put({
    ...(kept ?? {
      versionId, origin: 'agent' as const, tenantId: before.tenantId, orgId: before.orgId, pageId: before.pageId, version: before.version,
      snapshot: { title: before.title, slug: before.slug, sections: before.sections },
      publishedBy: runId, publishedAt: nowIso(), seq: ++versionSeq,
    }),
    agentRun: { runId, writes: [...known, ...writes.filter((w) => !known.some((k) => k.sectionId === w.sectionId && k.path === w.path))] },
  });
  if (!kept) await capPageVersions(before.tenantId, before.orgId, before.pageId);
}

/** What undoing one run's work on a page would change. Null when there is nothing to go
 *  back to: no such run, or its kept page has been dropped from the history. */
export async function agentRunChangesOf(tenantId: string, orgId: string, pageId: string, runId: string): Promise<{ agentId?: string; at: string; changes: AgentRunChange[] } | null> {
  const page = await getPage(tenantId, orgId, pageId);
  if (!page) return null;
  const kept = await getVersion(tenantId, orgId, pageId, agentVersionId(page, runId));
  if (!kept?.agentRun) return null;
  const agentId = page.sections.flatMap((s) => s.agentEdits ?? []).find((e) => e.runId === runId)?.agentId;
  return { ...(agentId ? { agentId } : {}), at: kept.publishedAt, changes: agentRunChanges(runId, kept.snapshot.sections, kept.agentRun.writes, page.sections) };
}

/**
 * ADR 0817 — offer a code seed's newer content for a page the seed may no
 * longer overwrite (a person edited or published it). It lands in the page's
 * history as a `'seed'` row the editor can diff and Restore; the page itself
 * is untouched. Idempotent per content: an identical newest offer is not
 * recorded twice.
 */
export async function offerSeedVersion(
  page: Page,
  snapshot: { title: string; sections: Section[] },
  actor: string,
  baseLocale = 'en', // `updatePage`'s default — the locale the seed writes in
): Promise<PageVersion | null> {
  // The page's own write path validates (ADR 0009 content safety, minted
  // `sec:` ids) and Restore copies the snapshot verbatim, so validate here.
  const sections = asStored(() => validateSections(snapshot.sections, baseLocale, page.tenantId));
  // Ids are minted per validation, so compare content without them.
  const content = (ss: readonly Section[]): string => JSON.stringify(ss.map(({ sectionId: _id, ...rest }) => rest));
  const lastOffer = await firstRow((await pageVersionMetas(page.tenantId, page.orgId, page.pageId)).filter((x) => x.origin === 'seed'));
  if (lastOffer && lastOffer.snapshot.title === snapshot.title
    && content(lastOffer.snapshot.sections) === content(sections)) return null;
  const v: PageVersion = {
    origin: 'seed',
    versionId: `pver:${randomUUID()}`,
    tenantId: page.tenantId,
    orgId: page.orgId,
    pageId: page.pageId,
    version: page.version,
    snapshot: { title: snapshot.title, slug: page.slug, sections },
    publishedBy: actor,
    publishedAt: nowIso(),
    seq: ++versionSeq,
  };
  await versions.put(v);
  warnLongTexts({ ...page, title: snapshot.title, sections });
  await capPageVersions(page.tenantId, page.orgId, page.pageId);
  return v;
}

/** ADR 1290 — at most this many one-change test versions per page. */
export const MAX_ONE_CHANGE_VERSIONS = 20;
/** How many sections one page holds. */
export const MAX_PAGE_SECTIONS = MAX.sections;

/**
 * ADR 1290 (EXP-02) — store `sections` (the live page's content with one section's
 * fields changed) as a `'variant'` version, so a test can serve that one change
 * against the live page. Validated like any page write. Section ids are kept, so
 * heat maps and section metrics line up across arms. Over the per-page limit, the
 * oldest one-change versions no test uses (`inUse`) are deleted; when every one is
 * in use, this refuses.
 */
export async function captureOneChangeVersion(
  page: Page,
  sections: unknown,
  change: { sectionId: string; fields: string[] },
  inUse: ReadonlySet<string>,
  actor: string,
  mayDesign: MayDesign | undefined,
): Promise<PageVersion> {
  const clean = await keepingStored(page, [page], () => validateSections(sections, 'en', page.tenantId));
  await assertNotHeld(page.tenantId, collectMediaTokens(clean), collectMediaTokens(page.sections));
  await keepDesign(page.tenantId, page.orgId, page.sections, clean, mayDesign);
  const own = (await versionRows((await pageVersionMetas(page.tenantId, page.orgId, page.pageId)).filter((m) => m.origin === 'variant'))).sort(byNewest);
  if (own.length >= MAX_ONE_CHANGE_VERSIONS) {
    const free = own.filter((v) => !inUse.has(v.versionId)).reverse();
    const excess = own.length - MAX_ONE_CHANGE_VERSIONS + 1;
    if (free.length < excess) {
      throw new OpenwopError('conflict', `This page already has ${MAX_ONE_CHANGE_VERSIONS} one-change versions in tests. Delete or finish a test first.`, 409, { reason: 'too_many_variant_versions', max: MAX_ONE_CHANGE_VERSIONS });
    }
    for (const v of free.slice(0, excess)) await versions.delete(v.versionId);
  }
  const v: PageVersion = {
    origin: 'variant',
    variantOf: { baseVersion: page.version, sectionId: change.sectionId, fields: change.fields },
    versionId: `pver:${randomUUID()}`,
    tenantId: page.tenantId,
    orgId: page.orgId,
    pageId: page.pageId,
    version: page.version,
    snapshot: { title: page.title, slug: page.slug, sections: clean },
    publishedBy: actor,
    publishedAt: nowIso(),
    seq: ++versionSeq,
  };
  await versions.put(v);
  return v;
}

export async function listVersions(tenantId: string, orgId: string, pageId: string): Promise<PageVersion[]> {
  // newest first — createdAt primary (restart-safe), seq tiebreaker
  return versionRows((await pageVersionMetas(tenantId, orgId, pageId)).filter((m) => !m.baseline));
}

/** UXG-1112-14 — a history entry without its sections: what the editor's History
 *  list and the experiment variant picker show. Compare reads the whole row through
 *  `getVersion`. */
export type PageVersionSummary = Pick<PageVersion, 'versionId' | 'tenantId' | 'orgId' | 'pageId' | 'version' | 'publishedAt' | 'publishedBy' | 'origin' | 'seq' | 'variantOf'>
  & { snapshot: { title: string; slug: string } };

/** `listVersions` without the sections, from the index markers. A marker written
 *  before it carried title/slug/publishedBy falls back to its row (and a row that is
 *  gone drops the entry). Since ADR 1220 P9 the metadata is read off the rows, so a
 *  marker whose row write never landed (a crash inside `put`) is no longer listed;
 *  before the tenant index is verified the full scan reads rows too. */
export async function listVersionSummaries(tenantId: string, orgId: string, pageId: string): Promise<PageVersionSummary[]> {
  const out: PageVersionSummary[] = [];
  for (const m of (await pageVersionMetas(tenantId, orgId, pageId)).filter((x) => !x.baseline)) {
    // A one-change version's marker always carries `variantOf`: the kind is newer than it.
    let head: { title: string; slug: string; publishedBy: string } | null =
      typeof m.title === 'string' && typeof m.slug === 'string' && typeof m.publishedBy === 'string'
        ? { title: m.title, slug: m.slug, publishedBy: m.publishedBy } : null;
    if (!head) {
      const [row] = await versionRows([m]);
      if (!row) continue;
      head = { title: row.snapshot.title, slug: row.snapshot.slug, publishedBy: row.publishedBy };
    }
    out.push({
      versionId: m.versionId, tenantId: m.tenantId, orgId: m.orgId, pageId: m.pageId, version: m.version,
      publishedAt: m.publishedAt, publishedBy: head.publishedBy, seq: m.seq, ...(m.origin ? { origin: m.origin } : {}),
      ...(m.variantOf ? { variantOf: m.variantOf } : {}),
      snapshot: { title: head.title, slug: head.slug },
    });
  }
  return out;
}

/** One version row, tenant+org+page IDOR-guarded (ADR 0236 D1 — the experiment
 *  seam reads a variant's snapshot exactly the way restoreVersion does). */
export async function getVersion(tenantId: string, orgId: string, pageId: string, versionId: string): Promise<PageVersion | null> {
  const v = await versions.get(versionId);
  return v && v.tenantId === tenantId && v.orgId === orgId && v.pageId === pageId ? v : null;
}

/** Closed receipts can never publish again, so their capture no longer needs
 * retention. An interrupted cleanup retries on the next receipt reconciliation. */
async function discardClosedPromotionBaselines(page: Page): Promise<void> {
  for (const receipt of Object.values(page.promotionReceipts ?? {})) {
    if ((receipt.phase === 'rolled_back' && !receipt.pendingApproval) || receipt.phase === 'superseded') await versions.delete(receipt.restoreRef);
  }
}

/** Only host promotion code supplies this option; route bodies never do. */
function applyPromotionGuard(page: Page, next: Page, guard: PagePromotionGuard | undefined): void {
  if (!guard) return;
  const receipt = page.promotionReceipts?.[guard.experimentId];
  const approved = receipt?.pendingApproval && receipt.ownedStatus === 'in_review' && page.status === 'published';
  const answered = guard.read && (guard.read.ownedVersion !== receipt?.ownedVersion || guard.read.pendingApproval !== receipt.pendingApproval
    || JSON.stringify(guard.read.askedBy) !== JSON.stringify(receipt.askedBy)); // somebody joined: the review has to name them too
  if (!receipt || answered || receipt.phase !== guard.from || receipt.ownedVersion !== page.version
    || (receipt.ownedStatus !== page.status && !approved)) {
    throw new OpenwopError('conflict', 'The promotion or its page changed before this write.', 409, { reason: 'promotion_changed' });
  }
  const kept = ['finalized', 'rolled_back', 'superseded'].includes(guard.to) ? settled(receipt) : receipt;
  next.promotionReceipts = { ...page.promotionReceipts, [guard.experimentId]: { ...kept, ...(guard.askedBy ? { askedBy: [...guard.askedBy] } : {}),
    phase: guard.to, ownedVersion: next.version, ownedStatus: next.status, ...(guard.pendingApproval === undefined ? {} : { pendingApproval: guard.pendingApproval }) } };
}

/** Pin the original content before changing it. A failed page CAS never lets a
 * retry replace this immutable capture with content it did not originally see. */
export async function preparePagePromotion(
  tenantId: string, orgId: string, pageId: string, experimentId: string, winnerRef: string | null, actor: string,
  operation: 'finalize' | 'rollback',
  /** The person who asks now and everyone behind them. Nobody, when the sweep goes on. */
  askers: readonly string[],
): Promise<Page> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const page = await getPage(tenantId, orgId, pageId);
    if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, {});
    const existing = page.promotionReceipts?.[experimentId];
    if (existing) {
      if (existing.winnerRef !== winnerRef) throw new OpenwopError('conflict', 'The promotion names another winner.', 409, { reason: 'promotion_mismatch' });
      // A restore's primary commit can precede a failed usage-index update.
      if (['restored', 'rollback_restored', 'rolled_back'].includes(existing.phase) && existing.ownedVersion === page.version) await syncPageUsage(page);
      await discardClosedPromotionBaselines(page);
      if (operation === 'finalize' && ['rolling_back', 'rollback_restored', 'rollback_submitted', 'rolled_back', 'superseded'].includes(existing.phase)) {
        throw new OpenwopError('conflict', 'The promotion has been closed.', 409, { reason: 'promotion_rolled_back' });
      }
      const all = [...new Set([...(existing.askedBy ?? []), ...askers])];
      if (!UNDER_WAY[operation].includes(existing.phase) || all.length === (existing.askedBy?.length ?? 0)) return page;
      const joined: Page = { ...page, promotionReceipts: { ...page.promotionReceipts, [experimentId]: { ...existing, askedBy: all } } };
      try {
        await casPage(page, joined);
      } catch (err) {
        if (err instanceof OpenwopError && err.httpStatus === 409) continue;
        throw err;
      }
      return joined;
    }
    const restoreRef = `pver:${createHash('sha256').update(JSON.stringify([tenantId, orgId, pageId, experimentId])).digest('hex')}`;
    const capsule: PageVersion = { versionId: restoreRef, tenantId, orgId, pageId, version: page.version,
      snapshot: { title: page.title, slug: page.slug, sections: page.sections }, publishedBy: actor, publishedAt: nowIso(), seq: ++versionSeq,
      promotionBaseline: { experimentId, wasPublished: page.status === 'published' } };
    await versions.putIfAbsent(capsule);
    const original = await getVersion(tenantId, orgId, pageId, restoreRef);
    if (!original || original.version !== page.version || original.promotionBaseline?.wasPublished !== (page.status === 'published')
      || JSON.stringify(original.snapshot) !== JSON.stringify(capsule.snapshot)) {
      throw new OpenwopError('conflict', 'The page changed before its promotion could be prepared.', 409, { reason: 'promotion_changed' });
    }
    const baselineRef = page.status === 'published'
      ? (await listVersions(tenantId, orgId, pageId)).find((v) => v.origin === 'publish' && v.version === page.version)?.versionId ?? null : null;
    const receipts = { ...page.promotionReceipts };
    for (const [id, prior] of Object.entries(receipts)) {
      if (prior.phase !== 'rolled_back' && prior.phase !== 'superseded') {
        // By hand, two people can ask for one test at once: the second goes on with the first one's receipt.
        const sameTest = id.startsWith('by-hand:') && id.slice(0, id.lastIndexOf(':')) === experimentId.slice(0, experimentId.lastIndexOf(':'));
        if ((prior.phase !== 'finalized' || sameTest) && prior.ownedVersion === page.version) {
          throw new OpenwopError('conflict', 'Another promotion is changing this page.', 409, { reason: 'promotion_in_progress' });
        }
        receipts[id] = { ...settled(prior), phase: 'superseded' };
      }
    }
    const receipt: PagePromotionReceipt = { winnerRef, baselineRef, restoreRef, baselinePublished: page.status === 'published',
      ownedVersion: page.version, ownedStatus: page.status, phase: operation === 'rollback' ? 'rolled_back' : 'prepared',
      ...(operation === 'finalize' && askers.length > 0 ? { askedBy: [...askers] } : {}) };
    try {
      await casPage(page, { ...page, promotionReceipts: { ...receipts, [experimentId]: receipt } });
    } catch (err) {
      if (err instanceof OpenwopError && err.httpStatus === 409) continue;
      throw err;
    }
    const prepared = await getPage(tenantId, orgId, pageId);
    if (!prepared) throw new OpenwopError('not_found', 'Page not found.', 404, {});
    await discardClosedPromotionBaselines(prepared);
    return prepared;
  }
  throw new OpenwopError('conflict', 'The page keeps changing. Retry the promotion.', 409, { reason: 'promotion_changed' });
}

/** Advance evidence only; restore/transition advance it atomically with content. */
export async function advancePagePromotion(
  tenantId: string, orgId: string, pageId: string, guard: PagePromotionGuard,
): Promise<Page> {
  const page = await getPage(tenantId, orgId, pageId);
  if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, {});
  const next = { ...page };
  applyPromotionGuard(page, next, guard);
  await casPage(page, next);
  await discardClosedPromotionBaselines(next);
  return next;
}

/** Restore a past version's content into the page's DRAFT (does not publish). */
export async function restoreVersion(
  tenantId: string,
  orgId: string,
  pageId: string,
  versionId: string,
  actor: string,
  // ADR 0593 CORRECTION (review F5) — WHY the pending review is being closed.
  // The experiment-promote lane calls this FIRST and unconditionally, so by the
  // time its own arm tried to close the row the CAS had already refused and the
  // recorded cause was the generic restore note. The caller that knows the real
  // reason has to supply it, or the governance record says the wrong thing.
  closeReviewNote = 'Closed automatically — a previous version was restored and the page returned to draft.',
  // ADR 0836 D8 — `expectedVersion` pins the restore to the content the editor
  // was looking at (a restore over an edit it never saw is the lost update the
  // page PATCH already refuses). `republishing` is set by the ONE caller that
  // restores and republishes in the same operation (experiment promote): there
  // the page never leaves the public surface from a reader's point of view, and a
  // fire-and-forget `unpublished` racing the `published` could evict a live docs
  // page from the KB.
  opts?: { expectedVersion?: number; republishing?: boolean; promotion?: PagePromotionGuard; mayDesign?: MayDesign},
): Promise<Page | null> {
  const p = await getPage(tenantId, orgId, pageId);
  if (!p) return null;
  if (opts?.expectedVersion !== undefined && p.version !== opts.expectedVersion) {
    throw new OpenwopError(
      'conflict',
      `The page changed since it was loaded (version ${p.version}, expected ${opts.expectedVersion}) — reload before restoring.`,
      409,
      { pageId, currentVersion: p.version, expectedVersion: opts.expectedVersion },
    );
  }
  const v = await versions.get(versionId);
  if (!v || v.pageId !== pageId || v.tenantId !== tenantId || v.orgId !== orgId) {
    throw new OpenwopError('not_found', 'Version not found for this page.', 404, { versionId });
  }
  // ADR 1365 D5 — an experiment swaps between versions that each met the lock when saved.
  if (opts?.republishing === undefined) await keepDesign(tenantId, orgId, p.sections, v.snapshot.sections, opts?.mayDesign);
  const wasLive = p.status === 'published' || p.status === 'archived';
  const next: Page = { ...p, title: v.snapshot.title, sections: v.snapshot.sections, status: 'draft', version: p.version + 1, updatedBy: actor, updatedAt: nowIso() };
  // A restore lands in draft: a pending schedule was set against other content
  // (publish) or a page that is no longer live (unpublish).
  delete next.scheduledPublishAt;
  delete next.scheduledPublishVersion;
  delete next.scheduledPublishBy;
  delete next.scheduledUnpublishAt;
  applyPromotionGuard(p, next, opts?.promotion);
  // Keep what the restore replaces: History holds submitted and published content only, so
  // edits made since would otherwise be gone. Nobody approved them, hence `submit`.
  await snapshotPage(p, actor, 'submit');
  await casPage(p, next);
  if (p.scheduledPublishAt) await dropMarker(scheduledMarkers, tenantId, orgId, pageId);
  if (p.scheduledUnpublishAt) await dropMarker(scheduledUnpublishMarkers, tenantId, orgId, pageId);
  await syncPageUsage(next); // restored sections may reference different assets
  // ADR 0593 D2 (CMSA-2b) — a restore ALWAYS lands the page in `draft`, so a
  // pending review of the pre-restore content is about content that no longer
  // exists. Left open it wedged: approve 409'd stale (correct) but reject
  // 409'd-and-reopened forever, because `transitionPage('reject')` demands
  // `in_review`. Close it and say why; a resubmit mints a fresh, correctly
  // pinned row (that is what the gated experiment-promote lane now does).
  try {
    await rejectPendingApprovalForPage(tenantId, pageId, closeReviewNote, true);
  } catch (err) {
    log.warn('cms pending approval cascade failed', { pageId, error: err instanceof Error ? err.message : String(err) });
  }
  recordCmsAction('restore', next, actor, { restoredVersion: v.version }); // ADR 0204 C1/C5
  // ADR 0836 D8 (G2) — restoring a live page takes it OFF the public surface.
  // It used to do so silently: no `unpublished` event or lifecycle, so derived
  // stores (the docs KB) kept citing a page that now 404s.
  if (wasLive && !opts?.republishing) recordPageUnpublishedByRestore(next);
  return next;
}

/**
 * ADR 1280 D2 (PAG-07) — put a stored version back on a LIVE page in one write: the
 * page never leaves the public site (a restore lands it in draft, which takes it
 * off). The same checks as any change readers see: the publish blockers and the
 * resolved-size cap run before the write, so a version that can no longer be
 * served (a section since made unpublishable, a shared section grown too large)
 * is refused and the live page is untouched. The rolled-back content becomes a new
 * version (history only grows) and is itself kept. A pending review of the
 * pre-rollback content is closed: it is about content no longer on the page.
 *
 * The CALLER decides whether a direct change may reach readers (the routes refuse
 * it under the approval gate, like a direct publish).
 */
export async function rollbackLiveVersion(
  tenantId: string,
  orgId: string,
  pageId: string,
  versionId: string,
  actor: string,
  // `promotion` — the experiment lanes put a version live here too, and may name a baseline capture.
  // `announce` — readers get a test's winner, or the page from before it: that is a publish, and is told as one.
  opts?: { expectedVersion?: number; closeReviewNote?: string; promotion?: PagePromotionGuard; announce?: true },
): Promise<Page | null> {
  const p = await getPage(tenantId, orgId, pageId);
  if (!p) return null;
  if (opts?.expectedVersion !== undefined && p.version !== opts.expectedVersion) {
    throw new OpenwopError(
      'conflict',
      `The page changed since it was loaded (version ${p.version}, expected ${opts.expectedVersion}) — reload before rolling back.`,
      409,
      { pageId, currentVersion: p.version, expectedVersion: opts.expectedVersion },
    );
  }
  if (p.status !== 'published') {
    throw new OpenwopError('conflict', 'Only a live page can be rolled back and stay live. Restore the version into the draft instead.', 409, { pageId, status: p.status, reason: 'not_live' });
  }
  const v = await versions.get(versionId);
  // An internal promotion baseline is not history a person chose (it is hidden from the list).
  if (!v || v.pageId !== pageId || v.tenantId !== tenantId || v.orgId !== orgId || (v.promotionBaseline && !opts?.promotion)) {
    throw new OpenwopError('not_found', 'Version not found for this page.', 404, { versionId });
  }
  return writeLiveContent(p, { title: v.snapshot.title, sections: v.snapshot.sections }, actor, {
    closeReviewNote: opts?.closeReviewNote ?? 'Closed automatically — the live page was rolled back to an earlier version.',
    detail: { restoredVersion: v.version, live: true },
    ...(opts?.promotion ? { promotion: opts.promotion } : {}),
    ...(opts?.announce ? { announce: true as const } : {}),
  });
}

/**
 * The one write that puts new content on a LIVE page and keeps it live: ADR 1280's
 * rollback and ADR 1356's draft publish. The publish blockers and the resolved-size
 * cap run before the write; the content becomes a new version, kept as history; a
 * pending review of the old content is closed; the lifecycle re-fires.
 */
async function writeLiveContent(
  p: Page,
  content: { title: string; sections: Section[] },
  actor: string,
  opts: { closeReviewNote: string; detail: Record<string, unknown>; promotion?: PagePromotionGuard; announce?: true;
    /** A published draft (of this promotion, or of nobody's) answers a rollback that waited for it. */
    ends?: string },
): Promise<Page> {
  const { tenantId, orgId, pageId } = p;
  const now = nowIso();
  const next: Page = { ...p, title: content.title, sections: content.sections, version: p.version + 1, updatedBy: actor, updatedAt: now };
  next.publishedVersion = next.version;
  // A pending scheduled publish was set against other content. A pending unpublish
  // (the end of an embargo) still applies to the live page and stays.
  delete next.scheduledPublishAt;
  delete next.scheduledPublishVersion;
  delete next.scheduledPublishBy;
  await assertNotInRelease(p);
  await assertReadyForReaders(next);
  applyPromotionGuard(p, next, opts.promotion);
  if (opts.ends !== undefined) endHeldRollbacks(next, opts.ends);
  // What this replaces stays in History. A page changed before live edits were kept has no row of it.
  await snapshotPage(p, actor, 'submit');
  await casPage(p, next);
  if (p.scheduledPublishAt) await dropMarker(scheduledMarkers, tenantId, orgId, pageId).catch((err: unknown) => log.warn('cms_marker_drop_failed', { pageId, error: err instanceof Error ? err.message : String(err) }));
  try { await snapshotPage(next, actor, 'publish'); } catch (err) {
    log.error('cms_snapshot_failed_after_commit', { tenantId, pageId, action: 'rollback', error: err instanceof Error ? err.message : String(err) });
  }
  await syncPageUsage(next);
  try {
    await rejectPendingApprovalForPage(tenantId, pageId, opts.closeReviewNote, true);
  } catch (err) {
    log.warn('cms pending approval cascade failed', { pageId, error: err instanceof Error ? err.message : String(err) });
  }
  // The existing `restored` event (a new `host.cms.page.*` type is an operator-catalog
  // change, ADR 0617 D4); `live: true` tells it apart from a restore into the draft.
  recordCmsAction('restore', next, actor, opts.detail);
  if (opts.announce) void emitHostEvent({ type: 'host.cms.page.published', tenantId, payload: { ...eventFacts(next, actor), title: next.title } });
  // Readers' content changed without a transition: re-fire the lifecycle (the live-edit rule).
  void fireCmsPageLifecycle({
    tenantId: next.tenantId, orgId: next.orgId, pageId: next.pageId, slug: next.slug,
    title: next.title, ...(next.collection ? { collection: next.collection } : {}), event: 'published',
  });
  return next;
}

// ── ADR 1366 — the page rows of a release ────────────────────────────────────

/** Mark the page as going live with this release, or (null) take the mark off. */
export async function markForRelease(page: Page, release: Page['release'] | null): Promise<Page> {
  const next: Page = { ...page };
  if (release) next.release = release; else delete next.release;
  await casPage(page, next);
  return next;
}
/** Take this release's lock off a page: it did not go live after all. */
export async function unlockPage(tenantId: string, orgId: string, pageId: string, releaseId: string): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    const cur = await getPage(tenantId, orgId, pageId);
    if (!cur?.release?.locked || cur.release.releaseId !== releaseId) return;
    if (await pages.cas(cur, { ...cur, release: { releaseId } })) return;
  }
  throw new OpenwopError('conflict', 'The page changed while a launch was being undone.', 409, { pageId });
}

/** A draft that is published over the page answers a rollback that waited for it (not one of its own). */
function endHeldRollbacks(next: Page, own?: string): void {
  if (!next.promotionReceipts) return;
  next.promotionReceipts = Object.fromEntries(Object.entries(next.promotionReceipts).map(([id, r]) => [id, r.phase === 'rolling_back' && id !== own ? { ...settled(r), phase: 'superseded' as const } : r]));
}

/**
 * Store one page of a release that has gone live, and everything a publish leaves behind:
 * history, picture use, closed reviews, events. Safe to repeat, so a launch that stopped
 * here is finished by the sweep.
 */
export async function settleReleasePage(item: FrozenItem, replaced: PageContent): Promise<void> {
  const { tenantId, orgId, pageId, releaseId } = item;
  const after = versionAfter(replaced, item);
  let stored: Page | null = null;
  for (let i = 0; i < 8 && !stored; i += 1) {
    const cur = await getPage(tenantId, orgId, pageId);
    if (!cur) return;
    if (cur.release?.releaseId === releaseId && cur.release.locked) {
      const next = pageAfter(cur, item);
      if (item.draftId) endHeldRollbacks(next);
      if (await pages.cas(cur, next)) stored = next;
    } else if (cur.version === after && cur.updatedAt === item.at) {
      stored = cur; // stored by an attempt that stopped before the rest
    } else return; // stored, and changed again since
  }
  if (!stored) throw new OpenwopError('conflict', 'A page of the release kept changing while it was being stored.', 409, { pageId, releaseId });
  if (item.kind !== 'unpublish') {
    try { await snapshotPage(stored, item.by, 'publish'); } catch (err) {
      log.error('cms_snapshot_failed_after_commit', { tenantId, pageId, action: 'release', error: err instanceof Error ? err.message : String(err) });
    }
    await syncPageUsage(stored);
  }
  try {
    await rejectPendingApprovalForPage(tenantId, pageId, 'Closed automatically — the page went live with a release.', true);
  } catch (err) {
    log.warn('cms pending approval cascade failed', { pageId, error: err instanceof Error ? err.message : String(err) });
  }
  recordCmsAction(item.kind === 'unpublish' ? 'unpublish' : 'publish', stored, item.by, { releaseId });
  // The draft has done its job, unless someone wrote more in it since.
  if (item.draftId) {
    try {
      const draft = await getPage(tenantId, orgId, item.draftId);
      if (draft && draft.version === item.draftVersion) await removePublishedDraft(tenantId, orgId, draft, stored);
    } catch (err) {
      log.warn('cms_live_draft_cleanup_failed', { tenantId, pageId: item.draftId, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

// ── ADR 1356 (PAG-07) — draft changes beside the live page ──────────────────

/** Remove a draft whose content is now the live page, alone or with a release (ADR 1366).
 *  Deleting a page deletes its comments, so the draft's threads move to the live page
 *  first; if they cannot, this throws and the draft stays.
 *  Only this draft: one that was opened under its id since, or written in since, stays.
 *  Dynamic import: comments imports THIS module (the `deletePage` cascade's reason). */
async function removePublishedDraft(tenantId: string, orgId: string, draft: Page, live: Page): Promise<void> {
  const { moveThreads } = await import('../comments/commentsService.js');
  for (let i = 0; i < 4; i += 1) {
    const cur = await getPage(tenantId, orgId, draft.pageId);
    if (!cur || !sameDraft(cur, draft)) {
      if (cur) await syncPageUsage(cur); // the removal below cleared it by its id
      return;
    }
    await moveThreads(tenantId, orgId, 'cms_page', draft.pageId, live.pageId, String(live.version));
    await deletePage(tenantId, orgId, draft.pageId, { moveCommentsTo: live, only: draft });
  }
  throw new OpenwopError('conflict', 'The published draft kept changing while it was removed.', 409, { pageId: draft.pageId });
}
const sameDraft = (a: Page, b: Page): boolean =>
  a.createdAt === b.createdAt && a.version === b.version && a.promotes === b.promotes && a.draftBase?.contentDigest === b.draftBase?.contentDigest;

/** The one draft a live page can have: a fixed id, so two "edit as draft" clicks,
 *  or two people, open the SAME draft (the create below is create-only). */
export function liveDraftIdFor(pageId: string): string {
  return `${pageId}~draft`;
}

/** The live content a draft started from. The digest decides (title and sections
 *  are all a draft publishes, so a changed slug, SEO or tag on the live page is not
 *  a conflict); the version is what the refusal names. */
export interface LiveDraftBase { version: number; contentDigest: string }

/** What a page says, whatever its version, tags or address. */
export function contentDigest(of: Pick<Page, 'title' | 'sections'>): string {
  // Through JSON first, so an `undefined` property and an absent one digest alike.
  const content: unknown = JSON.parse(JSON.stringify([of.title, of.sections]));
  return createHash('sha256').update(canonicalJson(content)).digest('hex');
}
function liveDraftBaseOf(live: Page): LiveDraftBase {
  return { version: live.version, contentDigest: contentDigest(live) };
}

function liveMoved(draft: Page, live: Page, baseVersion: number): OpenwopError {
  return new OpenwopError(
    'conflict',
    'The live page changed after this draft was opened. Compare them, then keep the draft or discard it.',
    409,
    { reason: 'live_moved', pageId: draft.pageId, livePageId: live.pageId, baseVersion, liveVersion: live.version },
  );
}

/** Refuse to put a draft over live content its author never saw. */
export function assertLiveUnmoved(draft: Page, live: Page): void {
  if (draft.draftBase && draft.draftBase.contentDigest !== contentDigest(live)) throw liveMoved(draft, live, draft.draftBase.version);
}

/**
 * Keep a draft over live content that changed since it was opened: the draft's base
 * becomes the live version the author was SHOWN (`liveVersion`; a later one is
 * refused again). A new draft version, so a review of the old one cannot approve it.
 */
export async function keepLiveDraft(tenantId: string, orgId: string, draftId: string, actor: string, opts: { liveVersion: number }): Promise<Page | null> {
  const draft = await getPage(tenantId, orgId, draftId);
  if (!draft) return null;
  if (!draft.draftOf) throw new OpenwopError('conflict', 'This page is not a draft of a live page.', 409, { pageId: draftId, reason: 'not_a_draft' });
  if (draft.status !== 'draft') {
    throw new OpenwopError('conflict', 'This draft is in review. Send it back first, then choose which version to keep.', 409, { pageId: draftId, reason: 'draft_in_review', status: draft.status });
  }
  const live = await getPage(tenantId, orgId, draft.draftOf);
  if (!live || live.status !== 'published') {
    throw new OpenwopError('conflict', 'The page these changes are for is no longer live. Publish or restore it first, or discard this draft.', 409, { reason: 'live_page_gone', pageId: draftId, livePageId: draft.draftOf });
  }
  if (live.version !== opts.liveVersion) throw liveMoved(draft, live, opts.liveVersion);
  const next: Page = { ...draft, draftBase: liveDraftBaseOf(live), version: draft.version + 1, updatedBy: actor, updatedAt: nowIso() };
  await casPage(draft, next);
  recordCmsAction('update', next, actor, { draftOf: live.pageId, keptOverLiveVersion: live.version });
  return next;
}

/**
 * Open the draft of changes to a LIVE page: a copy of its title and sections as
 * an ordinary draft page (`draftOf` names the live page), so every editor, the AI
 * section tools, comments and preview links work on it unchanged while visitors
 * keep seeing the live page. Returns the existing draft when there is one.
 * Slug, SEO, navigation and tags stay on the live page and are edited there.
 */
export async function openLiveDraft(tenantId: string, orgId: string, pageId: string, actor: string, proposed?: { title: string; sections: Section[]; promotes: string }): Promise<{ draft: Page; created: boolean }> {
  const live = await getPage(tenantId, orgId, pageId);
  if (!live) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId });
  if (live.draftOf) throw new OpenwopError('conflict', 'This page is already a draft of a live page.', 409, { pageId, reason: 'is_draft', draftOf: live.draftOf });
  if (live.status !== 'published') {
    throw new OpenwopError('conflict', 'Only a live page has a separate draft. Edit this page directly.', 409, { pageId, status: live.status, reason: 'not_live' });
  }
  // A promotion asks for the page its receipt speaks of: one that was answered in the meantime is not asked for again.
  const asks = proposed ? live.promotionReceipts?.[proposed.promotes] : undefined;
  if (proposed && (asks?.ownedVersion !== live.version || (asks.phase === 'finalized' && !asks.pendingApproval))) {
    throw new OpenwopError('conflict', 'The promotion or its page changed before this write.', 409, { reason: 'promotion_changed' });
  }
  const draftId = liveDraftIdFor(pageId);
  const prior = await pages.get(tenantId, draftId);
  if (prior) {
    if (prior.orgId !== orgId || prior.draftOf !== pageId) throw new OpenwopError('conflict', 'That id is already in use.', 409, { pageId: draftId });
    // A promotion and its rollback share a receipt. What is asked for now is what was opened over the page as it is now.
    const current = prior.draftBase?.contentDigest === contentDigest(live);
    if (!proposed || (current && prior.promotes === proposed.promotes && prior.status === 'in_review')) return { draft: prior, created: false };
    if (!current && contentDigest(prior) === contentDigest(live)) { // published already, and not removed yet
      await removePublishedDraft(tenantId, orgId, prior, live);
      return openLiveDraft(tenantId, orgId, pageId, actor, proposed);
    }
    // Somebody's changes are never written over. A draft that already says the same is asked for again.
    if (prior.status !== 'draft' || contentDigest(prior) !== contentDigest(proposed)) {
      throw new OpenwopError('conflict', 'This page has a draft with other changes. Publish or discard that draft first.', 409, { pageId, draftId, reason: 'draft_exists' });
    }
    const draft: Page = { ...prior, promotes: proposed.promotes, draftBase: liveDraftBaseOf(live), updatedBy: actor, updatedAt: nowIso() };
    await casPage(prior, draft);
    return { draft, created: false };
  }
  const existing = await listPages(tenantId, orgId);
  if (existing.length >= MAX.perOrgPages) {
    throw new OpenwopError('validation_error', `This org has the maximum ${MAX.perOrgPages} pages.`, 409, { max: MAX.perOrgPages });
  }
  const ts = nowIso();
  const draft: Page = {
    pageId: draftId,
    tenantId,
    orgId,
    title: proposed?.title ?? live.title,
    // A slug of its own so it never collides with a live address; a draft is never
    // served publicly, so the slug is only a label in the page list.
    slug: uniqueSlug(slugify(`${live.slug}-draft`), new Set(existing.map((x) => x.slug)), 'page'),
    status: 'draft',
    sections: proposed?.sections ?? live.sections,
    ...(proposed ? { promotes: proposed.promotes } : {}),
    ...(live.kind !== undefined ? { kind: live.kind } : {}),
    ...(live.collection !== undefined ? { collection: live.collection } : {}),
    draftOf: pageId,
    draftBase: liveDraftBaseOf(live),
    version: 1,
    createdBy: actor,
    updatedBy: actor,
    createdAt: ts,
    updatedAt: ts,
  };
  try {
    await pages.create(draft);
  } catch (err) {
    if (!(err instanceof OpenwopError && err.code === 'conflict')) throw err;
    const raced = await pages.get(tenantId, draftId);
    if (raced && raced.orgId === orgId && raced.draftOf === pageId && (!proposed || raced.promotes === proposed.promotes)) return { draft: raced, created: false };
    throw err;
  }
  await syncPageUsage(draft);
  recordCmsAction('create', draft, actor, { draftOf: pageId });
  return { draft, created: true };
}

/** What the answer to a promotion's review writes in its receipt, when the receipt still speaks of this page. */
function promotionAnswer(receiptId: string, live: Page, approved: boolean): { promotion?: PagePromotionGuard } {
  const r = live.promotionReceipts?.[receiptId];
  if (!r || r.ownedVersion !== live.version || (r.phase === 'rolled_back' && !r.pendingApproval)) return {};
  const winner = r.phase === 'prepared' || r.phase === 'finalized';
  if (!winner && r.phase !== 'rolling_back' && r.phase !== 'rolled_back') return {};
  return { promotion: { experimentId: receiptId, from: r.phase, to: approved && winner ? 'finalized' : 'rolled_back', pendingApproval: false } };
}
/** A promotion that was turned down is over. The live page was never touched. */
async function closeTurnedDown(tenantId: string, orgId: string, pageId: string, receiptId: string): Promise<void> {
  try {
    const live = await getPage(tenantId, orgId, pageId);
    const { promotion } = live ? promotionAnswer(receiptId, live, false) : {};
    if (promotion) await advancePagePromotion(tenantId, orgId, pageId, promotion);
  } catch (err) {
    log.warn('cms_promotion_close_failed', { tenantId, pageId, error: err instanceof Error ? err.message : String(err) });
  }
}
/** Takes back a promotion's draft. One that a person changed stays, as an ordinary draft of theirs. */
export async function withdrawProposal(tenantId: string, orgId: string, pageId: string, receiptId: string, note: string): Promise<void> {
  const draft = await getPage(tenantId, orgId, liveDraftIdFor(pageId));
  if (draft?.promotes !== receiptId) return;
  if (draft.version === 1) {
    await rejectPendingApprovalForPage(tenantId, draft.pageId, note, true);
    // Only the draft that was read: an edit saved since then is somebody's, and the caller reads again.
    if (!await deletePage(tenantId, orgId, draft.pageId, { only: draft })) throw new OpenwopError('conflict', 'The draft changed while it was taken back.', 409, { reason: 'promotion_changed' });
    return;
  }
  await rejectPendingApprovalForPage(tenantId, draft.pageId, `${note} It had been changed since, so it stays as a draft.`, true);
  const { promotes: _closed, ...own } = draft;
  const theirs: Page = { ...own, status: 'draft', updatedAt: nowIso() };
  await casPage(draft, theirs);
  recordCmsAction('update', theirs, draft.updatedBy, { draftOf: pageId, promotionClosed: true });
}

/**
 * Publish a draft of changes: its title and sections become the live page's new
 * version in one write (the rollback write — blockers, size cap, history, the
 * lifecycle), the live page never leaves the site, and the draft is removed.
 * `expectedVersion` pins the DRAFT (what the publisher or reviewer read).
 * The CALLER decides whether a direct change may reach readers: the route refuses
 * it under the approval gate; the approval handler calls it on approve.
 * `draftKept` on the answer: the changes are live but the draft could not be removed.
 * Publishing it later would write over newer changes to the live page, so say so.
 */
export async function publishLiveDraft(
  tenantId: string,
  orgId: string,
  draftId: string,
  actor: string,
  opts?: { expectedVersion?: number },
): Promise<(Page & { draftKept?: true }) | null> {
  const draft = await getPage(tenantId, orgId, draftId);
  if (!draft) return null;
  if (!draft.draftOf) throw new OpenwopError('conflict', 'This page is not a draft of a live page.', 409, { pageId: draftId, reason: 'not_a_draft' });
  if (opts?.expectedVersion !== undefined && draft.version !== opts.expectedVersion) {
    throw new OpenwopError(
      'conflict',
      `The draft changed since it was read (version ${draft.version}, expected ${opts.expectedVersion}). Re-open it and try again.`,
      409,
      { reason: 'stale_review', pageId: draftId, currentVersion: draft.version, approvedVersion: opts.expectedVersion },
    );
  }
  const live = await getPage(tenantId, orgId, draft.draftOf);
  if (!live || live.status !== 'published') {
    throw new OpenwopError(
      'conflict',
      'The page these changes are for is no longer live. Publish or restore it first, or discard this draft.',
      409,
      { reason: 'live_page_gone', pageId: draftId, livePageId: draft.draftOf, ...(live ? { status: live.status } : {}) },
    );
  }
  assertLiveUnmoved(draft, live);
  // Read again after the live page: a rollback takes the draft back first and then says so on the live page,
  // so either it is gone here, or the write below finds the live page changed.
  const again = await getPage(tenantId, orgId, draftId);
  if (!again) return null;
  if (!sameDraft(again, draft)) throw new OpenwopError('conflict', 'The draft changed while it was published. Re-open it and try again.', 409, { reason: 'stale_review', pageId: draftId, currentVersion: again.version });
  const next = await writeLiveContent(live, { title: draft.title, sections: draft.sections }, actor, {
    closeReviewNote: 'Closed automatically — new changes from a draft were published to the live page.',
    detail: { fromDraft: draftId, live: true },
    ends: draft.promotes ?? '',
    ...(draft.promotes ? { announce: true as const, ...promotionAnswer(draft.promotes, live, true) } : {}),
  });
  // The changes are live; the draft has done its job. Removing it is best-effort
  // and logged: a draft left behind is inert (it never publishes at its own slug).
  try {
    await removePublishedDraft(tenantId, orgId, draft, next);
  } catch (err) {
    log.warn('cms_live_draft_cleanup_failed', { tenantId, pageId: draftId, error: err instanceof Error ? err.message : String(err) });
    if (await getPage(tenantId, orgId, draftId).catch(() => draft)) return { ...next, draftKept: true };
  }
  return next;
}

/** ADR 0836 D8 — the `unpublish` event + lifecycle a restore of a live page owes.
 *  A caller that republishes in the same breath suppresses it (`republishing`). */
function recordPageUnpublishedByRestore(page: Page): void {
  recordCmsAction('unpublish', page, page.updatedBy, { cause: 'restore' });
}

// ── Lifecycle events + audit (ADR 0204 C1/C5) ───────────────────────────────

/** Workflow action → the `host.cms.page.*` lifecycle event it emits (vendor
 *  pattern, `openwop-app.crm.contact-triaged` precedent — schema-legal, no RFC). */
const EVENT_FOR_ACTION: Record<string, string> = {
  submit: 'host.cms.page.submitted',
  approve: 'host.cms.page.published',
  publish: 'host.cms.page.published',
  reject: 'host.cms.page.rejected',
  archive: 'host.cms.page.archived',
  unpublish: 'host.cms.page.unpublished',
  restore: 'host.cms.page.restored',
};

/** ADR 1366 D7 — who changed what, for the edits that announce nothing. Ids and field names,
 *  never content. Best-effort, after the write. */
export function auditCms(action: string, at: { tenantId: string; orgId: string }, resource: string, actor: string, extra: Record<string, unknown> = {}): void {
  try {
    void hostExtStorage()
      .appendAudit({ timestamp: nowIso(), principalId: actor, action: `cms.${action}`, resource, outcome: 'success', payload: { tenantId: at.tenantId, orgId: at.orgId, actor, ...extra } })
      .catch((err: unknown) => log.warn('cms audit append failed', { action, resource, error: err instanceof Error ? err.message : String(err) }));
  } catch { /* storage unwired (unit tests) */ }
}
const AUDITED_FIELDS = ['title', 'slug', 'sections', 'tags', 'kind', 'authorId', 'category', 'docsNav', 'siteNav'] as const;
function changedFields(before: Page, after: Page): string[] {
  return AUDITED_FIELDS.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
}

/**
 * Record a CMS action: an audit row (C5 — `payload.tenantId` is REQUIRED, the
 * tenant-scoped governance read withholds rows without it, fail-closed) and,
 * when the action maps to a lifecycle event, a webhook fan-out through the
 * ONE delivery pipeline (C1). Both best-effort — bookkeeping never fails the
 * write it describes. No section content rides an event or audit row (titles
 * only).
 *
 * CORRECTED (ADR 0668 D2) — this used to read "and never a locale (RFC 0103 §F)".
 * §F's invariant (`spec/v1/localized-content.md:165`) is scoped to a **run event
 * log**; a `host.cms.page.*` host-extension webhook is not one. The claim was also
 * already inaccurate: `setLocalePublishState` passes `{ locale, state }` through
 * `extra`, so the AUDIT row has carried a locale since ADR 0205. A host-ext
 * lifecycle payload may carry the locale it describes; a run event log may not.
 */
const eventFacts = (page: Page, actor: string): Record<string, unknown> => ({ tenantId: page.tenantId, orgId: page.orgId, pageId: page.pageId, slug: page.slug, status: page.status, version: page.version, actor, at: nowIso() });
function recordCmsAction(action: string, page: Page, actor: string, extra?: Record<string, unknown>): void {
  // ADR 1122 P1 — every recorded action follows a durable write: a transition, a
  // restore, a locale flip or a schedule can each change what the page shows publicly.
  schedulePublicAssetResync('cms-page', page.tenantId, page.pageId);
  const at = nowIso();
  const base = { ...eventFacts(page, actor), at, ...extra };
  try {
    void hostExtStorage()
      .appendAudit({ timestamp: at, principalId: actor, action: `cms.${action}`, resource: page.pageId, outcome: 'success', payload: base })
      .catch((err) => log.warn('cms audit append failed', { action, pageId: page.pageId, error: err instanceof Error ? err.message : String(err) }));
  } catch { /* storage unwired (unit tests) */ }
  // ADR 0668 D2 (CMSLWF-15) — releasing a withheld locale is a PUBLISH for the readers
  // of that locale (ADR 0593's own gate comment says so: it "instantly serves overlays
  // that were being held back"), and it emitted on NO lane. It rides the EXISTING kinds
  // rather than minting one, because a new `host.cms.page.*` type is an operator-catalog
  // change under the ADR 0617 D4 parity gate; the `locale` in `extra` is the discriminator.
  const eventType = action === 'locale-publish-state'
    ? (extra?.state === 'published' ? 'host.cms.page.published' : 'host.cms.page.unpublished')
    : EVENT_FOR_ACTION[action];
  if (eventType) {
    void emitHostEvent({ type: eventType, tenantId: page.tenantId, payload: { ...base, title: page.title } });
  }
  // ADR 0392 — the in-process page-lifecycle seam (consumers filter on
  // `collection`; CMS stays ignorant of who cares). Fire only for the publish
  // STATE transitions that move a page in/out of the public surface.
  // ADR 0668 D2 — the lifecycle seam is DELIBERATELY not extended to a locale flip.
  // `CmsPageLifecycleChange` carries no locale (`host/cmsPageLifecycle.ts`), and the one
  // registered consumer DELETES the whole document on `unpublished`
  // (`features/docs/docsKnowledgeService.ts`) — so withholding a single `es` overlay of a
  // docs page would evict a still-published page, English body included, from the docs KB.
  // The KB also flattens BASE `data` only, so a locale flip changes nothing it stores:
  // firing this seam would be pure loss in one direction and a no-op in the other.
  const lifecycle = action === 'locale-publish-state' ? undefined : LIFECYCLE_FOR_ACTION[action];
  if (lifecycle) {
    void fireCmsPageLifecycle({
      tenantId: page.tenantId, orgId: page.orgId, pageId: page.pageId, slug: page.slug,
      title: page.title, ...(page.collection ? { collection: page.collection } : {}), event: lifecycle,
    });
  }
}

/** The lifecycle event a workflow action produces, when it changes public
 *  visibility (ADR 0392). `submit`/`reject` don't move the page in/out of the
 *  public surface, so they don't fire. `restore` DOES when the page was live
 *  (it lands in draft) — ADR 0836 D8 corrected this comment, which said it never
 *  did; `restoreVersion` records the `unpublish` itself in that case. */
const LIFECYCLE_FOR_ACTION: Record<string, 'published' | 'unpublished' | 'archived'> = {
  approve: 'published',
  publish: 'published',
  unpublish: 'unpublished',
  archive: 'archived',
};

// ── Editorial workflow (Phase 2) ────────────────────────────────────────────

export type WorkflowAction = 'submit' | 'approve' | 'reject' | 'publish' | 'archive' | 'unpublish';

/** Legal `from → to` per action; the ROUTE enforces the SCOPE (submit =
 *  workspace:write; the rest = host:members:manage). `unpublish` (and the exit
 *  from `archived`) is how a published/archived page returns to draft to be
 *  edited through the gate again — there is no other path back to draft except
 *  restoreVersion (code-review #1/#5: closes the archived dead-end + gives a
 *  clean re-edit path so live content isn't patched in place). */
const TRANSITIONS: Record<WorkflowAction, { from: PageStatus[]; to: PageStatus }> = {
  // UX_UPGRADE-content R2 (CMS2-M1 fold-in) — `in_review` is a legal FROM state
  // because a resubmit is how an edited in-review page RE-PINS its approval.
  // The version pin refuses to publish content that changed after submit, which
  // is the point; but with submit draft-only there was no way to make the pin
  // catch up, so an admin editing an in-review page (which `routes.ts` allows,
  // deliberately, so a reviewer's requested change can be made) left the page
  // permanently unapprovable — the 409's own remedy, "submit it again", was
  // itself a 409. The only escape was `reject`, which fires a rejection event
  // and audit row against content the reviewer actually wanted.
  submit: { from: ['draft', 'in_review'], to: 'in_review' },
  approve: { from: ['in_review'], to: 'published' },
  reject: { from: ['in_review'], to: 'draft' },
  publish: { from: ['draft', 'in_review'], to: 'published' }, // admin direct-publish
  archive: { from: ['published'], to: 'archived' },
  unpublish: { from: ['published', 'archived'], to: 'draft' }, // back to draft to re-edit
};

/** A `[TODO …]` marker left in content — the seed's convention for "the author
 *  still owes this". Mirrors the browser checklist's ONE `block` rule
 *  (`frontend/react/src/features/cms/publishChecks.ts` `TODO`), pinned by a parity
 *  test. The browser's empty-title rule is deliberately NOT here: server titles
 *  fall back to "Untitled page", so a witness for it could never go red. */
export const TODO_MARKER = /\[TODO\b/i;

function collectStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out));
  else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach((x) => collectStrings(x, out));
  return out;
}

/** A note in what readers would get: which section, which stored language when it is not the
 *  base text, and which shared section when it is written there. `name` is for a sentence. */
export interface NoteBlocker { rule: 'todo'; sectionId: string; name: string; /** A picture nobody has described. */ words?: true; locale?: string; sharedSectionId?: string }
export type PublishBlocker =
  | NoteBlocker
  // DG-1112-5 — the page as readers get it, its shared sections resolved, is over the page limit.
  | { rule: 'too_large'; bytes: number; limit: number };

/** Each note in these words, `[TODO: …]` up to its bracket. */
const notesIn = (v: unknown): string[] => collectStrings(v).flatMap((x) => x.match(new RegExp(`${TODO_MARKER.source}[^\\]]*\\]?`, 'gi')) ?? []);
/** What a section is called in a message: its first title without a note in it, else its type. */
function sectionName(s: Pick<Section, 'type' | 'data'>): string {
  const titles = [s.data.heading, s.data.title, s.data.eyebrow, s.data.label];
  return titles.find((x): x is string => typeof x === 'string' && x.trim() !== '' && !TODO_MARKER.test(x))?.trim().slice(0, 80) ?? s.type;
}

/** ADR 0836 D9, corrected by ADR 1364 — the notes left in these sections, in the base text and
 *  in every stored language readers can get (`servedLocalizationTags`): a stored `pt` is what a
 *  `pt-BR` reader gets, and one that is withheld reaches nobody (releasing it asks again). A
 *  shared-section reference holds nothing here, so a caller that decides whether content may
 *  go live passes RESOLVED sections (`assertReadyForReaders` does). */
export const publishBlockers = (page: Noted, offered?: Offered): NoteBlocker[] => notesOf(page, offered).map((x) => x.at);
type Noted = Pick<Page, 'sections' | 'localePublishState'>;
/** The languages the organisation offers its readers. */
type Offered = Pick<ContentLanguageSettings, 'supportedLocales' | 'baseLocale'>;
const servedTags = (s: Pick<Section, 'localizations'>, page: Pick<Page, 'localePublishState'>, offered: Offered): ReadonlySet<string> =>
  servedLocalizationTags(s.localizations, offered.supportedLocales, withheldLocales(page), offered.baseLocale);
/** The same with the notes themselves. Without `offered`, in every stored language that is not withheld. */
function notesOf(page: Noted, offered?: Offered): Array<{ at: NoteBlocker; notes: string[] }> {
  const withheld = new Set(withheldLocales(page));
  return page.sections.filter((s) => !s.ref).flatMap((s) => {
    const at = (words: unknown, locale?: string): Array<{ at: NoteBlocker; notes: string[] }> => {
      const notes = notesIn(words);
      return notes.length > 0 ? [{ at: { rule: 'todo', sectionId: s.sectionId, name: sectionName(s), ...(locale ? { locale } : {}) }, notes }] : [];
    };
    // A component's design holds no words readers see: its samples are for whoever arranges it.
    const { design: _design, ...data } = s.data;
    const served = offered && servedTags(s, page, offered);
    return [...at(s.type === 'component' ? data : s.data), ...Object.entries(s.localizations ?? {})
      .flatMap(([locale, words]) => ((served ? served.has(locale) : !withheld.has(locale)) ? at(words, locale) : []))];
  });
}
/** How often each note stands in each language. */
export type NoteCounts = ReadonlyMap<string, number>;
const noteKey = (at: NoteBlocker, note: string): string => `${at.locale ?? ''}\n${note}`;
function countNotes(page: Noted, offered: Offered): Map<string, number> {
  const out = new Map<string, number>();
  for (const { at, notes } of notesOf(page, offered)) for (const n of notes) out.set(noteKey(at, n), (out.get(noteKey(at, n)) ?? 0) + 1);
  return out;
}
/** The places whose notes are not all among `had`: another note, or the same one more often. */
export function newNotes(page: Noted, had: NoteCounts, offered: Offered): NoteBlocker[] {
  const now = countNotes(page, offered);
  return notesOf(page, offered).filter(({ at, notes }) => notes.some((n) => (now.get(noteKey(at, n)) ?? 0) > (had.get(noteKey(at, n)) ?? 0))).map((x) => x.at);
}

/** The notes that a change of languages would show: those in a stored language that readers of
 *  these (resolved) sections are served after it and are not served before it. */
function notesReleased(sections: readonly Section[], before: Pick<Page, 'localePublishState'> & { offered: Offered }, after: Pick<Page, 'localePublishState'> & { offered: Offered }): NoteBlocker[] {
  const found = sections.flatMap((s) => {
    const had = servedTags(s, before, before.offered);
    return publishBlockers({ ...after, sections: [s] }, after.offered).filter((b) => b.locale !== undefined && !had.has(b.locale));
  });
  return [...new Map(found.map((b) => [`${b.sectionId}\n${b.locale}`, b])).values()]; // a test's version holds the page's sections again
}

/** The pictures of these (resolved) sections with neither a description nor the word that they are decoration. */
export const undescribedPictures = (sections: readonly Section[]): ReadonlySet<string> =>
  new Set(sections.flatMap((s) => picturesOf(s, HERO_VISUALS).filter(withoutWords).map((p) => p.token)));
/** Such pictures that readers do not see yet. One that is live stays: a page from before this
 *  rule can still be edited and published, and the checks warn about it. */
export function pictureBlockers(sections: readonly Section[], live: ReadonlySet<string>): NoteBlocker[] {
  return sections.filter((s) => picturesOf(s, HERO_VISUALS).some((p) => withoutWords(p) && !live.has(p.token)))
    .map((s) => ({ rule: 'todo' as const, sectionId: s.sectionId, name: sectionName(s), words: true as const }));
}
/** What readers of a page have had from it. */
export interface SeenByReaders {
  /** Undescribed pictures they were shown. `null`: the page was live, and that version is no
   *  longer kept, so nobody can say; such a picture is a warning and not a refusal. */
  pictures: ReadonlySet<string> | null;
  /** The notes they see now, or saw until the promotion that is under way took the page over. */
  notes: NoteCounts;
}
/**
 * Judged by the last PUBLISHED content of the page (or of the page it is a draft of), not by
 * its status today: a page that is taken down, archived, restored or waiting for an approval
 * was still shown with these pictures. A promotion takes the page through a draft on its way,
 * so while one is under way the page as it was before counts too.
 */
export async function seenByReaders(page: Pick<Page, 'tenantId' | 'orgId' | 'pageId' | 'draftOf'>): Promise<SeenByReaders> {
  const { tenantId, orgId } = page;
  const row = await getPage(tenantId, orgId, page.draftOf ?? page.pageId);
  if (!row) return { pictures: new Set(), notes: new Map() };
  const shown: Page[] = row.status === 'published' ? [await resolveSharedRefs(row)] : [];
  const pictured: Section[] = shown.flatMap((p) => p.sections);
  // A picture in a shared section that was on the page counts as it is now: saving that section
  // asked about its new pictures where it was live, and a new name must not keep a page off.
  const show = async (v: PageVersion): Promise<void> => { pictured.push(...(await resolveSharedRefs({ ...row, sections: v.snapshot.sections })).sections); };
  let known = true;
  for (const r of Object.values(row.promotionReceipts ?? {})) {
    if (!r.baselinePublished || r.ownedVersion !== row.version) continue;
    const before = await getVersion(tenantId, orgId, row.pageId, r.restoreRef) ?? (r.baselineRef ? await getVersion(tenantId, orgId, row.pageId, r.baselineRef) : null);
    if (before) { shown.push(await asShown(row, before)); await show(before); } else known = false;
  }
  const notes = new Map<string, number>();
  const offered = await getContentLanguageSettings(tenantId, orgId);
  for (const p of shown) for (const [note, count] of countNotes(p, offered)) notes.set(note, Math.max(count, notes.get(note) ?? 0));
  if (row.status !== 'published' && (row.publishedVersion !== undefined || row.publishedAt !== undefined || row.status === 'archived')) {
    const last = row.publishedVersion === undefined ? undefined : await firstRow((await pageVersionMetas(tenantId, orgId, row.pageId))
      .filter((v) => v.version === row.publishedVersion && v.origin !== 'seed' && v.origin !== 'variant')); // those two hold other content under the page's number
    if (last) await show(last); else known = false;
  }
  return { pictures: known ? undescribedPictures(pictured) : null, notes };
}
/** The words of a kept version as readers had them. A shared section that has changed since is left out: what it says now was not shown with it. */
async function asShown(row: Page, v: PageVersion): Promise<Page> {
  const kept = await Promise.all(v.snapshot.sections.map(async (s) => {
    const shared = s.ref ? await getSharedSection(row.tenantId, row.orgId, s.ref.sharedSectionId) : null;
    return !s.ref || (shared && shared.updatedAt <= v.publishedAt) ? [s] : [];
  }));
  return resolveSharedRefs({ ...row, sections: kept.flat() });
}

const whereOf = (b: NoteBlocker): string => `“${b.name}”${b.sharedSectionId ? ' (shared section)' : ''}${b.locale ? ` in ${b.locale}` : ''}`;
const stillToDo = (blockers: readonly NoteBlocker[]): string => ([
  ['notes to replace in', (b) => !b.words],
  ['pictures to describe, or to mark as decorative, in', (b) => b.words],
] as Array<[string, (b: NoteBlocker) => boolean | undefined]>).flatMap(([what, of]) => {
  const list = blockers.filter(of);
  return list.length > 0 ? [`${what} ${list.map(whereOf).join(', ')}`] : [];
}).join('; ');
// `validation_error` + `details.reason` rather than a new code: a new code is a wire-registry
// change (v2 vendor-namespaces it) for what is one more refusal of the existing shape; the
// reason is what the editor keys on.
const publishBlocked = (message: string, details: Record<string, unknown>, blockers: PublishBlocker[]): OpenwopError =>
  new OpenwopError('validation_error', message, 422, { reason: 'publish_blocked', ...details, blockers });

/**
 * The one gate in front of readers (ADR 0836 D9, ADR 1112 D5). Every road that puts content
 * in front of them calls it: publish, approval, schedule, release, a live edit, a draft or an
 * earlier version going live, and a test variant. It reads the page as readers get it, its
 * shared sections and components resolved:
 *  - a note left in any section or language is refused, and named, unless readers see it already;
 *  - so is a picture that is new to readers and has no description;
 *  - so is a page over the limit. A save measures the stored sections, and each shared
 *    section may hold 850 kB, so a page of references could go out at several MB.
 * `updateSharedSection` asks the same two questions of the live pages an edit there reaches.
 */
export async function assertReadyForReaders(page: Page): Promise<void> {
  const resolved = await resolveSharedRefs(page);
  const offered = await getContentLanguageSettings(page.tenantId, page.orgId);
  if (publishBlockers(resolved, offered).length > 0 || undescribedPictures(resolved.sections).size > 0) {
    const seen = await seenByReaders(page);
    const found = [...newNotes(resolved, seen.notes, offered), ...(seen.pictures ? pictureBlockers(resolved.sections, seen.pictures) : [])];
    if (found.length > 0) throw await notFinished(page, found);
  }
  assertPageFits(page, resolved.sections);
}
/** What would stop this page going to readers today, for a person who is still working on it. */
export async function blockersToday(page: Page): Promise<PublishBlocker[]> {
  try { await assertReadyForReaders(page); return []; } catch (err) {
    const blockers = blockersOf(err);
    if (!blockers) throw err;
    return blockers;
  }
}
/** What a refusal of the gate above found; undefined for any other error. */
export const blockersOf = (err: unknown): PublishBlocker[] | undefined =>
  (err instanceof OpenwopError ? (err.details as { blockers?: PublishBlocker[] } | undefined)?.blockers : undefined);

/** The refusal that names what is left on this page, and the shared section it is in. */
async function notFinished(page: Page, found: readonly NoteBlocker[]): Promise<OpenwopError> {
  const blockers = await namingShared(page, found);
  return publishBlocked(`This page is not finished: ${stillToDo(blockers)}. Finish them, or remove them, before it goes to readers.`, { pageId: page.pageId }, blockers);
}

const namingShared = (page: Page, found: readonly NoteBlocker[]): Promise<NoteBlocker[]> => Promise.all(found.map(async (b) => {
  const ref = page.sections.find((s) => s.sectionId === b.sectionId)?.ref;
  const shared = ref ? await getSharedSection(page.tenantId, page.orgId, ref.sharedSectionId) : null;
  return shared ? { ...b, sharedSectionId: shared.sharedSectionId, name: shared.name } : b;
}));

/** ADR 1377 — a language the organisation adds goes live on every published page at once, with what
 *  is stored in it or in the one it falls back on. So the gate is asked about those words, also in
 *  shared sections and in the versions of a running test. What readers see already is not asked. */
export async function assertLanguagesReady(tenantId: string, orgId: string, before: Offered, after: Offered): Promise<void> {
  const found: Array<{ page: Page; blockers: NoteBlocker[] }> = [];
  for (const page of await listPages(tenantId, orgId)) {
    if (page.status !== 'published') continue;
    const read = { ...page, sections: await deliverableSectionsForPage(page) };
    const { localePublishState } = page;
    const at = localePublishState ? { localePublishState } : {};
    const released = notesReleased((await resolveSharedRefs(read)).sections, { ...at, offered: before }, { ...at, offered: after });
    if (released.length > 0) found.push({ page, blockers: await namingShared(read, released) });
  }
  if (found.length === 0) return;
  throw publishBlocked(
    `This change of languages would show pages that are not finished: ${found.map(({ page, blockers }) => `“${page.title}” (${stillToDo(blockers)})`).join('; ')}. Finish or remove those translations, or withhold them on the pages, first.`,
    // `onlyShared` — nothing on the page itself is unfinished: its editor has no place to fix it.
    { pages: found.map(({ page, blockers }) => ({ title: page.title, slug: page.slug, ...(blockers.every((b) => b.sharedSectionId !== undefined) ? { onlyShared: true } : {}) })) }, found.flatMap((x) => x.blockers),
  );
}

/** `changing` — an edit of a shared section is what brings this live page over the limit. */
function assertPageFits(page: Page, resolved: readonly Section[], changing = false): void {
  const bytes = resolvedPageOversize(page, resolved);
  if (bytes === null) return;
  throw publishBlocked(
    changing
      ? `This change would bring the published page "${page.title}" to ${Math.ceil(bytes / 1000)} kB; a published page is at most ${PAGE_SECTIONS_MAX_BYTES / 1000} kB. Make the shared section smaller, or move it off that page first.`
      : `With its shared sections, this page comes to ${Math.ceil(bytes / 1000)} kB; a published page is at most ${PAGE_SECTIONS_MAX_BYTES / 1000} kB. Replace a large shared section with a smaller one, or move it to its own page.`,
    { pageId: page.pageId, ...(changing ? { pageTitle: page.title } : {}) },
    [{ rule: 'too_large', bytes, limit: PAGE_SECTIONS_MAX_BYTES }],
  );
}

/** An edit of a shared section reaches its live pages at once, so it meets the gate above.
 *  A note that was there before the edit does not stop it: that would lock the way out. */
async function assertSharedEditReady(cur: SharedSection, next: SharedSection): Promise<void> {
  const live = (await listPagesUsingSharedSection(cur.tenantId, cur.orgId, cur.sharedSectionId)).filter((p) => p.status === 'published');
  if (live.length === 0) return;
  const pages = (await Promise.all(live.map((use) => getPage(cur.tenantId, cur.orgId, use.pageId)))).filter((p): p is Page => p !== null);
  const offered = await getContentLanguageSettings(cur.tenantId, cur.orgId);
  const asSection = (s: SharedSection): Section => ({ sectionId: s.sharedSectionId, type: s.type, data: s.data, ...(s.localizations ? { localizations: s.localizations } : {}) });
  // Asked per page: each has its own withheld languages, and releasing one asks again.
  const notes = pages.flatMap((p) => {
    const on = (s: SharedSection): Noted => ({ sections: [asSection(s)], ...(p.localePublishState ? { localePublishState: p.localePublishState } : {}) });
    return newNotes(on(next), countNotes(on(cur), offered), offered);
  });
  const found = [
    ...new Map(notes.map((b) => [b.locale, b])).values(),
    ...pictureBlockers([asSection(next)], undescribedPictures([asSection(cur)])),
  ];
  if (found.length > 0) {
    const blockers = found.map((b) => ({ ...b, sharedSectionId: next.sharedSectionId, name: next.name }));
    throw publishBlocked(`Published pages show this shared section (${live.map((p) => `“${p.title}”`).join(', ')}), and it would not be finished: ${stillToDo(blockers)}. Finish them first.`, { pageId: live[0]!.pageId, pageTitle: live[0]!.title }, blockers);
  }
  for (const page of pages) {
    assertPageFits(page, (await resolveSharedRefs(page, next)).sections, true);
  }
}

/** The size of a page readers would get when it is over the limit, else null. The one rule
 *  behind the publish refusal above and the pre-publish checks (ADR-1316). */
export function resolvedPageOversize(page: { sections: readonly Section[] }, resolved: readonly Section[]): number | null {
  if (!page.sections.some((s) => s.ref || s.type === 'component')) return null;
  const bytes = Buffer.byteLength(JSON.stringify(resolved));
  return bytes > PAGE_SECTIONS_MAX_BYTES ? bytes : null;
}

export async function transitionPage(
  tenantId: string,
  orgId: string,
  pageId: string,
  action: WorkflowAction,
  actor: string,
  // ADR 0593 D3 (CMSA-3 / CMSAWF-3) — OPTIONAL optimistic-concurrency pin, the
  // same shape `updatePage` takes (ADR 0592 §1). The approval handler threads
  // `approval.pageVersion` on the APPROVE arm so the approve-what-you-saw pin is
  // a precondition on the write rather than a check-then-act read: an admin
  // PATCH landing in the window used to publish unseen content under the
  // reviewer's name. Optional on purpose — every other transition lane
  // (submit/reject/publish/unpublish/archive, the sweep, promote) is unchanged.
  opts?: { expectedVersion?: number; promotion?: PagePromotionGuard },
): Promise<Page | null> {
  const p = await getPage(tenantId, orgId, pageId);
  if (!p) return null;
  if (opts?.expectedVersion !== undefined && p.version !== opts.expectedVersion) {
    throw new OpenwopError(
      'conflict',
      `This page changed after it was submitted for review (version ${p.version}, expected ${opts.expectedVersion}). Re-open it, read the current version, and submit it again.`,
      409,
      // `phase: 'transition'` distinguishes this from the handler's pre-CAS
      // staleness read. Same user-facing meaning and the same FE arm, but a
      // witness for the TOCTOU window CANNOT tell the two apart without it —
      // both produce a 409 and leave the row pending, so the test would pass
      // whether or not the precondition exists.
      { reason: 'stale_review', phase: 'transition', pageId, currentVersion: p.version, approvedVersion: opts.expectedVersion },
    );
  }
  const rule = TRANSITIONS[action];
  if (!rule.from.includes(p.status)) {
    throw new OpenwopError('validation_error', `Cannot ${action} a page in status \`${p.status}\`.`, 409, { status: p.status, action });
  }
  // ADR 1356 — a draft of a live page never goes live at its own slug: its
  // changes are published INTO that page (`publishLiveDraft`).
  if (rule.to === 'published' && p.draftOf) {
    throw new OpenwopError('conflict', 'This is a draft of a live page. Publish its changes to that page instead.', 409, { pageId, reason: 'draft_of_live', draftOf: p.draftOf });
  }
  // ADR 1356 correction — a draft over newer live content is refused at SUBMIT, where
  // its author can still choose, not only at the approval that would publish it.
  if (action === 'submit' && p.draftOf) {
    const live = await getPage(tenantId, orgId, p.draftOf);
    if (live) assertLiveUnmoved(p, live);
  }
  if (rule.to === 'published' || action === 'submit') {
    await assertNotInRelease(p);
    const live = p.draftOf ? await getPage(tenantId, orgId, p.draftOf) : null;
    if (live) await assertNotInRelease(live);
  }
  // ADR 0836 D9 — the server half of the pre-publish checklist. Every lane that
  // moves content TO READERS meets it here: the routes, the protocol lane,
  // approval decide, experiment promote, the sweep. NOT `submit`: ADR 0828 keeps
  // submit open with blockers on purpose ("a reviewer can help finish the
  // page"), and the approve that follows is checked here. (The pre-code review's
  // AR-M5 asked for submit too; that would have overturned 0828's product call.)
  if (rule.to === 'published') await assertReadyForReaders(p);
  const next: Page = { ...p, status: rule.to, updatedBy: actor, updatedAt: nowIso() };
  // ADR 0859 D2 — a NEW submission (draft → in_review) opens a new review cycle; a
  // resubmit of an in_review page stays in the cycle it is in (it re-pins that row).
  if (action === 'submit' && p.status === 'draft') next.reviewCycle = (p.reviewCycle ?? 0) + 1;
  if (rule.to === 'published') {
    next.publishedVersion = next.version;
    next.publishedAt = next.updatedAt; // ADR 0391 (a) — the publish instant (blog order + RSS pubDate)
    delete next.scheduledPublishAt; // any publish consumes a pending schedule (ADR 0204 C2)
    delete next.scheduledPublishVersion;
    delete next.scheduledPublishBy;
    // A pending scheduledUnpublishAt deliberately SURVIVES publish — it is the
    // embargo-end half of the pair (ADR 0204 C2b).
  } else if (p.status === 'published' || p.status === 'archived') {
    // Leaving published/archived (manual unpublish, archive) makes a pending
    // unpublish schedule moot — consume the field; the marker self-heals at
    // the next sweep read (the same discipline as the publish lane).
    delete next.scheduledUnpublishAt;
  }
  applyPromotionGuard(p, next, opts?.promotion);
  await casPage(p, next);
  // ADR 0836 D1 — the snapshot is written only once the transition landed. It
  // used to run first, so a lost race could still promote the submit row's
  // `origin` to 'publish' — the marker the experiment gate trusts.
  //
  // The CAS above IS the commit point: the page is published (or in review)
  // from here on. A snapshot failure must therefore not THROW — a caller that
  // compensates on a throw (approval decide reopens its row) would record the
  // opposite of what happened, and the lifecycle event below would be lost.
  // Version history is derived state; a missing capture is logged, not undone.
  try {
    if (rule.to === 'published') {
      await snapshotPage(next, actor, 'publish'); // capture the published snapshot (Phase 3)
    } else if (action === 'submit') {
      // ADR 0206 (B1): capture at submit too, so review-time version compares
      // have the submitted content. snapshotPage dedupes by version, so
      // submit→publish of unchanged content still yields ONE capture (and the
      // publish arm PROMOTES that row's `origin` — ADR 0593 §C3).
      await snapshotPage(next, actor, 'submit');
    }
  } catch (err) {
    log.error('cms_snapshot_failed_after_commit', { tenantId, pageId, action, error: err instanceof Error ? err.message : String(err) });
  }
  recordCmsAction(action, next, actor); // ADR 0204 C1/C5 — event + audit, best-effort
  if (action === 'reject' && p.draftOf && p.promotes) await closeTurnedDown(p.tenantId, p.orgId, p.draftOf, p.promotes);
  return next;
}

// ── Translator locale grants (ADR 0205 D1) ──────────────────────────────────
// A NARROWING filter over an editor's write authority (the ADR 0132
// conversation-scope precedent — narrowing filters live with the feature;
// authority itself stays accessControl's): a member with a grant may edit ONLY
// the granted locales' overlays on draft pages — never base content, page
// chrome (title/slug/tags), section structure, foreign locales, or workflow
// status. No grant ⇒ unchanged full-editor behavior.

export interface CmsLocaleGrant {
  grantId: string; // `${tenantId}:${orgId}:${subject}` — deterministic
  tenantId: string;
  orgId: string;
  /** The member's authenticated subject (User.userId). */
  subject: string;
  locales: string[];
  updatedBy: string;
  updatedAt: string;
}

const localeGrants = new DurableCollection<CmsLocaleGrant>('cms:localegrant', (g) => g.grantId);
declareCollection('cms:localegrant', { // ADR 1169 P2
  owner: 'cms', description: 'A translator grant naming the locales one member may edit in an org, and who last set it', tenantKey: 'id-prefix', pii: ['subject', 'updatedBy'], erasure: 'eraser', eraser: 'eraseCmsSubject', retention: { kind: 'permanent', reason: 'kept until the grant is cleared; deleted when the member is erased' },
});

export async function listLocaleGrants(tenantId: string, orgId: string): Promise<CmsLocaleGrant[]> {
  return (await localeGrants.list()).filter((g) => g.tenantId === tenantId && g.orgId === orgId);
}

export async function getLocaleGrant(tenantId: string, orgId: string, subject: string): Promise<CmsLocaleGrant | null> {
  const g = await localeGrants.get(`${tenantId}:${orgId}:${subject}`);
  return g && g.tenantId === tenantId && g.orgId === orgId ? g : null;
}

/** Set (or, with an empty locale list, remove) a member's translator grant.
 *  ADR 0592 §9 (CMSL-7) — grant locales are validated against the org's
 *  CONFIGURED `supportedLocales`: a grant for an unconfigured locale narrows
 *  a member to overlays no lane delivers (a de-facto lockout that looks like
 *  a working grant), so it 400s at write with the unsupported set named. */
export async function putLocaleGrant(tenantId: string, orgId: string, subject: string, locales: unknown, updatedBy: string): Promise<CmsLocaleGrant | null> {
  if (!Array.isArray(locales)) throw new OpenwopError('validation_error', '`locales` must be an array.', 400, {});
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of locales) {
    const l = String(raw);
    if (!LOCALE_RE.test(l)) throw new OpenwopError('validation_error', `Invalid locale \`${l}\` (expected BCP-47).`, 400, { locale: l });
    if (!seen.has(l)) { seen.add(l); cleaned.push(l); }
  }
  if (cleaned.length > 0) {
    const settings = await getContentLanguageSettings(tenantId, orgId);
    const unsupported = cleaned.filter((l) => !settings.supportedLocales.includes(l));
    if (unsupported.length > 0) {
      throw new OpenwopError(
        'validation_error',
        `These locales are not configured translation locales for this org: [${unsupported.join(', ')}] — add them in language settings first.`,
        400,
        { unsupported, supportedLocales: settings.supportedLocales },
      );
    }
  }
  const grantId = `${tenantId}:${orgId}:${subject}`;
  if (cleaned.length === 0) {
    await localeGrants.delete(grantId);
    return null;
  }
  const row: CmsLocaleGrant = { grantId, tenantId, orgId, subject, locales: cleaned, updatedBy, updatedAt: nowIso() };
  await localeGrants.put(row);
  return row;
}

const stable = (v: unknown): string => JSON.stringify(v ?? null);

/**
 * Enforce the translator narrowing on a page PATCH (ADR 0205 D1): the incoming
 * sections must be IDENTICAL to the stored page except for overlay changes on
 * granted locales. Structure (count/order/ids/types), base `data`, and shared
 * refs are immutable to a locale-scoped member. Throws `forbidden_scope` 403.
 */
export function assertLocaleScopedSectionsPatch(current: Page, incoming: Section[], grantedLocales: readonly string[]): void {
  const deny = (reason: string, details: Record<string, unknown> = {}): never => {
    throw new OpenwopError('forbidden_scope', `Your translator grant is limited to [${grantedLocales.join(', ')}] — ${reason}`, 403, { grantedLocales: [...grantedLocales], ...details });
  };
  if (incoming.length !== current.sections.length) deny('sections cannot be added or removed.');
  const granted = new Set(grantedLocales);
  current.sections.forEach((cur, i) => {
    const next = incoming[i]!;
    if (next.sectionId !== cur.sectionId || next.type !== cur.type) deny('sections cannot be reordered or retyped.', { sectionId: cur.sectionId });
    if (stable(next.ref) !== stable(cur.ref)) deny('shared-section references cannot change.', { sectionId: cur.sectionId });
    if (stable(next.data) !== stable(cur.data)) deny('base content cannot change.', { sectionId: cur.sectionId });
    const locales = new Set([...Object.keys(cur.localizations ?? {}), ...Object.keys(next.localizations ?? {})]);
    for (const locale of locales) {
      if (stable(next.localizations?.[locale]) !== stable(cur.localizations?.[locale]) && !granted.has(locale)) {
        deny(`the \`${locale}\` overlay is outside your grant.`, { sectionId: cur.sectionId, locale });
      }
    }
    // ADR 0592 §3 correction (review F4) — the AI-provenance stamps are part
    // of the per-locale surface this guard protects: without this, a
    // translator granted only `es` could STRIP (or forge) `fr`'s `aiDrafted`
    // stamp with a 200 — laundering the exact signal the human review gate
    // depends on, through the narrowed lane itself (the in-family instance).
    // Their OWN granted locales stay free: editing legitimately clears the
    // stamp there.
    const aiLocales = new Set([...Object.keys(cur.aiDrafted ?? {}), ...Object.keys(next.aiDrafted ?? {})]);
    for (const locale of aiLocales) {
      if (stable(next.aiDrafted?.[locale]) !== stable(cur.aiDrafted?.[locale]) && !granted.has(locale)) {
        deny(`the \`${locale}\` AI-provenance stamp is outside your grant.`, { sectionId: cur.sectionId, locale });
      }
    }
  });
}

// ── Shared sections (ADR 0204 C4, inherit-only v1) ──────────────────────────

/** A reusable section owned by the org — pages reference it (`Section.ref`)
 *  and inherit its content at delivery time. Content is validated/sanitized
 *  exactly like an inline section. */
export interface SharedSection {
  sharedSectionId: string;
  tenantId: string;
  orgId: string;
  name: string;
  type: SectionType;
  data: Record<string, unknown>;
  localizations?: Record<string, Record<string, unknown>>;
  /** ADR 0861 D6 — the same server-owned translation-status stamp as `Section`. */
  sourceDigest?: Record<string, string>;
  version: number;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

const sharedSections = new DurableCollection<SharedSection>('cms:sharedsection', (s) => s.sharedSectionId);
declareCollection('cms:sharedsection', { // ADR 1169 P2
  owner: 'cms', description: 'A reusable CMS section of an org: name, type, data, localizations, version and the creating and last editing users', tenantKey: 'field', pii: ['createdBy', 'updatedBy'], erasure: 'eraser', eraser: 'eraseCmsSubject', retention: { kind: 'permanent', reason: 'kept until a user deletes the shared section' },
});
const MAX_SHARED_SECTIONS = 100;

export async function listSharedSections(tenantId: string, orgId: string): Promise<SharedSection[]> {
  return (await sharedSections.list()).filter((s) => s.tenantId === tenantId && s.orgId === orgId);
}

export async function getSharedSection(tenantId: string, orgId: string, sharedSectionId: string): Promise<SharedSection | null> {
  const s = await sharedSections.get(sharedSectionId);
  return s && s.tenantId === tenantId && s.orgId === orgId ? s : null;
}

export async function createSharedSection(
  tenantId: string,
  orgId: string,
  input: { name: string; type: unknown; data: unknown; localizations?: unknown },
  createdBy: string,
  baseLocale = 'en',
  mayDesign?: MayDesign,
): Promise<SharedSection> {
  const existing = await listSharedSections(tenantId, orgId);
  if (existing.length >= MAX_SHARED_SECTIONS) {
    throw new OpenwopError('validation_error', `This org has the maximum ${MAX_SHARED_SECTIONS} shared sections.`, 409, { max: MAX_SHARED_SECTIONS });
  }
  const type = input.type as SectionType;
  if (!SECTION_TYPES.includes(type)) {
    throw new OpenwopError('validation_error', `type must be one of: ${SECTION_TYPES.join(', ')}`, 400, { type: input.type });
  }
  const d = (typeof input.data === 'object' && input.data !== null ? input.data : {}) as Record<string, unknown>;
  // ADR 0668 D1 — this lane never called `validateSection`, so the ADR 0593 §C9 guard had
  // NEVER run on a shared section, on either axis. `resolveSharedRefs` copies `data` AND
  // `localizations` into every page that references this section, so one poisoned shared
  // section is served everywhere it is used — the same defect as the page lane, wider.
  assertSectionTenant(type, d, tenantId);
  const { name, data, localizations } = await keepingStored({ tenantId, orgId }, existing.map(sharedSays), () => {
    const base = placed('', { type, data: d }, () => buildSectionData(type, d, false));
    return {
      name: cleanContent(input.name, MAX.title, 'name', 'Untitled shared section'), data: base,
      localizations: placed('', { type, localizations: input.localizations as Section['localizations'] }, () => validateLocalizations(type, input.localizations, baseLocale, tenantId, base)),
    };
  });
  const ts = nowIso();
  const row: SharedSection = {
    sharedSectionId: `shsec:${randomUUID()}`,
    tenantId,
    orgId,
    name,
    type,
    data,
    ...(localizations && Object.keys(localizations).length > 0 ? { localizations } : {}),
    version: 1,
    createdBy,
    updatedBy: createdBy,
    createdAt: ts,
    updatedAt: ts,
  };
  const [stamped] = stampSourceDigests(undefined, [{ ...row, sectionId: row.sharedSectionId }]);
  if (stamped?.sourceDigest) row.sourceDigest = stamped.sourceDigest;
  const asSection = { sectionId: row.sharedSectionId, type, data, ...(localizations ? { localizations } : {}) } as Section;
  await assertNotHeld(tenantId, collectMediaTokens([asSection]), []);
  await keepDesign(tenantId, orgId, [], [asSection], mayDesign);
  await sharedSections.put(row);
  auditCms('shared-section-created', row, row.sharedSectionId, createdBy);
  return row;
}

export async function updateSharedSection(
  tenantId: string,
  orgId: string,
  sharedSectionId: string,
  patch: { name?: string; data?: unknown; localizations?: unknown },
  updatedBy: string,
  baseLocale = 'en',
  mayDesign?: MayDesign,
): Promise<SharedSection | null> {
  const cur = await getSharedSection(tenantId, orgId, sharedSectionId);
  if (!cur) return null;
  // Issue 5937 — nothing to change writes nothing: no new version, `updatedAt` or
  // `updatedBy`. The route refuses such a body with a 400; this keeps an
  // in-process caller from recording an edit that did not happen.
  if (patch.name === undefined && patch.data === undefined && patch.localizations === undefined) return cur;
  const read = <T>(words: () => T): Promise<T> => keepingStored(cur, [sharedSays(cur)], words);
  const next: SharedSection = { ...cur, updatedBy, updatedAt: nowIso(), version: cur.version + 1 };
  if (patch.name !== undefined) next.name = await read(() => cleanContent(patch.name, MAX.title, 'name', cur.name));
  if (patch.data !== undefined) {
    const d = (typeof patch.data === 'object' && patch.data !== null ? patch.data : {}) as Record<string, unknown>;
    assertSectionTenant(cur.type, d, tenantId); // ADR 0668 D1 — see createSharedSection
    next.data = await read(() => placed('', { type: cur.type, data: d }, () => buildSectionData(cur.type, d, false)));
  }
  if (patch.localizations !== undefined || (patch.data !== undefined && next.localizations)) {
    // A base edit re-syncs the stored overlays' item states too (ADR 1038 D8).
    const words = patch.localizations !== undefined ? patch.localizations : next.localizations;
    const loc = await read(() => placed('', { type: cur.type, localizations: words as Section['localizations'] }, () => validateLocalizations(cur.type, words, baseLocale, tenantId, next.data)));
    if (loc && Object.keys(loc).length > 0) next.localizations = loc;
    else delete next.localizations;
  }
  await keepDesign(tenantId, orgId, [{ ...cur, sectionId: cur.sharedSectionId } as unknown as Section], [{ ...next, sectionId: cur.sharedSectionId } as unknown as Section], mayDesign);
  // ADR 0861 D6 — the stamp against the stored row (a base edit leaves an unchanged
  // overlay's stamp in place, which is what makes it read `outdated`).
  const [stamped] = stampSourceDigests(
    [{ sectionId: cur.sharedSectionId, ...(cur.localizations ? { localizations: cur.localizations } : {}), ...(cur.sourceDigest ? { sourceDigest: cur.sourceDigest } : {}) }],
    [{ ...next, sectionId: next.sharedSectionId }],
  );
  if (stamped?.sourceDigest) next.sourceDigest = stamped.sourceDigest;
  else delete next.sourceDigest;
  // ADR 1112 Phase E — a published page reads this section at delivery, so there is no publish
  // to catch what an edit does to it. Asked before the edit is stored. Drafts are asked when they publish.
  if (patch.data !== undefined || patch.localizations !== undefined) {
    await assertSharedEditReady(cur, next);
    const pictures = (s: SharedSection): string[] => collectMediaTokens([{ ...s, sectionId: s.sharedSectionId }]);
    await assertNotHeld(tenantId, pictures(next), pictures(cur));
  }
  await sharedSections.put(next);
  await bumpSiteContent(tenantId, orgId, 'shared-section'); // ADR 1370 — no page row is written
  auditCms('shared-section-edited', next, sharedSectionId, updatedBy, { version: next.version });
  // ADR 1122 P1 — the section reaches every published page that uses it, and none of
  // them is written. Resync each, off the write path: the page list is read after this
  // returns, and not at all while grants are off.
  if ((patch.data !== undefined || patch.localizations !== undefined) && publicAssetGrantsActive()) {
    setImmediate(() => {
      listPagesUsingSharedSection(tenantId, orgId, sharedSectionId)
        .then((refs) => { for (const ref of refs) if (ref.status === 'published') schedulePublicAssetResync('cms-page', tenantId, ref.pageId); })
        .catch((err: unknown) => log.warn('cms shared-section asset resync failed', { sharedSectionId, error: err instanceof Error ? err.message : String(err) }));
    });
  }
  return next;
}

/** Pages referencing a shared section — the "impacted pages" list an editor
 *  MUST see before changing shared content (the research-doc acceptance
 *  criterion). Bounded by the per-org page cap. */
/**
 * ADR 0593 §C9 (adversarial review of #3428, F1) — THE sections a reader can
 * actually be served for this page: its own, PLUS every section inside a
 * snapshot bound to a RUNNING experiment.
 *
 * This is the root cause under CMSA-1 and CMSA-10 alike. Every page-set scan in
 * this feature read `page.sections`, and delivery does not always serve
 * `page.sections`: `publicPageBySlug` (ADR 0236 D1) substitutes
 * `version.snapshot.sections` for a visitor on a non-holdout arm, and BOTH
 * `resolveSharedRefs` and `localizePage` then run over the SNAPSHOT. A section
 * dropped from the live page but surviving in a bound snapshot was therefore
 * invisible to `listPagesUsingSharedSection` and to the language-settings
 * scans — while still reaching the public. Proven twice, anonymously, with the
 * gate ON (`test/cms-bound-snapshot-delivery.test.ts`).
 *
 * RUNNING only, deliberately: a draft or stopped experiment serves nobody, and
 * including it would refuse edits that reach no reader — the over-refusal half
 * of the same mistake (§C9 F2). The cost of that choice is that STARTING an
 * experiment enlarges this set, so `startExperiment` re-checks the gate for the
 * same reason it re-checks the snapshot's review stamp.
 *
 * Bounded: ≤1 running experiment per page × `MAX.variants` snapshot reads.
 */
export async function deliverableSectionsForPage(page: Page): Promise<Section[]> {
  const out = [...page.sections];
  // Only a PUBLISHED page has an experiment delivery lane — `publicPageBySlug`
  // reaches the variant path through `getPublishedBySlug`, which is
  // published-only. An in_review page's snapshots serve nobody.
  if (page.status !== 'published') return out;
  const running = await findRunningExperiment(page.tenantId, page.orgId, page.pageId);
  if (!running) return out;
  for (const v of running.variants) {
    if (!v.versionId) continue; // the holdout serves the live page
    const version = await getVersion(page.tenantId, page.orgId, page.pageId, v.versionId);
    if (version) out.push(...version.snapshot.sections);
  }
  return out;
}

/**
 * ADR 1122 P1 — the asset tokens a page makes public right now: none unless it is
 * published, else every picture its readers can reach. That is its own sections with
 * shared sections resolved, a running experiment's variant snapshots, and every
 * locale overlay. A withheld locale's overlays are included too (they are on the
 * row); that over-grants their pictures, a recorded residual, never under-grants.
 */
export async function publicAssetTokensForPage(tenantId: string, pageId: string): Promise<string[]> {
  const page = await pages.get(tenantId, pageId);
  if (!page || page.tenantId !== tenantId || page.status !== 'published') return [];
  const resolved = await resolveSharedRefs(page);
  return collectMediaTokens(await deliverableSectionsForPage(resolved));
}

/** ADR 1122 P1 — a tenant's published pages, for the grant backfill. */
export async function publishedPageRefs(tenantId: string): Promise<Array<{ orgId: string; pageId: string }>> {
  return (await pages.listForTenant(tenantId)).filter((p) => p.tenantId === tenantId && p.status === 'published').map((p) => ({ orgId: p.orgId, pageId: p.pageId }));
}

/** ADR 1367 D4 — the pages that show records of a type, with the fields their settings
 *  name. Drafts, languages, test variants and shared sections all count: each may be, or
 *  become, what a visitor sees. */
export async function pagesShowingType(tenantId: string, typeName: string): Promise<EntityFieldUse[]> {
  const fieldsOf = (sections: ReadonlyArray<{ type: string; data: unknown }>): string[] | null => {
    const found = sections.filter((s) => (s.type === 'entityList' || s.type === 'entityDetail') && (s.data as { typeName?: unknown } | null)?.typeName === typeName);
    if (found.length === 0) return null;
    return found.flatMap(({ data }) => {
      const d = data as Record<string, unknown>;
      const filters = Array.isArray(d.filters) ? d.filters.map((f: { key?: unknown }) => f?.key) : [];
      return [d.titleField, d.bodyField, d.sortKey, d.filterKey, d.imageField, d.linkField, ...(Array.isArray(d.metaFields) ? d.metaFields : []), ...filters]
        .filter((k): k is string => typeof k === 'string' && k !== '');
    });
  };
  const out: EntityFieldUse[] = [];
  for (const p of (await pages.listForTenant(tenantId)).filter((x) => x.tenantId === tenantId)) {
    const fields = fieldsOf([...p.sections, ...(await deliverableSectionsForPage(await resolveSharedRefs(p)))]);
    if (fields) out.push({ orgId: p.orgId, id: p.pageId, title: p.title, fields: [...new Set(fields)] });
  }
  return out;
}

/**
 * ADR 1366 D5 — the pages, and their drafts, that a release in review, approved, timed or
 * launching will put live, with that release. Shared sections and SEO are read when a page is
 * served and move no page version, so the release's own content hash cannot see them change:
 * the live-edit rules ask here instead.
 */
export async function pagesHeldByRelease(tenantId: string, orgId: string): Promise<Map<string, string>> {
  const held = new Map<string, string>();
  for (const r of await committedReleases(tenantId, orgId)) {
    for (const i of r.items) { held.set(i.pageId, r.name); held.set(liveDraftIdFor(i.pageId), r.name); }
  }
  return held;
}

export interface SharedSectionUse { pageId: string; title: string; slug: string; status: PageStatus; scheduledPublishAt?: string; heldBy?: string }
export async function listPagesUsingSharedSection(tenantId: string, orgId: string, sharedSectionId: string): Promise<SharedSectionUse[]> {
  const all = await listPages(tenantId, orgId);
  const out: SharedSectionUse[] = [];
  // What a release will launch counts as well as what the page or its draft says now: a draft
  // edited after the approval still launches the approved words.
  const launching = new Map<string, string>();
  for (const r of await committedReleases(tenantId, orgId)) {
    for (const f of await frozenOf(r)) {
      if (f.kind !== 'unpublish' && f.content.sections.some((s) => s.ref?.sharedSectionId === sharedSectionId)) launching.set(f.pageId, r.name);
    }
  }
  for (const p of all) {
    // §C9 F1 — the DELIVERABLE sections, not merely the live ones.
    const sections = await deliverableSectionsForPage(p);
    const heldBy = launching.get(p.pageId);
    if (heldBy !== undefined || sections.some((s) => s.ref?.sharedSectionId === sharedSectionId)) {
      out.push({ pageId: p.pageId, title: p.title, slug: p.slug, status: p.status, ...(p.scheduledPublishAt ? { scheduledPublishAt: p.scheduledPublishAt } : {}), ...(heldBy !== undefined ? { heldBy } : {}) });
    }
  }
  return out;
}

/**
 * ADR 0836 D6 — the ONE live-tier rule. A write that changes what this page's
 * readers see (now, or when its scheduled publish fires) needs the admin tier
 * (`host:members:manage`), whatever the approval-gate setting. Page PATCH and
 * delete already held this for non-draft pages (ADR 0748); SEO and shared-section
 * content did not, and neither did a SCHEDULED draft — whose SEO row and shared
 * content change without moving the page `version` the schedule is pinned to. `heldBy`: a
 * release in review, approved or timed launches this page (ADR 1366 D5).
 */
export function isLiveTierPage(p: { status: PageStatus; scheduledPublishAt?: string; heldBy?: string | undefined }): boolean {
  return p.status !== 'draft' || Boolean(p.scheduledPublishAt) || p.heldBy !== undefined;
}

/** Delete a shared section — 409 while any page still references it (the
 *  reference would dangle; delivery drops dangling refs but the editor must
 *  clean up deliberately). */
export async function deleteSharedSection(tenantId: string, orgId: string, sharedSectionId: string, actor = 'system:cms'): Promise<boolean> {
  const cur = await getSharedSection(tenantId, orgId, sharedSectionId);
  if (!cur) return false;
  const used = await listPagesUsingSharedSection(tenantId, orgId, sharedSectionId);
  if (used.length > 0) {
    throw new OpenwopError('conflict', `Shared section is referenced by ${used.length} page(s) — detach or remove those sections first.`, 409, { pages: used.map((p) => p.pageId) });
  }
  await sharedSections.delete(sharedSectionId);
  auditCms('shared-section-deleted', cur, sharedSectionId, actor);
  return true;
}

/**
 * Resolve `Section.ref` references into concrete content for DELIVERY (the
 * editor keeps raw refs). A dangling ref (shared section deleted) is DROPPED
 * from delivery — never rendered empty. Type comes from the shared row (the
 * source of truth; the ref section's own `type` is a hint for the editor).
 */
/**
 * ADR 0861 D6 — the page's translation status over the given locales: per section,
 * per locale, plus per-locale counts. A shared-section reference reports the SHARED
 * row's status (its own `localizations` are empty by construction, review M3). An
 * editor-facing read: digests never leave the server, only the verdicts do.
 */
export async function pageTranslationStatus(
  page: Page,
  locales: readonly string[],
): Promise<{ sections: Record<string, Record<string, TranslationStatus>>; counts: Record<string, Record<TranslationStatus, number>> }> {
  const sections: Record<string, Record<string, TranslationStatus>> = {};
  const counts: Record<string, Record<TranslationStatus, number>> = {};
  for (const l of locales) counts[l] = { missing: 0, current: 0, outdated: 0, unknown: 0 };
  for (const sec of page.sections) {
    const source = sec.ref ? await getSharedSection(page.tenantId, page.orgId, sec.ref.sharedSectionId) : sec;
    if (!source || Object.keys(source.data ?? {}).length === 0) continue; // nothing to translate
    const row: Record<string, TranslationStatus> = {};
    for (const l of locales) {
      const st = translationStatus(source, l);
      row[l] = st;
      counts[l]![st] += 1;
    }
    sections[sec.sectionId] = row;
  }
  return { sections, counts };
}

export async function resolveSharedRefs(page: Page, pending?: SharedSection): Promise<Page> {
  if (!page.sections.some((s) => s.ref)) return withComponents(page);
  const resolved: Section[] = [];
  for (const s of page.sections) {
    if (!s.ref) { resolved.push(s); continue; }
    // `pending`: a shared-section edit not yet stored, measured as if it were (ADR 1112 Phase E).
    const shared = pending && pending.sharedSectionId === s.ref.sharedSectionId
      ? pending
      : await getSharedSection(page.tenantId, page.orgId, s.ref.sharedSectionId);
    if (!shared) continue; // dangling — drop from delivery
    resolved.push({
      sectionId: s.sectionId,
      type: shared.type,
      data: shared.data,
      ...(shared.localizations ? { localizations: shared.localizations } : {}),
    });
  }
  return withComponents({ ...page, sections: resolved });
}

/** ADR 1365 D2 — each component section carries the design it names, so every place that
 *  draws a page has it. A version never changes once published. */
async function withComponents(page: Page): Promise<Page> {
  if (!page.sections.some((s) => s.type === 'component')) return page;
  return { ...page, sections: await Promise.all(page.sections.map(async (s) => {
    const design = s.type === 'component' ? await componentDesignOf(page.tenantId, page.orgId, s.data) : null;
    return design ? { ...s, data: { ...s.data, design } } : s;
  })) };
}

// ── Scheduled publishing (ADR 0204 C2) ──────────────────────────────────────

/** The page states in which a publish time may be set or moved. */
export const canSchedulePublish = (p: Pick<Page, 'status'>): boolean => p.status === 'draft' || p.status === 'in_review';
/** The same for an unpublish time: a published page, or one with a publish time pending. */
export const canScheduleUnpublish = (p: Pick<Page, 'status' | 'scheduledPublishAt'>): boolean =>
  p.status === 'published' || (canSchedulePublish(p) && Boolean(p.scheduledPublishAt));

/** Set (or replace) a page's one-shot scheduled publish time. Caller (route)
 *  enforces admin scope + the approval-gate 409; here we validate the page is
 *  in a publishable status and the time parses to the future. */
export async function setScheduledPublish(tenantId: string, orgId: string, pageId: string, atIso: string, actor: string): Promise<Page | null> {
  const p = await getPage(tenantId, orgId, pageId);
  if (!p) return null;
  if (!canSchedulePublish(p)) {
    throw new OpenwopError('validation_error', `Cannot schedule a page in status \`${p.status}\` — only draft/in_review pages can be scheduled.`, 409, { status: p.status });
  }
  const at = Date.parse(atIso);
  if (Number.isNaN(at)) throw new OpenwopError('validation_error', 'Invalid `at` — expected an ISO-8601 timestamp.', 400, { at: atIso });
  if (at <= Date.now()) throw new OpenwopError('validation_error', '`at` must be in the future.', 400, { at: atIso });
  // ADR 0836 D3 — pin the schedule to the content the scheduler is looking at.
  if (p.draftOf) {
    throw new OpenwopError('conflict', 'This is a draft of a live page and cannot be scheduled on its own. Publish its changes to that page instead.', 409, { pageId, reason: 'draft_of_live' });
  }
  await assertNotInRelease(p);
  const next: Page = { ...p, scheduledPublishAt: new Date(at).toISOString(), scheduledPublishVersion: p.version, scheduledPublishBy: actor, updatedBy: actor, updatedAt: nowIso() };
  await casPage(p, next);
  // ADR 0408 — the sweep reads MARKERS, never the page store (see the sweep).
  await dropMarker(scheduledMarkers, tenantId, orgId, pageId); // a legacy bare-pageId row, if any
  await scheduledMarkers.put({ pageId: next.pageId, tenantId, orgId, at: next.scheduledPublishAt ?? '' });
  recordCmsAction('schedule', next, actor, { scheduledPublishAt: next.scheduledPublishAt });
  return next;
}

/** Cancel a pending scheduled publish (or record a sweep skip — `reason`). */
export async function clearScheduledPublish(tenantId: string, orgId: string, pageId: string, actor: string, reason = 'cancelled'): Promise<Page | null> {
  const p = await getPage(tenantId, orgId, pageId);
  if (!p) return null;
  if (!p.scheduledPublishAt) return p;
  const next: Page = { ...p, updatedBy: actor, updatedAt: nowIso() };
  delete next.scheduledPublishAt;
  delete next.scheduledPublishVersion;
  delete next.scheduledPublishBy;
  await casPage(p, next);
  await dropMarker(scheduledMarkers, tenantId, orgId, pageId);
  recordCmsAction('schedule-cleared', next, actor, { reason });
  return next;
}

/** Pages whose scheduled publish time has passed and are still publishable —
 *  the sweep's work list. ADR 0408: reads the tiny `cms:scheduled` MARKER set
 *  (never a page scan — cheaper than the pre-kernel cross-tenant scan);
 *  stale markers (page gone / schedule cleared out-of-band) self-heal here. */
export async function listScheduledDuePages(nowIso_: string): Promise<Page[]> {
  const due = (await scheduledMarkers.list()).filter((m) => m.at <= nowIso_);
  const out: Page[] = [];
  for (const m of due) {
    const p = await getPage(m.tenantId, m.orgId, m.pageId);
    if (p && p.scheduledPublishAt && p.scheduledPublishAt <= nowIso_ && (p.status === 'draft' || p.status === 'in_review')) {
      out.push(p);
    } else {
      await dropMarker(scheduledMarkers, m.tenantId, m.orgId, m.pageId); // self-heal
    }
  }
  return out;
}

// ── Scheduled unpublish (ADR 0204 C2b — embargo end) ────────────────────────

/** Set (or replace) a page's one-shot scheduled UNPUBLISH time. Legal while
 *  the page is `published`, or while a publish schedule is pending (the
 *  embargo pair, in which case the unpublish must be strictly later). The
 *  approval gate deliberately does NOT apply here: the gate protects the
 *  PUBLISH direction (content going public); unpublishing removes content —
 *  the fail-safe direction (Contentful/Sanity likewise leave it ungated). */
export async function setScheduledUnpublish(tenantId: string, orgId: string, pageId: string, atIso: string, actor: string): Promise<Page | null> {
  const p = await getPage(tenantId, orgId, pageId);
  if (!p) return null;
  const pairedWithPendingPublish = canSchedulePublish(p) && Boolean(p.scheduledPublishAt);
  if (!canScheduleUnpublish(p)) {
    throw new OpenwopError('validation_error', `Cannot schedule an unpublish for a page in status \`${p.status}\` — the page must be published, or have a pending scheduled publish.`, 409, { status: p.status });
  }
  const at = Date.parse(atIso);
  if (Number.isNaN(at)) throw new OpenwopError('validation_error', 'Invalid `at` — expected an ISO-8601 timestamp.', 400, { at: atIso });
  if (at <= Date.now()) throw new OpenwopError('validation_error', '`at` must be in the future.', 400, { at: atIso });
  const iso = new Date(at).toISOString();
  if (pairedWithPendingPublish && p.scheduledPublishAt && iso <= p.scheduledPublishAt) {
    throw new OpenwopError('validation_error', 'The unpublish time must be after the scheduled publish time.', 400, { at: iso, scheduledPublishAt: p.scheduledPublishAt });
  }
  const next: Page = { ...p, scheduledUnpublishAt: iso, updatedBy: actor, updatedAt: nowIso() };
  await casPage(p, next);
  await dropMarker(scheduledUnpublishMarkers, tenantId, orgId, pageId); // a legacy bare-pageId row, if any
  await scheduledUnpublishMarkers.put({ pageId: next.pageId, tenantId, orgId, at: iso });
  recordCmsAction('schedule-unpublish', next, actor, { scheduledUnpublishAt: iso });
  return next;
}

/** Cancel a pending scheduled unpublish (or record a sweep skip — `reason`). */
export async function clearScheduledUnpublish(tenantId: string, orgId: string, pageId: string, actor: string, reason = 'cancelled'): Promise<Page | null> {
  const p = await getPage(tenantId, orgId, pageId);
  if (!p) return null;
  if (!p.scheduledUnpublishAt) return p;
  const next: Page = { ...p, updatedBy: actor, updatedAt: nowIso() };
  delete next.scheduledUnpublishAt;
  await casPage(p, next);
  await dropMarker(scheduledUnpublishMarkers, tenantId, orgId, pageId);
  recordCmsAction('schedule-unpublish-cleared', next, actor, { reason });
  return next;
}

/** Pages whose scheduled unpublish time has passed and are still PUBLISHED —
 *  the unpublish lane's work list. The fire guard is `published` ONLY: an
 *  archived page is legal for a MANUAL unpublish but a scheduled one firing
 *  there would yank it to draft as a surprise — such markers self-heal with
 *  the schedule cleared out-of-band (the sweep audits the skip). */
export async function listScheduledDueUnpublishPages(nowIso_: string): Promise<Page[]> {
  const due = (await scheduledUnpublishMarkers.list()).filter((m) => m.at <= nowIso_);
  const out: Page[] = [];
  for (const m of due) {
    const p = await getPage(m.tenantId, m.orgId, m.pageId);
    if (p && p.scheduledUnpublishAt && p.scheduledUnpublishAt <= nowIso_ && p.status === 'published') {
      out.push(p);
    } else if (p && p.scheduledUnpublishAt && p.scheduledUnpublishAt <= nowIso_) {
      // Due but NOT published (e.g. the pair's publish was cancelled and the
      // page never went live): clear BOTH field and marker with an audit —
      // deleting only the marker would strand a forever-"pending" schedule
      // the page still displays and no lane will ever fire.
      // ADR 0836 — now a CAS write, so it can 409; one page must not stop the tick.
      await clearScheduledUnpublish(m.tenantId, m.orgId, m.pageId, 'system:cms-scheduler', 'not-published')
        .catch((err: unknown) => log.warn('cms_unpublish_marker_clear_failed', { pageId: m.pageId, error: err instanceof Error ? err.message : String(err) }));
    } else {
      await dropMarker(scheduledUnpublishMarkers, m.tenantId, m.orgId, m.pageId); // stale marker — self-heal
    }
  }
  return out;
}

/** ADR-1302 — a tenant's pending page schedules (the campaign calendar): the markers only,
 *  never a page scan. The caller filters by client access and reads the page. */
export async function listPageScheduleMarkers(tenantId: string): Promise<Array<ScheduledMarker & { lane: 'publish' | 'unpublish' }>> {
  const prefix = markerKey(tenantId, '');
  const [publish, unpublish] = await Promise.all([scheduledMarkers.listByPrefix(prefix), scheduledUnpublishMarkers.listByPrefix(prefix)]);
  return [...publish.map((m) => ({ ...m, lane: 'publish' as const })), ...unpublish.map((m) => ({ ...m, lane: 'unpublish' as const }))].filter((m) => m.tenantId === tenantId);
}

/** Resolve a slug to a PUBLISHED page, following at most one redirect hop. Drafts
 *  / in-review / archived pages are invisible by slug. */
export async function getPublishedBySlug(tenantId: string, orgId: string, slug: string): Promise<{ page: Page; redirectedFrom?: string } | null> {
  const all = await pagesForVisitors(orgId, await listPages(tenantId, orgId));
  const direct = all.find((p) => p.slug === slug && p.status === 'published');
  // ADR 0204 C4 — the ONE delivery chokepoint resolves shared-section refs
  // (every published read routes through here: cms by-slug, publishing public
  // page, /v1/content, the workflow surface's getPage).
  // ADR 0355 (correction 2026-12-15) — review-only [src_N] markers never reach a reader.
  if (direct) return { page: stripSourceMarkersDeep(await resolveSharedRefs(direct)) };
  const redirect = (await orgRedirects(tenantId, orgId)).filter(isSlugRedirect).find((r) => r.fromSlug === slug);
  if (redirect) {
    const target = all.find((p) => p.slug === redirect.toSlug && p.status === 'published');
    if (target) return { page: stripSourceMarkersDeep(await resolveSharedRefs(target)), redirectedFrom: slug };
  }
  return null;
}

// ── Content language settings + localized delivery (ADR 0064) ───────────────
//
// ADR 0406 Phase 1 (the ADR 0408 parity seam): the settings model + store
// moved to core `host/contentLocales.ts` so cms and entities consume ONE
// locale truth per org. The collection name (`cms:langsettings`) and every
// symbol are unchanged — this re-export keeps all consumers and the wire
// byte-identical; cms remains the management ROUTE surface.
import {
  getContentLanguageSettings,
  getStoredContentLanguageSettings,
  updateContentLanguageSettings,
  __resetContentLocales,
  type ContentLanguageSettings,
} from '../../host/contentLocales.js';
export { getContentLanguageSettings, getStoredContentLanguageSettings, updateContentLanguageSettings, type ContentLanguageSettings };

/** A delivery-shaped section: base+overlay resolved to one locale; `localizations`
 *  stripped (public delivery never exposes other locales). */
export interface DeliverySection {
  sectionId: string;
  type: SectionType;
  data: Record<string, unknown>;
}

/**
 * ADR 0861 D1 — the ONE derivation of a page's withheld locales: every
 * `localePublishState` key held at `'draft'`, configured or not. Delivery,
 * the settings live-edit diff and the editor's preview mirror
 * (`resolvePreviewLocale.ts`) all model the same set.
 */
export function withheldLocales(page: Pick<Page, 'localePublishState'>): string[] {
  return Object.entries(page.localePublishState ?? {}).filter(([, v]) => v === 'draft').map(([l]) => l);
}

/**
 * Resolve a page's sections for delivery in the locale negotiated from
 * `Accept-Language` (RFC 0103 / ADR 0064). When the org has authored no
 * `supportedLocales`, this negotiates to the base and returns base `data` —
 * byte-identical to the non-localized CMS. Returns the page with resolved
 * sections + the locale actually used (for `Content-Language`).
 */
export function localizePage(
  page: Page,
  acceptLanguage: string | undefined | null,
  settings: ContentLanguageSettings,
): { page: Omit<Page, 'sections'> & { sections: DeliverySection[] }; locale: string; served: string[] } {
  // ADR 0205 D2 — a locale explicitly held in `'draft'` is withheld from
  // delivery: it is removed from the negotiable set AND its overlays are
  // stripped before resolution, so requests fall through the existing RFC 0103
  // chain (family → base). Absent state = published (backward compatible).
  //
  // ADR 0861 D1 (CMSL2WF-1) — the withheld set is a property of the PAGE. It was
  // `supportedLocales.filter(draft)`, so a hold only bit while its locale was also
  // configured: a withheld `pt` reached a `pt-BR` reader through the family step
  // the moment `pt` left the org's locales (the ungated narrowing direction).
  const withheld = withheldLocales(page);
  const deliverable = settings.supportedLocales.filter((l) => !withheld.includes(l));
  const supported = [settings.baseLocale, ...deliverable];
  const locale = supported.length > 1
    ? negotiateLocale(acceptLanguage, supported, settings.baseLocale)
    : settings.baseLocale;
  const sections: DeliverySection[] = page.sections.map((s) => {
    let source = s;
    if (withheld.length > 0 && s.localizations) {
      const loc = { ...s.localizations };
      for (const l of withheld) delete loc[l];
      source = { ...s, ...(Object.keys(loc).length > 0 ? { localizations: loc } : {}) };
      if (Object.keys(loc).length === 0) delete source.localizations;
    }
    return {
      sectionId: s.sectionId,
      type: s.type,
      data: resolveSection(source, locale, settings.baseLocale),
    };
  });
  // ADR 0861 D5 — the locales this page actually serves (base first), for the
  // prerender's hreflang. Computed HERE because only this function holds the stored
  // row; the public projection carries no `localePublishState`.
  return { page: { ...page, sections }, locale, served: supported };
}

/** Flip one locale's publish state (ADR 0205 D2). Admin-tier at the route;
 *  only configured supported locales are addressable. */
export async function setLocalePublishState(
  tenantId: string,
  orgId: string,
  pageId: string,
  locale: string,
  state: 'draft' | 'published',
  actor: string,
  // ADR 0861 D2 — runs on THIS read, the one the CAS compares (the ADR 0836
  // `updatePage` shape). The release route's live-edit gate lives here.
  opts?: { authorize?: (current: Page) => Promise<void> },
  // `alsoWithheld` — on the answer only: the languages that went with it (ADR 1377).
): Promise<(Page & { alsoWithheld?: string[] }) | null> {
  const p = await getPage(tenantId, orgId, pageId);
  if (!p) return null;
  if (opts?.authorize) await opts.authorize(p);
  const settings = await getContentLanguageSettings(tenantId, orgId);
  // ADR 0593 §C8 (adversarial review F3) — the "configured locale" precondition
  // applies to the RELEASE direction only. It used to apply to both, and that
  // made the §C2 widening refusal a gate with no PRACTICAL exit: the safe way
  // to add a locale is to withhold it per page FIRST and then release each page
  // through the already-gated publish route — but withholding an unconfigured
  // locale 400'd, and adding it was refused because it was not withheld. A
  // perfect circle, whose only remaining exit was unpublishing every live page
  // that held an overlay. Withholding removes content from delivery, so opening
  // it is the same fail-safe direction `unpublish` and the widening/narrowing
  // split already turn on.
  // ADR 1377 — and to the languages its readers fall back to: `zh` is served where `zh-Hant-TW` is
  // offered, it can be withheld together with `zh-Hant`, and so it can be released.
  if (state === 'published' && !settings.supportedLocales.includes(locale)
    && !servedLocalizationTags({ [locale]: {} }, settings.supportedLocales, [], settings.baseLocale).has(locale)) {
    throw new OpenwopError('validation_error', `\`${locale}\` is not a configured translation locale for this org.`, 400, { locale });
  }
  if (!LOCALE_RE.test(locale) || locale === settings.baseLocale) {
    throw new OpenwopError('validation_error', `\`${locale}\` is not a valid non-base translation locale.`, 400, { locale });
  }
  // ADR 0593 (CMSA-8) — bump the version. This was the ONE page write outside
  // the version discipline, and therefore invisible to the approval pin: a
  // locale could be withheld or released while the page sat `in_review` and the
  // approve would never notice. Low-stakes (admin tier, delivery state rather
  // than content) but it is the same closed world the pin depends on, so it
  // joins it rather than being an exception a later reader has to rediscover.
  const next: Page = { ...p, updatedBy: actor, updatedAt: nowIso(), version: p.version + 1 };
  const map = { ...(p.localePublishState ?? {}) };
  if (state === 'published') delete map[locale]; // absent = published (compat)
  else map[locale] = 'draft';
  if (Object.keys(map).length > 0) next.localePublishState = map;
  else delete next.localePublishState;
  // ADR 1377 — the gate left this language out while it was withheld, so it is asked now, about
  // the words its readers get: they can be stored under `pt`, or in a version of a running test.
  // Only about those: what else is on the live page is not this action's to refuse.
  const alsoWithheld: string[] = [];
  if (p.status === 'published') {
    const read = { ...next, sections: await deliverableSectionsForPage(next) };
    const { sections } = await resolveSharedRefs(read);
    const shown = (): NoteBlocker[] => notesReleased(sections, { ...p, offered: settings }, { ...next, offered: settings });
    if (state === 'published') {
      const found = shown();
      if (found.length > 0) throw await notFinished(read, found);
    } else {
      // Withholding is never refused: it is how a wrong text is taken down at once. Without
      // `zh-Hant` a `zh-Hant-TW` reader gets what is under `zh`, so a `zh` with a note goes too.
      for (let more = shown(); more.length > 0; more = shown()) {
        for (const { locale: l } of more) if (l && !alsoWithheld.includes(l)) alsoWithheld.push(l);
        next.localePublishState = { ...map, ...Object.fromEntries(alsoWithheld.map((l) => [l, 'draft' as const])) };
      }
    }
  }
  // ADR 0836 D3 — admin tier (the route requires `host:members:manage`), so a
  // pending scheduled publish follows this version rather than dying at fire time.
  if (next.scheduledPublishAt) next.scheduledPublishVersion = next.version;
  await casPage(p, next);
  // ADR 1370 — the lifecycle seam deliberately stays silent for a language flip (it
  // would evict the page from the docs KB), so the page cache is told here.
  if (next.status === 'published') await bumpSiteContent(tenantId, orgId, 'locale');
  recordCmsAction('locale-publish-state', next, actor, { locale, state, ...(alsoWithheld.length > 0 ? { alsoWithheld } : {}) });
  return alsoWithheld.length > 0 ? { ...next, alsoWithheld } : next;
}

// ── Test-only reset ─────────────────────────────────────────────────────────
export async function __resetCms(): Promise<void> {
  await pages.__clear();
  await versions.__clear();
  await redirects.__clear();
  await __resetContentLocales();
  await sharedSections.__clear();
  await localeGrants.__clear();
}

/** R3 (UX_UPGRADE-content known-open) — subject erasure over the KERNEL-adapted
 *  page store (the legacy `cms:page` collection is read-dark; an eraser writing
 *  it would touch rows nothing reads — which is why this lives HERE, beside the
 *  adapter, not in a module with its own store handles). Anonymize-not-delete
 *  for org content; the subject's OWN locale grant is DELETED (an anonymized
 *  grant would still grant, to nobody auditable). */
export const ERASED_SUBJECT = 'erased:subject';

/** DG-1112-6 / RI-1112-1 — the page with every locale overlay put back through
 *  `restoreItemStates` against its base, or null when none changes. The test is the
 *  integrity gauge's own (`integrityGauge.ts` `staleItemOverlays`), so a repaired page
 *  stops counting. Only base-owned item states move (ADR 1038 D8, ADR 1112 D6); no
 *  translated text changes, so each overlay's source digest is kept as stored. */
export function realignPageOverlays(page: Page): { next: Page; overlays: number } | null {
  let overlays = 0;
  const sections = page.sections.map((s) => {
    if (!s.localizations) return s;
    const base = typeof s.data === 'object' && s.data !== null ? s.data : {};
    let changed = false;
    const localizations: Record<string, Record<string, unknown>> = {};
    for (const [locale, overlay] of Object.entries(s.localizations)) {
      const fixed = typeof overlay === 'object' && overlay !== null ? restoreItemStates(base, overlay, s.type) : overlay;
      if (JSON.stringify(fixed) !== JSON.stringify(overlay)) { changed = true; overlays += 1; }
      localizations[locale] = fixed;
    }
    return changed ? { ...s, localizations } : s;
  });
  return overlays > 0 ? { next: { ...page, sections }, overlays } : null;
}

export interface OverlayRealignReport {
  pages: number;
  stalePages: number;
  staleOverlays: number;
  realigned: number;
  /** Pages the stored-row validator refuses; the author's next save repairs them. */
  invalid: number;
  /** Pages that changed twice under the job; the next boot retries them. */
  conflicts: number;
  truncatedTenants: number;
  invalidPageIds: string[];
}

/** Is the person one of those who asked for a promotion or a rollback of this page that is still under way? */
const askedFor = (p: Page, hit: (v: unknown) => boolean): boolean => Object.values(p.promotionReceipts ?? {}).some((r) => r.askedBy?.some(hit));

/** DG-1112-6 — one pass over every tenant's pages. `report` counts and writes nothing;
 *  `apply` CASes each stale page (same version and author, like the erasure rewrite),
 *  retrying once on a concurrent edit. */
export async function realignStoredOverlays(mode: 'report' | 'apply', perTenantCap = 10_000): Promise<OverlayRealignReport> {
  const { pages: listed, truncatedTenants } = await listAllPagesForIntegrityGauge(perTenantCap);
  const r: OverlayRealignReport = { pages: listed.length, stalePages: 0, staleOverlays: 0, realigned: 0, invalid: 0, conflicts: 0, truncatedTenants, invalidPageIds: [] };
  for (const page of listed) {
    const fix = realignPageOverlays(page);
    if (!fix) continue;
    r.stalePages += 1;
    r.staleOverlays += fix.overlays;
    if (mode === 'report') continue;
    for (let attempt = 0; ; attempt += 1) {
      const cur = await getPage(page.tenantId, page.orgId, page.pageId);
      const next = cur ? realignPageOverlays(cur)?.next : undefined;
      if (!cur || !next) break; // deleted, or already repaired by a save
      try {
        await casPage(cur, next);
        r.realigned += 1;
        break;
      } catch (err) {
        if (err instanceof OpenwopError && err.code === 'conflict') {
          if (attempt === 0) continue;
          r.conflicts += 1;
        } else if (err instanceof OpenwopError && err.code === 'validation_error') {
          r.invalid += 1;
          r.invalidPageIds.push(page.pageId);
        } else {
          throw err;
        }
        break;
      }
    }
  }
  return r;
}

export async function eraseCmsSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!subjectKey) return { rowsTouched: 0 };
  // ADR 0592 §8 — match every subject-key FORM (raw `alice` + scoped
  // `user:alice`): the DSAR entry point accepts either, while cms rows store
  // the raw principal (the approvals eraser's subjectKeyForms discipline; a
  // scoped-vs-raw mismatch used to no-op silently).
  const { forms } = subjectKeyForms(subjectKey);
  const hit = (v: unknown): boolean => typeof v === 'string' && forms.has(v);
  let touched = 0;
  // ADR 0836 D1 — the list is a whole-tenant snapshot, so a plain `put` reverted
  // any edit (or schedule change) made since it was taken. Re-read and CAS each
  // page; one retry absorbs a concurrent edit, a second miss is a real error.
  const redact = (p: Page): Page | null => {
    let next: Page | null = null;
    if (hit(p.authorId)) next = { ...(next ?? p), authorId: ERASED_SUBJECT };
    if (hit(p.createdBy)) next = { ...(next ?? p), createdBy: ERASED_SUBJECT };
    if (hit(p.updatedBy)) next = { ...(next ?? p), updatedBy: ERASED_SUBJECT };
    if (hit(p.scheduledPublishBy)) next = { ...(next ?? p), scheduledPublishBy: ERASED_SUBJECT };
    // The mark of the approvals, because these ids go into one: an erased asker names nobody and the request stays somebody's.
    if (askedFor(p, hit)) next = { ...(next ?? p), promotionReceipts: Object.fromEntries(Object.entries(p.promotionReceipts ?? {}).map(([id, r]) => [id,
      r.askedBy ? { ...r, askedBy: [...new Set(r.askedBy.map((s) => (hit(s) ? ERASED_SUBJECT_SENTINEL : s)))] } : r])) };
    const marks = eraseAcceptedBy(p.sections, hit, ERASED_SUBJECT); // ADR 1368 D4
    if (marks) next = { ...(next ?? p), sections: marks };
    if (p.importedFrom && hit(p.importedFrom.confirmedBy)) next = { ...(next ?? p), importedFrom: { ...p.importedFrom, confirmedBy: ERASED_SUBJECT } };
    return next;
  };
  for (const listed of await pages.listForTenant(tenantId)) {
    if (listed.tenantId !== tenantId || !redact(listed)) continue;
    for (let attempt = 0; ; attempt += 1) {
      const p = await getPage(tenantId, listed.orgId, listed.pageId);
      const next = p ? redact(p) : null;
      if (!p || !next) break;
      try {
        await casPage(p, next, { throughLock: true }); // the lock is kept: `redact` spreads the row
        touched += 1;
        break;
      } catch (err) {
        if (attempt === 0 && err instanceof OpenwopError && err.code === 'conflict') continue;
        throw err;
      }
    }
  }
  for (const v of await tenantVersions(tenantId)) {
    const marks = eraseAcceptedBy(v.snapshot.sections, hit, ERASED_SUBJECT); // ADR 1368 D4 — a kept version holds the marks too
    if (!marks && !hit(v.publishedBy)) continue;
    await versions.put({ ...v, ...(marks ? { snapshot: { ...v.snapshot, sections: marks } } : {}), ...(hit(v.publishedBy) ? { publishedBy: ERASED_SUBJECT } : {}) });
    touched += 1;
  }
  for (const g of await localeGrants.list()) {
    if (g.tenantId !== tenantId) continue;
    if (hit(g.subject)) { await localeGrants.delete(g.grantId); touched += 1; continue; }

    if (hit(g.updatedBy)) { await localeGrants.put({ ...g, updatedBy: ERASED_SUBJECT }); touched += 1; }
  }
  // ADR 0592 §8 (CMSL-4) — the two stores the eraser NEVER enumerated:
  // shared-section attribution and the per-org language-settings operator
  // attribution (anonymize-not-delete, same as pages).
  for (const s of await sharedSections.list()) {
    if (s.tenantId !== tenantId) continue;
    let next: SharedSection | null = null;
    if (hit(s.createdBy)) next = { ...(next ?? s), createdBy: ERASED_SUBJECT };
    if (hit(s.updatedBy)) next = { ...(next ?? s), updatedBy: ERASED_SUBJECT };
    if (next) { await sharedSections.put(next); touched += 1; }
  }
  touched += await eraseContentLanguageSettingsSubject(tenantId, forms, ERASED_SUBJECT);
  // ADR 0592 §8 (CMSLWF-9) — page-experiment creator attribution (cms-owned
  // sibling store; call-time import keeps the module edge cycle-safe).
  touched += await erasePageExperimentSubject(tenantId, forms, ERASED_SUBJECT);
  touched += await eraseReleaseSubject(tenantId, hit, ERASED_SUBJECT); // ADR 1366
  touched += await deleteProposalsWhere(tenantId, (p) => hit(p.userId)); // ADR 1368 D3
  touched += await eraseComponentSubject(tenantId, hit, ERASED_SUBJECT); // ADR 1365
  touched += await eraseRedirectSubject(tenantId, forms, ERASED_SUBJECT); // ADR-1315 — who added a path redirect
  log.info('cms_subject_erased', { tenantId, rows: touched });
  return { rowsTouched: touched };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseCmsSubject`, matched the SAME
 * way (`subjectKeyForms`, the tenant's pages, versions, grants and shared
 * sections). Pages and shared sections are the org's published site, so what
 * comes back is the person's ATTRIBUTION on them, not the content:
 *  - `cmsPagesAttributed`: pages the person is byline author of, created or last
 *    updated: id, title, slug, status, kind and times, plus which of the three
 *    roles are theirs; the other roles' ids become `other-participant`;
 *    `acceptedSuggestions` says the page, or the version, holds a suggestion they accepted;
 *    `askedForPromotion` says they asked for a promotion or rollback of the page that still waits;
 *  - `cmsVersionsPublished`: page versions the person published (id, page,
 *    version, time), without the snapshot;
 *  - `cmsSharedSections`: shared sections they created or last updated (id,
 *    name, type, times), without the section data;
 *  - `cmsComponents`: components they created, last changed or published a version of
 *    (ADR 1365), without the design;
 *  - `cmsSuggestedChanges`: changes the assistant suggested to them (ADR 1368): the page,
 *    the summary and times, without the page text;
 *  - `cmsLocaleGrants`: their own translator grants (org, locales); a grant
 *    someone else set has `updatedBy` masked. Grants the person SET for someone
 *    else are left out: that row describes the other member.
 *  - `cmsLanguageSettings`: the per-org content-language settings the person
 *    last changed (org, locales, time, `updatedBy`) — ADR 1227 P2: the eraser
 *    re-attributes this `updatedBy`, so the export shows it first.
 *  - `cmsRedirects`: the path redirects they added (ADR-1315).
 * Left out: page sections and localizations, and page-experiment attribution.
 * Read only.
 */
export async function exportCmsSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const hit = (v: unknown): boolean => typeof v === 'string' && forms.has(v);
  const mask = (v: string | undefined): string | undefined => (v === undefined || hit(v) ? v : 'other-participant');
  const pageRows: unknown[] = [];
  for (const p of await pages.listForTenant(tenantId)) {
    if (p.tenantId !== tenantId) continue;
    if (!hit(p.authorId) && !hit(p.createdBy) && !hit(p.updatedBy) && !hit(p.scheduledPublishBy) && !hit(p.importedFrom?.confirmedBy) && !askedFor(p, hit) && !acceptedAnyOf(p.sections, hit)) continue;
    pageRows.push({
      pageId: p.pageId, orgId: p.orgId, title: p.title, slug: p.slug, status: p.status, kind: p.kind ?? 'page',
      createdAt: p.createdAt, updatedAt: p.updatedAt,
      ...(p.authorId !== undefined ? { authorId: mask(p.authorId) } : {}),
      createdBy: mask(p.createdBy), updatedBy: mask(p.updatedBy),
      ...(p.scheduledPublishBy !== undefined ? { scheduledPublishBy: mask(p.scheduledPublishBy) } : {}),
      ...(acceptedAnyOf(p.sections, hit) ? { acceptedSuggestions: true } : {}),
      ...(askedFor(p, hit) ? { askedForPromotion: true } : {}),
      ...(p.importedFrom ? { importedFrom: { ...p.importedFrom, confirmedBy: mask(p.importedFrom.confirmedBy) } } : {}),
    });
  }
  const versionRows = (await tenantVersions(tenantId))
    .filter((v) => v.tenantId === tenantId && (hit(v.publishedBy) || acceptedAnyOf(v.snapshot.sections, hit)))
    .map((v) => ({ versionId: v.versionId, pageId: v.pageId, orgId: v.orgId, version: v.version, publishedBy: mask(v.publishedBy), ...(acceptedAnyOf(v.snapshot.sections, hit) ? { acceptedSuggestions: true } : {}), publishedAt: v.publishedAt }));
  const sectionRows = (await sharedSections.list())
    .filter((s) => s.tenantId === tenantId && (hit(s.createdBy) || hit(s.updatedBy)))
    .map((s) => ({ sharedSectionId: s.sharedSectionId, orgId: s.orgId, name: s.name, type: s.type, createdBy: mask(s.createdBy), updatedBy: mask(s.updatedBy), createdAt: s.createdAt, updatedAt: s.updatedAt }));
  const grantRows = (await localeGrants.list())
    .filter((g) => g.tenantId === tenantId && hit(g.subject))
    .map((g) => ({ orgId: g.orgId, subject: g.subject, locales: g.locales, updatedBy: mask(g.updatedBy), updatedAt: g.updatedAt }));
  const languageRows = (await contentLanguageSettingsUpdatedBy(tenantId, forms))
    .map((l) => ({ orgId: l.orgId, baseLocale: l.baseLocale, supportedLocales: l.supportedLocales, autoTranslateOnPublish: l.autoTranslateOnPublish, updatedBy: l.updatedBy, updatedAt: l.updatedAt }));
  const componentRows = await componentsOfSubject(tenantId, hit, mask);
  const proposalRows = await proposalsOfSubject(tenantId, hit);
  const releaseRows = (await releasesOfSubject(tenantId, hit)).map((r) => ({
    releaseId: r.releaseId, orgId: r.orgId, name: r.name, state: r.state, createdAt: r.createdAt, updatedAt: r.updatedAt,
    createdBy: mask(r.createdBy), updatedBy: mask(r.updatedBy),
    ...(r.submittedBy ? { submittedBy: mask(r.submittedBy) } : {}), ...(r.publishedBy ? { publishedBy: mask(r.publishedBy) } : {}),
  }));
  const redirectRows = await listRedirectsForSubjectExport(tenantId, forms);
  return {
    ...(redirectRows.length ? { cmsRedirects: redirectRows } : {}),
    ...(pageRows.length ? { cmsPagesAttributed: pageRows } : {}),
    ...(versionRows.length ? { cmsVersionsPublished: versionRows } : {}),
    ...(sectionRows.length ? { cmsSharedSections: sectionRows } : {}),
    ...(componentRows.length ? { cmsComponents: componentRows } : {}),
    ...(proposalRows.length ? { cmsSuggestedChanges: proposalRows } : {}),
    ...(grantRows.length ? { cmsLocaleGrants: grantRows } : {}),
    ...(languageRows.length ? { cmsLanguageSettings: languageRows } : {}),
    ...(releaseRows.length ? { cmsReleases: releaseRows } : {}),
  };
}

/** ADR 1227 P5 (PRV-7) — the CMS rows only this module can read, for the
 *  business export: every kept page version (through `tenantVersions`, which
 *  falls back to the full scan until the tenant index is verified), the reusable
 *  sections and the translator grants. The two unindexed stores are narrowed in the
 *  database to rows naming the tenant, then matched exactly. Read only. */
export async function exportCmsServiceRows(tenantId: string): Promise<{ pageVersions: PageVersion[]; sharedSections: SharedSection[]; localeGrants: CmsLocaleGrant[] }> {
  if (!tenantId) return { pageVersions: [], sharedSections: [], localeGrants: [] };
  return {
    pageVersions: (await tenantVersions(tenantId)).filter((v) => v.tenantId === tenantId),
    sharedSections: await sharedSections.listContainingText(tenantId, (x) => x.tenantId === tenantId),
    localeGrants: await localeGrants.listContainingText(tenantId, (g) => g.tenantId === tenantId),
  };
}

