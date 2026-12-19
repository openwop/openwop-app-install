/**
 * ADR 1250 — folders and tags on the Knowledge Base page: filtering the list and the search,
 * editing one document and many, and what happens when a read or a save fails.
 *
 * Red when: the filter stops reaching search, or an answer given under another filter stays on
 * screen; a failed document read reads as "no tags"; a save that fails closes the dialog or
 * blames a reindex; a partial bulk save reports success or retries what was saved; a filter,
 * tick or late answer crosses to another collection; or a reader or synced collection is
 * offered the edit controls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

type Kb = typeof import('../kbClient.js');
const api = vi.hoisted(() => ({
  listOrgs: vi.fn<Kb['listOrgs']>(), listCollections: vi.fn<Kb['listCollections']>(), listDocuments: vi.fn<Kb['listDocuments']>(),
  getReindexJob: vi.fn<Kb['getReindexJob']>(), search: vi.fn<Kb['search']>(), ingestText: vi.fn<Kb['ingestText']>(),
  updateDocumentLabels: vi.fn<Kb['updateDocumentLabels']>(), bulkUpdateDocumentLabels: vi.fn<Kb['bulkUpdateDocumentLabels']>(),
}));
vi.mock('../kbClient.js', async (original) => ({ ...await original<Kb>(), getQuality: async () => [], ...api }));
vi.mock('../../knowledge-sync/KnowledgeSyncPanel.js', () => ({ KnowledgeSyncPanel: () => <div /> }));
vi.mock('../../media/mediaClient.js', async (original) => ({ ...await original<typeof import('../../media/mediaClient.js')>(), listCollections: vi.fn(async () => []) }));
const access = vi.hoisted(() => vi.fn<typeof import('../../../client/accessClient.js')['getEffectiveAccess']>());
vi.mock('../../../client/accessClient.js', async (original) => ({ ...await original<typeof import('../../../client/accessClient.js')>(), getEffectiveAccess: access }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../../ui/toast.js', () => ({ toast: toasts }));
import { KnowledgeBasePage } from '../KnowledgeBasePage.js';
import { KbRequestError } from '../kbRequestError.js';
import type { KbCollection, KbDocument, SearchHit } from '../kbClient.js';

const LIBRARY: KbCollection = { collectionId: 'c1', name: 'Library', documentCount: 3, chunkCount: 3, updatedAt: '2026-12-16T00:00:00.000Z' };
const OTHER: KbCollection = { ...LIBRARY, collectionId: 'c2', name: 'Second library' };
const doc = (documentId: string, title: string, labels: Pick<KbDocument, 'folder' | 'tags'> = {}): KbDocument => ({
  documentId, title, source: { kind: 'text' }, chunkCount: 1, createdAt: '2026-12-16T00:00:00.000Z', ...labels,
});
const GROCERY = doc('d1', 'Grocery guide', { folder: 'Guides', tags: { industry: ['grocery'] } });
const FASHION = doc('d2', 'Fashion guide', { folder: 'Guides', tags: { industry: ['fashion'] } });
const PLAIN = doc('d3', 'Old note'); // written before ADR 1250
const HIT: SearchHit = { chunkId: 'k1', documentId: 'd1', title: 'Grocery guide', chunkIndex: 0, text: 'a grocery passage', score: 0.5, relevance: 0.5 };

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve: (v: T) => void = () => { throw new Error('not ready'); };
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  access.mockResolvedValue({ roles: ['owner'], scopes: ['workspace:read', 'workspace:write', 'host:org:manage'], basis: 'member' });
  api.listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Acme' }]);
  api.listCollections.mockResolvedValue([LIBRARY, OTHER]);
  api.listDocuments.mockImplementation(async (_org, col) => (col === 'c1' ? [GROCERY, FASHION, PLAIN] : [doc('e1', 'Elsewhere')]));
  api.getReindexJob.mockResolvedValue(null);
  api.search.mockResolvedValue([HIT]);
});
afterEach(cleanup);

const open = async (first = 'Old note'): Promise<void> => {
  render(<MemoryRouter initialEntries={['/kb?org=o1&collection=c1']}><KnowledgeBasePage /></MemoryRouter>);
  await screen.findByText(first);
  // The edit controls settle once the caller's access is known.
  await waitFor(() => expect(access).toHaveBeenCalled());
};
const facet = (name: string): HTMLElement => within(screen.getByRole('group', { name: 'Filter by folder and tags' })).getByLabelText(name);
const choose = (name: string, value: string): void => { fireEvent.change(facet(name), { target: { value } }); };
const ask = async (query: string): Promise<void> => {
  fireEvent.change(screen.getByLabelText('Ask a question…'), { target: { value: query } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Search/ })); });
};
const press = async (root: HTMLElement, name: string): Promise<void> => { await act(async () => { fireEvent.click(within(root).getByRole('button', { name })); }); };
const tick = async (title: string): Promise<void> => {
  const box = await screen.findByRole('checkbox', { name: `Select ${title}` });
  await waitFor(() => expect((box as HTMLInputElement).disabled).toBe(false));
  fireEvent.click(box);
};
const openEditor = async (title: string): Promise<HTMLElement> => {
  const button = await screen.findByRole('button', { name: `Folder and tags for ${title}` });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
  return screen.findByRole('dialog');
};

describe('KNO-10: review and expiry dates', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const day = (offset: number): string => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

  it('the editor saves only the date that changed, clears one with null, and the row then shows it', async () => {
    api.updateDocumentLabels.mockResolvedValue({ ...GROCERY, expiresAt: day(-3) });
    await open();
    const dialog = await openEditor('Grocery guide');
    // Nothing changed yet: there is nothing to save.
    expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Expires after'), { target: { value: day(-3) } });
    await press(dialog, 'Save');
    expect(api.updateDocumentLabels).toHaveBeenCalledWith('o1', 'c1', 'd1', { expiresAt: day(-3) });
    expect(screen.queryByRole('dialog')).toBeNull();
    // The saved row is now marked, and named in the warning list, with no second read.
    expect((await screen.findAllByText(/^Expired /)).length).toBeGreaterThan(0);
    expect(within(screen.getByTestId('kb-dates-attention')).getByText(/1 expired document is left out of search and AI answers: Grocery guide/)).toBeTruthy();

    api.updateDocumentLabels.mockResolvedValue({ ...GROCERY });
    const again = await openEditor('Grocery guide');
    expect((within(again).getByLabelText('Expires after') as HTMLInputElement).value).toBe(day(-3));
    fireEvent.change(within(again).getByLabelText('Expires after'), { target: { value: '' } });
    await press(again, 'Save');
    expect(api.updateDocumentLabels).toHaveBeenLastCalledWith('o1', 'c1', 'd1', { expiresAt: null });
    await waitFor(() => expect(screen.queryByTestId('kb-dates-attention')).toBeNull());
    expect(screen.queryByText(/^Expired /)).toBeNull();
  });

  it('a label and a date changed together go in one request', async () => {
    api.updateDocumentLabels.mockResolvedValue({ ...GROCERY, folder: 'Archive', reviewBy: '2031-01-31' });
    await open();
    const dialog = await openEditor('Grocery guide');
    fireEvent.change(within(dialog).getByLabelText('Folder'), { target: { value: 'Archive' } });
    fireEvent.change(within(dialog).getByLabelText('Review by'), { target: { value: '2031-01-31' } });
    await press(dialog, 'Save');
    expect(api.updateDocumentLabels).toHaveBeenCalledTimes(1);
    expect(api.updateDocumentLabels).toHaveBeenCalledWith('o1', 'c1', 'd1', { folder: 'Archive', reviewBy: '2031-01-31' });
  });

  it('the warning list names each kind once, and says nothing when no date is near', async () => {
    api.listDocuments.mockImplementation(async () => [
      { ...GROCERY, expiresAt: day(-3) },
      { ...FASHION, expiresAt: day(10) },
      { ...PLAIN, reviewBy: day(-5) },
      { ...doc('d4', 'Spec sheet'), reviewBy: day(12) },
      { ...doc('d5', 'Far away'), reviewBy: day(200), expiresAt: day(400) },
    ]);
    await open();
    const list = await screen.findByTestId('kb-dates-attention');
    const lines = Array.from(list.querySelectorAll('li')).map((li) => [li.getAttribute('data-kind'), li.textContent]);
    expect(lines).toEqual([
      ['expired', '1 expired document is left out of search and AI answers: Grocery guide'],
      ['expiring', '1 document expires within 30 days: Fashion guide'],
      ['reviewOverdue', '1 document is past its review date: Old note'],
      ['reviewSoon', '1 document is due for review within 30 days: Spec sheet'],
    ]);
    // The far-away document carries no chip.
    expect(screen.getAllByText(/^Expired |^Expires |^Review was due |^Review by /)).toHaveLength(4);
  });

  it('with no dates set there is no warning list and no date chip', async () => {
    await open();
    expect(screen.queryByTestId('kb-dates-attention')).toBeNull();
    expect(screen.queryByText(/^Expired |^Expires |^Review was due /)).toBeNull();
  });

  it('more than five documents in one warning are counted, not listed', async () => {
    api.listDocuments.mockImplementation(async () => Array.from({ length: 7 }, (_v, i) => ({ ...doc(`x${i}`, `Sheet ${i}`), expiresAt: day(-2) })));
    await open('Sheet 0');
    const line = (await screen.findByTestId('kb-dates-attention')).querySelector('li')?.textContent;
    expect(line).toBe('7 expired documents are left out of search and AI answers: Sheet 0, Sheet 1, Sheet 2, Sheet 3, Sheet 4, and 2 more');
  });
});

describe('filtering', () => {
  it('narrows the list, sends the same filter to search, and drops an answer given without it', async () => {
    await open();
    await ask('guide');
    expect(api.search).toHaveBeenLastCalledWith('o1', 'c1', 'guide');
    expect(screen.getByText('a grocery passage')).toBeTruthy();

    choose('Industry', 'grocery');
    expect(screen.queryByText('a grocery passage')).toBeNull();
    expect(screen.queryByText('Fashion guide')).toBeNull();
    expect(screen.queryByText('Old note')).toBeNull();
    expect(screen.getByText('Grocery guide')).toBeTruthy();

    api.search.mockResolvedValue([]);
    await ask('guide');
    expect(api.search).toHaveBeenLastCalledWith('o1', 'c1', 'guide', undefined, { tags: { industry: ['grocery'] } });
    expect(screen.getByText(/No matches in the filtered documents/)).toBeTruthy();
  });

  it('a search still running when the filter changes cannot put its answer on screen', async () => {
    const late = deferred<SearchHit[]>();
    api.search.mockReturnValue(late.promise);
    await open();
    await ask('guide');
    choose('Industry', 'fashion');
    await act(async () => { late.resolve([HIT]); await late.promise; });
    expect(screen.queryByText('a grocery passage')).toBeNull();
  });

  it('no match is its own state, not an empty collection, and clears in one step', async () => {
    api.listDocuments.mockResolvedValue([GROCERY, doc('d4', 'Loose fashion', { tags: { industry: ['fashion'] } })]);
    await open('Loose fashion');
    choose('Folder', 'Guides');
    choose('Industry', 'fashion');
    expect(screen.getByText('No matching documents')).toBeTruthy();
    expect(screen.queryByText('No documents yet.')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]!);
    expect(screen.getByText('Loose fashion')).toBeTruthy();
    expect(screen.getByText('Grocery guide')).toBeTruthy();
  });

  it('a failed document read says the filters are unknown, and the retry brings them back', async () => {
    api.listDocuments.mockRejectedValueOnce(new Error('503'));
    render(<MemoryRouter initialEntries={['/kb?org=o1&collection=c1']}><KnowledgeBasePage /></MemoryRouter>);
    await screen.findByText(/their folders and tags are not available to filter by/);
    expect(screen.queryByRole('group', { name: 'Filter by folder and tags' })).toBeNull();
    expect(screen.queryByText('No documents yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('group', { name: 'Filter by folder and tags' });
    expect(screen.queryByText(/not available to filter by/)).toBeNull();
  });
});

describe('switching collection', () => {
  it('carries no filter and no tick, and ignores a save that answers late', async () => {
    const late = deferred<KbDocument>();
    api.updateDocumentLabels.mockReturnValue(late.promise);
    await open();
    await tick('Old note');
    choose('Folder', 'Guides');
    const dialog = await openEditor('Grocery guide');
    fireEvent.change(within(dialog).getByLabelText('Folder'), { target: { value: 'Moved' } });
    await press(dialog, 'Save');

    fireEvent.click(screen.getByRole('link', { name: 'Second library', hidden: true }));
    await screen.findByText('Elsewhere');
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { late.resolve({ ...GROCERY, folder: 'Moved' }); await late.promise; });
    expect(toasts.success).not.toHaveBeenCalled();
    expect(screen.getByText('Elsewhere')).toBeTruthy();
    expect(screen.queryByText('Moved')).toBeNull();
    await ask('guide');
    expect(api.search).toHaveBeenLastCalledWith('o1', 'c2', 'guide');
    expect(screen.queryByText('1 selected')).toBeNull();
  });
});

describe('adding and editing one document', () => {
  it('sends the folder and tags with a new document, a half-typed tag included', async () => {
    api.ingestText.mockResolvedValue(PLAIN);
    await open();
    fireEvent.change(screen.getByPlaceholderText('Paste text to chunk + embed into this collection…'), { target: { value: 'Body' } });
    const fields = screen.getByText('Folder and tags (optional)').closest('details');
    if (!fields) throw new Error('the optional fields are missing');
    fireEvent.change(within(fields).getByLabelText('Folder'), { target: { value: ' Guides ' } });
    fireEvent.change(within(fields).getByLabelText('Product'), { target: { value: 'Shuttle' } });
    const add = screen.getByRole('button', { name: 'Ingest' });
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    await act(async () => { fireEvent.click(add); });
    expect(api.ingestText).toHaveBeenCalledWith('o1', 'c1', 'Untitled', 'Body', { folder: 'Guides', tags: { product: ['shuttle'] } });
  });

  it('sends only the group that changed and updates the list without reading it again', async () => {
    api.updateDocumentLabels.mockResolvedValue({ ...GROCERY, tags: { industry: ['grocery', 'frozen'] } });
    await open();
    const reads = api.listDocuments.mock.calls.length;
    const dialog = await openEditor('Grocery guide');
    const industry = within(dialog).getByLabelText('Industry');
    fireEvent.change(industry, { target: { value: 'Frozen' } });
    fireEvent.keyDown(industry, { key: 'Enter' });
    expect(within(dialog).getByRole('button', { name: 'Remove frozen from Industry' })).toBeTruthy();
    await press(dialog, 'Save');
    expect(api.updateDocumentLabels).toHaveBeenCalledWith('o1', 'c1', 'd1', { tags: { industry: ['grocery', 'frozen'] } });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getAllByText('frozen').length).toBeGreaterThan(0);
    expect(api.listDocuments.mock.calls.length).toBe(reads);
    expect(toasts.success).toHaveBeenCalledWith('Folder and tags saved.');
  });

  it('a save that fails keeps what was typed, gives the real reason, and can be retried', async () => {
    api.updateDocumentLabels.mockRejectedValueOnce(new KbRequestError('document_cas_exhausted', 409));
    api.updateDocumentLabels.mockResolvedValueOnce({ ...PLAIN, folder: 'Archive' });
    await open();
    const dialog = await openEditor('Old note');
    fireEvent.change(within(dialog).getByLabelText('Folder'), { target: { value: 'Archive' } });
    await press(dialog, 'Save');
    expect(within(dialog).getByText(/being changed at the same time/)).toBeTruthy();
    expect(within(dialog).queryByText(/reindexed/)).toBeNull();
    expect((within(dialog).getByLabelText('Folder') as HTMLInputElement).value).toBe('Archive');
    await press(dialog, 'Retry');
    expect(api.updateDocumentLabels).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a tag over the limit is explained and cannot be saved', async () => {
    await open();
    const dialog = await openEditor('Old note');
    fireEvent.change(within(dialog).getByLabelText('Product'), { target: { value: 'x'.repeat(41) } });
    expect(within(dialog).getByText('A tag can be at most 40 characters.')).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('editing many', () => {
  const openBulk = async (): Promise<HTMLElement> => {
    await tick('Grocery guide'); await tick('Fashion guide');
    expect(screen.getByText('2 selected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Edit folder and tags' }));
    return screen.findByRole('dialog', { name: 'Folder and tags for 2 documents' });
  };

  it('adds and removes tags and clears the folder in one change', async () => {
    api.bulkUpdateDocumentLabels.mockResolvedValue({ updated: [doc('d1', 'Grocery guide', { tags: { type: ['faq'] } }), doc('d2', 'Fashion guide', { tags: { industry: ['fashion'], type: ['faq'] } })], failed: [] });
    await open();
    const dialog = await openBulk();
    const add = within(dialog).getByRole('group', { name: 'Add tags' });
    fireEvent.change(within(add).getByLabelText('Type'), { target: { value: 'FAQ' } });
    fireEvent.click(within(dialog).getByLabelText('Industry: grocery'));
    fireEvent.change(within(dialog).getByLabelText('Change folder'), { target: { value: 'clear' } });
    await press(dialog, 'Save');
    expect(api.bulkUpdateDocumentLabels).toHaveBeenCalledWith('o1', 'c1', ['d1', 'd2'], { folder: null, addTags: { type: ['faq'] }, removeTags: { industry: ['grocery'] } });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('2 selected')).toBeNull();
    expect(toasts.success).toHaveBeenCalledWith('2 documents updated.');
  });

  it('"move to a folder" with no name cannot be saved as "clear the folder"', async () => {
    await open();
    const dialog = await openBulk();
    fireEvent.change(within(dialog).getByLabelText('Change folder'), { target: { value: 'set' } });
    expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a partial save names what failed and retries only that', async () => {
    api.bulkUpdateDocumentLabels.mockResolvedValueOnce({ updated: [{ ...GROCERY, folder: 'Sales' }], failed: [{ documentId: 'd2', reason: 'conflict' }] });
    api.bulkUpdateDocumentLabels.mockResolvedValueOnce({ updated: [{ ...FASHION, folder: 'Sales' }], failed: [] });
    await open();
    const dialog = await openBulk();
    fireEvent.change(within(dialog).getByLabelText('Change folder'), { target: { value: 'set' } });
    fireEvent.change(within(dialog).getByLabelText('Folder'), { target: { value: 'Sales' } });
    await press(dialog, 'Save');
    expect(within(dialog).getByText('Fashion guide: was being changed at the same time')).toBeTruthy();
    expect(toasts.success).not.toHaveBeenCalled();
    await press(dialog, 'Retry');
    expect(api.bulkUpdateDocumentLabels).toHaveBeenLastCalledWith('o1', 'c1', ['d2'], { folder: 'Sales' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('never reaches a ticked document that the filter hides', async () => {
    await open();
    await tick('Old note'); await tick('Grocery guide');
    choose('Folder', 'Guides');
    expect(screen.getByText('1 selected')).toBeTruthy();
  });
});

describe('who is offered the edit', () => {
  it('a reader can filter but not select or edit', async () => {
    access.mockResolvedValue({ roles: ['viewer'], scopes: ['workspace:read'], basis: 'member' });
    await open();
    await screen.findByText(/You can search and read this organization’s knowledge base/);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Folder and tags for/ })).toBeNull();
    expect(facet('Industry')).toBeTruthy();
  });

  it('a synced collection offers neither', async () => {
    api.listCollections.mockResolvedValue([{ ...LIBRARY, managed: 'strategy' }, OTHER]);
    await open();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Folder and tags for/ })).toBeNull();
  });
});

// KNO-12 — the page also asks which campaign briefs cite each document; a unit test must
// not reach that read live. (`vi.mock` is hoisted, so its place in the file does not matter.)
vi.mock('../../campaign-brief/campaignBriefClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../campaign-brief/campaignBriefClient.js')>()),
  listBriefs: async () => [],
}));
