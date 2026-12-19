/**
 * ADR 1250 — the browser's half of folders and tags: typed text to tags, what an edit sends,
 * what a filter means, and what leaves in each request.
 *
 * Red when: a limit or group drifts from the server's; a half-typed tag is dropped on save;
 * an edit sends a group nobody touched; a filter ignores one of its parts; or a request
 * carries an empty filter or label object.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LABEL_LIMITS, NO_FACETS, TAG_GROUPS, changeFrom, draftHasProblem, draftOf, filterFrom, groupProblem, labelsFrom, matchesFilter, optionsIn, parseTyped,
  type DocumentLabels,
} from '../documentLabels.js';
import { bulkUpdateDocumentLabels, ingestText, search, updateDocumentLabels } from '../kbClient.js';
import { attentionLists, dateIsValid, datesChangeFrom, datesDraftHasProblem, datesStatus, draftDates } from '../documentDateRules.js';

const SERVER = join(import.meta.dirname, '..', '..', '..', '..', '..', '..', 'backend/typescript/src/features/kb/documentLabels.ts');

describe('the server owns the rules', () => {
  it('the groups and limits match the server source', () => {
    const src = readFileSync(SERVER, 'utf8');
    const groups = /DOCUMENT_TAG_GROUPS = \[([^\]]+)\]/.exec(src)?.[1] ?? '';
    expect([...groups.matchAll(/'(\w+)'/g)].map((m) => m[1])).toEqual([...TAG_GROUPS]);
    const limits = /LABEL_LIMITS = \{([\s\S]*?)\} as const/.exec(src)?.[1] ?? '';
    expect(Object.fromEntries([...limits.matchAll(/(\w+): (\d+),/g)].map((m) => [m[1], Number(m[2])]))).toEqual({ ...LABEL_LIMITS });
  });
});

describe('typed text becomes labels', () => {
  it('trims, joins inner spaces, ignores case and drops repeats', () => {
    expect(parseTyped('  Cold   Store, cold store ,, Grocery')).toEqual(['cold store', 'grocery']);
  });

  it('includes a tag that was typed but not added, and is undefined when nothing was entered', () => {
    const draft = draftOf({ folder: 'Guides', tags: { type: ['faq'] } });
    draft.typed.type = 'How-to';
    expect(labelsFrom(draft)).toEqual({ folder: 'Guides', tags: { type: ['faq', 'how-to'] } });
    expect(labelsFrom({ ...draftOf(), folder: '   ' })).toBeUndefined();
  });

  it('names the limit that was passed', () => {
    const long = draftOf(); long.typed.product = 'x'.repeat(41);
    expect(groupProblem(long, 'product')).toBe('tagTooLong');
    const many = draftOf({ tags: { product: Array.from({ length: 20 }, (_, i) => `p${i}`) } });
    expect(groupProblem(many, 'product')).toBeNull();
    many.typed.product = 'one more';
    expect(groupProblem(many, 'product')).toBe('tooManyTags');
    expect(draftHasProblem({ ...draftOf(), folder: 'f'.repeat(81) })).toBe(true);
    expect(draftHasProblem({ ...draftOf(), folder: 'f'.repeat(80) })).toBe(false);
  });
});

describe('an edit sends only what changed', () => {
  const stored = { folder: 'Guides', tags: { industry: ['grocery'], type: ['faq'] } };
  it('leaves untouched groups out, sends an emptied group as empty and a cleared folder as null', () => {
    const draft = draftOf(stored);
    expect(changeFrom(stored, draft)).toBeNull();
    draft.tags.industry = [];
    expect(changeFrom(stored, draft)).toEqual({ tags: { industry: [] } });
    expect(changeFrom(stored, { ...draftOf(stored), folder: ' ' })).toEqual({ folder: null });
  });

  it('an old document without labels opens empty and reads as unchanged', () => {
    expect(changeFrom({}, draftOf({}))).toBeNull();
  });
});

describe('the filter', () => {
  const docs: DocumentLabels[] = [
    { folder: 'Guides', tags: { industry: ['grocery', 'fashion'], type: ['faq'] } },
    { folder: 'guides', tags: { industry: ['fashion'] } },
    {},
  ];
  it('offers each folder once whatever its case, and every tag in use', () => {
    expect(optionsIn(docs).folders).toEqual(['Guides']);
    expect(optionsIn(docs).tags.industry).toEqual(['fashion', 'grocery']);
  });

  it('every part must match, and an unlabelled document matches no filter', () => {
    expect(filterFrom(NO_FACETS)).toBeUndefined();
    const folder = filterFrom({ ...NO_FACETS, folder: 'Guides' });
    expect(docs.map((d) => matchesFilter(d, folder))).toEqual([true, true, false]);
    const both = filterFrom({ folder: 'Guides', tags: { ...NO_FACETS.tags, industry: 'grocery' } });
    expect(docs.map((d) => matchesFilter(d, both))).toEqual([true, false, false]);
    expect(docs.map((d) => matchesFilter(d, undefined))).toEqual([true, true, true]);
  });
});

describe('what leaves the browser', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const stub = (): { calls: Array<{ url: string; method: string | undefined; body: unknown }> } => {
    const calls: Array<{ url: string; method: string | undefined; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify({ results: [], updated: [], failed: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    return { calls };
  };

  it('sends labels and filters only when there are some', async () => {
    const { calls } = stub();
    await ingestText('o/1', 'c1', 'T', 'x');
    await ingestText('o/1', 'c1', 'T', 'x', { folder: 'Guides' });
    await search('o/1', 'c1', 'q');
    await search('o/1', 'c1', 'q', undefined, { tags: { industry: ['grocery'] } });
    expect(calls.map((c) => c.body)).toEqual([
      { title: 'T', text: 'x' }, { title: 'T', text: 'x', folder: 'Guides' },
      { query: 'q', topK: 8 }, { query: 'q', topK: 8, tags: { industry: ['grocery'] } },
    ]);
  });

  it('edits one document with PATCH and many with one POST', async () => {
    const { calls } = stub();
    await updateDocumentLabels('o/1', 'c1', 'd/1', { folder: null });
    await bulkUpdateDocumentLabels('o/1', 'c1', ['d1', 'd2'], { addTags: { type: ['faq'] } });
    expect(calls.map((c) => [c.method, c.url.replace(/^.*\/kb\//, ''), c.body])).toEqual([
      ['PATCH', 'orgs/o%2F1/collections/c1/documents/d%2F1', { folder: null }],
      ['POST', 'orgs/o%2F1/collections/c1/documents/labels', { documentIds: ['d1', 'd2'], addTags: { type: ['faq'] } }],
    ]);
  });
});

describe('KNO-10: review and expiry dates', () => {
  const NOW = Date.parse('2027-03-10T12:00:00Z');

  it('the expiry day is the last good day; soon means within 30 calendar days (the server’s rule)', () => {
    expect(datesStatus({ expiresAt: '2027-03-09', reviewBy: '2027-03-09' }, NOW)).toEqual({ expiry: 'expired', review: 'overdue' });
    expect(datesStatus({ expiresAt: '2027-03-10', reviewBy: '2027-03-10' }, NOW)).toEqual({ expiry: 'soon', review: 'soon' });
    expect(datesStatus({ expiresAt: '2027-03-10' }, Date.parse('2027-03-10T23:59:59.999Z')).expiry).toBe('soon');
    expect(datesStatus({ expiresAt: '2027-03-10' }, Date.parse('2027-03-11T00:00:00.000Z')).expiry).toBe('expired');
    expect(datesStatus({ expiresAt: '2027-04-09' }, NOW).expiry).toBe('soon');
    expect(datesStatus({ expiresAt: '2027-04-10' }, NOW).expiry).toBeNull();
    expect(datesStatus({}, NOW)).toEqual({ expiry: null, review: null });
    expect(datesStatus({ expiresAt: 'garbage' }, NOW).expiry).toBeNull();
  });

  it('a date that does not exist is a problem; an empty one is not', () => {
    expect(dateIsValid('')).toBe(true);
    expect(dateIsValid('2028-02-29')).toBe(true);
    for (const bad of ['2027-02-30', '2027-13-01', '27-01-01', '1999-12-31', '2101-01-01', 'soon']) expect(dateIsValid(bad), bad).toBe(false);
    expect(datesDraftHasProblem({ reviewBy: '', expiresAt: '2027-02-30' })).toBe(true);
    expect(datesDraftHasProblem({ reviewBy: '2027-01-01', expiresAt: '' })).toBe(false);
  });

  it('an edit sends only the date that changed, and null for one that was cleared', () => {
    const stored = { reviewBy: '2027-01-01', expiresAt: '2027-06-01' };
    expect(datesChangeFrom(stored, draftDates(stored))).toBeNull();
    expect(datesChangeFrom(stored, { reviewBy: '2027-01-01', expiresAt: '2027-07-01' })).toEqual({ expiresAt: '2027-07-01' });
    expect(datesChangeFrom(stored, { reviewBy: '', expiresAt: '2027-06-01' })).toEqual({ reviewBy: null });
    expect(datesChangeFrom({}, { reviewBy: '', expiresAt: '' })).toBeNull();
    expect(datesChangeFrom({}, { reviewBy: '2027-01-01', expiresAt: '' })).toEqual({ reviewBy: '2027-01-01' });
  });

  it('the warning lists: expired, expiring, review overdue, review soon; an expired document is not also nagged for review', () => {
    const docs = [
      { title: 'gone', expiresAt: '2027-03-01', reviewBy: '2027-02-01' },
      { title: 'going', expiresAt: '2027-03-20' },
      { title: 'late', reviewBy: '2027-03-01' },
      { title: 'due', reviewBy: '2027-04-01', expiresAt: '2028-01-01' },
      { title: 'fine', reviewBy: '2028-01-01', expiresAt: '2028-01-01' },
      { title: 'plain' },
    ];
    const lists = attentionLists(docs, NOW);
    expect(Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.map((d) => d.title)])))
      .toEqual({ expired: ['gone'], expiring: ['going'], reviewOverdue: ['late'], reviewSoon: ['due'] });
  });

  it('the save carries the dates in the same request as the labels', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ documentId: 'd1' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await updateDocumentLabels('o1', 'c1', 'd1', { folder: 'Guides', expiresAt: '2027-06-01', reviewBy: null });
    const init = fetchMock.mock.calls[0]?.[1] ?? {};
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body))).toEqual({ folder: 'Guides', expiresAt: '2027-06-01', reviewBy: null });
  });
});
