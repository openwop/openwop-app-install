/**
 * Campaign Studio INT-01 — the results import dialog checks a file before saving it.
 *
 *  - Nothing can be imported until the file has been checked: the only action is Check.
 *  - The check calls the preview (never the import) with the text, platform and format.
 *  - The preview states new, replaced and skipped rows, the reasons, which column was
 *    read as which field, and which columns were not used.
 *  - Import then sends the SAME text, platform, format and column match.
 *  - A wrong column match is corrected, checked again and saved with the same match; a
 *    column serves one field; a late answer to an older check is ignored (ADR-1304 D1).
 *  - Any change after a check clears it, so Import can never send something unchecked.
 *  - A file with nothing importable offers no Import.
 *  - A chosen file is read into the box; one over 1 MB is refused with a reason.
 *  - A failed check says so and saves nothing.
 *
 * Sabotage witness (ImportModal.tsx): calling `importCsv` from Check; dropping `changed()`
 * from the text handler; offering Import when `willSave` is 0; dropping the size check;
 * importing without the match; keeping a taken column on its old field; dropping the
 * newest-check guard.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { ImportResult } from '../campaignConnectorsClient.js';

type Client = typeof import('../campaignConnectorsClient.js');
const { importCsv, previewCsv } = vi.hoisted(() => ({ importCsv: vi.fn<Client['importCsv']>(), previewCsv: vi.fn<Client['previewCsv']>() }));
vi.mock('../campaignConnectorsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), importCsv, previewCsv }));

import { ImportModal, MAX_IMPORT_BYTES } from '../ImportModal.js';

const CSV = 'Campaign,Day,Cost,Notes\nPromo,2026-02-01,200,x';
const PREVIEW: ImportResult = {
  dryRun: true, imported: 3, deduped: 2, invalid: 1,
  issues: [{ row: 4, severity: 'error', message: 'date is not a calendar day' }],
  headers: ['Campaign', 'Day', 'Cost', 'Notes'],
  mapping: { campaignName: 'Campaign', date: 'Day', spend: 'Cost' },
};
const column = (field: string): HTMLSelectElement => screen.getByRole('combobox', { name: field });
const onDone = vi.fn();
const onError = vi.fn();
const open = (): void => { render(<ImportModal orgId="o1" onClose={() => undefined} onDone={onDone} onError={onError} />); };
const box = (): HTMLTextAreaElement => screen.getByLabelText(/CSV data/) as HTMLTextAreaElement;
const button = (name: string): HTMLButtonElement | null => screen.queryByRole('button', { name }) as HTMLButtonElement | null;

beforeEach(() => { vi.clearAllMocks(); previewCsv.mockResolvedValue(PREVIEW); importCsv.mockResolvedValue({ imported: 3, deduped: 2, invalid: 1, issues: [] }); });
afterEach(cleanup);

describe('INT-01 — results import dialog', () => {
  it('offers only Check at first, and Check is disabled until there is text', () => {
    open();
    expect(button('Import')).toBeNull();
    expect(button('Check file')!.disabled).toBe(true);
    fireEvent.change(box(), { target: { value: CSV } });
    expect(button('Check file')!.disabled).toBe(false);
  });

  it('Check previews with the text, platform and format, shows what would happen, and Import sends the same', async () => {
    open();
    fireEvent.change(box(), { target: { value: CSV } });
    fireEvent.change(screen.getByLabelText(/Export format/), { target: { value: 'meta' } });
    fireEvent.change(screen.getByLabelText(/Default platform/), { target: { value: 'meta' } });
    fireEvent.click(button('Check file')!);
    const preview = await screen.findByTestId('import-preview');
    expect(previewCsv).toHaveBeenCalledWith('o1', CSV, 'meta', 'meta', undefined);
    expect(importCsv).not.toHaveBeenCalled();
    expect(preview.textContent).toContain('3 new rows, 2 will replace rows already stored, 1 will be skipped. Nothing is saved until you import.');
    expect(preview.textContent).toContain('Row 4 skipped: date is not a calendar day');
    expect(['Campaign', 'Date', 'Spend', 'Revenue'].map((f) => column(f).value)).toEqual(['Campaign', 'Day', 'Cost', '']);
    expect([...column('Revenue').options].map((o) => o.text)).toEqual(['Not in this file', 'Campaign', 'Day', 'Cost', 'Notes']);
    expect(screen.getByTestId('import-unused').textContent).toBe('Not used: Notes');
    expect(button('Check file')).toBeNull();

    fireEvent.click(button('Import')!);
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(importCsv).toHaveBeenCalledWith('o1', CSV, 'meta', 'meta', PREVIEW.mapping);
    expect(previewCsv).toHaveBeenCalledTimes(1);
  });

  it('automatic detection sends no format', async () => {
    open();
    fireEvent.change(box(), { target: { value: CSV } });
    fireEvent.click(button('Check file')!);
    await screen.findByTestId('import-preview');
    expect(previewCsv).toHaveBeenCalledWith('o1', CSV, 'google', undefined, undefined);
  });

  /** The server answers a corrected check with the match it was sent. */
  const echo = (): void => { previewCsv.mockImplementation(async (_org, _csv, _platform, _preset, mapping) => ({ ...PREVIEW, mapping: mapping ?? PREVIEW.mapping! })); };
  const checked = async (): Promise<void> => {
    open();
    fireEvent.change(box(), { target: { value: CSV } });
    fireEvent.click(button('Check file')!);
    await screen.findByTestId('import-preview');
  };

  it('a corrected column is checked again at once, and Import sends the corrected match', async () => {
    echo();
    await checked();
    fireEvent.change(column('Spend'), { target: { value: 'Notes' } });
    expect(button('Checking…')!.disabled).toBe(true); // nothing can be saved until the new check answers
    await waitFor(() => expect(button('Import')).not.toBeNull());
    const corrected = { campaignName: 'Campaign', date: 'Day', spend: 'Notes' };
    expect(previewCsv).toHaveBeenLastCalledWith('o1', CSV, 'google', undefined, corrected);
    expect(column('Spend').value).toBe('Notes');
    expect(screen.getByTestId('import-unused').textContent).toBe('Not used: Cost');
    fireEvent.click(button('Import')!);
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(importCsv).toHaveBeenCalledWith('o1', CSV, 'google', undefined, corrected);
  });

  it('a column serves one field: taking it from another field empties that field and says so', async () => {
    echo();
    await checked();
    fireEvent.change(column('Revenue'), { target: { value: 'Cost' } });
    await waitFor(() => expect(button('Import')).not.toBeNull());
    expect(previewCsv).toHaveBeenLastCalledWith('o1', CSV, 'google', undefined, { campaignName: 'Campaign', date: 'Day', revenue: 'Cost' });
    expect(column('Spend').value).toBe('');
    expect(screen.getByText('“Cost” is now read as Revenue.')).toBeTruthy();
    fireEvent.change(column('Revenue'), { target: { value: '' } });
    await waitFor(() => expect(previewCsv).toHaveBeenLastCalledWith('o1', CSV, 'google', undefined, { campaignName: 'Campaign', date: 'Day' }));
  });

  it('a file whose columns were not recognised can still be matched by hand', async () => {
    previewCsv.mockResolvedValue({ ...PREVIEW, imported: 0, deduped: 0, invalid: 1, mapping: {} });
    await checked();
    expect(button('Import')).toBeNull();
    echo();
    fireEvent.change(column('Date'), { target: { value: 'Day' } });
    await waitFor(() => expect(button('Import')).not.toBeNull());
    expect(previewCsv).toHaveBeenLastCalledWith('o1', CSV, 'google', undefined, { date: 'Day' });
  });

  it('the corrected match survives a failed check and a platform change, and is dropped for another format', async () => {
    echo();
    await checked();
    previewCsv.mockRejectedValueOnce(new Error('down'));
    fireEvent.change(column('Spend'), { target: { value: 'Notes' } });
    await screen.findByText('The file could not be checked. Nothing was saved. Try again.');
    expect(button('Import')).toBeNull();
    expect(column('Spend').value).toBe('Notes');
    fireEvent.change(screen.getByLabelText(/Default platform/), { target: { value: 'tiktok' } });
    fireEvent.click(button('Check file')!);
    await waitFor(() => expect(button('Import')).not.toBeNull());
    expect(previewCsv).toHaveBeenLastCalledWith('o1', CSV, 'tiktok', undefined, { campaignName: 'Campaign', date: 'Day', spend: 'Notes' });
    fireEvent.change(screen.getByLabelText(/Export format/), { target: { value: 'meta' } });
    expect(screen.queryByTestId('import-columns')).toBeNull();
    fireEvent.click(button('Check file')!);
    await waitFor(() => expect(previewCsv).toHaveBeenLastCalledWith('o1', CSV, 'tiktok', 'meta', undefined));
  });

  it('a late answer to an older check is ignored', async () => {
    let answer: (r: ImportResult) => void = () => undefined;
    previewCsv.mockImplementationOnce(() => new Promise<ImportResult>((resolve) => { answer = resolve; }));
    open();
    fireEvent.change(box(), { target: { value: CSV } });
    fireEvent.click(button('Check file')!);
    fireEvent.change(box(), { target: { value: `${CSV}\nMore,2026-02-02,5,y` } });
    await act(async () => { answer(PREVIEW); });
    expect(screen.queryByTestId('import-preview')).toBeNull();
    expect(button('Import')).toBeNull();
    expect(button('Check file')!.disabled).toBe(false);
  });

  it.each([
    ['the text', () => fireEvent.change(box(), { target: { value: `${CSV}\nMore,2026-02-02,5,y` } })],
    ['the format', () => fireEvent.change(screen.getByLabelText(/Export format/), { target: { value: 'google' } })],
    ['the platform', () => fireEvent.change(screen.getByLabelText(/Default platform/), { target: { value: 'tiktok' } })],
  ])('changing %s after a check clears it: Import is gone until the file is checked again', async (_what, change) => {
    open();
    fireEvent.change(box(), { target: { value: CSV } });
    fireEvent.click(button('Check file')!);
    await screen.findByTestId('import-preview');
    change();
    expect(screen.queryByTestId('import-preview')).toBeNull();
    expect(button('Import')).toBeNull();
    expect(button('Check file')).not.toBeNull();
    expect(importCsv).not.toHaveBeenCalled();
  });

  it('a file with nothing importable offers no Import', async () => {
    previewCsv.mockResolvedValue({ ...PREVIEW, imported: 0, deduped: 0, invalid: 5 });
    open();
    fireEvent.change(box(), { target: { value: CSV } });
    fireEvent.click(button('Check file')!);
    expect((await screen.findByTestId('import-preview')).textContent).toContain('Nothing in this file can be imported: 5 rows would be skipped.');
    expect(button('Import')).toBeNull();
  });

  it('a failed check says so, shows no preview and offers no Import', async () => {
    previewCsv.mockRejectedValue(new Error('down'));
    open();
    fireEvent.change(box(), { target: { value: CSV } });
    fireEvent.click(button('Check file')!);
    expect(await screen.findByText('The file could not be checked. Nothing was saved. Try again.')).toBeTruthy();
    expect(screen.queryByTestId('import-preview')).toBeNull();
    expect(button('Import')).toBeNull();
    expect(importCsv).not.toHaveBeenCalled();
  });

  it('a chosen file is read into the box and named; one over 1 MB is refused and not read', async () => {
    open();
    const input = screen.getByLabelText(/^File/) as HTMLInputElement;
    const small = new File([CSV], 'export.csv', { type: 'text/csv' });
    fireEvent.change(input, { target: { files: [small] } });
    await waitFor(() => expect(box().value).toBe(CSV));
    expect(screen.getByText('Using export.csv.')).toBeTruthy();

    const big = new File(['x'.repeat(MAX_IMPORT_BYTES + 1)], 'huge.csv', { type: 'text/csv' });
    fireEvent.change(input, { target: { files: [big] } });
    expect(await screen.findByText(/This is larger than 1 MB/)).toBeTruthy();
    expect(box().value).toBe(CSV); // the earlier text is not replaced by a file that was refused
  });

  it('pasted text over 1 MB cannot be checked', () => {
    open();
    fireEvent.change(box(), { target: { value: 'a'.repeat(MAX_IMPORT_BYTES + 1) } });
    expect(button('Check file')!.disabled).toBe(true);
  });
});
