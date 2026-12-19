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
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import i18n from '../../../i18n/index.js';
import { formatDate } from '../../../i18n/format.js';
import type { KbDocument } from '../kbClient.js';
import { DocumentCard, DocumentRow, documentSubLine } from '../KbViews.js';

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
