/**
 * unique-kill: frontend/react/src/features/kb/CoverageCheck.tsx — a line whose check failed counted as a knowledge gap, or coverage guessed on the page instead of taken from the server's answer
 *
 * Campaign Studio KNO-08 — the coverage check on a knowledge collection.
 *
 * The panel is real; the network is stubbed at `fetch`, so the client's request
 * (the strict relevance floor) is under test too.
 *
 * Sabotages (each run, each red): a failed check counted as a gap reds 3;
 * coverage guessed from the hit count reds 3; the floor not sent reds 2; thin not
 * listed as a gap reds 2; the line cap off reds 4; repeats kept reds 1; "all
 * covered" said beside failed lines reds 3; sources not de-duplicated reds 2; the
 * long-line cap off reds 4; a floor other than the pack's reds 5.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, within, waitFor } from '@testing-library/react';
import '../../../i18n/index.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CoverageCheck, coverageLines } from '../CoverageCheck.js';
import { STRICT_COVERAGE_FLOOR } from '../kbClient.js';

const fetchMock = vi.fn<typeof fetch>();
const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const rag = (coverage: unknown, titles: string[] = []) => answer(200, { query: 'q', contexts: titles.map((t) => ({ title: t })), citations: titles.map((t, i) => ({ documentId: `d${i}`, title: t })), augmentedPrompt: '', ...(coverage === undefined ? {} : { coverage }) });
const mount = (): void => { render(<CoverageCheck orgId="org 1" collectionId="col-1" collectionName="Product facts" />); };
const type = (text: string): void => { fireEvent.change(screen.getByLabelText('Questions or claims, one per line'), { target: { value: text } }); };
const run = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Check coverage' })); };
const rows = (): string[] => screen.getAllByTestId('coverage-row').map((r) => r.textContent ?? '');

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('KNO-08 — coverage check and knowledge gaps', () => {
  it('1. lines are trimmed; blanks and repeats (ignoring case) are dropped', () => {
    expect(coverageLines('  Ships in a day \n\nships in a day\nCuts cost 40%\n   ')).toEqual(['Ships in a day', 'Cuts cost 40%']);
  });

  it('2. each line is asked with the strict floor, one at a time, and shown with the server\'s coverage; gaps are listed', async () => {
    fetchMock.mockResolvedValueOnce(rag('ok', ['Shipping policy', 'FAQ', 'Shipping policy']));
    fetchMock.mockResolvedValueOnce(rag('thin', ['Pricing sheet']));
    fetchMock.mockResolvedValueOnce(rag('none'));
    mount();
    type('Ships in a day\nCuts cost 40%\nWorks offline');
    run();
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/kb\/orgs\/org%201\/collections\/col-1\/rag$/);
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({ query: 'Ships in a day', minScore: 0.25 });
    expect(JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body)).query).toBe('Works offline');
    const r = rows();
    expect(r[0]).toMatch(/^Covered.*Ships in a day.*Found in: Shipping policy, FAQ$/);
    expect(r[1]).toMatch(/^Thin.*Cuts cost 40%.*Found in: Pricing sheet$/);
    expect(r[2]).toMatch(/^Not covered.*Works offline$/);
    const gaps = within(screen.getByRole('list', { name: 'Knowledge gaps' })).getAllByRole('listitem').map((li) => li.textContent);
    expect(gaps).toEqual(['Cuts cost 40% (only one passage)', 'Works offline (no passage found)']);
    expect(screen.getByText('2 knowledge gaps')).toBeTruthy();
  });

  it('3. a line that could not be checked says so and is never a gap; an answer with no coverage word is a failed check', async () => {
    fetchMock.mockResolvedValueOnce(answer(500, {}));
    fetchMock.mockResolvedValueOnce(rag(undefined, ['A', 'B']));
    fetchMock.mockResolvedValueOnce(rag('plenty', ['A', 'B']));
    fetchMock.mockResolvedValueOnce(rag('ok', ['A', 'B']));
    mount();
    type('one\ntwo\nthree\nfour');
    run();
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    const r = rows();
    expect(r.slice(0, 3).every((x) => x.startsWith('Could not check'))).toBe(true);
    expect(r[3]).toMatch(/^Covered/);
    expect(screen.queryByRole('list', { name: 'Knowledge gaps' })).toBeNull();
    expect(screen.getByText('3 lines could not be checked. That is not a gap; run the check again.')).toBeTruthy();
    expect(screen.queryByText('Every line is covered by at least two passages.')).toBeNull();
  });

  it('5. the floor is the one a strict campaign draft retrieves with', () => {
    const pack = readFileSync(resolve(process.cwd(), '../../packs/feature.campaign-channels.nodes/index.mjs'), 'utf8');
    const m = /const STRICT_MIN_SCORE = ([0-9.]+);/.exec(pack);
    expect(m, 'the pack still declares STRICT_MIN_SCORE').not.toBeNull();
    expect(STRICT_COVERAGE_FLOOR).toBe(Number(m![1]));
  });

  it('4. all covered says so; nothing typed, too many lines or an over-long line asks nothing', async () => {
    mount();
    run();
    expect(screen.getByText('Type at least one question or claim.')).toBeTruthy();
    type(Array.from({ length: 11 }, (_v, i) => `claim ${i}`).join('\n'));
    run();
    expect(screen.getByText('You entered 11 lines. Check up to 10 at a time; nothing was checked.')).toBeTruthy();
    type('x'.repeat(301));
    run();
    expect(screen.getByText('Each line can be up to 300 characters. Shorten the long line; nothing was checked.')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(rag('ok', ['A', 'B']));
    type('Ships in a day');
    run();
    expect(await screen.findByText('Every line is covered by at least two passages.')).toBeTruthy();
    expect(screen.queryByText(/nothing was checked/)).toBeNull();
  });
});
