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
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, within } from '@testing-library/react';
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
const board = (withCampaign = true): void => {
  render(<MemoryRouter><CreateBoard progress={PROGRESS} reviewPath="/review" {...(withCampaign ? { campaignId: 'camp 1' } : {})} /></MemoryRouter>);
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
describe('ADS-14 — files to upload by hand, from approved ad copy', () => {
  const APPROVED = {
    steps: [{ step: 'create', state: 'done', channels: [
      { channel: 'ad_variants', state: 'approved', runId: 'run-ads', at: '2026-12-01T10:00:00Z' },
      { channel: 'social_posts', state: 'approved', runId: 'run-soc' },
    ] }],
    detail: { channelRuns: { status: 'ok', value: { ended: [] } } },
  } as unknown as CampaignProgress;
  const FILE = (platform: string, over: Record<string, unknown> = {}) => ({ file: { platform, filename: `Spring_${platform}.csv`, csv: '\uFEFFCampaign\r\nSpring\r\n', rows: 2, warnings: [], verified: false, ...over } });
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
});

