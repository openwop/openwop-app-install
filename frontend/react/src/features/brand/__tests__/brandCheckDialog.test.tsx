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
 * Campaign Studio BRD-02 (ADR 1291) — the import dialog, in the same file because the
 * test-file count is capped (BrandImportDialog.tsx):
 *   9. it lists the rules waiting for review with their passage and source, imports
 *      from a website, and an accept or reject takes the rule off the list and passes
 *      the saved brand up;
 *  10. a file is sent as base64 with its type; an oversized file cannot be sent;
 *  11. "Accept all" stops at the first refusal and shows it, leaving the rest;
 *  12. a rule decided elsewhere leaves the list; no AI is its own message;
 *  13. the Brand page opens it from a row and shows the accepted rule's brand.
 * Sabotage: no stop in "Accept all" reds 11; the saved brand not passed up reds 13;
 * the size check removed reds 10; the decided-elsewhere branch removed reds 12.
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
const importBrandRules = vi.fn();
const listBrandRuleProposals = vi.fn();
const decideBrandRuleProposal = vi.fn();
vi.mock('../brandClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    listBrands: () => listBrands(),
    checkBrandText: (id: string, input: unknown) => checkBrandText(id, input),
    importBrandRules: (id: string, input: unknown) => importBrandRules(id, input),
    listBrandRuleProposals: (id: string, status?: string) => listBrandRuleProposals(id, status),
    decideBrandRuleProposal: (id: string, pid: string, d: string) => decideBrandRuleProposal(id, pid, d),
    listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
    listBrandFonts: vi.fn(async () => []),
  };
});
vi.mock('../../../orgs/orgMembers.js', () => ({ loadOrgMembers: vi.fn(async () => []) }));

import { BrandPage } from '../BrandPage.js';
import { BrandCheckDialog, markSegments, CHECK_MAX_CHARS } from '../BrandCheckDialog.js';
import { BrandImportDialog } from '../BrandImportDialog.js';
import type { BrandRuleProposal } from '../brandClient.js';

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

describe('BRD-02 — import rules from a guide or website, for review', () => {
  const prop = (id: string, over: Partial<BrandRuleProposal> = {}): BrandRuleProposal => ({
    id, brandId: 'brand-1', importId: 'i1', field: 'keyPhrases.bannedPhrases', value: 'cheap', quote: 'We never say cheap about our products.',
    source: { kind: 'url', url: 'https://acme.test/about', title: 'About Acme' }, status: 'pending', createdAt: '2026-12-22T00:00:00.000Z', ...over,
  });
  const saved = (banned: string[]): Brand => ({ ...brand(), keyPhrases: { ...brand().keyPhrases, bannedPhrases: banned } });
  const rows = (): HTMLElement[] => screen.queryAllByTestId('brand-import-proposal');

  it('9. lists waiting rules with their passage and source; imports from a website; accept and reject take a rule off the list', async () => {
    listBrandRuleProposals.mockResolvedValue([prop('p1')]);
    importBrandRules.mockResolvedValue({ importId: 'i2', truncated: false, dropped: { invalid: 1, unquoted: 1, duplicate: 0, overLimit: 0 },
      proposals: [prop('p2', { field: 'positioning.tagline', value: 'Built to last', quote: 'Built to last, priced to sell.' })] });
    const changed = vi.fn();
    render(<BrandImportDialog brand={brand()} onClose={onClose} onBrandChanged={changed} />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(listBrandRuleProposals).toHaveBeenCalledWith('brand-1', 'pending');
    const first = within(rows()[0]!);
    expect(first.getByText('Banned phrase')).toBeTruthy();
    expect(first.getByText('“We never say cheap about our products.”')).toBeTruthy();
    expect(first.getByText('From About Acme (https://acme.test/about)')).toBeTruthy();

    const find = screen.getByRole('button', { name: 'Find rules' }) as HTMLButtonElement;
    expect(find.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Website address'), { target: { value: 'https://acme.test/about' } });
    fireEvent.click(find);
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(importBrandRules).toHaveBeenCalledWith('brand-1', { url: 'https://acme.test/about' });
    expect(screen.getByTestId('brand-import-summary').textContent).toContain('Found 1 rule to review. 2 proposals were left out');

    decideBrandRuleProposal.mockResolvedValueOnce({ proposal: { ...prop('p2'), status: 'rejected' } });
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(decideBrandRuleProposal).toHaveBeenLastCalledWith('brand-1', 'p2', 'reject');
    decideBrandRuleProposal.mockResolvedValueOnce({ proposal: { ...prop('p1'), status: 'accepted' }, brand: saved(['cheap']) });
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(rows()).toHaveLength(0));
    expect(changed).toHaveBeenCalledWith(saved(['cheap']));
    expect(screen.getByTestId('brand-import-decided').textContent).toBe('Accepted 1, rejected 1.');
    expect(screen.getByText('No rules are waiting for review.')).toBeTruthy();
  });

  it('10. a file goes as base64 with its type; a file over 10 MB cannot be sent', async () => {
    listBrandRuleProposals.mockResolvedValue([]);
    importBrandRules.mockResolvedValue({ importId: 'i', truncated: true, dropped: { invalid: 0, unquoted: 0, duplicate: 0, overLimit: 0 }, proposals: [] });
    render(<BrandImportDialog brand={brand()} onClose={onClose} />);
    fireEvent.click(screen.getByLabelText('A guide file'));
    const input = screen.getByTestId('brand-import-file');
    const big = new File(['x'], 'big.pdf', { type: 'application/pdf' });
    Object.defineProperty(big, 'size', { value: 10 * 1024 * 1024 + 1 });
    fireEvent.change(input, { target: { files: [big] } });
    expect(screen.getByText('This file is larger than 10 MB.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Find rules' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { files: [new File(['Our voice is warm.'], 'guide.txt', { type: 'text/plain' })] } });
    fireEvent.click(screen.getByRole('button', { name: 'Find rules' }));
    await waitFor(() => expect(importBrandRules).toHaveBeenCalled());
    expect(importBrandRules).toHaveBeenCalledWith('brand-1', { fileName: 'guide.txt', contentType: 'text/plain', contentBase64: btoa('Our voice is warm.') });
    expect((await screen.findByTestId('brand-import-summary')).textContent).toContain('only its first part was read');
  });

  it('11. "Accept all" accepts in order and stops at the first refusal, showing it', async () => {
    listBrandRuleProposals.mockResolvedValue([prop('a'), prop('b', { value: 'free' }), prop('c', { value: 'deal' })]);
    decideBrandRuleProposal
      .mockResolvedValueOnce({ proposal: prop('a'), brand: saved(['cheap']) })
      .mockRejectedValueOnce(failure(403, 'This brand is locked — only an org admin may edit it.'));
    render(<BrandImportDialog brand={brand()} onClose={onClose} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept all 3' }));
    expect(await screen.findByText('This brand is locked — only an org admin may edit it.')).toBeTruthy();
    expect(decideBrandRuleProposal.mock.calls.map((c) => c[1])).toEqual(['a', 'b']);
    expect(rows()).toHaveLength(2);
  });

  it('12. a rule decided elsewhere leaves the list; no AI has its own message', async () => {
    listBrandRuleProposals.mockResolvedValue([prop('a'), prop('b', { value: 'free' })]);
    decideBrandRuleProposal.mockRejectedValueOnce(failure(409, 'This proposal was already decided.'));
    importBrandRules.mockRejectedValueOnce(failure(503, 'No AI is available.'));
    render(<BrandImportDialog brand={brand()} onClose={onClose} />);
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(within(rows()[0]!).getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    fireEvent.change(screen.getByLabelText('Website address'), { target: { value: 'https://acme.test/' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find rules' }));
    expect(await screen.findByText('No AI is available to read the source right now. Add the rules by hand, or try again later.')).toBeTruthy();
  });

  it('13. the Brand page opens it from a row, and an accepted rule shows on that brand', async () => {
    listBrands.mockResolvedValue([brand()]);
    listBrandRuleProposals.mockResolvedValue([prop('p1')]);
    decideBrandRuleProposal.mockResolvedValue({ proposal: prop('p1'), brand: saved(['cheap']) });
    render(<BrandPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Import rules' }));
    expect(await screen.findByRole('heading', { name: 'Import rules into Acme Brand' })).toBeTruthy();
    expect(screen.queryByText('1 banned phrase')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(rows()).toHaveLength(0));
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
    expect(await screen.findByText('1 banned phrase')).toBeTruthy();
  });
});

