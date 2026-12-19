/**
 * unique-kill: frontend/react/src/features/media/MarkAiDialog.tsx — a file marked AI-made without the permanent-mark confirmation, or a failed mark closing the dialog as done
 *
 * Campaign Studio MED-07 (part) — a person marks an uploaded file as AI-made.
 *
 * The real client runs against a stubbed fetch, so the request body is checked.
 *
 * Sabotages (each run, each red): the button offered on AI assets too reds 1; the
 * AI-made chip dropped reds 1; the asset's stated fields not sent back reds 3;
 * the product warning dropped reds 4; the server's answer not checked reds 5; a
 * failure closing the dialog as done reds 5; the request sent on open reds 2.
 * Not tested: the library page opening the dialog from the button.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '../../../i18n/index.js';
import type { MediaAsset } from '../mediaClient.js';

const fetchMock = vi.fn<typeof fetch>();
const { MarkAiDialog, isAiMade } = await import('../MarkAiDialog.js');
const { MediaAssetCard, MediaAssetRow } = await import('../MediaViews.js');

const AT = '2026-12-01T00:00:00.000Z';
const base: MediaAsset = { assetId: 'masset:1', orgId: 'org-1', name: 'hero.png', contentType: 'image/png', sizeBytes: 10, tags: [], usageCount: 0, serveUrl: '/assets/x', createdAt: AT, updatedAt: AT };
const grounding = { mode: 'composite' as const, sources: [], provider: 'openwop', model: 'renderer@1', op: 'render' };
const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const onSaved = vi.fn();
const onClose = vi.fn();
const sentBody = (): Record<string, unknown> => JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)) as Record<string, unknown>;

beforeEach(() => { fetchMock.mockReset(); onSaved.mockReset(); onClose.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('MED-07 — mark an upload as AI-made', () => {
  it('1. the button is offered only while the asset is not AI-made, and AI-made assets say so', () => {
    const noop = (): void => undefined;
    render(<MediaAssetCard asset={base} onDelete={noop} onMarkAi={noop} />);
    expect(screen.getByRole('button', { name: 'Mark as AI-made' })).toBeTruthy();
    expect(screen.queryByTestId('ai-made-chip')).toBeNull();
    cleanup();
    for (const lineage of [{ generatedBy: 'ai' as const }, { grounding }]) {
      render(<MediaAssetCard asset={{ ...base, lineage }} onDelete={noop} onMarkAi={noop} />);
      expect(screen.queryByRole('button', { name: 'Mark as AI-made' })).toBeNull();
      expect(screen.getByTestId('ai-made-chip').textContent).toBe('AI-made');
      cleanup();
      render(<MediaAssetRow asset={{ ...base, lineage }} onDelete={noop} onMarkAi={noop} />);
      expect(screen.queryByRole('button', { name: 'Mark as AI-made' })).toBeNull();
      expect(screen.getByTestId('ai-made-chip')).toBeTruthy();
      cleanup();
    }
    render(<MediaAssetRow asset={base} onDelete={noop} onMarkAi={noop} />);
    expect(screen.getByRole('button', { name: 'Mark as AI-made' })).toBeTruthy();
    expect(isAiMade(base)).toBe(false);
    expect(isAiMade({ ...base, lineage: { grounding } })).toBe(true);
  });

  it('2. the dialog says the mark is permanent, and nothing is sent until it is confirmed', async () => {
    fetchMock.mockResolvedValue(ok({ ...base, lineage: { generatedBy: 'ai' } }));
    render(<MarkAiDialog orgId="org-1" asset={base} onClose={onClose} onSaved={onSaved} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Mark “hero.png” as AI-made?');
    expect(dialog.textContent).toContain('It cannot be undone.');
    expect(dialog.textContent).not.toContain('linked to a catalog product');
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mark as AI-made' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/orgs/org-1/assets/masset%3A1');
    expect(fetchMock.mock.calls[0]![1]!.method).toBe('PATCH');
    expect(sentBody()).toEqual({ lineage: { generatedBy: 'ai' } });
    expect(onSaved.mock.calls[0]![0].lineage.generatedBy).toBe('ai');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('3. the fields the asset already states are sent back, so the mark does not erase them', async () => {
    const asset: MediaAsset = { ...base, lineage: { rightsNote: 'Licensed from the studio', derivedFrom: 'masset:0', prompt: 'a mug', model: 'm1' } };
    fetchMock.mockResolvedValue(ok({ ...asset, lineage: { ...asset.lineage, generatedBy: 'ai' } }));
    render(<MarkAiDialog orgId="org-1" asset={asset} onClose={onClose} onSaved={onSaved} />);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Mark as AI-made' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sentBody()).toEqual({ lineage: { generatedBy: 'ai', rightsNote: 'Licensed from the studio', derivedFrom: 'masset:0', prompt: 'a mug', model: 'm1' } });
  });

  it('4. an asset linked to a product is told it will be held back from publishing', () => {
    render(<MarkAiDialog orgId="org-1" asset={{ ...base, marketing: { productId: 'prod:mug' } }} onClose={onClose} onSaved={onSaved} />);
    expect(screen.getByRole('dialog').textContent).toContain('This file is linked to a catalog product, so it will be held back from publishing');
  });

  it('5. a failure, or a server that did not keep the mark, is said in the dialog and nothing is reported as marked', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 500 }));
    render(<MarkAiDialog orgId="org-1" asset={base} onClose={onClose} onSaved={onSaved} />);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Mark as AI-made' }));
    expect(await screen.findByText('The file could not be marked. Nothing was changed.')).toBeTruthy();
    fetchMock.mockResolvedValueOnce(ok(base));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Mark as AI-made' }));
    expect(await screen.findByText('The server did not keep the mark. Nothing was changed.')).toBeTruthy();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
