/**
 * unique-kill: frontend/react/src/features/campaign-orchestration/ChannelChecksPanel.tsx — a check that did not run drawn as passed, or a failed read of the checks shown as a clean draft
 *
 * Campaign Studio GEN-05 — the checks panel on the Create board.
 *
 * The board and panel are real; the network is stubbed at `fetch`, so the
 * client's reading of the answer is under test too.
 *
 * Sabotages (each run, each red): not-checked drawn as passed reds 2 and 3; an
 * unknown state passed through as a pass reds 3; reading on mount reds all five;
 * a failed read shown as no checks reds 5; an answer with no list accepted reds 5;
 * the button on a channel no run drafted reds 1; citations-only shown as compared
 * with sources reds 3; findings' items dropped reds 2; every "none" reason read as
 * no-run reds 4; missing content not said reds 3.
 *
 * KNO-06 (ADR 1286) — the claims check lists each claim with its verdict and its
 * sources. A source the viewer may open links to the knowledge base AT the passage
 * (org, collection, document, chunk, fingerprint); one they may not is its number
 * alone, never a link. A miscited claim also names the source that does state it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '../../../i18n/index.js';
import { CreateBoard } from '../CampaignStepPanels.js';
import type { CampaignProgress } from '../progressClient.js';

const fetchMock = vi.fn<typeof fetch>();
const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const PROGRESS = {
  steps: [{ step: 'create', state: 'needs-you', channels: [
    { channel: 'ad_variants', state: 'awaiting-review', runId: 'run-ads', at: '2026-12-01T10:00:00Z' },
    { channel: 'social_posts', state: 'not-started' },
  ] }],
  detail: { channelRuns: { status: 'ok', value: { ended: [] } } },
} as unknown as CampaignProgress;
const board = (withCampaign = true, orgId?: string): void => {
  render(<MemoryRouter><CreateBoard progress={PROGRESS} reviewPath="/review" {...(withCampaign ? { campaignId: 'camp 1' } : {})} {...(orgId ? { orgId } : {})} /></MemoryRouter>);
};
const OK = (checks: unknown[], over: Record<string, unknown> = {}) => ({ checks: { status: 'ok', channel: 'ad_variants', runId: 'run-ads', contentMissing: false, checks, ...over } });
const FIVE = [
  { name: 'claims', state: 'warn', detail: { basis: 'sources', supported: 4, unsupported: 1, uncited: 2 }, findings: [{ severity: 'warning', text: '2 quantified claim(s) carry no [src_N] citation.', items: ['Cuts costs by 40%', '3x faster'] }] },
  { name: 'duplicates', state: 'pass', findings: [] },
  { name: 'reading-level', state: 'info', detail: { band: 'technical', score: 38 }, findings: [] },
  { name: 'length', state: 'fail', findings: [{ severity: 'error', text: 'google headline[0] is 200 chars (limit 30).' }] },
  { name: 'brand', state: 'not-checked', findings: [] },
];
const open = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Checks for Ad variants' })); };
const row = (name: string): HTMLElement => screen.getByTestId(`check-${name}`);

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('GEN-05 — a channel draft\'s checks, by name', () => {
  it('1. offered only for a channel a run has drafted, and nothing is read until it is opened', () => {
    board();
    expect(screen.getAllByRole('button', { name: /^Checks for / })).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    cleanup();
    board(false);
    expect(screen.queryByRole('button', { name: /^Checks for / })).toBeNull();
  });

  it('2. each check has its name and its state in words; not checked is never drawn as passed', async () => {
    fetchMock.mockResolvedValue(answer(200, OK(FIVE)));
    board();
    open();
    expect(await screen.findByText('Claims')).toBeTruthy();
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/campaigns\/camp%201\/channels\/ad_variants\/checks$/);
    expect(within(row('claims')).getByText('Needs a look')).toBeTruthy();
    expect(within(row('claims')).getByText('Compared with your sources: 4 supported, 1 not supported, 2 with no source.')).toBeTruthy();
    expect(within(row('claims')).getByText('Cuts costs by 40%')).toBeTruthy();
    expect(within(row('duplicates')).getByText('Passed')).toBeTruthy();
    expect(within(row('reading-level')).getByText('Measured')).toBeTruthy();
    expect(within(row('reading-level')).getByText('Technical (reading ease 38). This is a measurement, not a pass or a fail.')).toBeTruthy();
    expect(within(row('length')).getByText('Failed')).toBeTruthy();
    expect(within(row('length')).getByText('google headline[0] is 200 chars (limit 30).')).toBeTruthy();
    expect(within(row('brand')).getByText('Not checked')).toBeTruthy();
    expect(within(row('brand')).queryByText('Passed')).toBeNull();
    expect(within(row('brand')).getByText('This check did not run for this draft. Check it by hand before approving.')).toBeTruthy();
    expect(screen.getAllByText('Passed')).toHaveLength(1);
    expect(screen.getByText(/They do not stop an approval\./)).toBeTruthy();
  });

  it('3. a state this page does not know is read as not checked; claims checked without sources say so; missing content is said', async () => {
    fetchMock.mockResolvedValue(answer(200, OK([
      { name: 'claims', state: 'pass', detail: { basis: 'citations-only' }, findings: [] },
      { name: 'length', state: 'verified-by-magic', findings: [] },
      { name: 'brand', state: 'fail', detail: { score: 20 }, findings: [{ severity: 'error', text: 'Uses the banned phrase "world-class".', suggestion: 'Remove it.' }] },
    ], { contentMissing: true })));
    board();
    open();
    expect(within(await screen.findByTestId('check-length')).getByText('Not checked')).toBeTruthy();
    expect(within(row('claims')).getByText('Only looked for a source on each claim. The claims were not compared with your documents.')).toBeTruthy();
    expect(within(row('brand')).getByText('Brand rules score: 20 out of 100.')).toBeTruthy();
    expect(within(row('brand')).getByText('Remove it.')).toBeTruthy();
    expect(screen.getByText('The draft has no content for this channel.')).toBeTruthy();
  });

  it('4. no checks to show is said in words for each reason, never as a list of passes', async () => {
    const reasons: Array<[string, RegExp]> = [
      ['no-run', /No run has drafted this channel yet/], ['run-missing', /can no longer be read/],
      ['not-generated', /has not finished a draft/], ['skipped', /skipped the channel because the brief does not turn it on/],
    ];
    for (const [reason, words] of reasons) {
      fetchMock.mockReset(); fetchMock.mockResolvedValue(answer(200, { checks: { status: 'none', channel: 'ad_variants', reason } }));
      board();
      open();
      expect(await screen.findByText(words), reason).toBeTruthy();
      expect(screen.queryByText('Passed')).toBeNull();
      cleanup();
    }
  });

  it('5. a failed or unreadable read is a failure with a retry, and Hide closes the panel', async () => {
    for (const bad of [answer(500, {}), answer(200, {}), answer(200, { checks: { status: 'ok', channel: 'ad_variants', runId: 'r' } })]) {
      fetchMock.mockReset(); fetchMock.mockResolvedValueOnce(bad); fetchMock.mockResolvedValueOnce(answer(200, OK(FIVE)));
      board();
      open();
      expect(await screen.findByText('The checks could not be read. This says nothing about the draft.')).toBeTruthy();
      expect(screen.queryByText('Passed')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByText('Claims')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
      expect(screen.queryByText('Claims')).toBeNull();
      expect(screen.getByRole('button', { name: 'Checks for Ad variants' })).toBeTruthy();
      cleanup();
    }
  });
});

// Campaign Studio ADS-14 (part) — the upload-file panel on approved ad copy.
// Red when: offered before approval; read on render; a download allowed without an
// https landing page or with a bad budget; the address or budget not sent; a
// mismatched answer saved; a refusal's reason or the server's warnings not shown;
// the "not checked against a real import" warning missing.
describe('KNO-06 — each claim and the passage behind it', () => {
  const CLAIMS = {
    name: 'claims', state: 'warn', detail: { basis: 'sources', supported: 1, unsupported: 0, uncited: 1 }, findings: [],
    evidence: [
      { claim: 'Acme serves 450 warehouses [src_1].', verdict: 'supported', cited: [1], matched: [1] },
      { claim: 'Founded in 1998 [src_2].', verdict: 'miscited', cited: [2], matched: [1] },
      { claim: 'Serving 300 sites.', verdict: 'uncited', cited: [], matched: [] },
    ],
    sources: [
      { n: 1, collectionId: 'kc 1', documentId: 'd1', chunkIndex: 4, fingerprint: '0a1b2c3d', headingPath: ['About'], pageNumber: 2, title: 'Company facts' },
      { n: 2, unavailable: true },
    ],
  };

  it('lists every claim with its verdict; an openable source links to its passage, another is its number alone', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, OK([CLAIMS, ...FIVE.slice(1)])));
    board(true, 'org 1');
    open();
    const box = await screen.findByTestId('claim-evidence');
    expect(within(box).getByText('Each claim and its source (3 claims)')).toBeTruthy();
    const rows = within(box).getAllByTestId('claim-row');
    expect(rows.map((r) => r.querySelector('.chip')?.textContent)).toEqual(['Source states it', 'Wrong source cited', 'No source cited']);
    // A wrong source is never drawn in the colour of a supported claim.
    expect(rows.map((r) => r.querySelector('.chip')?.className)).toEqual(['chip chip--success', 'chip chip--warning', 'chip chip--warning']);
    const link = within(rows[0]!).getByRole('link', { name: 'Source 1: Company facts' });
    const href = new URL(link.getAttribute('href')!, 'http://x');
    expect(href.pathname).toBe('/kb');
    expect(Object.fromEntries(href.searchParams)).toEqual({ org: 'org 1', collection: 'kc 1', doc: 'd1', passage: '4', fp: '0a1b2c3d' });
    expect(rows[0]!.textContent).toContain('About › page 2');
    // The miscited claim names what it cites (not openable: no link) and what states it.
    expect(rows[1]!.textContent).toContain("Cites: Source 2 (you can't open it)");
    expect(within(rows[1]!).getAllByRole('link').map((a) => a.textContent)).toEqual(['Source 1: Company facts']);
    expect(rows[1]!.textContent).toContain('Stated in:');
    expect(within(rows[2]!).queryByRole('link')).toBeNull();
  });

  it('without the campaign org the sources are named but not linked; a run that recorded no evidence shows none', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, OK([CLAIMS, ...FIVE.slice(1)])));
    board(true);
    open();
    const box = await screen.findByTestId('claim-evidence');
    expect(within(box).queryAllByRole('link')).toHaveLength(0);
    expect(box.textContent).toContain('Source 1: Company facts');
    cleanup();
    fetchMock.mockResolvedValueOnce(answer(200, OK(FIVE)));
    board(true, 'org 1');
    open();
    await screen.findByTestId('check-claims');
    expect(screen.queryByTestId('claim-evidence')).toBeNull();
  });
});

describe('ADR-1347 — review each item before the gate', () => {
  const items = [
    { path: 'v0', text: 'Refills in a day\nShips today' },
    { path: 'v1', text: 'World-class refills' },
    { path: 'v2', text: 'Old line', leftOut: { reasonCode: 'legal_risk', note: 'Ask legal' } },
    { path: 'v3', text: 'Has a bad line', leftOut: { reasonCode: 'off_brand', line: 'Bad line' } },
  ];
  const sent = (call: number): { url: string; body: unknown } => ({ url: String(fetchMock.mock.calls[call]![0]), body: JSON.parse(String(fetchMock.mock.calls[call]![1]!.body)) as unknown });

  it('rejects the chosen items with one reason, then reads the draft again', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, OK(FIVE, { items })));
    board(true, 'org 1');
    open();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Refills in a day Ships today' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'World-class refills' }));
    const go = screen.getByRole('button', { name: 'Reject 2 items' });
    expect(go).toHaveProperty('disabled', true); // a reason is required
    fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: 'sounds_generic' } });
    fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: ' Say what it does ' } });
    fetchMock.mockResolvedValueOnce(answer(200, { results: [{ ok: true }, { ok: true }] }));
    fetchMock.mockResolvedValueOnce(answer(200, OK(FIVE, { items: items.map((i) => ({ ...i, leftOut: i.leftOut ?? { reasonCode: 'sounds_generic' } })) })));
    fireEvent.click(go);
    expect(await screen.findByText('Saved.')).toBeTruthy();
    const post = sent(1);
    expect(post.url).toMatch(/\/campaign-brief\/orgs\/org%201\/hooks\/verdicts$/);
    const why = { format: 'ad_variants', verdict: 'reject', reasonCode: 'sounds_generic', note: 'Say what it does' };
    expect(post.body).toEqual({ items: [{ text: items[0]!.text, ...why }, { text: items[1]!.text, ...why }] });
    await waitFor(() => expect(screen.queryAllByRole('checkbox')).toHaveLength(0));
  });

  it('a rejected item says why; only an item rejected itself can be reconsidered; a failure is never shown as saved', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, OK(FIVE, { items })));
    board(true, 'org-1');
    open();
    const own = within(await screen.findByTestId('item-v2'));
    expect(own.getByText('Rejected')).toBeTruthy();
    expect(own.getByText(/Legal risk · Ask legal/)).toBeTruthy();
    const byLine = within(screen.getByTestId('item-v3'));
    expect(byLine.getByText('It contains a rejected line: “Bad line”')).toBeTruthy();
    expect(byLine.queryByRole('button')).toBeNull();
    fetchMock.mockResolvedValueOnce(answer(403, {}));
    fireEvent.click(own.getByRole('button', { name: 'Reconsider: Old line' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Nothing was saved. Try again.');
    expect(sent(1).body).toEqual({ items: [{ text: 'Old line', format: 'ad_variants', verdict: 'reconsider' }] });
    fetchMock.mockResolvedValueOnce(answer(200, { results: [{ ok: false, reason: 'conflict' }] }));
    fetchMock.mockResolvedValueOnce(answer(200, OK(FIVE, { items })));
    fireEvent.click(own.getByRole('button', { name: 'Reconsider: Old line' }));
    expect(await screen.findByText('1 item was not saved. Try it again.')).toBeTruthy();
    expect(screen.queryByText('Saved.')).toBeNull();
  });
});

describe('ADS-14 — files to upload by hand, from approved ad copy', () => {
  const APPROVED = {
    steps: [{ step: 'create', state: 'done', channels: [
      { channel: 'ad_variants', state: 'approved', runId: 'run-ads', at: '2026-12-01T10:00:00Z' },
      { channel: 'social_posts', state: 'approved', runId: 'run-soc' },
    ] }],
    detail: { channelRuns: { status: 'ok', value: { ended: [] } } },
  } as unknown as CampaignProgress;
  const FILE = (platform: string, over: Record<string, unknown> = {}) => ({ file: { platform, kind: platform === 'tiktok' || platform === 'linkedin' ? 'copy-sheet' : 'import', filename: `Spring_${platform}.csv`, csv: '\uFEFFCampaign\r\nSpring\r\n', rows: 2, groups: 1, images: [], warnings: [], verified: false, ...over } });
  const saved: string[] = [];
  beforeEach(() => {
    saved.length = 0;
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { saved.push(this.download); });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const openUpload = (): void => {
    render(<MemoryRouter><CreateBoard progress={APPROVED} reviewPath="/review" campaignId="camp 1" /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Download for upload' }));
  };
  const url = (): HTMLInputElement => screen.getByLabelText(/Landing page/) as HTMLInputElement;
  const budget = (): HTMLInputElement => screen.getByLabelText(/Daily budget/) as HTMLInputElement;
  const google = (): HTMLButtonElement => screen.getByRole('button', { name: 'Google Ads Editor file' }) as HTMLButtonElement;
  const meta = (): HTMLButtonElement => screen.getByRole('button', { name: 'Meta Ads Manager file' }) as HTMLButtonElement;

  it('offered only on approved ad copy, and nothing is read until a file is asked for', () => {
    render(<MemoryRouter><CreateBoard progress={PROGRESS} reviewPath="/review" campaignId="camp 1" /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Download for upload' })).toBeNull();
    cleanup();
    openUpload();
    // Opened on the ad copy card only: social posts, though approved, get no such panel.
    expect(screen.getAllByTestId('ad-upload-panel')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Download for upload' })).toBeNull();
    expect(screen.getByText(/have not yet been checked against a real import/)).toBeTruthy();
    expect(screen.getByText(/created paused/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('needs an https landing page and a sane budget; sends both; saves the file and shows its warnings', async () => {
    openUpload();
    expect(google().disabled).toBe(true);
    fireEvent.change(url(), { target: { value: 'http://shop.example/' } });
    expect(screen.getByText('Enter a full address that starts with https://.')).toBeTruthy();
    expect(google().disabled).toBe(true);
    fireEvent.change(url(), { target: { value: 'https://shop.example/refills' } });
    fireEvent.change(budget(), { target: { value: '2.555' } });
    expect(screen.getByText(/at most two decimals/)).toBeTruthy();
    expect(meta().disabled).toBe(true);
    fireEvent.change(budget(), { target: { value: '25.50' } });
    fetchMock.mockResolvedValueOnce(answer(200, FILE('meta', { warnings: [{ code: 'cta_not_mapped', detail: 'Grab it' }, { code: 'brand_new_code' }] })));
    fireEvent.click(meta());
    expect(await screen.findByText('Saved Spring_meta.csv with 2 ads.')).toBeTruthy();
    const u = new URL(String(fetchMock.mock.calls[0]![0]), 'http://h');
    expect(u.pathname).toMatch(/\/campaigns\/camp%201\/ad-upload\/meta$/);
    expect([u.searchParams.get('finalUrl'), u.searchParams.get('dailyBudget')]).toEqual(['https://shop.example/refills', '25.50']);
    expect(saved).toEqual(['Spring_meta.csv']);
    const warns = within(screen.getByTestId('ad-upload-warnings'));
    expect(warns.getByText(/“Grab it” is not one of Meta’s call-to-action buttons/)).toBeTruthy();
    expect(warns.getByText('Note from the server: brand_new_code.')).toBeTruthy();
    // No budget: the parameter is not sent at all.
    fireEvent.change(budget(), { target: { value: '' } });
    fetchMock.mockResolvedValueOnce(answer(200, FILE('google', { rows: 1 })));
    fireEvent.click(google());
    expect(await screen.findByText('Saved Spring_google.csv with 1 ad.')).toBeTruthy();
    expect(new URL(String(fetchMock.mock.calls[1]![0]), 'http://h').searchParams.has('dailyBudget')).toBe(false);
  });

  it('a refusal says why in words; an answer for the wrong platform is not saved', async () => {
    openUpload();
    fireEvent.change(url(), { target: { value: 'https://shop.example/' } });
    fetchMock.mockResolvedValueOnce(answer(409, { message: 'x', details: { reason: 'too_few_for_google' } }));
    fireEvent.click(google());
    expect(await screen.findByText(/Google needs at least 3 headlines/)).toBeTruthy();
    fetchMock.mockResolvedValueOnce(answer(409, { message: 'x', details: { reason: 'ad_copy_no-run' } }));
    fireEvent.click(google());
    expect(await screen.findByText('The file could not be built. Try again.')).toBeTruthy();
    fetchMock.mockResolvedValueOnce(answer(200, FILE('meta')));
    fireEvent.click(google());
    expect(await screen.findByText('The file could not be read. Try again.')).toBeTruthy();
    expect(saved).toEqual([]);
  });

  it('ADR 1310 D8: TikTok and LinkedIn are sheets to paste, said so; picked images are sent, never for Google, and zipped', async () => {
    openUpload();
    fireEvent.change(url(), { target: { value: 'https://shop.example/' } });
    // Images are read only when asked for.
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(answer(200, { source: 'campaign', images: [{ assetId: 'a1', name: 'hero.png', contentType: 'image/png', sizeBytes: 5 }, { assetId: 'a2', name: 'team.jpg', contentType: 'image/jpeg', sizeBytes: 6 }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Add images' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'team.jpg' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'hero.png' }));
    expect(new URL(String(fetchMock.mock.calls[0]![0]), 'http://h').pathname).toMatch(/\/campaigns\/camp%201\/ad-upload-images$/);

    const IMGS = [{ assetId: 'a2', filename: 'ad_set_1_1.jpg', contentType: 'image/jpeg', sizeBytes: 6 }, { assetId: 'a1', filename: 'ad_set_1_2.png', contentType: 'image/png', sizeBytes: 5 }];
    fetchMock.mockResolvedValueOnce(answer(200, FILE('tiktok', { images: IMGS, warnings: [{ code: 'cta_not_mapped', detail: 'Buy it' }] })));
    fireEvent.click(screen.getByRole('button', { name: 'TikTok sheet to paste' }));
    expect(await screen.findByText(/paste these columns into it/)).toBeTruthy();
    expect(new URL(String(fetchMock.mock.calls[1]![0]), 'http://h').searchParams.get('images')).toBe('a2,a1');
    expect(within(screen.getByTestId('ad-upload-warnings')).getByText(/not one of TikTok’s call-to-action buttons/)).toBeTruthy();
    // A sheet is not an import, so there is nothing to report.
    expect(screen.queryByRole('button', { name: 'It imported correctly' })).toBeNull();

    fetchMock.mockResolvedValueOnce(new Response(new Blob(['zip']), { status: 200, headers: { 'content-type': 'application/zip' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Download with its 2 images (.zip)' }));
    await waitFor(() => expect(saved).toContain('Spring_tiktok.zip'));
    const z = new URL(String(fetchMock.mock.calls[2]![0]), 'http://h');
    expect([z.pathname.endsWith('/ad-upload/tiktok/zip'), z.searchParams.get('images')]).toEqual([true, 'a2,a1']);

    // Google takes no images: the pick is not sent.
    fetchMock.mockResolvedValueOnce(answer(200, FILE('google', { rows: 1 })));
    fireEvent.click(google());
    expect(await screen.findByText('Saved Spring_google.csv with 1 ad.')).toBeTruthy();
    expect(new URL(String(fetchMock.mock.calls[3]![0]), 'http://h').searchParams.has('images')).toBe(false);
    expect(screen.queryByRole('button', { name: /\(\.zip\)/ })).toBeNull();
  });

  it('ADR 1310 D8: an import file asks whether it imported; the answer is recorded and shown; a verified file says so', async () => {
    openUpload();
    fireEvent.change(url(), { target: { value: 'https://shop.example/' } });
    fetchMock.mockResolvedValueOnce(answer(200, FILE('meta')));
    fireEvent.click(meta());
    expect(await screen.findByText('Did this file import cleanly in Meta?')).toBeTruthy();
    fetchMock.mockResolvedValueOnce(answer(201, { platform: 'meta', verified: true, verifiedAt: '2026-12-20T10:00:00.000Z' }));
    fireEvent.click(screen.getByRole('button', { name: 'It imported correctly' }));
    expect((await screen.findByTestId('ad-upload-verified')).textContent).toMatch(/reported the Meta file as imported correctly/);
    const call = fetchMock.mock.calls[1]!;
    expect([new URL(String(call[0]), 'http://h').pathname.endsWith('/ad-upload/meta/import-report'), (call[1] as RequestInit).method]).toEqual([true, 'POST']);
    // A refusal is said in words and nothing is marked.
    fetchMock.mockResolvedValueOnce(answer(200, FILE('google', { rows: 1 })));
    fireEvent.click(google());
    await screen.findByText('Saved Spring_google.csv with 1 ad.');
    fetchMock.mockResolvedValueOnce(answer(403, { message: 'no' }));
    fireEvent.click(screen.getByRole('button', { name: 'It imported correctly' }));
    expect(await screen.findByText('The report could not be saved. Try again.')).toBeTruthy();
    expect(screen.queryByTestId('ad-upload-verified')).toBeNull();
    // Already verified for the workspace: said, not asked.
    fetchMock.mockResolvedValueOnce(answer(200, FILE('meta', { verified: true, verifiedAt: '2026-12-21T10:00:00.000Z' })));
    fireEvent.click(meta());
    expect(await screen.findByTestId('ad-upload-verified')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'It imported correctly' })).toBeNull();
  });

  it('ADR 1310 D8: with an approved variant set there is nothing to pick', async () => {
    openUpload();
    fetchMock.mockResolvedValueOnce(answer(200, { source: 'variant-set', images: [] }));
    fireEvent.click(screen.getByRole('button', { name: 'Add images' }));
    expect(await screen.findByText(/approved variant set: one ad group per concept/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});

