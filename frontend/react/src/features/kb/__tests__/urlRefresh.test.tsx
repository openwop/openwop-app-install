/**
 * Campaign Studio KNO-02 — a web-page document shows when it was read and can be
 * checked again.
 *  - The line under the title says when the text was read, and when it was last
 *    checked with no change. A row from before the capture date existed falls back to
 *    its created date. Pasted text and files are unchanged.
 *  - "Check the page again" appears only for a web page, only when the caller may
 *    write, calls back with the document id, and is disabled while it runs or while
 *    the collection is locked.
 *
 * Sabotage (KbViews.tsx): showing the control for every source reds the pasted-text
 * case; dropping the `fetchedAt ?? createdAt` fallback reds the older-row case;
 * dropping `disabled` reds the busy and locked cases.
 *
 * ADR 1283 (KNO-03) — the structure panel under the reader (DocumentStructurePanel.tsx):
 * nothing read until opened; headings, tables and figures with their pages; a reader
 * cannot correct; correcting a figure sends its exact sentence against the revision
 * read, then re-reads; each refusal is said in words; a failed read offers a retry.
 * (Same file: the other document-level action beside "Check the page again".)
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type * as KbClient from '../kbClient.js';

const getDocumentStructure = vi.fn<typeof KbClient.getDocumentStructure>();
const correctDocument = vi.fn<typeof KbClient.correctDocument>();
vi.mock('../kbClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getDocumentStructure: (...a: Parameters<typeof KbClient.getDocumentStructure>) => getDocumentStructure(...a),
  correctDocument: (...a: Parameters<typeof KbClient.correctDocument>) => correctDocument(...a),
}));
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), withAction: vi.fn() }));
vi.mock('../../../ui/toast.js', () => ({ toast: toastMock }));
import i18n from '../../../i18n/index.js';
import { formatDate } from '../../../i18n/format.js';
import type { KbDocument } from '../kbClient.js';
import { DocumentCard, DocumentRow, documentSubLine } from '../KbViews.js';
import { DocumentStructurePanel } from '../DocumentStructurePanel.js';
import { KbCorrectionError } from '../kbClient.js';

const t = i18n.getFixedT(null, 'kb');
const doc = (over: Partial<KbDocument> = {}): KbDocument => ({
  documentId: 'd1', title: 'Pricing page', chunkCount: 3, createdAt: '2026-10-01T09:00:00.000Z',
  source: { kind: 'url', url: 'https://example.com/pricing', fetchedAt: '2026-11-05T09:00:00.000Z' }, ...over,
});
afterEach(cleanup);

describe('KNO-02 — the line under a document', () => {
  it('a web page says where it is from and when it was read', () => {
    expect(documentSubLine(doc(), t)).toBe(`Web page — example.com · read ${formatDate('2026-11-05T09:00:00.000Z')}`);
  });
  it('a page checked since says so', () => {
    expect(documentSubLine(doc({ source: { kind: 'url', url: 'https://example.com/pricing', fetchedAt: '2026-11-05T09:00:00.000Z', checkedAt: '2026-12-18T09:00:00.000Z' } }), t))
      .toBe(`Web page — example.com · read ${formatDate('2026-11-05T09:00:00.000Z')} · checked ${formatDate('2026-12-18T09:00:00.000Z')}, no change`);
  });
  it('the three dates above are three different strings', () => {
    expect(new Set(['2026-11-05T09:00:00.000Z', '2026-12-18T09:00:00.000Z', '2026-10-01T09:00:00.000Z'].map((d) => formatDate(d))).size).toBe(3);
  });
  it('a row from before the capture date was recorded uses its created date', () => {
    expect(documentSubLine(doc({ source: { kind: 'url', url: 'https://example.com/pricing' } }), t)).toBe(`Web page — example.com · read ${formatDate('2026-10-01T09:00:00.000Z')}`);
  });
  it('pasted text has no date and no origin', () => {
    expect(documentSubLine(doc({ source: { kind: 'text' } }), t)).toBe(t('sourceText'));
  });
});

describe.each([['card', DocumentCard], ['row', DocumentRow]] as const)('KNO-02 — check again (%s)', (_name, View) => {
  const base = { onRemove: () => {}, onOpen: () => {}, canRemove: true };
  const button = (): HTMLButtonElement | null => screen.queryByRole('button', { name: /^Check the page again/ });

  it('a web page has the control, and it calls back with the document id', () => {
    const onRefresh = vi.fn();
    render(<View document={doc()} {...base} onRefresh={onRefresh} />);
    fireEvent.click(button()!);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledWith('d1');
  });

  it('pasted text and a file have no control', () => {
    render(<View document={doc({ source: { kind: 'text' } })} {...base} onRefresh={vi.fn()} />);
    expect(button()).toBeNull();
    cleanup();
    render(<View document={doc({ source: { kind: 'media' } })} {...base} onRefresh={vi.fn()} />);
    expect(button()).toBeNull();
  });

  it('a caller who may not write, or a page given no handler, has no control', () => {
    render(<View document={doc()} {...base} canRemove={false} onRefresh={vi.fn()} />);
    expect(button()).toBeNull();
    cleanup();
    render(<View document={doc()} {...base} />);
    expect(button()).toBeNull();
  });

  it('is disabled while it runs, and while the collection is locked (with the reason)', () => {
    const onRefresh = vi.fn();
    render(<View document={doc()} {...base} onRefresh={onRefresh} refreshing />);
    expect(button()!.disabled).toBe(true);
    fireEvent.click(button()!);
    cleanup();
    render(<View document={doc()} {...base} onRefresh={onRefresh} removeDisabledReason="A reindex is running." />);
    expect(button()!.disabled).toBe(true);
    expect(button()!.getAttribute('aria-label')).toBe('Check the page again — A reindex is running.');
    expect(onRefresh).not.toHaveBeenCalled();
  });
});

// ── ADR 1283 (KNO-03) — the structure panel ──────────────────────────────────
const STRUCT = (over: Partial<KbClient.DocumentStructure> = {}): KbClient.DocumentStructure => ({
  revision: 3, title: 'Report', pages: 2,
  headings: [{ level: 1, text: 'Pricing', offset: 0, page: 1 }, { level: 2, text: 'Results', offset: 50, page: 2 }],
  tables: [{ offset: 60, page: 2, heading: 'Results', rows: [['Region', 'Growth'], ['North', '12%']], truncated: false }],
  facts: [{ text: 'The starter plan costs $49 per month.', kinds: ['money'], offset: 10, page: 1, heading: 'Pricing' }, { text: 'We opened 40 stores in 2025.', kinds: ['date'], offset: 90, page: 2, heading: 'Results' }],
  truncated: null,
  ...over,
});
const factRow = (i: number): HTMLElement => document.querySelector(`[data-fact="${i}"]`) as HTMLElement;
function mountPanel(canCorrect: boolean, onCorrected = vi.fn()) {
  render(<DocumentStructurePanel orgId="o1" collectionId="c1" documentId="d1" canCorrect={canCorrect} onCorrected={onCorrected} />);
  expect(getDocumentStructure).not.toHaveBeenCalled(); // read only when opened
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  return onCorrected;
}

describe('KNO-03 — the structure panel', () => {
  afterEach(() => { getDocumentStructure.mockReset(); correctDocument.mockReset(); for (const f of Object.values(toastMock)) f.mockReset(); });

  it('shows pages, headings, tables and figures with their pages; a reader has no Correct', async () => {
    getDocumentStructure.mockResolvedValue(STRUCT({ corrected: { count: 2, lastAt: '2026-12-20T10:00:00.000Z' } }));
    mountPanel(false);
    await waitFor(() => expect(factRow(0)).toBeTruthy());
    expect(getDocumentStructure).toHaveBeenCalledWith('o1', 'c1', 'd1');
    expect(screen.getByText(/2 pages · revision 3/)).toBeTruthy();
    expect(screen.getByText(`Corrected 2 times, last on ${formatDate('2026-12-20T10:00:00.000Z')}`)).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Headings (2)' }).textContent).toBe('Pricing · page 1— Results · page 2');
    const table = screen.getByRole('table', { name: 'Table under Results' });
    expect(table.textContent).toBe('RegionGrowthNorth12%');
    expect(factRow(0).textContent).toContain('The starter plan costs $49 per month.');
    expect(factRow(0).textContent).toContain('money');
    expect(factRow(0).textContent).toContain('Pricing · page 1');
    expect(factRow(1).textContent).toContain('Results · page 2');
    expect(screen.queryByRole('button', { name: /^Correct/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Correct a passage' })).toBeNull();
  });

  it('correcting a figure sends its exact sentence against the revision read, then re-reads both', async () => {
    getDocumentStructure.mockResolvedValue(STRUCT());
    correctDocument.mockResolvedValue({ applied: 1, document: { documentId: 'd1', title: 'Report', chunkCount: 2, createdAt: '2026-12-01T00:00:00.000Z', source: { kind: 'text' }, revision: 4 } });
    const onCorrected = mountPanel(true);
    await waitFor(() => expect(factRow(0)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Correct statement 1' }));
    const box = screen.getByRole('textbox', { name: 'Corrected text' }) as HTMLTextAreaElement;
    expect(box.value).toBe('The starter plan costs $49 per month.');
    expect((screen.getByRole('button', { name: 'Save correction' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, { target: { value: 'The starter plan costs $59 per month.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    await waitFor(() => expect(onCorrected).toHaveBeenCalledTimes(1));
    expect(correctDocument).toHaveBeenCalledWith('o1', 'c1', 'd1', [{ find: 'The starter plan costs $49 per month.', replace: 'The starter plan costs $59 per month.' }], 3);
    expect(toastMock.success).toHaveBeenCalledWith('Corrected. The document is now revision 4.');
    expect(getDocumentStructure).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('textbox', { name: 'Corrected text' })).toBeNull();
  });

  it('each refusal is said in words; a changed document is read again; a passage can be corrected', async () => {
    getDocumentStructure.mockResolvedValue(STRUCT());
    const onCorrected = mountPanel(true);
    await waitFor(() => expect(factRow(0)).toBeTruthy());
    correctDocument.mockRejectedValueOnce(new KbCorrectionError('changed', 409, 'revision_conflict'));
    fireEvent.click(screen.getByRole('button', { name: 'Correct statement 2' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Corrected text' }), { target: { value: 'We opened 42 stores in 2025.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    await waitFor(() => expect(screen.getByText(/this document changed since you opened it/i)).toBeTruthy());
    expect(getDocumentStructure).toHaveBeenCalledTimes(2);
    // The editor stays open with the person's text.
    expect((screen.getByRole('textbox', { name: 'Corrected text' }) as HTMLTextAreaElement).value).toBe('We opened 42 stores in 2025.');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Correct a passage' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Passage as it is now' }), { target: { value: '12%' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Replace with' }), { target: { value: '14%' } });
    correctDocument.mockRejectedValueOnce(new KbCorrectionError('twice', 409, 'edit_ambiguous'));
    fireEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    await waitFor(() => expect(screen.getByText('That passage appears more than once. Include more of the text around it.')).toBeTruthy());
    expect(correctDocument).toHaveBeenLastCalledWith('o1', 'c1', 'd1', [{ find: '12%', replace: '14%' }], 3);
    correctDocument.mockRejectedValueOnce(new KbCorrectionError('gone', 409, 'edit_not_found'));
    fireEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    await waitFor(() => expect(screen.getByText('That passage is not in the document as it is now. Copy it again from the text.')).toBeTruthy());
    expect(onCorrected).not.toHaveBeenCalled();
  });

  it('a failed read says so and offers a retry', async () => {
    getDocumentStructure.mockRejectedValueOnce(new Error('down'));
    mountPanel(true);
    await waitFor(() => expect(screen.getByText("The document's structure didn't load.")).toBeTruthy());
    getDocumentStructure.mockResolvedValue(STRUCT({ headings: [], tables: [], facts: [], pages: 0 }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('No figures found.')).toBeTruthy());
    expect(screen.getByText(/No page numbers/)).toBeTruthy();
  });
});
