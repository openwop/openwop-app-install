/**
 * Knowledge Base / RAG (host-extension product feature — ADR 0011).
 *
 * Gates on useFeatureAccess('kb'). An org picker drives a collection list; a
 * selected collection shows a semantic-search box (ranked chunks with scores +
 * citations) and an ingest form (paste text — the Media-asset-token source is
 * API-supported too). Retrieval rides the host vector store + the deterministic
 * embedder; grounded answers are a workflow step, so the UI surfaces retrieval.
 *
 * ── Read honesty (ADR 0583 / KB-UX-1, KB-UX-2, KB-UX-4) ────────────────────
 *
 * Every read on this page used to have exactly two renderable states where it
 * has three, and in each case the missing state borrowed the meaning of a state
 * that had not happened:
 *
 *  - **Search** (`KB-UX-1`). `runSearch` toasted and returned WITHOUT clearing
 *    `hits`. After a successful empty search it re-rendered the instructional
 *    "No matches — add documents, or try a different question"; after a
 *    successful non-empty one it left the PREVIOUS query's hits on screen under
 *    the new query. A toast is not a state: it expires, and the false claim
 *    stays. `search` is now `idle | searching | results | failed`, `noMatches`
 *    is reachable ONLY from a resolved empty response, and failure gets a
 *    `StateCard announce` + Retry.
 *
 *  - **Reindex** (`KB-UX-2`). `runToCompletion` returns on ANY non-`running`
 *    status and `start` then fired `toast.success('Reindex complete')`
 *    unconditionally — so `failed`, `cancelled` and `paused` all reported
 *    success and the `reindexFailed` string was unreachable from a job that
 *    reports failure. The terminal status is now branched.
 *
 *  - **Orgs / collections / documents** (`KB-UX-4`). A failed list read left
 *    `null` — the same value as "not read yet" — so the page rendered a
 *    skeleton with NO terminal condition and no retry anywhere. Orgs now ride
 *    the shared `useOrgSelection` + `ui/OrgSelectionState` (64/67 adopters),
 *    whose docstring names this exact bug; collections and documents get the
 *    same failed/empty/loading split with their own retry.
 *
 * The trap in the cure, which this repo has reintroduced three times: a retry
 * that clears the failure flag while STALE EMPTY DATA remains re-renders the
 * false-empty state for one frame. So every retry here clears the DATA and the
 * flag together, and `__tests__/readHonesty.test.tsx` asserts the DOM BETWEEN
 * the click and the settle.
 *
 * ── The reindex is a COLLECTION-WIDE WRITE LOCK (KBX-1…KBX-7, 2026-09-03) ───
 *
 * The 2026-08 pass graded the reindex on what it says when it ENDS. The
 * 2026-09-03 pass graded what OWNS it while it runs, and found the page lying in
 * six directions at once. The shape of the fix, stated once here because it
 * touches half this file:
 *
 *  1. **The job is page state, not panel state** (`KBX-5`). While a job is
 *     `running` or `paused`, `assertNoLiveReindex` 409s `ingestDocument`,
 *     `deleteDocument` and `upsertDocument` for the whole collection — so the
 *     ingest card, the upload field, the URL field, the media importer, both
 *     Delete buttons AND the Drive-sync runner three blocks down are all
 *     guaranteed to fail. They are now disabled and EXPLAINED rather than
 *     enabled and rejected. `useReindexJob` owns the job for the page; the panel
 *     is one consumer of it.
 *  2. **The copy describes the mechanism the app HAS** (`KBX-1`). `reindexHint`
 *     promised the rebuild ran "in the background" in all four locales while a
 *     `for` loop in this tab drove it. ADR 0643 D1b makes that promise true —
 *     a scheduler-driven drain on a ten-minute cadence — so the copy is written
 *     for that end state, and the tab is described for what it then is: the
 *     interactive fast path, not the owner.
 *  3. **A frozen job is not painted as a live one** (`KBX-3`). Nothing polled
 *     and `updatedAt` was rendered nowhere, so the screen for a healthy in-flight
 *     reindex and the screen for one abandoned three days ago were pixel
 *     identical. The panel now polls, stamps the last update, and has a distinct
 *     NOT-ADVANCING state (`DESIGN.md` §4.6 `stale` row).
 *  4. **A stranded `running` job has a non-destructive exit** (`KBX-2`). Resume
 *     was gated on `paused` although `resume()` is status-agnostic, so the only
 *     control a stranded job offered was Cancel — i.e. "discard the entire
 *     staged rebuild". Both statuses now offer Continue/Resume, and Cancel is
 *     confirmed and named for what it destroys (`KBX-7`).
 *  5. **The pause is announced** (`KBX-6`). `reportTerminal` suppresses the
 *     `paused` toast because the Notice is on screen persistently — but that
 *     Notice had no `announce`, and `ui/Notice.tsx` documents at length that a
 *     region mounted with its text already inside announces nothing. So the one
 *     ending that was deliberately not toasted was also the one nobody could
 *     hear.
 *  6. **A failure is words, not a wire diagnostic** (`KBX-4`). See
 *     `kbUiHelpers.kbActionError`.
 */
import { Button } from '../../ui/Button.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { refsForExactProviders, useStoredCredentialRefs } from '../../byok/lib/useStoredCredentialRefs.js';
import { StoredCredentialField } from '../../byok/components/StoredCredentialField.js';
import { Link, useSearchParams } from 'react-router-dom';
import { onAuthChange } from '../../client/config.js';
import { useTranslation } from 'react-i18next';
import { formatDateTime, formatNumber, formatRelativeTime } from '../../i18n/format.js';
import { PageHeader } from '../../ui/PageHeader.js';

import { confirm } from '../../ui/confirm.js';import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { announce } from '../../ui/announce.js';
import { DeepLinkMissNotice, isDeepLinkMiss } from '../../ui/DeepLinkMissNotice.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { KnowledgeSyncPanel } from '../knowledge-sync/KnowledgeSyncPanel.js';
import { toast } from '../../ui/toast.js';
import { InfoTip } from '../../ui/InfoTip.js';
import { ViewToggle, useViewMode } from '../../ui/ViewToggle.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { OrgSelectionState } from '../../ui/OrgSelectionState.js';
import { ArrowLeftIcon, BoxesIcon, DatabaseIcon, FileTextIcon, LockIcon, PlusIcon, RotateCwIcon, SearchIcon, TrashIcon } from '../../ui/icons/index.js';
import { KbUploadQueue } from './KbUploadQueue.js';
import {
  createCollection,
  deleteCollection,
  deleteDocument, refreshDocument,
  ingestText,
  ingestUrl,
  ingestMediaCollection,
  setEnrichmentMode,
  setReranker,
  type RerankerKind,
  listCollections,
  getQuality,
  type CollectionQuality,
  listDocuments,
  getDocument,
  listOrgs,
  search,
  updateDocumentLabels, bulkUpdateDocumentLabels,
  type BulkLabelChange, type BulkLabelResult,
  type KbCollection,
  type KbDocument,
  type KbDocumentDetail,
  type Org,
  setRetrievalMode, setEmbedderMode,
  type RetrievalMode,
  type EmbedderMode,
  type EnrichmentMode,
  type SearchHit,
  startReindex, drainReindex, cancelReindex, getReindexJob,
  type EmbeddingProvider, type ReindexJob,
  setCollectionAccess, setCollectionBrands, setDocumentAccess, setDocumentBrands,
} from './kbClient.js';
import { deleteCollectionError, kbActionError, focusFirst } from './kbUiHelpers.js';
import { useKbOrgAccess } from './useKbOrgAccess.js';
// ADR 0398 P2 — read the tenant's media collections for the "add source" picker (kb→media read).
import { listCollections as listMediaCollections, type MediaCollection } from '../media/mediaClient.js';
import { DocumentCard, DocumentRow, type LabelControls } from './KbViews.js';
import { DocumentFacets, FolderField, LabelChips, TagFields } from './DocumentLabelFields.js';
import { BulkLabelsDialog, EditLabelsDialog } from './DocumentLabelDialogs.js';
import { CoverageCheck } from './CoverageCheck.js';
import { LibrarySearch } from './LibrarySearch.js';
import { DocumentStructurePanel } from './DocumentStructurePanel.js';
import { DocumentUsedIn, citingCount, useBriefUse } from './DocumentUsedIn.js';
import { AccessAndBrands, type AccessTarget } from './AccessAndBrands.js';
import { DateChips, DatesAttention } from './DocumentDates.js';
import { CitedPassageCard, MarkedText, passageParam, useCitedPassage } from './CitedPassage.js';
import {
  LABEL_LIMITS, NO_FACETS, draftHasProblem, draftOf, filterFrom, labelsFrom, matchesFilter, optionsIn,
  type DocumentLabels, type FacetChoice, type LabelChange,
} from './documentLabels.js';

// Bound the default-open DOM cost of a large doc (grade-code DL-P-1): render a
// preview and reveal the rest on demand. Ingest caps text at 400k chars, so the
// expanded worst case is still bounded.
const DOC_PREVIEW_CHARS = 40_000;
function truncateAtBoundary(text: string, n: number): string {
  if (text.length <= n) return text;
  const slice = text.slice(0, n);
  const lastWs = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf(' '));
  return `${slice.slice(0, lastWs > n * 0.8 ? lastWs : n)}…`;
}

/** KNO-05 — a search passage's place in its document (headings, page) and a
 *  button that opens the document. Draws nothing it was not told: no headings
 *  and no page means no line, never "Page 0". */
export function HitSource({ hit, canOpen, onOpen }: { hit: SearchHit; canOpen: boolean; onOpen: () => void }) {
  const { t } = useTranslation('kb');
  const headings = (hit.headingPath ?? []).map((h) => h.trim()).filter(Boolean);
  const page = typeof hit.pageNumber === 'number' && hit.pageNumber >= 1 ? Math.floor(hit.pageNumber) : null;
  if (headings.length === 0 && page === null && !canOpen) return null;
  return (
    <div className="u-flex u-gap-2 u-items-center u-flex-wrap u-fs-12 muted" data-testid="kb-hit-source">
      {headings.length > 0 ? <span>{t('hitSection', { path: headings.join(' › ') })}</span> : null}
      {page !== null ? <span>{t('hitPage', { page })}</span> : null}
      {canOpen ? <button type="button" className="inline-link u-fs-12" onClick={onOpen} aria-label={t('hitOpenAria', { title: hit.title })}>{t('hitOpen')}</button> : null}
    </div>
  );
}

/** The document reader body — plain-text child (React-escaped; no innerHTML), with
 *  a preview/show-full toggle. Keyed on the doc id by the caller so `showFull`
 *  resets on doc switch (DL-P-1 / architect review). */
function DocReader({ text, mark }: { text: string; mark?: { start: number; end: number } | null }): JSX.Element {
  const { t } = useTranslation('kb');
  const [showFull, setShowFull] = useState(false);
  // KNO-06 — a cited passage is marked in the text; a mark past the preview shows it all.
  const valid = mark && mark.start >= 0 && mark.end > mark.start && mark.end <= text.length ? mark : null;
  const truncated = !showFull && !valid && text.length > DOC_PREVIEW_CHARS;
  return (
    <>
      <div className="kbase-doc-reader">{valid ? <MarkedText text={text} start={valid.start} end={valid.end} /> : truncated ? truncateAtBoundary(text, DOC_PREVIEW_CHARS) : text}</div>
      {truncated ? (
        <Button variant="secondary" size="sm" className="u-justify-start" onClick={() => setShowFull(true)}>
          {t('showFullDocument', { n: formatNumber(text.length) })}
        </Button>
      ) : null}
    </>
  );
}

/** How often the page re-reads a live reindex job it is not itself draining
 *  (`KBX-3`). Nothing polled before, so a job that stopped advancing rendered
 *  identically to one that never had. */
const REINDEX_POLL_MS = 10_000;
/**
 * How long a `running` job may go without its `updatedAt` moving before the UI
 * stops calling it live (`KBX-3`).
 *
 * This is deliberately FAR below ADR 0643 D1a's `REINDEX_LEASE_MS` (30 min, the
 * backend's own self-heal). The two answer different questions: the lease asks
 * "may this job keep blocking writes?", the UI asks "should I still be telling
 * the operator this is progressing?". A drain batch that takes two minutes is
 * already worth flagging to a human who is watching the bar.
 */
const REINDEX_STALL_MS = 120_000;

/** Everything the PAGE needs to know about the collection's reindex, and the
 *  handles the panel needs to drive it. Lifted out of `ReindexPanel` for
 *  `KBX-5`: the job is a collection-wide write lock, so it cannot be private to
 *  the control that starts it. */
interface ReindexController {
  job: ReindexJob | null;
  /** KB-UX-11 — the mount read used to be `.catch(() => {})`, so a failed read
   *  rendered the idle Start form OVER a live job: the operator was invited to
   *  start a second reindex of a collection that was already locked. */
  jobReadFailed: boolean;
  /** `running` or `paused` — i.e. every document write to this collection 409s. */
  locked: boolean;
  /** `running`, not advancing, and not being drained by this tab. */
  stalled: boolean;
  draining: boolean;
  setJob: (job: ReindexJob | null) => void;
  setDraining: (draining: boolean) => void;
  refresh: () => void;
  refreshing: boolean;
}

function useReindexJob(orgId: string, collectionId: string): ReindexController {
  const [job, setJob] = useState<ReindexJob | null>(null);
  const [jobReadFailed, setJobReadFailed] = useState(false);
  const [draining, setDraining] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // A ticker, so "last updated 4 minutes ago" and the not-advancing threshold
  // both move without a re-read. Derived state that depends on wall-clock time
  // is stale-by-construction unless something re-renders it.
  const [now, setNow] = useState(() => Date.now());
  const [reload, setReload] = useState(0);

  const refresh = useCallback(() => { setReload((n) => n + 1); }, []);

  useEffect(() => {
    if (!orgId || !collectionId) { setJob(null); setJobReadFailed(false); return; }
    let live = true;
    setRefreshing(true);
    void getReindexJob(orgId, collectionId)
      .then((j) => { if (live) { setJob(j); setJobReadFailed(false); } })
      .catch((e) => { if (live) { console.warn('[kb] reindex job read failed:', e); setJobReadFailed(true); } })
      .finally(() => { if (live) setRefreshing(false); });
    return () => { live = false; };
  }, [orgId, collectionId, reload]);

  const active = !!job && (job.status === 'running' || job.status === 'paused' || job.status === 'cutting-over');

  // Poll while a job is live and this tab is NOT the one draining it — the
  // drain's own responses already carry fresher state, and double-driving it
  // would race two writers onto the same row.
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => {
      setNow(Date.now());
      if (!draining) setReload((n) => n + 1);
    }, REINDEX_POLL_MS);
    return () => window.clearInterval(id);
  }, [active, draining]);

  const updatedMs = job ? Date.parse(job.updatedAt) : Number.NaN;
  const stalled = !!job && job.status === 'running' && !draining
    && Number.isFinite(updatedMs) && now - updatedMs > REINDEX_STALL_MS;

  return { job, jobReadFailed, locked: active, stalled, draining, setJob, setDraining, refresh, refreshing };
}

export function KnowledgeBasePage(): JSX.Element {
  const { t } = useTranslation('kb');
  const access = { enabled: true, loading: false }; // always-on (toggle removed)
  const [searchParams, setSearchParams] = useSearchParams();
  // Deep-link spine (Phase 4): store rides ?org=, the open collection rides
  // ?collection= — the URL owns the selection (Funnels/Forms reference), so a
  // link/reload restores it. `selected` derives from the loaded list.
  //
  // KB-UX-4 — this was a hand-rolled `useState<Org[] | null>` + a `.catch` that
  // set only a toast-shaped `error` string, so a failed read left `orgs` null
  // (indistinguishable from "still reading") and the org-gated collection read
  // never started: a skeleton with no terminal condition. The shared hook keeps
  // `orgs` null on failure BY DESIGN and hands back `orgsFailed` + `retry`;
  // `OrgSelectionState` owns the branch ORDER (failed → empty → children).
  const initialOrgId = useMemo(() => searchParams.get('org') ?? '', []); // eslint-disable-line react-hooks/exhaustive-deps
  const mounted = useRef(true);
  const authGeneration = useRef(0);
  const [authEpoch, setAuthEpoch] = useState(0);
  const { orgs, orgId, setOrgId, orgsFailed, retry: retryOrgs } = useOrgSelection<Org>(listOrgs, true, initialOrgId, { scopeKey: authEpoch });
  const routeOrgId = searchParams.get('org') ?? '';
  const routeMatchesOrg = !routeOrgId || routeOrgId === orgId;
  const scopeReady = routeMatchesOrg && Boolean(orgs?.some((o) => o.orgId === orgId));
  const orgOwner = useMemo(() => ({ orgId, authEpoch }), [orgId, authEpoch]);
  const currentOrg = useRef<typeof orgOwner | null>(orgOwner);
  currentOrg.current = orgOwner;
  const [collectionRead, setCollectionRead] = useState<{
    owner: typeof orgOwner; data: KbCollection[] | null; failed: boolean;
  } | null>(null);
  const collections = scopeReady && collectionRead?.owner === orgOwner ? collectionRead.data : null;
  const collectionsFailed = scopeReady && collectionRead?.owner === orgOwner && collectionRead.failed;
  const selectedId = searchParams.get('collection') ?? '';
  const selectionIntent = useMemo(() => ({ orgOwner, selectedId }), [orgOwner, selectedId]);
  const currentIntent = useRef<typeof selectionIntent | null>(selectionIntent);
  currentIntent.current = selectionIntent;
  const selected = useMemo(() => collections?.find((c) => c.collectionId === selectedId) ?? null, [collections, selectedId]);
  const documentOwner = useMemo(() => selected ? { orgOwner, collectionId: selected.collectionId } : null, [orgOwner, selected]);
  const currentDocuments = useRef(documentOwner);
  currentDocuments.current = documentOwner;
  const [documentRead, setDocumentRead] = useState<{
    owner: NonNullable<typeof documentOwner>; data: KbDocument[] | null; failed: boolean;
  } | null>(null);
  const docs = documentRead?.owner === documentOwner ? documentRead.data : null;
  const docsFailed = documentRead?.owner === documentOwner && documentRead.failed;
  const collectionSequence = useRef(0);
  const documentSequence = useRef(0);
  useEffect(() => {
    mounted.current = true;
    const unsubscribe = onAuthChange(() => {
      currentOrg.current = null;
      currentDocuments.current = null;
      currentIntent.current = null;
      const epoch = ++authGeneration.current;
      setAuthEpoch(epoch);
    });
    return () => {
      mounted.current = false;
      unsubscribe();
    };
  }, []);
  // Back/Forward reconciles through the existing org owner, after membership read.
  useEffect(() => {
    if (routeOrgId && routeOrgId !== orgId && orgs?.some((o) => o.orgId === routeOrgId)) {
      currentOrg.current = null; currentDocuments.current = null; currentIntent.current = null;
      setOrgId(routeOrgId);
    }
  }, [routeOrgId, orgId, orgs, setOrgId]);
  const captureOrgAction = useCallback(() => {
    if (!scopeReady || currentOrg.current !== orgOwner || currentIntent.current !== selectionIntent || !mounted.current) return null;
    return () => mounted.current && currentOrg.current === orgOwner && currentIntent.current === selectionIntent;
  }, [orgOwner, scopeReady, selectionIntent]);
  const captureCollectionAction = useCallback(() => {
    if (!selected || !scopeReady || currentOrg.current !== orgOwner || currentIntent.current !== selectionIntent || !mounted.current) return null;
    return () => mounted.current && currentOrg.current === orgOwner && currentIntent.current === selectionIntent;
  }, [orgOwner, selected, scopeReady, selectionIntent]);
  const [newName, setNewName] = useState('');
  const [docTitle, setDocTitle] = useState('');
  const [docText, setDocText] = useState('');
  const [query, setQuery] = useState('');
  /**
   * KB-UX-1 — the search read's states, as one value rather than a nullable
   * array plus an expiring toast. `query` on the `results` state is the query
   * those hits answer, so a stale render is structurally impossible: the hits
   * and the question they belong to move together.
   *
   * KBX-8 adds the fourth arm. `runSearch` already cleared to `idle` BEFORE
   * awaiting — which is right, and is what the retry-frame test pins — but
   * `idle` renders nothing, so the results region simply emptied on every
   * re-search and the only feedback was the button label. `searching` carries
   * the query too, so the in-flight frame can say what it is answering. The
   * clear is NOT weakened: `setSearchState` still replaces the whole value, so
   * no hit from the previous query survives into it.
   */
  type SearchState =
    | { kind: 'idle' }
    | { kind: 'searching'; query: string }
    | { kind: 'results'; hits: SearchHit[]; query: string }
    | { kind: 'failed'; message: string; query: string };
  const [searchRead, setSearchRead] = useState<{ owner: typeof documentOwner; state: SearchState } | null>(null);
  const searchState: SearchState = searchRead?.owner === documentOwner ? searchRead.state : { kind: 'idle' };
  const setSearchState = useCallback((state: SearchState) => setSearchRead({ owner: currentDocuments.current, state }), []);
  const searchSequence = useRef(0);
  /**
   * KBX-9 — one page-level `busy` used to gate six unrelated controls, so a slow
   * search disabled the whole ingest card and a slow upload disabled search.
   * Each write now owns its own pending flag, and the region it belongs to
   * carries `aria-busy` while it is in flight.
   */
  const [creating, setCreating] = useState(false);
  const [ingesting, setIngesting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [addingUrl, setAddingUrl] = useState(false);
  const [importingMedia, setImportingMedia] = useState(false);
  const searching = searchState.kind === 'searching';
  // Document list filter + the §4.5 grid/list collection-view canon (rule 11).
  const [docQuery, setDocQuery] = useState('');
  const [viewMode, setViewMode] = useViewMode('kb', 'grid');
  // Collections-rail name filter (rule 13, rail variant — the Forms precedent).
  const [collQuery, setCollQuery] = useState('');

  /**
   * ADR 1250 — the folder and tag filter, the ticked documents and the open dialog. Each is
   * stored WITH the selection it was made in and read only for that one, so switching
   * collection or organization cannot carry a filter, a tick or a half-finished edit across,
   * and needs no reset effect that could run a frame late.
   */
  const [facetRead, setFacetRead] = useState<{ intent: typeof selectionIntent; choice: FacetChoice } | null>(null);
  const facets = facetRead?.intent === selectionIntent ? facetRead.choice : NO_FACETS;
  const docFilter = useMemo(() => filterFrom(facets), [facets]);
  const labelOptions = useMemo(() => optionsIn(docs ?? []), [docs]);
  const [tickedRead, setTickedRead] = useState<{ intent: typeof selectionIntent; ids: ReadonlySet<string> } | null>(null);
  type LabelDialog = { kind: 'one'; document: KbDocument } | { kind: 'many'; documents: KbDocument[] };
  const [dialogRead, setDialogRead] = useState<{ intent: typeof selectionIntent; dialog: LabelDialog } | null>(null);
  const labelDialog = dialogRead?.intent === selectionIntent ? dialogRead.dialog : null;
  const openLabelDialog = (dialog: LabelDialog | null): void => setDialogRead(dialog ? { intent: selectionIntent, dialog } : null);
  /** The folder and tags for documents added next. */
  const [newLabels, setNewLabels] = useState(() => draftOf());

  const visibleDocs = useMemo(() => {
    const q = docQuery.trim().toLowerCase();
    return (docs ?? []).filter((d) => (!q || d.title.toLowerCase().includes(q)) && matchesFilter(d, docFilter));
  }, [docs, docQuery, docFilter]);
  /** Only ticked documents that are on screen: a bulk edit never reaches one the filter hides. */
  const tickedDocs = useMemo(() => {
    const ids = tickedRead?.intent === selectionIntent ? tickedRead.ids : null;
    return ids ? visibleDocs.filter((d) => ids.has(d.documentId)) : [];
  }, [tickedRead, selectionIntent, visibleDocs]);
  const setTicked = (ids: ReadonlySet<string>): void => setTickedRead({ intent: selectionIntent, ids });

  const visibleCollections = useMemo(() => {
    const q = collQuery.trim().toLowerCase();
    if (!q) return collections ?? [];
    return (collections ?? []).filter((c) => c.name.toLowerCase().includes(q));
  }, [collections, collQuery]);

  // The selected collection derives from ?collection= (validity: a param naming
  // no loaded collection reads as "none selected"). Writers mirror to the URL.

  /**
   * KBX-5 — the write lock, owned by the PAGE. Every consumer below derives
   * from this one value, so there is exactly one answer on screen to "can I
   * write to this collection right now?".
   */
  const reindex = useReindexJob(orgId, selected?.collectionId ?? '');
  const writesLocked = reindex.locked;
  /**
   * KB2UX-1 — the caller's authority in THIS org, beside the reindex lock. The
   * two are different reasons a control cannot act: the lock is temporary and is
   * explained in place (the control stays visible, disabled); missing authority
   * is permanent for this person, so the control is not offered at all and one
   * Notice says why. While the read is in flight the controls render disabled
   * rather than absent, so a caller who CAN write sees no layout jump.
   */
  const orgAccess = useKbOrgAccess(orgId);
  const accessPending = orgAccess.state === 'loading';
  const showWrites = accessPending || orgAccess.canWrite;
  const showReindexControls = accessPending || orgAccess.canReindex;
  const writesDisabled = writesLocked || accessPending;
  const lockReason = writesLocked ? t('writesPausedShort') : accessPending ? t('accessChecking') : undefined;

  const selectOrg = useCallback((id: string) => {
    currentOrg.current = null;
    currentDocuments.current = null;
    currentIntent.current = null;
    setOrgId(id);
    setCollQuery(''); // a stale rail filter must not hide the new org's collections
    setSearchParams((p) => { const n = new URLSearchParams(p); n.set('org', id); n.delete('collection'); n.delete('doc'); return n; }, { replace: true });
  }, [setSearchParams, setOrgId]);
  const selectCollection = useCallback((id: string) => {
    currentDocuments.current = null;
    currentIntent.current = null;
    setSearchParams((p) => { const n = new URLSearchParams(p); if (id) n.set('collection', id); else n.delete('collection'); n.delete('doc'); return n; }, { replace: true });
  }, [setSearchParams]);
  /** The rail cell's href — the SAME transition `selectCollection` performs, as
   *  a URL the browser can open in a new tab or copy. Keeping both in step is
   *  why this derives from `searchParams` rather than hard-coding the query. */
  const collectionHref = useCallback((id: string): string => {
    const n = new URLSearchParams(searchParams);
    n.set('collection', id); n.delete('doc');
    return `?${n.toString()}`;
  }, [searchParams]);
  // Deep-link spine (ADR 0336): the open document rides ?doc= — a reader in the
  // panel renders the doc's already-loaded text (validity: an unknown id reads closed).
  const selectedDocId = searchParams.get('doc') ?? '';
  // KNO-06 (ADR 1286) — a citation opens the document at its passage: ?passage=<chunk>&fp=<fingerprint>.
  const passageIndex = passageParam(searchParams.get('passage'));
  const passageFp = searchParams.get('fp');
  // KNO-12 — the org's briefs, read once, say which documents a kernel was grounded in.
  const briefUse = useBriefUse(orgId);
  const selectedDoc = useMemo(() => docs?.find((d) => d.documentId === selectedDocId) ?? null, [docs, selectedDocId]);
  /** ADR 1285 — fold a saved restriction or brand list into the rows on screen. */
  const patchDocument = useCallback((documentId: string, next: AccessTarget) => {
    setDocumentRead((cur) => (cur?.data ? { ...cur, data: cur.data.map((d) => (d.documentId === documentId ? { ...d, restrictedTo: next.restrictedTo, brands: next.brands } : d)) } : cur));
  }, []);
  const patchCollection = useCallback((collectionId: string, next: AccessTarget) => {
    setCollectionRead((cur) => (cur?.data ? { ...cur, data: cur.data.map((c) => (c.collectionId === collectionId ? { ...c, restrictedTo: next.restrictedTo, brands: next.brands } : c)) } : cur));
  }, []);
  const selectDoc = useCallback((id: string) => {
    setSearchParams((p) => { const n = new URLSearchParams(p); if (id) n.set('doc', id); else n.delete('doc'); return n; }, { replace: true });
  }, [setSearchParams]);
  // The list carries metadata only, so fetch the open doc's full text on demand.
  const detailOwner = useMemo(() => documentOwner && selectedDoc ? { documentOwner, documentId: selectedDoc.documentId } : null, [documentOwner, selectedDoc]);
  const currentDetail = useRef(detailOwner);
  currentDetail.current = detailOwner;
  const [detailRead, setDetailRead] = useState<{
    owner: NonNullable<typeof detailOwner>; data: KbDocumentDetail | null; loading: boolean; failed: boolean;
  } | null>(null);
  const docContent = detailRead?.owner === detailOwner ? detailRead.data : null;
  const docLoading = detailRead?.owner === detailOwner && detailRead.loading;
  const docError = detailRead?.owner === detailOwner && detailRead.failed;
  const cited = useCitedPassage(orgId, selected?.collectionId ?? '', selectedDoc?.documentId ?? '', selectedDoc ? passageIndex : null);
  const citedMark = cited.read?.kind === 'ready' && cited.read.passage.start !== undefined && cited.read.passage.end !== undefined
    && docContent?.text.slice(cited.read.passage.start, cited.read.passage.end) === cited.read.passage.text
    ? { start: cited.read.passage.start, end: cited.read.passage.end } : null;

  /**
   * KBX-12 — focus after a destructive action, deferred past the reload.
   *
   * A delete unmounts the button that had focus, and `ui/Modal` restores focus
   * to its trigger — a node that no longer exists — so focus fell to `<body>`:
   * no position for a keyboard user, no announcement for a screen-reader one.
   * The target is claimed here and CONSUMED by an effect that runs after the
   * list read commits, because the delete itself changes what is mounted (the
   * last document swaps the list for the empty StateCard; the fourth-to-last
   * unmounts the gated filter). Every chain ends on a heading that is mounted in
   * every state of its region.
   */
  const [focusRequest, setFocusRequest] = useState<{
    owner: typeof orgOwner | null; intent: typeof selectionIntent | null; target: 'documents' | 'collections';
  } | null>(null);
  const pendingFocus = focusRequest?.owner === orgOwner && (focusRequest.target === 'collections' || focusRequest.intent === selectionIntent) ? focusRequest.target : null;
  const setPendingFocus = useCallback((target: 'documents' | 'collections' | null) => {
    setFocusRequest(target ? { owner: currentOrg.current, intent: currentIntent.current, target } : null);
  }, []);
  const docsHeadingRef = useRef<HTMLHeadingElement>(null);
  const docFilterRef = useRef<HTMLInputElement>(null);
  const collectionsHeadingRef = useRef<HTMLHeadingElement>(null);
  const newCollectionRef = useRef<HTMLInputElement>(null);

  /**
   * KB-UX-4 — the documents read, with its failure distinguishable from both
   * "not read yet" (`docs === null && !docsFailed`) and "this collection has
   * none" (`docs === []`). The failure branch clears `docs` FIRST: leaving a
   * stale `[]` behind means the retry's in-flight frame re-renders the "No
   * documents" empty state, which is the exact family this repo reintroduced
   * three times while "fixing" it.
   */
  const reloadDocs = useCallback(() => {
    const owner = documentOwner;
    if (!owner || currentDocuments.current !== owner || currentOrg.current !== owner.orgOwner) return;
    const sequence = ++documentSequence.current;
    const isCurrent = () => mounted.current && currentDocuments.current === owner && currentOrg.current === owner.orgOwner && sequence === documentSequence.current;
    setDocumentRead({ owner, data: null, failed: false });
    void listDocuments(owner.orgOwner.orgId, owner.collectionId)
      .then((data) => { if (isCurrent()) setDocumentRead({ owner, data, failed: false }); })
      .catch(() => { if (isCurrent()) setDocumentRead({ owner, data: null, failed: true }); });
  }, [documentOwner]);

  /** Re-reads only the current org. Old write completions cannot refresh a
   *  different org; retries in one org are owned by their latest issuance. */
  const loadCollections = useCallback((org: string): Promise<void> => {
    const owner = currentOrg.current;
    if (!owner || owner.orgId !== org || !mounted.current) return Promise.resolve();
    const sequence = ++collectionSequence.current;
    const isCurrent = () => mounted.current && currentOrg.current === owner && sequence === collectionSequence.current;
    setCollectionRead({ owner, data: null, failed: false });
    return listCollections(org)
      .then((data) => { if (isCurrent()) setCollectionRead({ owner, data, failed: false }); })
      .catch(() => { if (isCurrent()) setCollectionRead({ owner, data: null, failed: true }); });
  }, []);

  useEffect(() => { if (orgId && scopeReady) void loadCollections(orgId); }, [orgId, authEpoch, scopeReady, loadCollections]);
  // ADR 0904 D7 — the enrichment cost estimate and "your AI key is unavailable" state come
  // from the quality report; re-read with the collection list. Best-effort: absent on failure.
  const [qualityRead, setQualityRead] = useState<{ owner: typeof orgOwner; data: Map<string, CollectionQuality> } | null>(null);
  const quality = qualityRead?.owner === orgOwner && scopeReady ? qualityRead.data : new Map<string, CollectionQuality>();
  useEffect(() => {
    if (!orgId || collections === null) return;
    const owner = orgOwner;
    let live = true;
    const isCurrent = () => live && mounted.current && currentOrg.current === owner;
    getQuality(orgId).then((q) => { if (isCurrent()) setQualityRead({ owner, data: new Map(q.map((c) => [c.collectionId, c])) }); })
      .catch(() => { if (isCurrent()) setQualityRead({ owner, data: new Map() }); });
    return () => { live = false; };
  }, [orgId, orgOwner, collections]);
  // Load the selected collection's docs whenever the selection changes — incl.
  // a ?collection= deep-link resolving once the collections list arrives.
  useEffect(() => { setSearchState({ kind: 'idle' }); setDocQuery(''); reloadDocs(); }, [reloadDocs, setSearchState]);

  useEffect(() => {
    if (!pendingFocus) return;
    if (pendingFocus === 'documents') {
      if (docs === null && !docsFailed) return; // the read has not committed yet
      focusFirst(docFilterRef.current, docsHeadingRef.current);
    } else {
      if (collections === null && !collectionsFailed) return;
      focusFirst(newCollectionRef.current, collectionsHeadingRef.current);
    }
    setPendingFocus(null);
  }, [pendingFocus, docs, docsFailed, collections, collectionsFailed, setPendingFocus]);

  // Fetch the open document's full text on demand (?doc= deep-link or a click).
  // A local error state renders an inline retry IN the reader — not a perpetual
  // skeleton (grade-ux DL-UX-3). `docReloadKey` re-runs the fetch on retry.
  const [docReloadKey, setDocReloadKey] = useState(0);
  useEffect(() => {
    const owner = detailOwner;
    if (!owner) return;
    let active = true;
    const isCurrent = () => active && mounted.current && currentDetail.current === owner && currentDocuments.current === owner.documentOwner && currentOrg.current === owner.documentOwner.orgOwner;
    setDetailRead({ owner, data: null, loading: true, failed: false });
    void getDocument(owner.documentOwner.orgOwner.orgId, owner.documentOwner.collectionId, owner.documentId)
      .then((data) => { if (isCurrent()) setDetailRead({ owner, data, loading: false, failed: false }); })
      .catch(() => { if (isCurrent()) setDetailRead({ owner, data: null, loading: false, failed: true }); });
    return () => { active = false; };
  }, [detailOwner, docReloadKey]);

  const create = useCallback(async () => {
    const isCurrent = captureOrgAction();
    if (!isCurrent) return;
    if (!newName.trim()) return;
    setCreating(true);
    try {
      await createCollection(orgId, newName.trim());
      if (!isCurrent()) return;
      const created = newName.trim();
      setNewName('');
      void loadCollections(orgId);
      toast.success(t('collectionCreated', { name: created })); // KBX-11
    }
    catch (e) { if (isCurrent()) toast.error(kbActionError(e, 'createFailed')); }
    finally { if (isCurrent()) setCreating(false); }
  }, [captureOrgAction, orgId, newName, loadCollections, t]);

  const removeCollection = useCallback(async (collectionId: string, name: string) => {
    const isCurrent = captureOrgAction();
    if (!isCurrent) return;
    if (!(await confirm({ title: t('deleteCollectionConfirm', { name }), body: t('deleteCollectionBody'), danger: true, confirmLabel: t('common:delete') }))) return;
    if (!isCurrent()) return;
    try {
      await deleteCollection(orgId, collectionId);
      if (!isCurrent()) return;
      if (selectedId === collectionId) selectCollection('');
      void loadCollections(orgId);
      setPendingFocus('collections'); // KBX-12
      toast.success(t('collectionDeleted', { name })); // KBX-11
    }
    catch (e) { if (isCurrent()) toast.error(deleteCollectionError(e)); }
  }, [captureOrgAction, orgId, selectedId, selectCollection, loadCollections, setPendingFocus, t]);

  const [docUrl, setDocUrl] = useState('');

  // ADR 0398 P2 — media-collection → KB source picker.
  const [mediaRead, setMediaRead] = useState<{ owner: typeof orgOwner; data: MediaCollection[]; failed: boolean } | null>(null);
  const mediaCollections = scopeReady && mediaRead?.owner === orgOwner ? mediaRead.data : null;
  const mediaFailed = scopeReady && mediaRead?.owner === orgOwner && mediaRead.failed;
  const [mediaCollectionId, setMediaCollectionId] = useState('');
  useEffect(() => {
    if (!orgId || !scopeReady) return;
    const owner = orgOwner;
    let live = true;
    const isCurrent = () => live && mounted.current && currentOrg.current === owner;
    void listMediaCollections(orgId)
      .then((data) => { if (isCurrent()) setMediaRead({ owner, data, failed: false }); })
      .catch(() => { if (isCurrent()) setMediaRead({ owner, data: [], failed: true }); });
    return () => { live = false; };
  }, [orgId, orgOwner, scopeReady]);

  /** The labels for a new document: empty when nothing was entered, and `null` (after saying
   *  so) when what was entered breaks a limit. */
  const takeNewLabels = useCallback((): { labels?: DocumentLabels } | null => {
    if (draftHasProblem(newLabels)) { toast.error(t('labelsFixFirst')); return null; }
    const labels = labelsFrom(newLabels);
    return labels ? { labels } : {};
  }, [newLabels, t]);

  const ingestFromMediaCollection = useCallback(async () => {
    const isCurrent = captureCollectionAction();
    if (!isCurrent) return;
    if (!selected || !mediaCollectionId) return;
    const given = takeNewLabels();
    if (!given) return;
    setImportingMedia(true);
    try {
      const r = given.labels
        ? await ingestMediaCollection(orgId, selected.collectionId, mediaCollectionId, given.labels)
        : await ingestMediaCollection(orgId, selected.collectionId, mediaCollectionId);
      if (!isCurrent()) return;
      setNewLabels(draftOf());
      setMediaCollectionId('');
      reloadDocs();
      void loadCollections(orgId);
      if (r.skipped.length > 0) {
        toast.info(t('mediaBridgeResultSkipped', { ingested: r.ingested, skipped: r.skipped.length }));
      } else {
        toast.success(t('mediaBridgeResult', { ingested: r.ingested }));
      }
    } catch (e) { if (isCurrent()) toast.error(kbActionError(e, 'ingestFailed')); }
    finally { if (isCurrent()) setImportingMedia(false); }
  }, [captureCollectionAction, orgId, selected, mediaCollectionId, takeNewLabels, reloadDocs, loadCollections, t]);

  // ADR 0351 P4 — ingest a web page by URL (fenced untrusted server-side).
  const ingestFromUrl = useCallback(async () => {
    const isCurrent = captureCollectionAction();
    if (!isCurrent) return;
    if (!selected || !docUrl.trim()) return;
    const given = takeNewLabels();
    if (!given) return;
    setAddingUrl(true);
    try {
      if (given.labels) await ingestUrl(orgId, selected.collectionId, docUrl.trim(), undefined, given.labels);
      else await ingestUrl(orgId, selected.collectionId, docUrl.trim());
      if (!isCurrent()) return;
      setDocUrl(''); setNewLabels(draftOf());
      reloadDocs();
      void loadCollections(orgId);
      toast.success(t('documentAdded'));
    } catch (e) { if (isCurrent()) toast.error(kbActionError(e, 'ingestFailed')); }
    finally { if (isCurrent()) setAddingUrl(false); }
  }, [captureCollectionAction, orgId, selected, docUrl, takeNewLabels, reloadDocs, loadCollections, t]);

  /**
   * KBX-10 — the three retrieval selects derived `value` straight from
   * `selected.retrievalConfig` and only re-derived once `loadCollections`
   * re-read, so the control VISIBLY SNAPPED BACK to the previous option for the
   * duration of the PATCH and then changed again. `cfgPending` holds the
   * operator's choice until the authoritative list confirms it — and, since the
   * PATCH can fail, dropping the optimistic value in `finally` is what makes a
   * failed change revert honestly instead of persisting a lie.
   */
  const [cfgPending, setCfgPending] = useState<{ mode?: RetrievalMode; embedder?: EmbedderMode; enrichment?: EnrichmentMode; rerank?: RerankerKind }>({});
  // A different collection's config is not this one's optimistic value.
  useEffect(() => {
    setCfgPending({}); setCreating(false); setIngesting(false); setUploading(false);
    setAddingUrl(false); setImportingMedia(false); setMediaCollectionId('');
    setDocTitle(''); setDocText(''); setDocUrl(''); setNewName(''); setNewLabels(draftOf());
  }, [selectionIntent]);

  const changeCfg = useCallback(async (
    patch: { mode?: RetrievalMode; embedder?: EmbedderMode; enrichment?: EnrichmentMode; rerank?: RerankerKind },
    apply: () => Promise<unknown>,
  ): Promise<void> => {
    const isCurrent = captureCollectionAction();
    if (!isCurrent) return;
    if (!selected) return;
    const key = Object.keys(patch)[0] as 'mode' | 'embedder' | 'enrichment' | 'rerank';
    setCfgPending((p) => ({ ...p, ...patch }));
    try {
      await apply();
      if (!isCurrent()) return;
      await loadCollections(orgId);
      if (!isCurrent()) return;
      toast.success(t('retrievalConfigSaved')); // KBX-11
    } catch (e) {
      if (isCurrent()) toast.error(kbActionError(e, 'retrievalModeFailed'));
    } finally {
      if (isCurrent()) setCfgPending((p) => { const n = { ...p }; delete n[key]; return n; });
    }
  }, [captureCollectionAction, orgId, selected, loadCollections, t]);

  const changeReranker = useCallback((rerank: RerankerKind) => (
    changeCfg({ rerank }, () => setReranker(orgId, selected!.collectionId, rerank))
  ), [orgId, selected, changeCfg]);

  const changeEnrichment = useCallback((enrichment: EnrichmentMode) => (
    changeCfg({ enrichment }, () => setEnrichmentMode(orgId, selected!.collectionId, enrichment))
  ), [orgId, selected, changeCfg]);

  const changeRetrievalMode = useCallback((mode: RetrievalMode) => (
    changeCfg({ mode }, () => setRetrievalMode(orgId, selected!.collectionId, mode))
  ), [orgId, selected, changeCfg]);

  // ADR 0351 — the embedder knob (local hash vs BYOK provider embeddings).
  const changeEmbedder = useCallback((embedder: EmbedderMode) => (
    changeCfg({ embedder }, () => setEmbedderMode(orgId, selected!.collectionId, embedder))
  ), [orgId, selected, changeCfg]);

  const ingest = useCallback(async () => {
    const isCurrent = captureCollectionAction();
    if (!isCurrent) return;
    if (!selected || !docText.trim()) return;
    const given = takeNewLabels();
    if (!given) return;
    setIngesting(true);
    try {
      const title = docTitle.trim() || t('untitled');
      if (given.labels) await ingestText(orgId, selected.collectionId, title, docText.trim(), given.labels);
      else await ingestText(orgId, selected.collectionId, title, docText.trim());
      if (!isCurrent()) return;
      setDocTitle(''); setDocText(''); setNewLabels(draftOf());
      reloadDocs();
      void loadCollections(orgId);
      toast.success(t('documentAdded')); // KBX-11 — this path used to say nothing at all
    } catch (e) { if (isCurrent()) toast.error(kbActionError(e, 'ingestFailed')); }
    finally { if (isCurrent()) setIngesting(false); }
  }, [captureCollectionAction, orgId, selected, docTitle, docText, takeNewLabels, reloadDocs, loadCollections, t]);

  // KNO-01 — file upload lives in `KbUploadQueue` (many files, each with its own
  // outcome). It tells this page when a run added something.
  const onFilesAdded = useCallback(() => { setNewLabels(draftOf()); reloadDocs(); void loadCollections(orgId); }, [reloadDocs, loadCollections, orgId]);

  const removeDoc = useCallback(async (documentId: string) => {
    const isCurrent = captureCollectionAction();
    if (!isCurrent) return;
    if (!selected) return;
    if (!(await confirm({ title: t('deleteDocConfirm'), body: t('deleteDocBody'), danger: true, confirmLabel: t('common:delete') }))) return;
    if (!isCurrent()) return;
    try {
      await deleteDocument(orgId, selected.collectionId, documentId);
      if (!isCurrent()) return;
      if (selectedDocId === documentId) selectDoc('');
      reloadDocs();
      void loadCollections(orgId);
      setPendingFocus('documents'); // KBX-12
      toast.success(t('documentDeleted')); // KBX-11
    }
    catch (e) { if (isCurrent()) toast.error(kbActionError(e, 'deleteFailed')); }
  }, [captureCollectionAction, orgId, selected, selectedDocId, selectDoc, reloadDocs, loadCollections, setPendingFocus, t]);

  /** KNO-02 — read a web-page document's address again. Says whether the page had
   *  changed; a failure (the page is gone, a reindex is running) is named, and the
   *  stored document is left as it was. */
  const [refreshingDoc, setRefreshingDoc] = useState('');
  const refreshDoc = useCallback(async (documentId: string) => {
    const isCurrent = captureCollectionAction();
    if (!isCurrent || !selected || refreshingDoc) return;
    setRefreshingDoc(documentId);
    try {
      const r = await refreshDocument(orgId, selected.collectionId, documentId);
      if (!isCurrent()) return;
      reloadDocs();
      toast.success(t(r.changed ? 'refreshChanged' : 'refreshUnchanged'));
    }
    catch (e) { if (isCurrent()) toast.error(kbActionError(e, 'refreshFailed')); }
    finally { setRefreshingDoc(''); }
  }, [captureCollectionAction, orgId, selected, refreshingDoc, reloadDocs, t]);

  /**
   * KB-UX-1 — a failed search used to toast and RETURN, leaving `hits`
   * untouched: the previous query's results (or the confident "No matches")
   * stayed on screen, now labelled with the new question. The failure is a
   * STATE, not a toast — it persists, it is announced, and it carries its own
   * retry. `setSearchState` replaces the whole value on every transition, so
   * results and their query can never drift apart.
   *
   * KB-UX-9 — the OUTCOME is announced. The failure already was (the StateCard's
   * `announce`), but the two successful endings — N hits, and none — were
   * silent, so a screen-reader user pressed Search and heard nothing whichever
   * way it went.
   */
  const runSearch = useCallback(async () => {
    if (!selected || !query.trim()) return;
    const isCurrentScope = captureCollectionAction();
    if (!isCurrentScope) return;
    const sequence = ++searchSequence.current;
    const isCurrent = () => isCurrentScope() && sequence === searchSequence.current;
    const asked = query.trim();
    // Clear FIRST. A retry that leaves stale hits up while the request is in
    // flight re-renders the previous answer under the new question. `searching`
    // carries no hits, so this is the same clear the tests pin — with a state to
    // render instead of a blank region (KBX-8).
    setSearchState({ kind: 'searching', query: asked });
    try {
      // ADR 1250 — the server narrows BEFORE it ranks, so these are the best passages inside the
      // filter, not the best overall with some taken away.
      const results = docFilter
        ? await search(orgId, selected.collectionId, asked, undefined, docFilter)
        : await search(orgId, selected.collectionId, asked);
      if (!isCurrent()) return;
      setSearchState({ kind: 'results', hits: results, query: asked });
      announce(results.length === 0 ? t(docFilter ? 'noMatchesFiltered' : 'noMatches') : t('searchResultsAnnounce', { count: results.length }));
    } catch (e) {
      if (!isCurrent()) return;
      setSearchState({ kind: 'failed', message: e instanceof Error ? e.message : t('searchFailed'), query: asked });
    }
  }, [captureCollectionAction, orgId, selected, query, docFilter, setSearchState, t]);

  /** Both as of NOW, for a save that settles after the list it started from was replaced. */
  const latestDocuments = useRef(documentRead);
  latestDocuments.current = documentRead;
  const latestReloadDocs = useRef(reloadDocs);
  latestReloadDocs.current = reloadDocs;

  /** Drops the answer on screen and any search in flight: both were for other labels or
   *  another filter. */
  const dropSearch = useCallback(() => { searchSequence.current++; setSearchState({ kind: 'idle' }); }, [setSearchState]);
  const changeFacets = (choice: FacetChoice): void => {
    setFacetRead({ intent: selectionIntent, choice });
    dropSearch();
  };
  const clearDocFilters = (): void => { setDocQuery(''); if (docFilter) changeFacets(NO_FACETS); };

  /** Puts saved labels into the list in place, so the page does not blank and reload for a
   *  tag. A list read already in flight may predate the save, so it is read again. */
  const applySaved = (saved: readonly KbDocument[]): void => {
    const read = latestDocuments.current;
    if (!read?.data || read.owner !== currentDocuments.current) latestReloadDocs.current();
    else {
      const byId = new Map(saved.map((d) => [d.documentId, d]));
      setDocumentRead({ ...read, data: read.data.map((d) => byId.get(d.documentId) ?? d) });
    }
    if (docFilter) dropSearch();
  };

  const saveOneDocument = async (doc: KbDocument, change: LabelChange): Promise<void> => {
    // The org guard, with the collection from the URL: while the collection list re-reads,
    // `selected` is briefly null, and a save pressed then must still be sent.
    const isCurrent = captureOrgAction();
    if (!isCurrent || !selectedId) throw new Error('the collection is not open');
    const saved = await updateDocumentLabels(orgId, selectedId, doc.documentId, change);
    if (!isCurrent()) return;
    applySaved([saved]);
    openLabelDialog(null);
    // The edit can move the document out of the filter, and its Edit button with it.
    if (!matchesFilter(saved, docFilter)) setPendingFocus('documents');
    toast.success(t('labelsSaved'));
  };

  const saveManyDocuments = async (documentIds: string[], change: BulkLabelChange): Promise<BulkLabelResult> => {
    const isCurrent = captureOrgAction();
    if (!isCurrent || !selectedId) throw new Error('the collection is not open');
    const result = await bulkUpdateDocumentLabels(orgId, selectedId, documentIds, change);
    if (!isCurrent()) return result;
    if (result.failed.some((f) => f.reason === 'not_found')) latestReloadDocs.current(); // the list shows documents that are gone
    else applySaved(result.updated);
    if (result.failed.length === 0) {
      openLabelDialog(null);
      setTicked(new Set());
      setPendingFocus('documents'); // the bar that opened the dialog goes with the ticks
      toast.success(t('bulkLabelsSaved', { count: result.updated.length }));
    }
    return result;
  };

  /** Labels are metadata: a reindex re-embeds passages and does not touch them, so these
   *  controls wait only for the caller's access, never for the write lock. */
  const canLabel = Boolean(selected) && !selected?.managed && showWrites;
  const tickedIds = new Set(tickedDocs.map((d) => d.documentId));
  const labelControlsFor = (d: KbDocument): LabelControls | undefined => (canLabel ? {
    selected: tickedIds.has(d.documentId),
    disabled: accessPending,
    onSelect: (id, on) => {
      const next = new Set(tickedIds);
      if (on) next.add(id); else next.delete(id);
      setTicked(next);
    },
    onEdit: (document) => openLabelDialog({ kind: 'one', document }),
  } : undefined);

  if (access.loading) return <Skeleton />;
  if (!access.enabled) {
    return <StateCard icon={<LockIcon />} title={t('disabledTitle')} body={t('disabledBody')} />;
  }

  const orgPicker = orgs && orgs.length > 0 ? (
    <select value={orgId} onChange={(e) => selectOrg(e.target.value)} className="u-w-auto" aria-label={t('organizationLabel')}>
      {orgs.map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
    </select>
  ) : undefined;

  return (
    <div>
      <DeepLinkMissNotice show={Boolean(routeOrgId && orgs && !orgs.some((o) => o.orgId === routeOrgId))} onClear={() => selectOrg(orgId)} />
      <PageHeader eyebrow={t('eyebrow')} title={t('title')} lede={t('lede')} actions={orgPicker} />

      {/* KB-UX-4 — the branch ORDER (failed → zero-orgs → children) is the
          shared component's, not this page's. Taking the layout as the CHILD is
          what makes it unskippable: the page cannot render the rail above the
          failure card, which is how the perpetual skeleton got here. */}
      <OrgSelectionState
        orgs={orgs} orgsFailed={orgsFailed} retry={retryOrgs} icon={<BoxesIcon />}
        emptyBody={t('orgsEmptyClause')} failedBody={t('orgsFailedClause')}
      >
        {/* KB2UX-1 — ONE statement of why the write controls are absent. A
            failed permission read says so; it never reads as "you have none". */}
        {orgAccess.state === 'failed' ? (
          <div className="u-mb-3">
            <Notice variant="warning" announce={t('accessCheckFailed')}>
              {t('accessCheckFailed')}{' '}
              <Button variant="quiet" size="sm" onClick={orgAccess.retry}>{t('common:retry')}</Button>
            </Notice>
          </div>
        ) : orgAccess.state === 'ready' && !orgAccess.canWrite ? (
          <div className="u-mb-3">
            <Notice variant="info" announce={t('readOnlyNotice')}>{t('readOnlyNotice')}</Notice>
          </div>
        ) : null}
        {/* ADR 1309 D2 — the default search covers every collection the caller may read. A
            passage opens its document at that passage, through the citation link's own params. */}
        {orgId ? (
          <LibrarySearch key={orgId} orgId={orgId} onOpen={(h) => {
            setSearchParams((p) => {
              const n = new URLSearchParams(p);
              n.set('collection', h.collectionId); n.set('doc', h.documentId); n.delete('fp');
              if (h.chunkIndex !== null) n.set('passage', String(h.chunkIndex)); else n.delete('passage');
              return n;
            }, { replace: true });
            announce(t('hitOpened', { title: h.title }));
          }} />
        ) : null}
        <div className="kbase-layout">
          {/* Collection list — rule 13 rail variant (the Forms precedent): a name
              filter once the UNFILTERED total passes ~3, compact inline zero-match
              with a ghost clear action (never a blank region). */}
          <div className="surface-card u-gap-2">
            <div className="u-flex u-items-center u-gap-2 u-flex-wrap">
              {/* `tabIndex={-1}` — the end of the KBX-12 focus chain for a
                  collection delete: mounted in every state of this rail. */}
              <h2 className="u-fs-16 u-m-0" ref={collectionsHeadingRef} tabIndex={-1}>{t('collectionsHeading')}</h2>
              {collections && collections.length > 3 ? (
                <input
                  type="search"
                  className="ui-input filterbar-search u-ml-auto"
                  placeholder={t('collectionFilterPlaceholder')}
                  aria-label={t('collectionFilterAria')}
                  value={collQuery}
                  onChange={(e) => setCollQuery(e.target.value)}
                />
              ) : null}
            </div>
            <DeepLinkMissNotice show={isDeepLinkMiss(selectedId, collections !== null, selected)} onClear={() => selectCollection('')} />
            {/* KB-UX-4 — failed ABOVE loading, and never collapsed into "no
                collections yet": that sentence is a claim about the org, and a
                read that failed knows nothing about the org. */}
            {collectionsFailed ? (
              <StateCard
                announce
                title={t('loadCollectionsFailed')}
                body={t('collectionsFailedBody')}
                action={<Button variant="secondary" onClick={() => void loadCollections(orgId)}>{t('common:retry')}</Button>}
              />
            ) : !collections ? <Skeleton /> : collections.length === 0 ? <span className="u-label-sm">{t('noCollections')}</span>
              : visibleCollections.length === 0 ? (
                <span className="u-flex u-items-center u-gap-2 u-label-sm">
                  {t('collectionNoMatch')}
                  <Button variant="quiet" size="sm" onClick={() => setCollQuery('')}>{t('clearCollectionSearch')}</Button>
                </span>
              ) : visibleCollections.map((c) => (
              /* §4.5 rule 12 — a rail cell is a real `<Link>`, not an `onClick`
                 button. The rail keeps its rule-11 exemption (no Grid⇄List
                 toggle in a 280px column) but NOT this: cmd-click, middle-click
                 and "copy link address" have to work here too, and they never
                 did while the cell was a button. `aria-current="true"` marks the
                 open one. Delete is NOT here — it lives on the collection's own
                 pane to the right (rule 12), where it can't be hit by a slip
                 aimed at the row you meant to open. */
              <div key={c.collectionId} className="u-flex u-gap-1 u-items-center">
                <Link
                  to={collectionHref(c.collectionId)}
                  replace
                  className={`${selectedId === c.collectionId ? 'btn-accent' : 'btn-ghost'} u-justify-start u-flex-1`}
                  aria-current={selectedId === c.collectionId ? 'true' : undefined}
                >
                  {c.name}
                </Link>
                {c.managed ? <span className="chip chip--muted" title={t('managedTitle', { source: t(`managedSource_${c.managed}`) })}><LockIcon size={12} /> {t('managedBadge')}</span> : null}
                <span className="chip" title={t('documentsTooltip')}>{formatNumber(c.documentCount)}<span className="sr-only"> {t('documentsTooltip')}</span></span>
              </div>
            ))}
            {/* KB2UX-1 — creating a collection needs `workspace:write` here. */}
            {scopeReady && showWrites ? (
              <div className="u-flex u-gap-1 u-mt-2">
                <input ref={newCollectionRef} value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={t('newCollectionPlaceholder')} aria-label={t('newCollectionPlaceholder')} disabled={accessPending} onKeyDown={(e) => { if (e.key === 'Enter' && !accessPending) void create(); }} />
                <Button variant="quiet" disabled={creating || accessPending || !newName.trim()} aria-label={t('createCollection')} onClick={() => void create()}><PlusIcon /></Button>
              </div>
            ) : null}
          </div>

          {/* Selected collection */}
          {!selected ? (
            <StateCard icon={<DatabaseIcon />} title={t('selectCollectionTitle')} body={t('selectCollectionBody')} />
          ) : (
            <div className="u-grid u-gap-4" data-walkthrough="kb.page">
              {/* The open collection's own header. Delete lives HERE (§4.5 rule
                  12), next to the thing it destroys and the name that says which
                  one — not on the rail cell, where it sat one slip away from the
                  row you meant to open. A managed collection is owned by its
                  source, so it is not deletable from here at all. */}
              <div className="u-flex u-items-center u-gap-2 u-wrap">
                <h2 className="u-fs-16 u-m-0 u-flex-1">{selected.name}</h2>
                {selected.restrictedTo !== undefined ? <span className="chip chip--muted"><LockIcon size={12} aria-hidden /> {t('accessRestrictedChip')}</span> : null}
                {selected.managed || !showWrites ? null : (
                  <Button
                    variant="danger"
                    disabled={writesDisabled}
                    title={lockReason}
                    onClick={() => void removeCollection(selected.collectionId, selected.name)}
                  >
                    <TrashIcon size={14} /> {t('deleteCollection')}
                  </Button>
                )}
              </div>
              {/* ADR 1285 (KNO-13) — who may read this collection, and its brands. A managed
                  collection is written by its feature, so it shows the summary only. */}
              <AccessAndBrands
                key={`col-access-${selected.collectionId}`}
                orgId={orgId}
                kind="collection"
                value={{ restrictedTo: selected.restrictedTo, brands: selected.brands }}
                canRestrict={orgAccess.canRestrict && !selected.managed}
                canEditBrands={orgAccess.canWrite && !selected.managed}
                saveAccess={(v) => setCollectionAccess(orgId, selected.collectionId, v)}
                saveBrands={(v) => setCollectionBrands(orgId, selected.collectionId, v)}
                onSaved={(next) => patchCollection(selected.collectionId, next)}
              />

              {/* KBX-5 — ONE statement of the write lock, above everything it
                  disables. Without it the six controls below were enabled,
                  unexplained, and guaranteed to 409. `announce` because a
                  conditionally-mounted Notice speaks nothing on its own
                  (`ui/Notice.tsx`). */}
              {/* EXACTLY ONE of the three lock-related notices announces, and
                  which one depends on the job's status. `announce` delegates to
                  the single `GlobalLiveRegion`, whose polite slot holds ONE
                  string, so notices that fire on the same commit STOMP each
                  other and only the last is spoken — the trade-off
                  `KnowledgeSyncPanel` already records ("one disclosure that is
                  heard beats two that race", ADR 0605 R1). So: while the job is
                  `running` and advancing this notice speaks; once it is
                  `paused` or stalled it goes quiet and the panel's budget /
                  not-advancing Notice speaks instead, because the REASON is
                  then the more useful sentence. (`paused` and `stalled` are
                  mutually exclusive — `stalled` requires `running` — so the
                  three conditions partition, and exactly one fires.) The sync
                  notice below never announces: it is a detail of the same
                  fact, and a second string here would silence the first. */}
              {/* KB2UX-1 — only to a caller who could otherwise write: "your
                  changes are paused" is not news to someone who cannot make any,
                  and a second announcement would stomp the read-only one. */}
              {writesLocked && orgAccess.canWrite ? (
                <Notice
                  variant="warning"
                  {...(reindex.job?.status === 'paused' || reindex.stalled ? {} : { announce: t('writesPausedAnnounce') })}
                >
                  {t('writesPausedNotice', { name: selected.name })}
                </Notice>
              ) : null}

              {/* ADR 1250 — filters. A failed document read is said, because "no filters" would
                  read as "nothing here has a folder or tag". The retry is the list's own. */}
              {docsFailed ? <p className="u-label-sm muted u-m-0">{t('facetsUnread')}</p>
                : !docs && !docFilter ? <p className="u-label-sm muted u-m-0">{t('facetsLoading')}</p> : null}
              <DocumentFacets choice={facets} onChange={changeFacets} options={labelOptions} />

              {/* Campaign Studio "Knowledge" board (ADR 1267 look): the documents come
                  first, then what is missing, then search and adding a document. */}
              {/* Documents — the §4.5 grid/list collection-view canon (rule 11) */}
              <div className="u-grid u-gap-2">
                <h2 className="u-fs-16 u-m-0" ref={docsHeadingRef} tabIndex={-1}>{t('documentsHeading')}</h2>
                {/* KNO-10 — which documents are past, or near, their expiry or review date. */}
                {docs && !docsFailed ? <DatesAttention documents={docs} nowMs={Date.now()} /> : null}
                {/* KB-UX-4 — failed above loading above empty. "No documents
                    yet" is a claim about the collection; a failed read has not
                    earned it. */}
                {docsFailed ? (
                  <StateCard
                    announce
                    icon={<FileTextIcon size={20} />}
                    title={t('loadDocumentsFailed')}
                    body={t('documentsFailedBody')}
                    action={<Button variant="secondary" onClick={reloadDocs}>{t('common:retry')}</Button>}
                  />
                ) : !docs ? (
                  <Skeleton />
                ) : docs.length === 0 ? (
                  <StateCard icon={<FileTextIcon size={20} />} title={t('noDocumentsTitle')} body={t('noDocuments')} />
                ) : selectedDoc ? (
                  <div className="u-grid u-gap-2">
                    {/* KBX-12 — closing the reader unmounts this very button, so
                        the close claims a focus target for the effect above. */}
                    <button type="button" className="inline-link u-fs-13 u-justify-start" onClick={() => { selectDoc(''); setPendingFocus('documents'); }}><ArrowLeftIcon size={13} aria-hidden /> {t('backToDocuments')}</button>
                    <div className="u-flex u-items-center u-gap-2 u-wrap">
                      <FileTextIcon size={18} aria-hidden />
                      <strong className="u-fs-15">{selectedDoc.title}</strong>
                      <span className="chip chip--muted">{t(`docSource_${selectedDoc.source.kind}`)}</span>
                      <LabelChips labels={selectedDoc} all />
                      <DateChips dates={selectedDoc} nowMs={Date.now()} />
                    </div>
                    {/* ADR 1285 (KNO-13) — who may read this document, and its brands. */}
                    <AccessAndBrands
                      key={`doc-access-${selectedDoc.documentId}`}
                      orgId={orgId}
                      kind="document"
                      value={{ restrictedTo: selectedDoc.restrictedTo, brands: selectedDoc.brands }}
                      canRestrict={orgAccess.canRestrict && !selected.managed}
                      canEditBrands={orgAccess.canWrite && !selected.managed}
                      saveAccess={(v) => setDocumentAccess(orgId, selected.collectionId, selectedDoc.documentId, v)}
                      saveBrands={(v) => setDocumentBrands(orgId, selected.collectionId, selectedDoc.documentId, v)}
                      onSaved={(next) => patchDocument(selectedDoc.documentId, next)}
                    />
                    <DocumentUsedIn use={briefUse} documentId={selectedDoc.documentId} />
                    {/* Plain-text child — React auto-escapes; KB content can be fenced-untrusted (ADR 0336, no innerHTML). */}
                    {docError ? (
                      <StateCard announce title={t('loadDocumentsFailed')} action={<Button variant="primary" onClick={() => setDocReloadKey((k) => k + 1)}>{t('common:retry')}</Button>} />
                    ) : docLoading || !docContent ? <Skeleton /> : (
                      <>
                        {cited.read ? <CitedPassageCard read={cited.read} fingerprint={passageFp} placed={citedMark !== null} onRetry={cited.retry} /> : null}
                        <DocReader key={`${selectedDocId}:${passageIndex ?? ''}`} text={docContent.text} mark={citedMark} />
                        {/* ADR 1283 (KNO-03) — headings, tables and figures by page; corrections. */}
                        {orgId && selected ? (
                          <DocumentStructurePanel orgId={orgId} collectionId={selected.collectionId} documentId={selectedDoc.documentId}
                            canCorrect={orgAccess.canWrite && !selected.managed} onCorrected={() => setDocReloadKey((k) => k + 1)} />
                        ) : null}
                      </>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="filterbar" role="group" aria-label={t('docFilterGroup')}>
                      {docs.length > 3 ? (
                        <input
                          ref={docFilterRef}
                          type="search"
                          className="ui-input filterbar-search"
                          placeholder={t('docFilterPlaceholder')}
                          aria-label={t('docFilterAria')}
                          value={docQuery}
                          onChange={(e) => setDocQuery(e.target.value)}
                        />
                      ) : null}
                      <ViewToggle value={viewMode} onChange={setViewMode} className="u-ml-auto" />
                    </div>

                    {canLabel && visibleDocs.length > 0 ? (
                      <div className="u-flex u-items-center u-gap-2 u-wrap" role="group" aria-label={t('bulkGroup')}>
                        <Button variant="quiet" size="sm" disabled={accessPending || tickedDocs.length === visibleDocs.length}
                          onClick={() => setTicked(new Set(visibleDocs.map((d) => d.documentId)))}>{t('selectAllShown', { count: visibleDocs.length })}</Button>
                        {tickedDocs.length > 0 ? (
                          <>
                            <span className="u-label-sm">{t('selectedCount', { count: tickedDocs.length })}</span>
                            <Button variant="secondary" size="sm" disabled={tickedDocs.length > LABEL_LIMITS.bulkDocuments}
                              onClick={() => openLabelDialog({ kind: 'many', documents: tickedDocs })}>{t('bulkEditLabels')}</Button>
                            <Button variant="quiet" size="sm" onClick={() => setTicked(new Set())}>{t('clearSelection')}</Button>
                            {tickedDocs.length > LABEL_LIMITS.bulkDocuments ? <span className="u-label-sm">{t('bulkTooMany', { max: LABEL_LIMITS.bulkDocuments })}</span> : null}
                          </>
                        ) : null}
                      </div>
                    ) : null}

                    {visibleDocs.length === 0 ? (
                      <StateCard
                        icon={<FileTextIcon size={20} />}
                        title={t('docNoMatchTitle')}
                        body={t(docFilter ? 'docNoMatchFilteredBody' : 'docNoMatchBody')}
                        action={<Button variant="secondary" onClick={clearDocFilters}>{t(docFilter ? 'clearFacets' : 'clearDocSearch')}</Button>}
                      />
                    ) : viewMode === 'grid' ? (
                      <div className="card-grid">
                        {visibleDocs.map((d) => (
                          <DocumentCard key={d.documentId} document={d} usedIn={citingCount(briefUse, d.documentId)} onRemove={(id) => void removeDoc(id)} onOpen={selectDoc} canRemove={!selected.managed && showWrites} removeDisabledReason={lockReason} labelControls={labelControlsFor(d)} onRefresh={(id) => void refreshDoc(id)} refreshing={refreshingDoc === d.documentId} />
                        ))}
                      </div>
                    ) : (
                      <div className="surface-card list-view">
                        {visibleDocs.map((d) => (
                          <DocumentRow key={d.documentId} document={d} usedIn={citingCount(briefUse, d.documentId)} onRemove={(id) => void removeDoc(id)} onOpen={selectDoc} canRemove={!selected.managed && showWrites} removeDisabledReason={lockReason} labelControls={labelControlsFor(d)} onRefresh={(id) => void refreshDoc(id)} refreshing={refreshingDoc === d.documentId} />
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* KNO-08 — what this collection covers, and the gaps, before drafting. */}
              <CoverageCheck key={`coverage:${orgId}:${selected.collectionId}`} orgId={orgId} collectionId={selected.collectionId} collectionName={selected.name} />

              {/* Search */}
              <div className="surface-card u-gap-3">
                <h2 className="u-fs-16 u-m-0">{t('searchHeading', { name: selected.name })}</h2>
                <div className="u-flex u-gap-1">
                  <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('searchPlaceholder')} aria-label={t('searchPlaceholder')} className="u-flex-1"
                    onKeyDown={(e) => { if (e.key === 'Enter') void runSearch(); }} />
                  <Button variant="primary" disabled={searching || !query.trim()} onClick={() => void runSearch()}><SearchIcon /> {searching ? t('common:searching') : t('common:search')}</Button>
                </div>
                {/* KB-UX-1 — the states, in the order that keeps each honest.
                    `noMatches` is now reachable ONLY from a RESOLVED empty
                    response; it used to be reachable from a failed one too,
                    because the failure never cleared `hits`. */}
                <div aria-busy={searching || undefined}>
                  {searchState.kind === 'failed' ? (
                    <StateCard
                      announce
                      icon={<SearchIcon />}
                      title={t('searchFailedTitle')}
                      body={t('searchFailedBody', { query: searchState.query })}
                      action={<Button variant="primary" onClick={() => void runSearch()}>{t('common:retry')}</Button>}
                    />
                  ) : searchState.kind === 'idle' ? null : searchState.kind === 'searching' ? (
                    /* KBX-8 — the results region no longer empties on a
                       re-search. It says WHICH question is in flight, so the
                       frame is legible rather than merely non-false. */
                    <div className="u-grid u-gap-2">
                      <span className="u-label-sm muted">{t('searchInFlight', { query: searchState.query })}</span>
                      <Skeleton />
                    </div>
                  ) : searchState.hits.length === 0 ? (
                    <span className="u-label-sm">{t(docFilter ? 'noMatchesFiltered' : 'noMatches')}</span>
                  ) : (
                    <div className="u-grid u-gap-2">
                      {searchState.hits.map((h) => (
                        <div key={h.chunkId} className="surface-inset kbase-hit">
                          <div className="u-flex u-gap-2 u-items-center">
                            <strong className="kbase-hit-title">{h.title}</strong>
                            {/* KB-UX-14 — `h.score ?? 0` rendered an ABSENT score
                                as a confident `0.000`, i.e. "we scored this and it
                                matched nothing". An em-dash says what is true. */}
                            {/* ADR 0904 D4 — the calibrated 0–1 relevance; `score` is on the
                                mode's own scale (RRF ≈0.03 under hybrid) and read as "cosine". */}
                            {typeof (h.relevance ?? h.score) === 'number' ? (
                              <span className="chip" title={t('relevanceScoreTooltip')}>{formatNumber(h.relevance ?? h.score, { minimumFractionDigits: 3, maximumFractionDigits: 3 })}</span>
                            ) : (
                              <span className="chip chip--muted" title={t('scoreUnavailableTooltip')}>—<span className="sr-only"> {t('scoreUnavailableTooltip')}</span></span>
                            )}
                          </div>
                          {/* KNO-05 — where in the document the passage sits, and a way
                              to open that document. The server already sent both. */}
                          <HitSource hit={h} canOpen={Boolean(docs?.some((d) => d.documentId === h.documentId))} onOpen={() => { selectDoc(h.documentId); announce(t('hitOpened', { title: h.title })); }} />
                          <span className="kbase-hit-text">{h.text}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Ingest — suppressed for an auto-managed collection (content is synced) */}
              {selected.managed ? (
                <Notice variant="info">{t('managedNotice', { source: t(`managedSource_${selected.managed}`) })}</Notice>
              ) : !showWrites ? null : (
                <div className="surface-card u-gap-2" aria-busy={ingesting || uploading || addingUrl || importingMedia || undefined}>
                  <h2 className="u-fs-16 u-m-0">{t('addDocumentHeading')}</h2>
                  <input value={docTitle} onChange={(e) => setDocTitle(e.target.value)} placeholder={t('titlePlaceholder')} aria-label={t('titlePlaceholder')} disabled={writesDisabled} />
                  <textarea value={docText} onChange={(e) => setDocText(e.target.value)} placeholder={t('ingestPlaceholder')} aria-label={t('ingestPlaceholder')} rows={5} disabled={writesDisabled} />
                  {/* ADR 1250 — applies to whichever of the four ways below adds the document. */}
                  <details>
                    <summary className="u-fs-13">{t('newLabelsSummary')}</summary>
                    <div className="u-grid u-gap-2 u-mt-2" role="group" aria-label={t('newLabelsSummary')}>
                      <p className="u-label-sm muted u-m-0">{t('newLabelsHelp')}</p>
                      <FolderField draft={newLabels} onChange={setNewLabels} options={labelOptions} disabled={writesDisabled} />
                      <TagFields draft={newLabels} onChange={setNewLabels} options={labelOptions} disabled={writesDisabled} />
                    </div>
                  </details>
                  <div className="u-flex u-justify-end">
                    <Button variant="primary" disabled={ingesting || writesDisabled || !docText.trim()} title={lockReason} onClick={() => void ingest()}><PlusIcon /> {ingesting ? t('ingesting') : t('ingest')}</Button>
                  </div>
                  {selected ? (
                    <KbUploadQueue key={selected.collectionId} orgId={orgId} collectionId={selected.collectionId} disabled={writesDisabled} lockReason={lockReason} onAdded={onFilesAdded} onBusy={setUploading} takeLabels={takeNewLabels} />
                  ) : null}
                  {/* ADR 0351 P4 — add a web page by URL (server-side fetch, untrusted-fenced). */}
                  <label className="field">
                    <span className="field-label">{t('urlLabel')}</span>
                    <div className="u-flex u-gap-2">
                      <input type="url" value={docUrl} onChange={(e) => setDocUrl(e.target.value)} placeholder={t('urlPlaceholder')} aria-label={t('urlLabel')} className="u-flex-1" disabled={writesDisabled}
                        onKeyDown={(e) => { if (e.key === 'Enter') void ingestFromUrl(); }} />
                      <Button variant="primary" disabled={addingUrl || writesDisabled || !docUrl.trim()} title={lockReason} onClick={() => void ingestFromUrl()}><PlusIcon /> {addingUrl ? t('common:saving') : t('addUrl')}</Button>
                    </div>
                    <span className="field-help">{t('urlHint')}</span>
                  </label>
                  {/* ADR 0398 P2 — bulk-ingest a media collection's extractable files. */}
                  {mediaFailed ? (
                    <p className="u-label-sm muted u-m-0">{t('mediaCollectionsFailed')}</p>
                  ) : null}
                  {mediaCollections && mediaCollections.length > 0 && (
                    <label className="field">
                      <span className="field-label">{t('mediaCollectionLabel')}</span>
                      <div className="u-flex u-gap-2">
                        <select value={mediaCollectionId} onChange={(e) => setMediaCollectionId(e.target.value)} aria-label={t('mediaCollectionLabel')} className="u-flex-1" disabled={importingMedia || writesDisabled}>
                          <option value="">{t('mediaCollectionPlaceholder')}</option>
                          {mediaCollections.map((mc) => <option key={mc.collectionId} value={mc.collectionId}>{mc.name}</option>)}
                        </select>
                        <Button variant="primary" disabled={importingMedia || writesDisabled || !mediaCollectionId} title={lockReason} onClick={() => void ingestFromMediaCollection()}><PlusIcon /> {importingMedia ? t('common:saving') : t('addMediaCollection')}</Button>
                      </div>
                      <span className="field-help">{t('mediaCollectionHint')}</span>
                    </label>
                  )}
                </div>
              )}

              {/* KBX-13 — the reindex gets its own section, BELOW the documents
                  it rebuilds, instead of being the fourth item of the
                  retrieval-mode row inside the card headed "Search “{name}”". A
                  minutes-long, collection-wide, write-blocking rebuild is not the
                  same class of control as the three cosmetic dropdowns it used to
                  sit beside, and at ≤760px it wrapped under them with no
                  separator saying otherwise. */}

              {/* ADR 1309 D1 — the setup-heavy controls (retrieval, index provenance, reindex, sync
                  sources) sit in one closed section, drawn only for a caller who can use one of
                  them. A reader sees documents, passages and search, and no setup. */}
              {showWrites || showReindexControls ? (
                <details className="surface-card u-gap-3" data-testid="kb-search-settings">
                  <summary className="u-fs-16">{t('searchSettingsSummary')}</summary>
                  {/* ADR 0113 — retrieval-mode selector (hybrid lift + local rerank).
                      CS-UX-3: three sibling labels (one labelable control each) —
                      nesting all three selects in one <label> mis-associated them. */}
                  {selected.managed || !showWrites ? null : (
                    <div className="u-flex u-items-center u-gap-2 u-wrap">
                      <label className="field u-flex u-items-center u-gap-2">
                        <span className="field-label u-m-0">{t('retrievalModeLabel')}</span>
                        <select
                          value={cfgPending.mode ?? selected.retrievalConfig?.mode ?? quality.get(selected.collectionId)?.retrievalMode ?? 'hybrid'}
                          onChange={(e) => void changeRetrievalMode(e.target.value as RetrievalMode)}
                          className="u-w-auto"
                          disabled={accessPending || cfgPending.mode !== undefined}
                        >
                          <option value="dense">{t('retrievalModeDense')}</option>
                          <option value="hybrid">{t('retrievalModeHybrid')}</option>
                          <option value="hybrid+rerank">{t('retrievalModeRerank')}</option>
                        </select>
                      </label>
                      {(cfgPending.mode ?? selected.retrievalConfig?.mode ?? quality.get(selected.collectionId)?.retrievalMode) === 'hybrid+rerank' ? (
                        <label className="field u-flex u-items-center u-gap-2">
                          <span className="field-label u-m-0">{t('rerankerLabel')}</span>
                          <select
                            value={cfgPending.rerank ?? selected.retrievalConfig?.rerank?.kind ?? 'local'}
                            onChange={(e) => void changeReranker(e.target.value as RerankerKind)}
                            className="u-w-auto"
                            disabled={accessPending || cfgPending.rerank !== undefined}
                          >
                            {(['local', 'connection', 'vertex'] as const).filter(kind => kind === 'local'
                              || quality.get(selected.collectionId)?.availableRerankers?.includes(kind)
                              || selected.retrievalConfig?.rerank?.kind === kind).map(kind => (
                              <option key={kind} value={kind} disabled={kind !== 'local' && !quality.get(selected.collectionId)?.availableRerankers?.includes(kind)}>{t(`reranker_${kind}`)}</option>
                            ))}
                          </select>
                        </label>
                      ) : null}
                      {/* ADR 0351 — embedder: local hash vs the tenant's provider
                          embeddings (degrades to lexical-only when unresolvable).
                          CS-UX-12: the hint rides a keyboard-discoverable InfoTip,
                          not an invisible title= attribute. */}
                      <label className="field u-flex u-items-center u-gap-2">
                        <span className="field-label u-m-0">{t('embedderLabel')}</span>
                        <select
                          value={cfgPending.embedder ?? selected.retrievalConfig?.embedder ?? 'default'}
                          onChange={(e) => void changeEmbedder(e.target.value as EmbedderMode)}
                          className="u-w-auto"
                          disabled={accessPending || cfgPending.embedder !== undefined}
                        >
                          <option value="default">{t('embedderDefault')}</option>
                          <option value="local">{t('embedderLocal')}</option>
                          <option value="provider">{t('embedderProvider')}</option>
                        </select>
                      </label>
                      <InfoTip label={t('embedderLabel')} text={t('embedderHint')} />
                      {/* ADR 0904 — provenance: who embeds this collection, and whether the
                          index on disk matches. Vertex and BYOK Gemini share a model id, so
                          the funding is named, not just the model. */}
                      {(() => {
                        const q = quality.get(selected.collectionId);
                        if (!q) return null;
                        return (
                          <>
                            {/* ADR 1225 D1 — `keyword` says what the built-in hash does: it
                                matches words, not meaning. An unresolved provider keeps its
                                own "unavailable — keyword search only" line. */}
                            <span className={q.embedder.available ? 'chip' : 'chip chip--muted'}>
                              {!q.embedder.available
                                ? t('embedderUnavailable')
                                : q.embedder.kind === 'keyword'
                                  ? t('embedderKeyword')
                                  : t(`embedderProvenance_${q.embedder.funding}`, { provider: q.embedder.provider, model: q.embedder.model })}
                            </span>
                            {q.indexState !== 'current' ? <span className="chip chip--muted">{t(`indexState_${q.indexState}`)}</span> : null}
                          </>
                        );
                      })()}
                      <label className="field u-flex u-items-center u-gap-2">
                        <span className="field-label u-m-0">{t('enrichmentLabel')}</span>
                        <select
                          value={cfgPending.enrichment ?? selected.retrievalConfig?.enrichment ?? 'off'}
                          onChange={(e) => void changeEnrichment(e.target.value as EnrichmentMode)}
                          className="u-w-auto"
                          disabled={accessPending || cfgPending.enrichment !== undefined}
                        >
                          <option value="off">{t('enrichmentOff')}</option>
                          <option value="heading-path">{t('enrichmentHeadingPath')}</option>
                          <option value="llm">{t('enrichmentLlm')}</option>
                        </select>
                      </label>
                      <InfoTip label={t('enrichmentLabel')} text={t('enrichmentHint')} />
                      {/* ADR 0904 D7 — the per-chunk cost on the tenant's own key is shown BEFORE
                          enabling, and an unavailable key is said, not silently degraded. */}
                      {(() => {
                        const q = quality.get(selected.collectionId);
                        if (!q) return null;
                        if (q.enrichmentUnavailable) return <span className="chip chip--muted">{t('enrichmentUnavailable')}</span>;
                        if (typeof q.enrichmentEstimateTokens === 'number' && q.enrichmentEstimateTokens > 0) {
                          return <span className="u-label-sm">{t('enrichmentLlmEstimate', { tokens: formatNumber(q.enrichmentEstimateTokens) })}</span>;
                        }
                        return null;
                      })()}
                    </div>
                  )}
                {selected.managed ? null : (
                  <ReindexPanel
                    key={`${orgId}:${selected.collectionId}`}
                    reindex={reindex}
                    orgId={orgId}
                    collectionId={selected.collectionId}
                    collectionName={selected.name}
                    currentProvider={selected.embeddingSpec?.provider ?? (selected.retrievalConfig?.embedder === 'provider' ? 'provider-default' : 'local')}
                    canAct={showReindexControls}
                    actPending={accessPending}
                  />
                )}

                {/* ADR 0107 — Drive sync sources (self-hides when the toggle is off).
                    KBX-5 / CT-KBX-3 — the sync runner writes through the same two
                    functions the lock guards, so a "Sync now" during a reindex fails
                    with what reads as a Drive/credential problem. Say so first. */}
                {writesLocked && orgAccess.canWrite ? (
                  <Notice variant="warning">{t('syncPausedNotice')}</Notice>
                ) : null}
                {/* ADR 1101 D8 (`KS2UX-1`) — the panel offers writes only to a writer
                    (disabled, not absent, while access loads), like every sibling here. */}
                <KnowledgeSyncPanel orgId={orgId} collectionId={selected.collectionId} showWrites={showWrites} writesDisabled={writesDisabled} />
                </details>
              ) : null}
            </div>
          )}
        </div>
      </OrgSelectionState>
      {/* Outside the collection's own pane, which unmounts while the collection list re-reads
          and would take a half-finished edit with it. */}
      {labelDialog?.kind === 'one' ? (
        <EditLabelsDialog key={labelDialog.document.documentId} document={labelDialog.document} options={labelOptions}
          onSave={(change) => saveOneDocument(labelDialog.document, change)} onClose={() => openLabelDialog(null)} />
      ) : labelDialog?.kind === 'many' ? (
        <BulkLabelsDialog documents={labelDialog.documents} options={labelOptions} onSave={saveManyDocuments} onClose={() => openLabelDialog(null)} />
      ) : null}
    </div>
  );
}

/** ADR 0398 P3 — pin the collection's embedding model + drive a versioned, budgeted reindex.
 *  The old embedding space keeps serving until the new one is fully built (cutover).
 *
 *  KB-UX-2 — `runToCompletion` returns on ANY non-`running` status, and `start`
 *  then fired `toast.success('Reindex complete')` unconditionally. So `failed`,
 *  `cancelled` AND `paused` all reported success, and `reindexFailed` was
 *  unreachable from a job that reports failure (it could only ever fire on a
 *  THROWN request). The drain now returns its terminal job and the caller
 *  branches on it, so the only path to "complete" is `status === 'done'`.
 *
 *  KB-UX-10 — one `busy` flag was held across the whole drain loop, which
 *  disabled Cancel for the entire job: the control existed and could never be
 *  used on a long reindex, which is the only kind anyone wants to cancel. It is
 *  split into `starting` (the POST) and `draining` (the loop); Cancel is live
 *  throughout the drain, and the loop stops as soon as the job leaves `running`.
 *  `resume` also had no `.catch`, so a mid-resume failure was silent.
 *
 *  KBX-2 — Resume was rendered ONLY for `paused`, although `resume()` does
 *  nothing status-specific: it just re-enters the drain. A job stranded in
 *  `running` by a closed tab therefore offered exactly one control, Cancel,
 *  which discards the entire staged rebuild — so the in-product exit from "every
 *  write to this collection 409s" was "throw the work away and start over", and
 *  the non-destructive exit was implemented and unreachable. Both statuses now
 *  render it, with copy that distinguishes continuing a stalled rebuild from
 *  resuming a budget-paused one.
 *
 *  KBX-3 — nothing polled and `updatedAt` was rendered nowhere, so the screen
 *  for a healthy in-flight reindex and the screen for one abandoned three days
 *  ago were pixel-identical: a determinate bar parked at the last drain's count,
 *  a percentage, a token-spend line, none of it labelled last-known. The stamp
 *  and the not-advancing state are `DESIGN.md` §4.6's `stale` row. */
function ReindexPanel({ reindex, orgId, collectionId, collectionName, currentProvider, canAct, actPending }: {
  reindex: ReindexController;
  orgId: string;
  collectionId: string;
  collectionName: string;
  currentProvider: string;
  /** KB2UX-1 — the caller holds `host:org:manage` in this org (or the read is
   *  still in flight). Every reindex WRITE route asks for it, and it is
   *  owner-only by default, so an `admin` reaching this admin-tier page used to
   *  be offered Start / Continue / Discard and refused on each. Progress stays
   *  visible to everyone who can read the collection; only the actions go. */
  canAct: boolean;
  actPending: boolean;
}): JSX.Element {
  const { t } = useTranslation('kb');
  const [provider, setProvider] = useState<EmbeddingProvider>('local');
  const [credentialRef, setCredentialRef] = useState('');
  const selectionVersion = useRef(0);
  const selectedChoice = useRef({ provider, credentialRef });
  selectedChoice.current = { provider, credentialRef };
  const confirming = useRef(false);
  const permission = useRef({ canAct, actPending });
  permission.current = { canAct, actPending };
  const [starting, setStarting] = useState(false);
  const { job, setJob, draining, setDraining } = reindex;
  const keys = useStoredCredentialRefs({
    enabled: canAct && provider !== 'local', scopeKey: `${orgId}:${collectionId}:${provider}`,
    onInvalidate: () => { selectionVersion.current += 1; setCredentialRef(''); setStarting(false); setDraining(false); },
  });
  const eligibleRefs = refsForExactProviders(keys.refs ?? [], [provider]);
  const selectedKeyUnverified = Boolean(credentialRef) && (!keys.isVerified() || !eligibleRefs.includes(credentialRef));

  /** Drain until the job leaves `running`, and RETURN the terminal job so the
   *  caller can tell `done` from `failed`/`cancelled`/`paused`. Returning void
   *  is what made every outcome look like success. */
  const runToCompletion = useCallback(async (): Promise<ReindexJob | null> => {
    let last: ReindexJob | null = null;
    const identity = keys.capture();
    for (let i = 0; i < 10000; i++) {
      if (!keys.isCurrent(identity)) return null;
      const next = await drainReindex(orgId, collectionId);
      if (!keys.isCurrent(identity)) return null;
      setJob(next);
      last = next;
      if (next.status !== 'running') return next;
    }
    return last;
  }, [orgId, collectionId, setJob, keys]);

  /** The ONE place a terminal reindex status becomes a message. */
  const reportTerminal = useCallback((terminal: ReindexJob | null): void => {
    if (terminal?.status === 'done') { toast.success(t('reindexDone')); return; }
    if (terminal?.status === 'cancelled') { toast.info(t('reindexCancelled')); return; }
    // KBX-6 — `paused` is still not toasted, but the reason is now true: the
    // Notice below carries `announce`, so it is actually spoken. Before, this
    // early return cited a Notice that announced nothing, and a screen-reader
    // user driving a reindex into the daily embedding budget received NOTHING:
    // no toast (suppressed here), no announcement, no focus change.
    if (terminal?.status === 'paused') return;
    // `failed`, or a drain that never terminated within the loop bound.
    // KB2UX-2 — `terminal.error` is the server's free-text English diagnostic
    // (`kbService.ts` `fail(reason, error)`), not a sentence in the user's
    // language, so it goes to the console and the toast says what is true in
    // every locale. A localized REASON needs a reason code on the job view
    // (backend residue, filed with KB2UX-2).
    if (terminal?.error) console.warn('[kb] reindex failed:', terminal.error);
    toast.error(t('reindexFailed'));
  }, [t]);

  /**
   * KBX-1 — the pre-start gate.
   *
   * `start` used to fire on the first click with no confirm, no notice and no
   * disclosure of any kind, while the field-help below promised the rebuild ran
   * "in the background". Both the cost (every write to this collection is
   * refused until it finishes) and the duration were invisible until the bar
   * appeared. The two genuinely destructive actions on this page both gate; this
   * one, whose cost is the least visible, did not.
   */
  const start = useCallback(async () => {
    if (provider !== selectedChoice.current.provider || credentialRef !== selectedChoice.current.credentialRef
      || confirming.current || starting || !permission.current.canAct || permission.current.actPending
      || (credentialRef && (!keys.isVerified() || !eligibleRefs.includes(credentialRef)))) return;
    const identity = keys.capture();
    const choice = selectionVersion.current;
    const isCurrent = () => keys.isCurrent(identity) && choice === selectionVersion.current;
    confirming.current = true;
    let accepted: boolean;
    try {
      accepted = await confirm({
        title: t('reindexStartConfirm', { name: collectionName }),
        body: credentialRef ? `${t('reindexStartBody')} ${t('reindexKeyConfirm', { provider, ref: credentialRef })}` : t('reindexStartBody'),
        confirmLabel: t('reindexStartAction'),
      });
    } finally { confirming.current = false; }
    // Auth/provider/collection may change while the confirmation is visible.
    if (!accepted || !isCurrent() || !permission.current.canAct || permission.current.actPending
      || (credentialRef && !keys.isVerified())) return;
    setStarting(true);
    let started: ReindexJob;
    try {
      started = await startReindex(orgId, collectionId, { provider, ...(provider !== 'local' && credentialRef ? { credentialRef } : {}) });
      if (!isCurrent()) return;
      setJob(started);
    } catch (e) {
      if (isCurrent()) toast.error(kbActionError(e, 'reindexFailed'));
      return;
    } finally { if (isCurrent()) setStarting(false); }
    setDraining(true);
    try {
      const terminal = await runToCompletion();
      if (isCurrent()) reportTerminal(terminal);
    } catch (e) { if (isCurrent()) toast.error(kbActionError(e, 'reindexFailed')); }
    finally { if (isCurrent()) setDraining(false); }
  }, [orgId, collectionId, collectionName, provider, credentialRef, eligibleRefs, keys, starting, runToCompletion, reportTerminal, setJob, setDraining, t]);

  const resume = useCallback(async () => {
    const identity = keys.capture();
    setDraining(true);
    try { const terminal = await runToCompletion(); if (keys.isCurrent(identity)) reportTerminal(terminal); }
    catch (e) { if (keys.isCurrent(identity)) toast.error(kbActionError(e, 'reindexFailed')); }
    finally { if (keys.isCurrent(identity)) setDraining(false); }
  }, [runToCompletion, reportTerminal, setDraining, keys]);

  /** KBX-7 — confirmed, and named for what it destroys. `reindexCancel` used to
   *  read "Cancel" beside a progress bar, which does not distinguish "stop the
   *  job" from "dismiss this panel", and it fired unguarded although it discards
   *  the entire staged rebuild. */
  const cancel = useCallback(async () => {
    if (!(await confirm({
      title: t('reindexCancelConfirm'),
      body: t('reindexCancelBody'),
      danger: true,
      confirmLabel: t('reindexCancel'),
    }))) return;
    try { setJob(await cancelReindex(orgId, collectionId)); }
    catch (e) { toast.error(kbActionError(e, 'reindexCancelFailed')); }
  }, [orgId, collectionId, setJob, t]);

  const busy = starting || draining;
  const active = job && (job.status === 'running' || job.status === 'paused' || job.status === 'cutting-over');
  const pct = job && job.totalChunks > 0 ? Math.round((job.embeddedChunks / job.totalChunks) * 100) : 0;
  const progressLabel = job ? t('reindexProgress', { pct, done: formatNumber(job.embeddedChunks), total: formatNumber(job.totalChunks) }) : '';

  return (
    <div className="surface-card u-gap-2">
      <div className="u-flex u-items-center u-gap-2 u-wrap">
        <h2 className="u-fs-16 u-m-0 u-flex-1">{t('reindexHeading')}</h2>
        {active ? (
          <Button variant="quiet" size="sm" disabled={reindex.refreshing} onClick={() => reindex.refresh()}>
            <RotateCwIcon size={13} aria-hidden /> {t('reindexRefresh')}
          </Button>
        ) : null}
      </div>

      {/* KB-UX-11 — the mount read's failure used to be swallowed by
          `.catch(() => {})`, so a collection with a LIVE job rendered the idle
          Start form: the operator was invited to start a second rebuild of a
          collection that was already locked. */}
      {reindex.jobReadFailed ? (
        <Notice variant="error" announce={t('reindexJobReadFailed')}>
          {t('reindexJobReadFailed')}{' '}
          <Button variant="quiet" size="sm" onClick={() => reindex.refresh()}>{t('common:retry')}</Button>
        </Notice>
      ) : null}

      <div className="field u-flex u-flex-col u-gap-1">
        <span className="field-label u-m-0">{t('reindexLabel')}</span>
        {active ? (
          <div className="u-flex u-flex-col u-gap-1">
            <div className="u-flex u-items-center u-gap-2 u-fs-12">
              {/* KBX-14 — `.kbase-progress` gives the UA bar the app's own accent
                  instead of the platform default. (The `KB-UX-18` light/dark
                  claim was corrected: `color-scheme` already makes the UA paint
                  dark chrome, so what was missing is brand fidelity, not parity.) */}
              <progress className="u-flex-1 kbase-progress" value={job!.embeddedChunks} max={job!.totalChunks} aria-label={progressLabel} />
              <span className="muted">{progressLabel}</span>
            </div>
            {job!.costSpentTokens > 0 && <span className="muted u-fs-11">{t('reindexCost', { tokens: formatNumber(job!.costSpentTokens) })}</span>}
            {/* KBX-3 — the §4.6 `stale` row: say the data is last-known, and
                when. Rendered for every live job, not only a stalled one,
                because "when did this last move?" is the question the bar
                cannot answer. */}
            <span className="muted u-fs-11" title={formatDateTime(job!.updatedAt)}>
              {t('reindexUpdatedAt', { when: formatRelativeTime(job!.updatedAt) })}
            </span>
            {/* KB2UX-2 — `job.error` here is the server's English budget
                diagnostic ("Daily embed budget reached (N tokens; M used)…"),
                which was rendered verbatim in all four locales. `paused` has
                exactly one writer — the embed budget — so the localized
                sentence states the same fact. */}
            {job!.status === 'paused' && (
              <Notice variant="warning" announce={t('reindexPausedAnnounce')}>{t('reindexPaused')}</Notice>
            )}
            {/* KBX-3 — the state that did not exist: a job that is not
                advancing. The copy is written for ADR 0643's end state (D1b: a
                scheduler drains it without a browser; D1a: a `running` job whose
                lease goes unrenewed is cancelled and its staging vectors
                dropped), so it tells the operator what will happen if they do
                nothing as well as what they can do now. */}
            {reindex.stalled && (
              <Notice variant="warning" announce={t('reindexStalledAnnounce')}>{t('reindexStalled')}</Notice>
            )}
            {canAct ? (<div className="u-flex u-gap-2 u-wrap">
              {/* KBX-2 — rendered for `running` as well as `paused`. `resume()`
                  is status-agnostic; only this condition was not. */}
              <Button variant="primary" className="u-fs-12" disabled={busy || actPending} onClick={() => void resume()}>
                {job!.status === 'paused' ? t('reindexResume') : t('reindexContinue')}
              </Button>
              {/* KB-UX-10 — NOT `disabled={busy}`. Cancel was dead for the whole
                  drain, i.e. exactly when a user wants it. */}
              <Button variant="secondary" className="u-fs-12" disabled={actPending} onClick={() => void cancel()}>{t('reindexCancel')}</Button>
            </div>) : null}
          </div>
        ) : !canAct ? null : (
          <div className="u-flex u-items-center u-gap-2 u-wrap">
            <select value={provider} onChange={(e) => { selectionVersion.current += 1; selectedChoice.current = { provider: e.target.value as EmbeddingProvider, credentialRef: '' }; setCredentialRef(''); setProvider(e.target.value as EmbeddingProvider); }} className="u-w-auto" disabled={busy} aria-label={t('reindexLabel')}>
              <option value="local">{t('reindexProviderLocal')}</option>
              <option value="openai">OpenAI</option>
              <option value="google">Google</option>
              <option value="cohere">Cohere</option>
            </select>
            <Button variant="primary" className="u-fs-12" disabled={busy || actPending || selectedKeyUnverified} onClick={() => void start()}>{t('reindexStart')}</Button>
          </div>
        )}
        {canAct && !active && provider !== 'local' ? <>
          <StoredCredentialField label={t('reindexKeyLabel')} help={t('reindexKeyHelp')} value={credentialRef} refs={eligibleRefs} emptyLabel={t('reindexKeyDefault')} disabled={busy || keys.pending} onChange={ref => { selectionVersion.current += 1; selectedChoice.current = { provider, credentialRef: ref }; setCredentialRef(ref); }} />
          {keys.pending ? <Notice variant={keys.failed ? 'warning' : 'info'} announce={t(keys.failed ? 'reindexKeysFailed' : 'reindexKeysLoading')}>
            {t(keys.failed ? 'reindexKeysFailed' : 'reindexKeysLoading')}
            {keys.failed ? <Button variant="link" disabled={busy} onClick={keys.retry}>{t('common:retry')}</Button> : null}
          </Notice> : eligibleRefs.length === 0 ? <Notice variant="info">{t('reindexKeysEmpty')}</Notice> : null}
        </> : null}
        <span className="field-help">{t('reindexHint', { current: currentProvider })}</span>
        {canAct ? null : <span className="field-help">{t('reindexOwnerOnly')}</span>}
      </div>
    </div>
  );
}
