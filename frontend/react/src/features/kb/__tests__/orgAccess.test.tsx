/**
 * KB2UX-1 — `/kb` offers a control only to a caller whose ONE possible outcome
 * is not a 403.
 *
 * The page is admin-tier, and the admin tier admits the built-in `admin` role
 * and any custom role holding a `host:*:manage` scope. But the KB doors ask, per
 * org, for `workspace:write` (every document / collection / config write) and
 * `host:org:manage` (the reindex — OWNER-only). So an `admin` was offered the
 * whole Reindex panel and a `host:teams:manage` member every write on the page.
 *
 * Both polarities, per case: the narrowed caller loses the control AND the
 * owner (positive control) still has it — an "absent" assertion alone passes
 * against a page that rendered nothing.
 *
 * Sabotage-witnessed (wave-6 /grade-tests): `canReindex` keyed on
 * `workspace:write`, `canWrite` dropping its scope check, the `failed` access
 * state collapsed into `ready`, and the owner-only note removed each turn a
 * case here red.
 *
 * ADR 1285 (KNO-13) — "Who can read" and "Brands" follow the same rule: restricting
 * needs `host:members:manage`, brands need `workspace:write`, a reader gets the summary
 * only. Saving sends exactly what was chosen and the screen shows it; a restricted
 * document carries a chip in the list.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';

type Kb = typeof import('../kbClient.js');
const api = vi.hoisted(() => ({
  listOrgs: vi.fn<Kb['listOrgs']>(),
  listCollections: vi.fn<Kb['listCollections']>(),
  listDocuments: vi.fn<Kb['listDocuments']>(),
  getReindexJob: vi.fn<Kb['getReindexJob']>(),
  startReindex: vi.fn<Kb['startReindex']>(),
  getAccessOptions: vi.fn<Kb['getAccessOptions']>(),
  setCollectionAccess: vi.fn<Kb['setCollectionAccess']>(),
  setCollectionBrands: vi.fn<Kb['setCollectionBrands']>(),
  setDocumentAccess: vi.fn<Kb['setDocumentAccess']>(),
  setDocumentBrands: vi.fn<Kb['setDocumentBrands']>(),
  getDocument: vi.fn<Kb['getDocument']>(),
  searchLibrary: vi.fn<Kb['searchLibrary']>(),
}));
vi.mock('../kbClient.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../kbClient.js')>();
  // ADR 0904 — the page also reads the quality report; a unit test must not reach it live.
  return { ...orig, getQuality: async () => [], ...api };
});
vi.mock('../../knowledge-sync/KnowledgeSyncPanel.js', () => ({
  KnowledgeSyncPanel: () => <div data-testid="sync-panel" />,
}));
vi.mock('../../media/mediaClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, listCollections: vi.fn(async () => []) };
});
const accessApi = vi.hoisted(() => ({
  getEffectiveAccess: vi.fn<typeof import('../../../client/accessClient.js')['getEffectiveAccess']>(),
}));
vi.mock('../../../client/accessClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...accessApi };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../../ui/toast.js', () => ({ toast: toasts }));

import { KnowledgeBasePage } from '../KnowledgeBasePage.js';
import type { KbCollection, KbDocument, Org, ReindexJob } from '../kbClient.js';
import type { EffectiveAccess } from '../../../client/accessClient.js';

const OWNER: EffectiveAccess = { roles: ['owner'], scopes: ['workspace:read', 'workspace:write', 'host:org:manage'], basis: 'member' };
const ADMIN: EffectiveAccess = { roles: ['admin'], scopes: ['workspace:read', 'workspace:write', 'host:members:manage'], basis: 'member' };
const TEAMS_ONLY: EffectiveAccess = { roles: ['teams-steward'], scopes: ['workspace:read', 'host:teams:manage'], basis: 'member' };

const ORG: Org = { orgId: 'o1', name: 'Acme' };
const COLLECTION: KbCollection = { collectionId: 'c1', name: 'HR Policies', documentCount: 1, chunkCount: 3, updatedAt: '2026-10-05T00:00:00.000Z' };
const DOC: KbDocument = { documentId: 'd1', title: 'PTO Policy', source: { kind: 'text' }, chunkCount: 3, createdAt: '2026-10-05T00:00:00.000Z' };
const RUNNING: ReindexJob = {
  collectionId: 'c1', targetSpec: { provider: 'local' }, fromSig: 'a', toSig: 'b', totalChunks: 100, embeddedChunks: 40,
  status: 'running', costEstimateTokens: 0, costSpentTokens: 0, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
};

beforeEach(() => {
  vi.resetAllMocks();
  api.listOrgs.mockResolvedValue([ORG]);
  api.listCollections.mockResolvedValue([COLLECTION]);
  api.listDocuments.mockResolvedValue([DOC]);
  api.getReindexJob.mockResolvedValue(null);
});
afterEach(cleanup);

/** The router's current query string, so a test can read where a link took the page. */
function Where(): JSX.Element { return <output data-testid="where">{useLocation().search}</output>; }

const view = async (): Promise<void> => {
  const path = '/kb?org=o1&collection=c1';
  window.history.replaceState({}, '', path);
  render(<MemoryRouter initialEntries={[path]}><KnowledgeBasePage /><Where /></MemoryRouter>);
  await screen.findByText('PTO Policy');
  await waitFor(() => expect(accessApi.getEffectiveAccess).toHaveBeenCalledWith({ orgId: 'o1' }));
};

describe('KB2UX-1 — the reindex is offered only to a caller holding host:org:manage', () => {
  it('an ADMIN (not owner) is not offered Reindex — and is told who can', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(ADMIN);
    await view();
    await screen.findByText('Only an organization owner can start, continue or discard a rebuild.');
    expect(screen.queryByRole('button', { name: 'Reindex' })).toBeNull();
    // …while every workspace:write control an admin DOES hold is still there.
    expect(screen.getByRole('heading', { name: 'Add a document' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Delete collection/ })).toBeTruthy();
  });

  it('an ADMIN watching a LIVE job sees its progress but no Continue / Discard', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(ADMIN);
    api.getReindexJob.mockResolvedValue(RUNNING);
    await view();
    await screen.findByText('Only an organization owner can start, continue or discard a rebuild.');
    expect(screen.getByRole('progressbar')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Continue rebuild' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Discard rebuild' })).toBeNull();
  });

  it('positive control: the OWNER keeps Reindex, Continue and Discard', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(OWNER);
    api.getReindexJob.mockResolvedValue(RUNNING);
    await view();
    expect(await screen.findByRole('button', { name: 'Continue rebuild' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Discard rebuild' })).toBeTruthy();
    expect(screen.queryByText('Only an organization owner can start, continue or discard a rebuild.')).toBeNull();
  });
});

describe('KB2UX-1 — every write is offered only to a caller holding workspace:write', () => {
  it('a host:teams:manage member (admin-tier, no workspace:write) gets a read-only page that says so', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(TEAMS_ONLY);
    await view();
    await screen.findByText(/You can search and read this organization’s knowledge base/);
    expect(screen.queryByRole('heading', { name: 'Add a document' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Delete collection/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Delete document/ })).toBeNull();
    expect(screen.queryByLabelText('New collection')).toBeNull();
    expect(screen.queryByText('Retrieval')).toBeNull();
    // Search — a READ — is untouched.
    expect(screen.getByLabelText('Ask a question…')).toBeTruthy();
    // ADR 1309 D1 — no setup section at all for a caller who can use none of it.
    await waitFor(() => expect(screen.queryByTestId('kb-search-settings')).toBeNull());
    expect(screen.queryByRole('heading', { name: 'Embedding model & rebuild' })).toBeNull();
    expect(screen.getByLabelText('Search all collections…')).toBeTruthy();
  });

  it('a FAILED permission read hides the writes and SAYS it could not check — never "you have none"', async () => {
    accessApi.getEffectiveAccess.mockRejectedValueOnce(new Error('getEffectiveAccess returned 503'));
    await view();
    await screen.findByText(/couldn’t confirm your permissions/);
    expect(screen.queryByText(/You can search and read/)).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Add a document' })).toBeNull();

    // Retry re-reads, and an owner answer restores the controls.
    accessApi.getEffectiveAccess.mockResolvedValue(OWNER);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Add a document' })).toBeTruthy();
    expect(screen.queryByText(/couldn’t confirm your permissions/)).toBeNull();
  });

  it('positive control: an OWNER sees no read-only notice and every write', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(OWNER);
    await view();
    expect(await screen.findByRole('heading', { name: 'Add a document' })).toBeTruthy();
    expect(screen.getByLabelText('New collection')).toBeTruthy();
    expect(screen.queryByText(/You can search and read/)).toBeNull();
    // The owner-side polarity of the ADMIN case's absent Reindex button.
    expect(screen.getByRole('button', { name: 'Reindex' })).toBeTruthy();
    // ADR 1309 D1 — the setup controls sit in one CLOSED section, retrieval included.
    const settings = screen.getByTestId('kb-search-settings') as HTMLDetailsElement;
    expect([settings.tagName, settings.open, settings.querySelector('summary')?.textContent]).toEqual(['DETAILS', false, 'Search settings']);
    expect(settings.contains(screen.getByRole('button', { name: 'Reindex' }))).toBe(true);
    expect(settings.contains(screen.getByText('Retrieval'))).toBe(true);
  });
});

describe('ADR 1309 D2 — the whole-library search is the default', () => {
  const HIT = {
    collectionId: 'c2', collectionName: 'Case studies', documentId: 'd9', title: 'Retail case', chunkIndex: 3,
    text: 'Onboarding time fell by half.', headingPath: ['Results'], pageNumber: 2, relevance: 0.81,
  };
  it('asks the org, shows each passage with its collection, and opens the document at that passage', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(TEAMS_ONLY);
    api.searchLibrary.mockResolvedValue([HIT]);
    await view();
    const box = screen.getByLabelText('Search all collections…');
    fireEvent.change(box, { target: { value: '  onboarding  ' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    const hit = await screen.findByTestId('kb-library-hit');
    expect(api.searchLibrary).toHaveBeenCalledWith('o1', 'onboarding');
    expect([hit.querySelector('strong')?.textContent, hit.textContent?.includes('Case studies'), hit.textContent?.includes('In: Results'), hit.textContent?.includes('Page 2')]).toEqual(['Retail case', true, true, true]);
    fireEvent.click(screen.getByRole('button', { name: 'Open document: Retail case' }));
    const where = new URLSearchParams(screen.getByTestId('where').textContent ?? '');
    expect([where.get('org'), where.get('collection'), where.get('doc'), where.get('passage')]).toEqual(['o1', 'c2', 'd9', '3']);
  });

  it('an empty answer says no readable collection matched; a failed one offers a retry', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(OWNER);
    api.searchLibrary.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('searchLibrary returned 500')).mockResolvedValueOnce([HIT]);
    await view();
    const box = screen.getByLabelText('Search all collections…');
    fireEvent.change(box, { target: { value: 'nothing' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await screen.findByText('No passage in any collection you can read matches this.')).toBeTruthy();
    fireEvent.keyDown(box, { key: 'Enter' });
    await screen.findByText('Search failed');
    fireEvent.click(within(screen.getByTestId('kb-library-search')).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('kb-library-hit')).toBeTruthy();
  });
});

// KNO-12 — the page also asks which campaign briefs cite each document; a unit test must
// not reach that read live. (`vi.mock` is hoisted, so its place in the file does not matter.)
vi.mock('../../campaign-brief/campaignBriefClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../campaign-brief/campaignBriefClient.js')>()),
  listBriefs: async () => [],
}));

// ── ADR 1285 (KNO-13) — who can read, and brands ───────────────────────────
const OPTIONS = {
  roles: [{ roleId: 'viewer', name: 'Viewer', builtIn: true }, { roleId: 'editor', name: 'Editor', builtIn: true }, { roleId: 'role-fin', name: 'Finance', builtIn: false }],
  brands: [{ brandId: 'b-alpha', name: 'Alpha', archived: false }, { brandId: 'b-beta', name: 'Beta', archived: true }],
};
const EDITOR: EffectiveAccess = { roles: ['editor'], scopes: ['workspace:read', 'workspace:write'], basis: 'member' };
const collectionSummary = (): HTMLElement => screen.getAllByTestId('kb-access-summary')[0]!;
const collectionBrands = (): HTMLElement => screen.getAllByTestId('kb-brands-summary')[0]!;

describe('ADR 1285 (KNO-13) — who can read a collection, and its brands', () => {
  it('an ADMIN restricts the collection to a role and names a brand; exactly that is sent and shown', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(ADMIN);
    api.getAccessOptions.mockResolvedValue(OPTIONS);
    api.setCollectionAccess.mockResolvedValue({ ...COLLECTION, restrictedTo: ['role-fin'] });
    api.setCollectionBrands.mockResolvedValue({ ...COLLECTION, restrictedTo: ['role-fin'], brands: ['b-alpha'] });
    await view();
    expect(collectionSummary().textContent).toBe('Who can read: Everyone in the workspace');
    expect(collectionBrands().textContent).toBe('Brands: Every brand');
    expect(api.getAccessOptions).not.toHaveBeenCalled(); // loaded only to edit
    fireEvent.click(screen.getAllByRole('button', { name: 'Change' })[0]!);
    await screen.findByRole('radio', { name: 'Only these roles' });
    expect(api.getAccessOptions).toHaveBeenCalledWith('o1');
    fireEvent.click(screen.getByRole('radio', { name: 'Only these roles' }));
    const roles = screen.getByRole('group', { name: 'Roles that can read it' });
    // Owners and admins are never offered: they always read.
    expect([...roles.querySelectorAll('label')].map((l) => l.textContent?.trim())).toEqual(['Viewer', 'Editor', 'Finance']);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Finance' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Alpha' }));
    expect(screen.getByRole('checkbox', { name: 'Beta (archived)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(collectionSummary().textContent).toBe('Who can read: Only Finance (and owners and admins)'));
    expect(api.setCollectionAccess).toHaveBeenCalledWith('o1', 'c1', ['role-fin']);
    expect(api.setCollectionBrands).toHaveBeenCalledWith('o1', 'c1', ['b-alpha']);
    expect(collectionBrands().textContent).toBe('Brands: Alpha');
    expect(screen.getByText('Restricted')).toBeTruthy();
    expect(toasts.success).toHaveBeenCalledWith('Saved.');
    expect(screen.queryByRole('radio', { name: 'Only these roles' })).toBeNull();
  });

  it('back to everyone sends null; an unchanged part is not sent', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(ADMIN);
    api.listCollections.mockResolvedValue([{ ...COLLECTION, restrictedTo: ['role-fin', 'role-gone'] }]);
    api.getAccessOptions.mockResolvedValue(OPTIONS);
    api.setCollectionAccess.mockResolvedValue(COLLECTION);
    await view();
    // Before the options load the summary counts; a deleted role is not dropped silently.
    expect(collectionSummary().textContent).toBe('Who can read: Only 2 roles (and owners and admins)');
    fireEvent.click(screen.getAllByRole('button', { name: 'Change' })[0]!);
    await screen.findByRole('checkbox', { name: 'A removed role (grants nothing)' });
    fireEvent.click(screen.getByRole('radio', { name: 'Everyone in the workspace' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.setCollectionAccess).toHaveBeenCalledWith('o1', 'c1', null));
    expect(api.setCollectionBrands).not.toHaveBeenCalled();
    await waitFor(() => expect(collectionSummary().textContent).toBe('Who can read: Everyone in the workspace'));
  });

  it('an EDITOR may change brands but not who can read; a reader gets the summary only', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(EDITOR);
    api.getAccessOptions.mockResolvedValue(OPTIONS);
    await view();
    fireEvent.click(screen.getAllByRole('button', { name: 'Change' })[0]!);
    await screen.findByRole('checkbox', { name: 'Alpha' });
    expect(screen.queryByRole('radio', { name: 'Only these roles' })).toBeNull();
    cleanup();
    accessApi.getEffectiveAccess.mockResolvedValue(TEAMS_ONLY);
    await view();
    expect(collectionSummary().textContent).toBe('Who can read: Everyone in the workspace');
    expect(screen.queryByRole('button', { name: 'Change' })).toBeNull();
  });

  it('a failed save says so and keeps the form; a failed options read offers a retry', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(ADMIN);
    api.getAccessOptions.mockRejectedValueOnce(new Error('down')).mockResolvedValue(OPTIONS);
    api.setCollectionBrands.mockRejectedValue(new Error('nope'));
    await view();
    fireEvent.click(screen.getAllByRole('button', { name: 'Change' })[0]!);
    await screen.findByText("Roles and brands didn't load.");
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Alpha' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText("That didn't save. Try again.");
    expect(screen.getByRole('checkbox', { name: 'Alpha' })).toBeTruthy();
    expect(collectionBrands().textContent).toBe('Brands: Every brand');
  });

  it("the document reader restricts THAT document through the document route", async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(ADMIN);
    api.getAccessOptions.mockResolvedValue(OPTIONS);
    api.getDocument.mockResolvedValue({ ...DOC, text: 'Fifteen days of PTO.' });
    api.setDocumentAccess.mockResolvedValue({ ...DOC, restrictedTo: [] });
    const path = '/kb?org=o1&collection=c1&doc=d1';
    window.history.replaceState({}, '', path);
    render(<MemoryRouter initialEntries={[path]}><KnowledgeBasePage /></MemoryRouter>);
    await screen.findByText('Fifteen days of PTO.');
    const [, docChange] = await screen.findAllByRole('button', { name: 'Change' });
    fireEvent.click(docChange!);
    fireEvent.click(await screen.findByRole('radio', { name: 'Only these roles' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.setDocumentAccess).toHaveBeenCalledWith('o1', 'c1', 'd1', []));
    expect(api.setCollectionAccess).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getAllByTestId('kb-access-summary')[1]!.textContent).toBe('Who can read: Owners and admins only'));
  });

  it('a restricted document carries a chip in the list', async () => {
    accessApi.getEffectiveAccess.mockResolvedValue(OWNER);
    api.listDocuments.mockResolvedValue([{ ...DOC, restrictedTo: ['role-fin'] }, { ...DOC, documentId: 'd2', title: 'Holiday list' }]);
    await view();
    expect(screen.getAllByTestId('doc-restricted-chip')).toHaveLength(1);
  });
});
