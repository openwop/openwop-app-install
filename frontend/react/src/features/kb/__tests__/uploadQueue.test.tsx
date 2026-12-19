/**
 * unique-kill: frontend/react/src/features/kb/KbUploadQueue.tsx — knowledge files uploaded in parallel, an oversized file sent, or a retry re-sending every file
 *
 * Campaign Studio KNO-01 — many files at once, each with its own outcome.
 *
 * Sabotages (each run, each red): files sent in parallel reds 1; a failure's reason
 * dropped reds 2; retry re-sending every file reds 2; an oversized file read and
 * sent reds 3; an over-limit selection cut short and uploaded reds 4; the parent
 * told of an add when nothing was added reds 2.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';

const { ingestFile } = vi.hoisted(() => ({ ingestFile: vi.fn() }));
vi.mock('../kbClient.js', async (orig) => ({ ...(await orig<typeof import('../kbClient.js')>()), ingestFile }));

import { KbUploadQueue, MAX_FILES_PER_BATCH } from '../KbUploadQueue.js';
import { MAX_UPLOAD_BYTES } from '../../../client/fileToBase64.js';
import { KbRequestError } from '../kbRequestError.js';

const file = (name: string, size = 4): File => {
  const f = new File(['x'.repeat(4)], name, { type: 'text/plain' });
  if (size !== 4) Object.defineProperty(f, 'size', { value: size });
  return f;
};
const onAdded = vi.fn();
const show = (disabled = false) => render(<KbUploadQueue orgId="org:1" collectionId="c1" disabled={disabled} lockReason="Locked while reindexing" onAdded={onAdded} />);
const pick = (files: File[]): void => { fireEvent.change(screen.getByLabelText(/Upload files/), { target: { files } }); };
const rows = (status: string): string[] => screen.queryAllByTestId(`kb-upload-${status}`).map((r) => r.textContent ?? '');

beforeEach(() => { ingestFile.mockReset(); onAdded.mockReset(); });
afterEach(cleanup);

describe('KNO-01 — KbUploadQueue', () => {
  it('1. several files go up one at a time, each shown waiting, then uploading, then added', async () => {
    const release: Array<() => void> = [];
    let inFlight = 0; let peak = 0;
    ingestFile.mockImplementation(() => new Promise<void>((resolve) => {
      inFlight += 1; peak = Math.max(peak, inFlight);
      release.push(() => { inFlight -= 1; resolve(); });
    }));
    show();
    expect((screen.getByLabelText(/Upload files/) as HTMLInputElement).multiple).toBe(true);
    pick([file('a.pdf'), file('b.docx'), file('c.md')]);
    await waitFor(() => expect(ingestFile).toHaveBeenCalledTimes(1));
    expect(rows('uploading')).toHaveLength(1);
    expect(rows('waiting')).toHaveLength(2);
    expect(onAdded).not.toHaveBeenCalled();
    release[0]!();
    await waitFor(() => expect(ingestFile).toHaveBeenCalledTimes(2));
    release[1]!();
    await waitFor(() => expect(ingestFile).toHaveBeenCalledTimes(3));
    release[2]!();
    await waitFor(() => expect(rows('added')).toHaveLength(3));
    expect(peak).toBe(1);
    expect(ingestFile.mock.calls.map((c) => [c[0], c[1], (c[2] as { title: string }).title])).toEqual([['org:1', 'c1', 'a.pdf'], ['org:1', 'c1', 'b.docx'], ['org:1', 'c1', 'c.md']]);
    await waitFor(() => expect(onAdded).toHaveBeenCalledTimes(1)); // once per run, not per file
    expect(screen.getByTestId('kb-upload-summary').textContent).toBe('3 of 3 added, 0 failed.');
  });

  it('2. a failed file keeps its reason and is retried alone', async () => {
    ingestFile.mockImplementation(async (_o: string, _c: string, body: { title: string }) => {
      if (body.title === 'bad.pdf') throw new KbRequestError('unprocessable: no text layer', 422);
    });
    show();
    pick([file('good.txt'), file('bad.pdf')]);
    await waitFor(() => expect(rows('failed')).toHaveLength(1));
    expect(rows('failed')[0]).toContain('bad.pdf');
    // The reason is the status said in the reader's language, never the server's prose.
    expect(rows('failed')[0]).toContain('The server could not process that document. Check it and try again.');
    expect(rows('failed')[0]).not.toContain('no text layer');
    expect(rows('added')).toHaveLength(1);
    expect(onAdded).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('kb-upload-summary').textContent).toBe('1 of 2 added, 1 failed.');

    // Retry: only the failed file goes again; a second failure adds nothing to tell the parent.
    fireEvent.click(screen.getByRole('button', { name: 'Retry bad.pdf' }));
    await waitFor(() => expect(ingestFile).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(rows('failed')).toHaveLength(1));
    expect((ingestFile.mock.calls[2]![2] as { title: string }).title).toBe('bad.pdf');
    expect(onAdded).toHaveBeenCalledTimes(1);

    ingestFile.mockImplementation(async () => undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Retry bad.pdf' }));
    await waitFor(() => expect(rows('added')).toHaveLength(2));
    expect(onAdded).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Retry bad.pdf' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Clear finished files' }));
    expect(screen.queryByTestId('kb-upload-summary')).toBeNull();
  });

  it('3. a file over the size cap is refused in the list and never sent; the rest go up', async () => {
    ingestFile.mockResolvedValue(undefined);
    show();
    pick([file('huge.pdf', MAX_UPLOAD_BYTES + 1), file('ok.txt')]);
    await waitFor(() => expect(rows('added')).toHaveLength(1));
    expect(ingestFile).toHaveBeenCalledTimes(1);
    expect((ingestFile.mock.calls[0]![2] as { title: string }).title).toBe('ok.txt');
    expect(rows('failed')[0]).toContain('huge.pdf');
    expect(rows('failed')[0]).toMatch(/too large/);
    expect(screen.queryByRole('button', { name: 'Retry huge.pdf' })).toBeNull(); // a retry cannot help
  });

  it('4. too many files at once is refused whole, with the numbers', () => {
    show();
    pick(Array.from({ length: MAX_FILES_PER_BATCH + 1 }, (_, i) => file(`f${i}.txt`)));
    expect(screen.getAllByText(`You chose ${MAX_FILES_PER_BATCH + 1} files. Choose ${MAX_FILES_PER_BATCH} or fewer at a time; none were uploaded.`).length).toBeGreaterThan(0);
    expect(ingestFile).not.toHaveBeenCalled();
    expect(screen.queryByTestId('kb-upload-summary')).toBeNull();
  });

  it('5. a locked collection disables the picker and says why', () => {
    show(true);
    expect((screen.getByLabelText(/Upload files/) as HTMLInputElement).disabled).toBe(true);
    expect(within(screen.getByTestId('kb-upload-queue')).getByText('Locked while reindexing')).toBeTruthy();
  });
});
