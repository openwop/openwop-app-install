/**
 * unique-kill: frontend/react/src/features/brand/BrandCheckDialog.tsx — marks drawn at the wrong offsets, or kept after the text is edited
 *
 * Campaign Studio BRD-05 — check a draft against a brand.
 *
 *   1. `markSegments` cuts the text at the answer's offsets: overlapping matches are
 *      one mark, an error outranks a warning, and a span outside the text is ignored;
 *   2. Check sends the text and the chosen channel, and shows the verdict, the score,
 *      the marked text and one line per rule, with the brand's own phrases;
 *   3. a clean text says so and marks nothing;
 *   4. a channel the brand has no rule for, and bans from a parent brand, are stated;
 *   5. editing the text or changing the channel takes the answer down;
 *   6. empty or oversized text cannot be sent;
 *   7. a brand that is gone and any other failure each show their own message;
 *   8. the Brand page opens the dialog from a row.
 *
 * Sabotage (BrandCheckDialog.tsx), one at a time: marks from `description` matching
 * instead of offsets reds 1; a warning outranking an error reds 1; no bounds check
 * reds 1; the channel left out of the request reds 2; the pass chip for a failing
 * report reds 2; the answer kept after an edit reds 5; no size check reds 6; no 404
 * branch reds 7.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, within } from '@testing-library/react';
import type { Brand, BrandCheck, BrandCheckIssue } from '../brandClient.js';

const listBrands = vi.fn();
const checkBrandText = vi.fn();
vi.mock('../brandClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    listBrands: () => listBrands(),
    checkBrandText: (id: string, input: unknown) => checkBrandText(id, input),
    listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
    listBrandFonts: vi.fn(async () => []),
  };
});
vi.mock('../../../orgs/orgMembers.js', () => ({ loadOrgMembers: vi.fn(async () => []) }));

import { BrandPage } from '../BrandPage.js';
import { BrandCheckDialog, markSegments, CHECK_MAX_CHARS } from '../BrandCheckDialog.js';

function brand(): Brand {
  return {
    id: 'brand-1', tenantId: 't1', orgId: 'org-1', name: 'Acme Brand', description: '', status: 'active',
    voiceProfile: { voice: 'warm', formalityLevel: 3, guidelines: '', samplePhrases: [], avoidPhrases: [], toneRegisters: [] },
    keyPhrases: { approvedTaglines: [], bannedPhrases: [], valuePropositions: [], productDescriptors: [] },
    positioning: { tagline: '', elevatorPitch: '', differentiators: [], competitiveFrame: '' },
    channelVoiceRules: [],
    governance: { lockLevel: 'none', allowedEditors: [], requireApproval: false },
    createdBy: 'u', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z',
  } as Brand;
}

// 'Cheap synergy, guaranteed, and far too long.'
//  0    5 6      13 15        25
const TEXT = 'Cheap synergy, guaranteed, and far too long.';
const ISSUES: BrandCheckIssue[] = [
  { category: 'banned-phrase', severity: 'error', description: 'server words', rule: 'banned', phrase: 'cheap', spans: [{ start: 0, end: 5 }] },
  { category: 'banned-phrase', severity: 'error', description: 'server words', rule: 'banned-inherited', phrase: 'guaranteed', spans: [{ start: 15, end: 25 }] },
  { category: 'voice', severity: 'warning', description: 'server words', rule: 'avoid', phrase: 'synergy', spans: [{ start: 6, end: 13 }], alternatives: ['Pick faster.', 'Ship today.'] },
  { category: 'length', severity: 'error', description: 'server words', rule: 'length', spans: [{ start: 30, end: 44 }] },
];
const answer = (over: Partial<BrandCheck['report']> = {}, checked: Partial<BrandCheck['checked']> = {}): BrandCheck => ({
  report: { deterministicScore: 30, issues: ISSUES, hasBannedPhrase: true, passesThreshold: false, checkedAt: '2026-12-18T00:00:00.000Z', ...over },
  checked: { channel: 'social_posts', channelRule: true, inheritedBanned: 1, ...checked },
});

const onClose = vi.fn();
const mount = (): void => { render(<BrandCheckDialog brand={brand()} onClose={onClose} />); };
const textBox = (): HTMLTextAreaElement => screen.getByLabelText('Text to check') as HTMLTextAreaElement;
const channelBox = (): HTMLSelectElement => screen.getByLabelText('Channel') as HTMLSelectElement;
const checkButton = (): HTMLButtonElement => screen.getByRole('button', { name: 'Check' }) as HTMLButtonElement;
const type = (v: string): void => { fireEvent.change(textBox(), { target: { value: v } }); };
const run = async (): Promise<void> => { fireEvent.click(checkButton()); await waitFor(() => expect(checkBrandText).toHaveBeenCalled()); };
const failure = (status: number, message: string): Error => Object.assign(new Error(message), { status });

beforeEach(() => { vi.resetAllMocks(); });
afterEach(cleanup);

describe('BRD-05 — check a draft against a brand', () => {
  it('1. markSegments cuts at the offsets, merges overlaps, lets an error outrank a warning, and ignores spans outside the text', () => {
    expect(markSegments(TEXT, ISSUES)).toEqual([
      { text: 'Cheap', severity: 'error' },
      { text: ' ', severity: null },
      { text: 'synergy', severity: 'warning' },
      { text: ', ', severity: null },
      { text: 'guaranteed', severity: 'error' },
      { text: ', and', severity: null },
      { text: ' far too long.', severity: 'error' },
    ]);
    // A warning over 0–8 and an error over 4–6: the error wins where they overlap.
    const over: BrandCheckIssue[] = [
      { category: 'voice', severity: 'warning', description: '', spans: [{ start: 0, end: 8 }] },
      { category: 'banned-phrase', severity: 'error', description: '', spans: [{ start: 4, end: 6 }] },
    ];
    expect(markSegments('abcdefghij', over)).toEqual([
      { text: 'abcd', severity: 'warning' }, { text: 'ef', severity: 'error' }, { text: 'gh', severity: 'warning' }, { text: 'ij', severity: null },
    ]);
    // Every piece of the text comes back, in order, whatever the spans say.
    const wild: BrandCheckIssue[] = [{ category: 'voice', severity: 'warning', description: '', spans: [{ start: -1, end: 3 }, { start: 8, end: 99 }, { start: 5, end: 5 }, { start: 1.5, end: 3 }] }];
    expect(markSegments('abcdefghij', wild)).toEqual([{ text: 'abcdefghij', severity: null }]);
    expect(markSegments('', ISSUES)).toEqual([]);
    expect(markSegments('abc', [])).toEqual([{ text: 'abc', severity: null }]);
  });

  it('2. Check sends the text and channel and shows the verdict, score, marked text and a line per rule', async () => {
    checkBrandText.mockResolvedValue(answer());
    mount();
    expect(screen.queryByTestId('brand-check-result')).toBeNull();
    type(TEXT);
    fireEvent.change(channelBox(), { target: { value: 'social_posts' } });
    await run();
    expect(checkBrandText).toHaveBeenCalledWith('brand-1', { content: TEXT, channel: 'social_posts' });

    await screen.findByTestId('brand-check-result');
    expect(screen.getByTestId('brand-check-verdict').textContent).toBe('Does not pass');
    expect(screen.getByTestId('brand-check-verdict').className).toContain('chip--danger');
    expect(screen.getByTestId('brand-check-score').textContent).toBe('Score 30 of 100');
    expect(screen.getByText(/A banned phrase caps the score at 30/)).toBeTruthy();

    const marked = screen.getByTestId('brand-check-text');
    expect(marked.textContent).toBe(TEXT); // the user's text, whole and in order
    expect([...marked.querySelectorAll('mark')].map((m) => [m.textContent, m.getAttribute('data-severity')])).toEqual([
      ['Cheap', 'error'], ['synergy', 'warning'], ['guaranteed', 'error'], [' far too long.', 'error'],
    ]);

    const lines = within(screen.getByTestId('brand-check-issues')).getAllByRole('listitem').map((li) => li.textContent);
    expect(lines).toEqual([
      'BannedRemove “cheap”.',
      'Banned by a parent brandRemove “guaranteed”. A parent brand bans it.',
      'AvoidReplace “synergy”. The brand’s voice avoids it.The brand’s own phrases: “Pick faster.”, “Ship today.”',
      'Too longCut 14 characters to fit the channel’s limit.',
    ]);
    expect(screen.getByTestId('brand-check-inherited').textContent).toBe('1 banned phrase from a parent brand was checked too.');
    expect(screen.getByText(/It does not judge tone or accuracy/)).toBeTruthy();
  });

  it('3. a clean text passes, says no rule is broken and marks nothing; no channel is sent when none is chosen', async () => {
    checkBrandText.mockResolvedValue(answer({ deterministicScore: 100, issues: [], hasBannedPhrase: false, passesThreshold: true }, { channel: null, channelRule: false, inheritedBanned: 0 }));
    mount();
    type('Pick faster.');
    await run();
    expect(checkBrandText).toHaveBeenCalledWith('brand-1', { content: 'Pick faster.' });
    expect((await screen.findByTestId('brand-check-verdict')).textContent).toBe('Passes');
    expect(screen.getByTestId('brand-check-verdict').className).toContain('chip--success');
    expect(screen.getByTestId('brand-check-clean').textContent).toBe('No rule is broken.');
    expect(screen.queryByTestId('brand-check-text')).toBeNull();
    expect(screen.queryByTestId('brand-check-inherited')).toBeNull();
    expect(screen.queryByText(/caps the score/)).toBeNull();
    expect(screen.queryByText(/has no rule for/)).toBeNull();
  });

  it('4. a channel with no rule is stated; an issue with no rule name falls back to the server’s words', async () => {
    const old: BrandCheckIssue = { category: 'voice', severity: 'warning', description: 'Content uses the off-voice phrase "synergy".' };
    checkBrandText.mockResolvedValue(answer({ issues: [old], deterministicScore: 92, hasBannedPhrase: false, passesThreshold: true }, { channel: 'landing_page', channelRule: false, inheritedBanned: 3 }));
    mount();
    type('synergy');
    await run();
    expect(await screen.findByText('This brand has no rule for Landing page, so only its brand-wide rules were checked.')).toBeTruthy();
    expect(screen.getByTestId('brand-check-inherited').textContent).toBe('3 banned phrases from a parent brand were checked too.');
    expect(within(screen.getByTestId('brand-check-issues')).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Content uses the off-voice phrase "synergy".']);
    expect(screen.getByTestId('brand-check-text').querySelectorAll('mark')).toHaveLength(0);
  });

  it('5. editing the text, or changing the channel, takes the answer down', async () => {
    checkBrandText.mockResolvedValue(answer());
    mount();
    type(TEXT);
    await run();
    await screen.findByTestId('brand-check-result');
    type(`${TEXT} More.`);
    expect(screen.queryByTestId('brand-check-result')).toBeNull();

    fireEvent.click(checkButton());
    await screen.findByTestId('brand-check-result');
    fireEvent.change(channelBox(), { target: { value: 'ad_variants' } });
    expect(screen.queryByTestId('brand-check-result')).toBeNull();
  });

  it('6. empty or oversized text cannot be sent', () => {
    mount();
    expect(checkButton().disabled).toBe(true);
    type('   ');
    expect(checkButton().disabled).toBe(true);
    type('x'.repeat(CHECK_MAX_CHARS));
    expect(checkButton().disabled).toBe(false);
    type('x'.repeat(CHECK_MAX_CHARS + 1));
    expect(checkButton().disabled).toBe(true);
    expect(screen.getByText('Shorten the text to 20000 characters or fewer.')).toBeTruthy();
    fireEvent.submit(textBox().closest('form')!);
    expect(checkBrandText).not.toHaveBeenCalled();
  });

  it('7. a brand that is gone, and any other failure, each show their own message and no result', async () => {
    checkBrandText.mockRejectedValueOnce(failure(404, 'Brand not found.'));
    mount();
    type(TEXT);
    await run();
    expect(await screen.findByText('This brand is no longer available.')).toBeTruthy();
    expect(screen.queryByTestId('brand-check-result')).toBeNull();

    checkBrandText.mockRejectedValueOnce(failure(500, 'The server is busy.'));
    fireEvent.click(checkButton());
    expect(await screen.findByText('The server is busy.')).toBeTruthy();
    expect(screen.queryByText('This brand is no longer available.')).toBeNull();
    expect(checkButton().disabled).toBe(false);
  });

  it('8. the Brand page opens the dialog from a row, for that brand', async () => {
    listBrands.mockResolvedValue([brand()]);
    render(<BrandPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check a draft' }));
    expect(await screen.findByRole('heading', { name: 'Check a draft against Acme Brand' })).toBeTruthy();
    checkBrandText.mockResolvedValue(answer());
    type(TEXT);
    await run();
    expect(checkBrandText.mock.calls[0]![0]).toBe('brand-1');
  });
});
