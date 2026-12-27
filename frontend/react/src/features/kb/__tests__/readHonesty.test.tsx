/**
 * Knowledge Base — a failed read never borrows an empty read's meaning.
 *
 * `features/kb/` had ZERO frontend tests (`KB-UX-16`), which is why `KB-UX-1`,
 * `KB-UX-2` and `KB-UX-4` could all ship at once: each of the three is invisible
 * to a typecheck and to a build gate, and each renders a CONFIDENT FALSE CLAIM
 * rather than an error, so nothing about it looks wrong in a screenshot either.
 *
 * Every assertion here is BOTH-POLARITY. An "absent" assertion on its own is
 * vacuous — a page that rendered nothing at all would satisfy "no `No matches`
 * on screen" — so each failure case is paired with the success case that proves
 * the honest branch still exists and is reachable.
 *
 * The one that needed the most care is the RETRY. This repo has reintroduced,
 * three times in one week, a "fix" that clears the failure flag while stale
 * empty data remains: for the frame between the retry click and the settle, the
 * false-empty state is back on screen. `runSearch` and `reloadDocs` clear the
 * DATA and the FLAG together.
 *
 * CORRECTED 2026-08-18 — this docblock used to say "the tests below assert the
 * DOM *between* the click and the resolve", present tense, plural. Only ONE
 * does: the search-retry arm, via a hand-resolved deferred promise. The other
 * retries settle under `waitFor`, which by construction skips straight past the
 * frame that holds this bug — so for those the between-frames property is NOT
 * witnessed here. Stated plainly rather than left as a claim the file does not
 * keep: "all of the tests assert X" is exactly the kind of sentence a later
 * reader trusts instead of re-deriving.
 *
 * A third path is protected by something else entirely. `useOrgSelection`'s
 * retry (`ui/useOrgSelection.ts:113`) bumps `reload` ONLY — it clears neither
 * `orgs` nor `orgsFailed`. It is still safe, because `ui/OrgSelectionState`
 * branches FAILED-FIRST, so the stale failure flag holds the failure state on
 * screen. Branch order, not the clearing mechanism, is what protects it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, cleanup, screen, waitFor, act, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

type Kb = typeof import('../kbClient.js');
/** The WIRE shape of a hit. `kbClient.ts` types `score` as required, but the
 *  wire may omit it — the page already branches on `typeof h.score` (KB-UX-14).
 *  Typed honestly here rather than cast; the client type is a grade-code row. */
type WireHit = Omit<import('../kbClient.js').SearchHit, 'score'> & { score?: number };
const api = vi.hoisted(() => ({
  listOrgs: vi.fn<Kb['listOrgs']>(),
  listCollections: vi.fn<Kb['listCollections']>(),
  listDocuments: vi.fn<Kb['listDocuments']>(),
  search: vi.fn<(orgId: string, collectionId: string, query: string) => Promise<WireHit[]>>(),
  startReindex: vi.fn<Kb['startReindex']>(),
  drainReindex: vi.fn<Kb['drainReindex']>(),
  getReindexJob: vi.fn<Kb['getReindexJob']>(),
  cancelReindex: vi.fn<Kb['cancelReindex']>(),
  getDocument: vi.fn<Kb['getDocument']>(),
  getPassage: vi.fn<Kb['getPassage']>(),
}));
vi.mock('../kbClient.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../kbClient.js')>();
  // ADR 0904 — the page also reads the quality report; a unit test must not reach it live.
  return { ...orig, getQuality: async () => [], ...api };
});

// The Drive-sync panel does its own gated fetch; stub it so this file stays
// about the KB page's own reads.
vi.mock('../../knowledge-sync/KnowledgeSyncPanel.js', () => ({
  KnowledgeSyncPanel: () => <div data-testid="sync-panel" />,
}));
vi.mock('../../media/mediaClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, listCollections: vi.fn(async () => []) };
});

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../../ui/toast.js', () => ({ toast: toasts }));

// KBX-1 / KBX-7 — Start and Discard are now gated behind `ui/confirm`. This file
// is about read honesty, not about the gates (those are pinned in
// `reindexLifecycle.test.tsx`), so it answers yes and stays on its own subject.
const confirmMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../../ui/confirm.js', () => ({ confirm: confirmMock }));

// KB2UX-1 — the page reads the caller's per-org authority. These suites test
// what an OWNER sees; `orgAccess.test.tsx` covers the narrower callers.
const accessApi = vi.hoisted(() => ({
  getEffectiveAccess: vi.fn<typeof import('../../../client/accessClient.js')['getEffectiveAccess']>(),
}));
vi.mock('../../../client/accessClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...accessApi };
});
// KNO-12 — the page asks which campaign briefs cite each document.
type Briefs = typeof import('../../campaign-brief/campaignBriefClient.js');
const briefApi = vi.hoisted(() => ({ listBriefs: vi.fn<Briefs['listBriefs']>() }));
vi.mock('../../campaign-brief/campaignBriefClient.js', async (importOriginal) => ({ ...(await importOriginal<Briefs>()), ...briefApi }));
import { KnowledgeBasePage } from '../KnowledgeBasePage.js';
import { FeatureDisabledError, type CampaignBrief } from '../../campaign-brief/campaignBriefClient.js';
import { briefsCiting, citingCount, useBriefUse } from '../DocumentUsedIn.js';
import type { KbCollection, Org, ReindexJob } from '../kbClient.js';
import type { EffectiveAccess } from '../../../client/accessClient.js';

const OWNER_ACCESS: EffectiveAccess = { roles: ['owner'], scopes: ['workspace:read', 'workspace:write', 'host:org:manage'], basis: 'member' };

const ORG: Org = { orgId: 'o1', name: 'Acme' };
const COLLECTION: KbCollection = {
  collectionId: 'c1', name: 'HR Policies', documentCount: 1, chunkCount: 3,
  updatedAt: '2026-08-18T00:00:00.000Z',
};

beforeEach(() => {
  // resetAllMocks, not clearAllMocks: the *Once queues survive a clear, and a
  // leftover queued response silently answers the NEXT test (observed).
  vi.resetAllMocks();
  accessApi.getEffectiveAccess.mockResolvedValue(OWNER_ACCESS);
  window.history.replaceState({}, '', '/kb');
  api.listOrgs.mockResolvedValue([ORG]);
  api.listCollections.mockResolvedValue([COLLECTION]);
  api.listDocuments.mockResolvedValue([]);
  api.getReindexJob.mockResolvedValue(null);
  confirmMock.mockResolvedValue(true);
  briefApi.listBriefs.mockResolvedValue([]);
});
afterEach(cleanup);

const view = (path = '/kb?org=o1&collection=c1'): void => {
  window.history.replaceState({}, '', path);
  render(<MemoryRouter initialEntries={[path]}><KnowledgeBasePage /></MemoryRouter>);
};

/** A promise the test resolves by hand, so the in-flight FRAME is observable. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/* ─── KB-UX-1: search ──────────────────────────────────────────── */

describe('KB-UX-1 — a failed search does not render the previous answer', () => {
  it('a search that FAILS after a successful EMPTY one must not re-render "No matches"', async () => {
    api.search.mockResolvedValueOnce([]);
    view();

    fireEvent.change(await screen.findByLabelText('Ask a question…'), { target: { value: 'pto' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    // The honest empty state exists and is reachable — the positive control
    // without which the absence below proves nothing.
    expect(await screen.findByText('No matches — add documents, or try a different question.')).toBeTruthy();

    api.search.mockRejectedValueOnce(new Error('search_500'));
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    expect(await screen.findByText('Search failed')).toBeTruthy();
    expect(screen.queryByText('No matches — add documents, or try a different question.')).toBeNull();
    expect(screen.getByText(/Nothing was searched for/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('a search that FAILS after a successful NON-EMPTY one must not leave the old hits on screen', async () => {
    api.search.mockResolvedValueOnce([
      { chunkId: 'k1', documentId: 'd1', title: 'PTO Policy', chunkIndex: 0, text: '15 days of PTO', score: 0.9 },
    ]);
    view();

    fireEvent.change(await screen.findByLabelText('Ask a question…'), { target: { value: 'pto' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('15 days of PTO')).toBeTruthy();

    api.search.mockRejectedValueOnce(new Error('search_500'));
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    expect(await screen.findByText('Search failed')).toBeTruthy();
    // The previous query's answer, under the new question, was the whole defect.
    expect(screen.queryByText('15 days of PTO')).toBeNull();
  });

  it('the RETRY frame shows neither the stale hits nor "No matches" while it is in flight', async () => {
    api.search.mockResolvedValueOnce([]);
    view();
    fireEvent.change(await screen.findByLabelText('Ask a question…'), { target: { value: 'pto' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('No matches — add documents, or try a different question.')).toBeTruthy();

    api.search.mockRejectedValueOnce(new Error('search_500'));
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByText('Search failed');

    // Retry, and HOLD the request open. This is the frame the "clear the flag
    // but keep the data" fix re-broke three times.
    const pending = deferred<WireHit[]>();
    api.search.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(screen.queryByText('No matches — add documents, or try a different question.')).toBeNull();
    expect(screen.queryByText('Search failed')).toBeNull();

    await act(async () => { pending.resolve([]); await pending.promise; });
    // …and it terminates honestly once the read actually answers.
    expect(await screen.findByText('No matches — add documents, or try a different question.')).toBeTruthy();
  });

  it('an absent score renders an em-dash, not a confident 0.000 (KB-UX-14)', async () => {
    api.search.mockResolvedValueOnce([
      // The wire may omit `score`; the client type says otherwise, which is why
      // the page's `h.score ?? 0` looked safe and fabricated a number instead.
      { chunkId: 'k1', documentId: 'd1', title: 'PTO Policy', chunkIndex: 0, text: 'unscored passage' },
      { chunkId: 'k2', documentId: 'd1', title: 'PTO Policy', chunkIndex: 1, text: 'scored passage', score: 0.812 },
    ]);
    view();
    fireEvent.change(await screen.findByLabelText('Ask a question…'), { target: { value: 'pto' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    expect(await screen.findByText('unscored passage')).toBeTruthy();
    expect(screen.getByText('0.812')).toBeTruthy();   // positive control
    expect(screen.queryByText('0.000')).toBeNull();
    expect(screen.getByText('—')).toBeTruthy();
  });
});

/* ─── KB-UX-4: list reads ──────────────────────────────────────── */

describe('KB-UX-4 — a failed list read terminates, and offers a retry', () => {
  it('orgs FAIL: the shared honest card, never "No organizations" and never a perpetual skeleton', async () => {
    api.listOrgs.mockRejectedValue(new Error('orgs_500'));
    view('/kb');
    expect(await screen.findByText('Could not load your organizations')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByText('No organizations')).toBeNull();
    expect(document.querySelector('.skeleton')).toBeNull();
    // The org-gated read must not have started.
    expect(api.listCollections).not.toHaveBeenCalled();
  });

  it('orgs SUCCEED but are empty: the real zero-organization card survives', async () => {
    api.listOrgs.mockResolvedValue([]);
    view('/kb');
    expect(await screen.findByText('No organizations')).toBeTruthy();
    expect(screen.queryByText('Could not load your organizations')).toBeNull();
    expect(document.querySelector('.skeleton')).toBeNull();
  });

  it('collections FAIL: a retryable card, never "No collections yet", and the retry re-reads', async () => {
    api.listCollections.mockRejectedValueOnce(new Error('collections_500'));
    view('/kb?org=o1');

    expect(await screen.findByText('Failed to load collections.')).toBeTruthy();
    expect(screen.queryByText('No collections yet.')).toBeNull();

    api.listCollections.mockResolvedValueOnce([COLLECTION]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]!);
    expect(await screen.findByRole('link', { name: 'HR Policies' })).toBeTruthy();
    expect(screen.queryByText('Failed to load collections.')).toBeNull();
  });

  it('documents FAIL: a retryable card, never the "No documents" empty state', async () => {
    api.listDocuments.mockRejectedValue(new Error('documents_500'));
    view();
    expect(await screen.findByText('Failed to load documents.')).toBeTruthy();
    expect(screen.queryByText('No documents')).toBeNull();
    expect(screen.getByText(/This is a failed read, not an empty collection/)).toBeTruthy();
  });

  it('documents SUCCEED with []: the genuine empty state survives', async () => {
    view();
    expect(await screen.findByText('No documents')).toBeTruthy();
    expect(screen.queryByText('Failed to load documents.')).toBeNull();
  });
});

/* ─── KB-UX-2: reindex ─────────────────────────────────────────── */

describe('KB-UX-2 — a reindex that did not complete does not report completion', () => {
  const job = (over: Partial<ReindexJob> = {}): ReindexJob => ({
    collectionId: 'c1', targetSpec: { provider: 'local' }, fromSig: 'a', toSig: 'b',
    totalChunks: 10, embeddedChunks: 10, status: 'done', costEstimateTokens: 0, costSpentTokens: 0,
    startedAt: '2026-08-18T00:00:00.000Z', updatedAt: '2026-08-18T00:00:00.000Z', ...over,
  });

  const startReindexAndSettle = async (terminal: Partial<ReindexJob>): Promise<void> => {
    api.startReindex.mockResolvedValue(job({ status: 'running', embeddedChunks: 0 }));
    api.drainReindex.mockResolvedValue(job(terminal));
    view();
    fireEvent.click(await screen.findByRole('button', { name: 'Reindex' }));
    await waitFor(() => expect(api.drainReindex).toHaveBeenCalled());
  };

  it('a FAILED job reports the failure — the branch that was unreachable', async () => {
    await startReindexAndSettle({ status: 'failed', error: 'embedding provider rejected the key' });
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    expect(toasts.success).not.toHaveBeenCalled();
    // KB2UX-2 — the toast is the localized sentence; the server's English
    // diagnostic is for the console only (it used to be interpolated in).
    expect(toasts.error).toHaveBeenCalledWith('Reindex failed');
    expect(String(toasts.error.mock.calls[0]![0])).not.toContain('embedding provider rejected the key');
  });

  it('a CANCELLED job does not report completion', async () => {
    await startReindexAndSettle({ status: 'cancelled' });
    await waitFor(() => expect(toasts.info).toHaveBeenCalledWith('Reindex cancelled'));
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it('a PAUSED job does not report completion (the budget Notice already says it, and persists)', async () => {
    await startReindexAndSettle({ status: 'paused', error: 'daily embedding budget reached' });
    await waitFor(() => expect(api.drainReindex).toHaveBeenCalled());
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it('positive control: a DONE job still reports completion', async () => {
    await startReindexAndSettle({ status: 'done' });
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith('Reindex complete'));
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it('KB-UX-10 — Cancel is live DURING the drain, not disabled for the whole job', async () => {
    api.startReindex.mockResolvedValue(job({ status: 'running', embeddedChunks: 0 }));
    const pending = deferred<ReindexJob>();
    api.drainReindex.mockReturnValueOnce(pending.promise);
    api.cancelReindex.mockResolvedValue(job({ status: 'cancelled' }));
    view();

    fireEvent.click(await screen.findByRole('button', { name: 'Reindex' }));
    const cancel = await screen.findByRole('button', { name: 'Discard rebuild' });
    expect(cancel.hasAttribute('disabled')).toBe(false);
    // KBX-7 — the click now awaits a confirm before it reaches the API, so the
    // assertion has to settle rather than read synchronously. The property under
    // test is unchanged: the control is LIVE (not `disabled`) mid-drain.
    await act(async () => { fireEvent.click(cancel); });
    await waitFor(() => expect(api.cancelReindex).toHaveBeenCalled());

    await act(async () => { pending.resolve(job({ status: 'cancelled' })); await pending.promise; });
  });
});

/* ─── Campaign Studio KNO-05: a passage opens its document ─────── */
// Sabotages (each run, each red): the button opening nothing (no `?doc=`); the
// button offered for a document that is not in the list.
describe('KNO-05 — a search passage opens its document', () => {
  it('the hit names its section and page, and Open document selects that document', async () => {
    const doc = { documentId: 'd1', title: 'PTO Policy', source: { kind: 'text' as const }, chunkCount: 3, createdAt: '2026-08-18T00:00:00.000Z' };
    api.listDocuments.mockResolvedValue([doc]);
    api.getDocument.mockResolvedValue({ ...doc, text: 'Everyone gets 15 days of PTO.' });
    api.search.mockResolvedValueOnce([
      { chunkId: 'k1', documentId: 'd1', title: 'PTO Policy', chunkIndex: 0, text: '15 days of PTO', score: 0.9, headingPath: ['Leave', 'Paid time off'], pageNumber: 2 },
      { chunkId: 'k2', documentId: 'gone', title: 'Old handbook', chunkIndex: 0, text: 'superseded', score: 0.4 },
    ]);
    view();
    fireEvent.change(await screen.findByLabelText('Ask a question…'), { target: { value: 'pto' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('In: Leave › Paid time off')).toBeTruthy();
    expect(screen.getByText('Page 2')).toBeTruthy();
    // A passage whose document is not in the list offers no button.
    expect(screen.queryByRole('button', { name: 'Open document: Old handbook' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open document: PTO Policy' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /back to documents/i })).toBeTruthy());
    expect(api.getDocument).toHaveBeenCalledWith('o1', 'c1', 'd1');
  });
});

/* ─── Campaign Studio KNO-06: a citation opens the document at its passage ───── */
// Red when: the passage is not read through the document's collection; the mark is
// placed where the text differs from the passage; a changed passage (fingerprint) is
// not said; a passage gone from the document reads as a failure, or a failure as gone;
// the reader keeps its preview cut with the mark past it.
describe('KNO-06 — a cited passage, quoted and marked in the document', () => {
  const DOC = { documentId: 'd1', title: 'Company facts', source: { kind: 'text' as const }, chunkCount: 2, createdAt: '2026-08-18T00:00:00.000Z' };
  // Longer than the reader's 40,000-character preview, so the passage sits past the cut.
  const TEXT = `${'Intro. '.repeat(6000)}Acme serves 450 warehouses.`;
  const START = TEXT.indexOf('Acme serves');
  const PASSAGE = { documentId: 'd1', title: 'Company facts', chunkIndex: 1, text: 'Acme serves 450 warehouses.', headingPath: ['About', 'Scale'], pageNumber: 3, fingerprint: 'aaaa1111', start: START, end: START + 27 };
  const openAt = async (path: string): Promise<void> => {
    api.listDocuments.mockResolvedValue([DOC]);
    api.getDocument.mockResolvedValue({ ...DOC, text: TEXT });
    view(path);
    await screen.findByRole('button', { name: /back to documents/i });
  };

  it('quotes the passage with where it is, and marks it in the full text (past the preview cut)', async () => {
    api.getPassage.mockResolvedValue(PASSAGE);
    await openAt('/kb?org=o1&collection=c1&doc=d1&passage=1&fp=aaaa1111');
    const card = await screen.findByTestId('cited-passage');
    expect(api.getPassage).toHaveBeenCalledWith('o1', 'c1', 'd1', 1);
    expect(card.textContent).toContain('About › Scale › Page 3');
    expect(card.textContent).toContain('It is highlighted in the document below.');
    expect(card.textContent).not.toContain('changed since');
    expect(screen.getByTestId('cited-mark').textContent).toBe('Acme serves 450 warehouses.');
    // No "show full" button: the mark is past the preview, so the whole text is shown.
    expect(screen.queryByRole('button', { name: /show full document/i })).toBeNull();
  });

  it('a changed passage says so; one that no longer lines up with the text is quoted but not marked', async () => {
    api.getPassage.mockResolvedValue({ ...PASSAGE, fingerprint: 'bbbb2222', start: START + 1, end: START + 28 });
    await openAt('/kb?org=o1&collection=c1&doc=d1&passage=1&fp=aaaa1111');
    const card = await screen.findByTestId('cited-passage');
    expect(card.textContent).toContain('This passage has changed since it was cited.');
    expect(card.textContent).toContain("It couldn't be highlighted in the document below.");
    expect(screen.queryByTestId('cited-mark')).toBeNull();
  });

  it('a passage gone from the document is said apart from a failed read, which offers a retry', async () => {
    const { KbPassageMissing } = await vi.importActual<typeof import('../kbClient.js')>('../kbClient.js');
    api.getPassage.mockRejectedValueOnce(new KbPassageMissing('gone'));
    await openAt('/kb?org=o1&collection=c1&doc=d1&passage=7');
    expect(await screen.findByText(/This passage is no longer in the document/)).toBeTruthy();
    cleanup();
    api.getPassage.mockRejectedValueOnce(new Error('down')).mockResolvedValue(PASSAGE);
    await openAt('/kb?org=o1&collection=c1&doc=d1&passage=1');
    expect(await screen.findAllByText("The cited passage didn't load.")).not.toHaveLength(0);
    expect(screen.queryByText(/no longer in the document/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('cited-mark')).toBeTruthy();
  });

  it('without ?passage nothing is read and nothing is marked; a malformed one is ignored', async () => {
    await openAt('/kb?org=o1&collection=c1&doc=d1');
    await openAtAgain('/kb?org=o1&collection=c1&doc=d1&passage=1.5');
    expect(api.getPassage).not.toHaveBeenCalled();
    expect(screen.queryByTestId('cited-passage')).toBeNull();
  });
  const openAtAgain = async (path: string): Promise<void> => { cleanup(); await openAt(path); };
});

/* ─── Campaign Studio KNO-12 (part): where a document is used ───── */
// Red when: a brief that does not cite the document is listed, or one that does is
// not; another org's briefs are read; a failed read says "not used" or adds a chip;
// a workspace without Campaign Brief is told anything; a zero count adds a chip; the
// stale mark is dropped; the link does not open that brief; an old org's answer is
// shown under a new org.
describe('KNO-12 — a document shows the campaign briefs that used it', () => {
  const brief = (id: string, name: string, docs: string[] | null, stale = false): CampaignBrief => ({
    id, orgId: 'o1', name, kernelStale: stale,
    ...(docs ? { kernel: { headline: '', supportingStatement: '', proofPoints: [], primaryCta: '', secondaryCta: '', tone: '', channelTones: {}, sourceDocIds: docs, generatedAt: '' } } : {}),
  } as Partial<CampaignBrief> as CampaignBrief);
  const BRIEFS = [brief('b2', 'Spring launch', ['d1', 'd9']), brief('b1', 'Autumn sale', ['d1'], true), brief('b3', 'No kernel yet', null), brief('b4', 'Other source', ['d2'])];
  const D1 = { documentId: 'd1', title: 'PTO Policy', source: { kind: 'text' as const }, chunkCount: 3, createdAt: '2026-08-18T00:00:00.000Z' };
  const D3 = { ...D1, documentId: 'd3', title: 'Unused note' };
  const open = async (id: string): Promise<void> => {
    api.listDocuments.mockResolvedValue([D1, D3]);
    api.getDocument.mockImplementation(async (_o, _c, docId) => ({ ...(docId === 'd1' ? D1 : D3), text: 'text' }));
    view(`/kb?org=o1&collection=c1&doc=${id}`);
    await screen.findByRole('button', { name: /back to documents/i });
  };

  it('lists exactly the briefs whose kernel cites the document, by name', () => {
    expect(briefsCiting(BRIEFS, 'd1')).toEqual([{ id: 'b1', name: 'Autumn sale', stale: true }, { id: 'b2', name: 'Spring launch', stale: false }]);
    expect(briefsCiting(BRIEFS, 'd2')).toEqual([{ id: 'b4', name: 'Other source', stale: false }]);
    expect(briefsCiting(BRIEFS, 'd')).toEqual([]);
    expect([citingCount(BRIEFS, 'd1'), citingCount(BRIEFS, 'd3'), citingCount('error', 'd1'), citingCount('off', 'd1'), citingCount(null, 'd1')]).toEqual([2, 0, null, null, null]);
  });

  it('the open document names its briefs with links and the out-of-date mark; the list rows carry the count', async () => {
    briefApi.listBriefs.mockResolvedValue(BRIEFS);
    await open('d1');
    const box = await screen.findByTestId('doc-used-in');
    expect(briefApi.listBriefs.mock.calls).toEqual([['o1']]);
    const items = within(box).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Autumn sale Messaging out of date', 'Spring launch']);
    expect(within(box).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/campaign-brief?brief=b1', '/campaign-brief?brief=b2']);
    expect(within(box).getByText(/Pages, ads and emails are not tracked yet/)).toBeTruthy();
    // Back in the list: the cited document has a count chip, the uncited one has none.
    fireEvent.click(screen.getByRole('button', { name: /back to documents/i }));
    await waitFor(() => expect(screen.getAllByTestId('doc-used-in-chip').map((c) => c.textContent)).toEqual(['Used in 2 briefs']));
    // The list layout carries the same count as the card layout.
    fireEvent.click(within(screen.getByRole('group', { name: /view/i })).getByRole('button', { name: 'List' }));
    await waitFor(() => expect(document.querySelector('.list-view')).toBeTruthy());
    expect(screen.getAllByTestId('doc-used-in-chip').map((c) => c.textContent)).toEqual(['Used in 2 briefs']);
    fireEvent.click(within(screen.getByRole('group', { name: /view/i })).getByRole('button', { name: 'Grid' }));
  });

  it('a document no brief cites says so; a failed read says it could not be read, never "not used"', async () => {
    briefApi.listBriefs.mockResolvedValue(BRIEFS);
    await open('d3');
    expect(within(await screen.findByTestId('doc-used-in')).getByText('No campaign brief’s messaging was grounded in this document.')).toBeTruthy();
    cleanup();
    briefApi.listBriefs.mockRejectedValue(new Error('500'));
    await open('d1');
    expect((await screen.findByTestId('doc-used-in-unread')).textContent).toBe('Which campaign briefs use this document could not be read.');
    expect(screen.queryByTestId('doc-used-in')).toBeNull();
    expect(screen.queryByText('No campaign brief’s messaging was grounded in this document.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /back to documents/i }));
    await screen.findByText('Unused note');
    expect(screen.queryByTestId('doc-used-in-chip')).toBeNull();
  });

  it('one org\'s briefs are never shown under another org', async () => {
    const later = deferred<CampaignBrief[]>();
    briefApi.listBriefs.mockImplementation((orgId) => (orgId === 'o1' ? Promise.resolve(BRIEFS) : later.promise));
    const hook = renderHook(({ orgId }: { orgId: string }) => useBriefUse(orgId), { initialProps: { orgId: 'o1' } });
    await waitFor(() => expect(hook.result.current).toEqual(BRIEFS));
    hook.rerender({ orgId: 'o2' });
    // The second org's read has not answered: nothing is known, and the first org's answer is gone.
    expect(hook.result.current).toBeNull();
    await act(async () => { later.resolve([]); await later.promise; });
    expect(hook.result.current).toEqual([]);
  });

  it('a workspace without Campaign Brief is told nothing at all', async () => {
    briefApi.listBriefs.mockRejectedValue(new FeatureDisabledError('Campaign Brief is not enabled'));
    await open('d1');
    await waitFor(() => expect(briefApi.listBriefs).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('doc-used-in')).toBeNull();
    expect(screen.queryByTestId('doc-used-in-unread')).toBeNull();
  });
});

