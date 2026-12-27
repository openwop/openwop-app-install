/**
 * Campaign Studio CMP-04 — the persona editor's "Proof they need" and "Words they use":
 *   1. a saved persona's lists show one per line, and saving sends both as lists with
 *      blank lines dropped;
 *   2. a persona saved before the fields existed opens with both empty and saves
 *      empty lists, never `undefined`.
 *
 * Sabotage: leaving either list out of the save payload reds 1 and 2.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { t } from 'i18next';
import type { AdAngle, BrandRef, Hook, OrgRef, Persona } from '../campaignBriefClient.js';
import { AngleMatrix, AngleMatrixSection, angleMatrix, formatKey } from '../AngleMatrix.js';
import { IntelWorkspace } from '../IntelWorkspace.js';
import { CopyBankSection } from '../CopyBankSection.js';
import { Toaster } from '../../../ui/toast.js';
import type { CampaignBrief } from '../campaignBriefClient.js';

const api = vi.hoisted(() => ({
  personas: vi.fn<typeof import('../campaignBriefClient.js').listPersonas>(),
  updatePersona: vi.fn<typeof import('../campaignBriefClient.js').updatePersona>(),
}));
vi.mock('../campaignBriefClient.js', async (original) => ({
  ...await original<typeof import('../campaignBriefClient.js')>(),
  listBrands: vi.fn(async (): Promise<BrandRef[]> => []), listBriefs: vi.fn(async () => []), listPersonas: api.personas,
  updatePersona: api.updatePersona,
  listOrgs: vi.fn(async (): Promise<OrgRef[]> => [{ orgId: 'org-a', name: 'Client A' }]),
  findCampaignForBrief: vi.fn(async () => null), getPendingKernelRun: vi.fn(async () => null),
}));
vi.mock('../../kb/kbClient.js', () => ({ listCollections: vi.fn(async () => []) }));
vi.unmock('../CampaignBriefPage.js');
import { CampaignBriefPage } from '../CampaignBriefPage.js';

const OLD: Persona = {
  id: 'persona-a', tenantId: 'tenant', orgId: 'org-a', name: 'Ops Director', role: '',
  buyerStage: 'problem_aware', painPoints: [], objections: [], goals: [], demographics: '',
  createdBy: 'user', createdAt: '2026-11-05T00:00:00Z', updatedAt: '2026-11-05T00:00:00Z',
};
const open = async (p: Persona): Promise<HTMLElement> => {
  api.personas.mockResolvedValue([p]);
  render(<MemoryRouter initialEntries={['/?tab=personas&persona=persona-a']}><CampaignBriefPage /></MemoryRouter>);
  return screen.findByRole('dialog');
};
const field = (dialog: HTMLElement, key: string): HTMLTextAreaElement => within(dialog).getByLabelText(t(`campaign-brief:${key}`)) as HTMLTextAreaElement;

beforeEach(() => { api.personas.mockReset(); api.updatePersona.mockReset().mockResolvedValue(OLD); });
afterEach(cleanup);

it('shows the saved lists one per line and saves both as lists with blank lines dropped', async () => {
  const dialog = await open({ ...OLD, proofNeeds: ['a case study from a 3PL', 'an audited number'], language: ['pick rate'] });
  expect(field(dialog, 'fieldProofNeeds').value).toBe('a case study from a 3PL\nan audited number');
  expect(field(dialog, 'fieldLanguage').value).toBe('pick rate');
  expect(within(dialog).getByText(t('campaign-brief:fieldProofNeedsHelp'))).toBeTruthy();
  fireEvent.change(field(dialog, 'fieldProofNeeds'), { target: { value: 'an independent benchmark\n\n  \n' } });
  fireEvent.change(field(dialog, 'fieldLanguage'), { target: { value: 'pick rate\nmis-picks' } });
  fireEvent.click(within(dialog).getByRole('button', { name: t('common:save') }));
  await waitFor(() => expect(api.updatePersona).toHaveBeenCalledWith('persona-a', expect.objectContaining({ proofNeeds: ['an independent benchmark'], language: ['pick rate', 'mis-picks'] })));
});

it('a persona saved before the fields existed opens empty and saves empty lists', async () => {
  const dialog = await open(OLD);
  expect([field(dialog, 'fieldProofNeeds').value, field(dialog, 'fieldLanguage').value]).toEqual(['', '']);
  fireEvent.click(within(dialog).getByRole('button', { name: t('common:save') }));
  await waitFor(() => expect(api.updatePersona).toHaveBeenCalledTimes(1));
  expect(api.updatePersona.mock.calls[0]![1]).toMatchObject({ proofNeeds: [], language: [] });
});

// ── Campaign Studio GEN-10 (part) — angles by hook format (AngleMatrix.tsx) ──
// Red when: a format's spelling or case splits a column; a gap is not counted or a
// covered cell is called a gap; a retired bank hook counts as cover; a bank hook
// of another angle or with no angle is counted; tested hooks are not shown; a
// failed hook-bank read hides the matrix or passes as "none tested"; the matrix is
// not re-read when the workspace says something changed.
describe('GEN-10 — angles by hook format', () => {
  const angle = (id: string, claim: string, variants: Array<[string, string]>): AdAngle => ({
    id, briefId: 'b1', orgId: 'org-a', claim, positioningLens: 'speed', proofRefs: [],
    hookVariants: variants.map(([text, format]) => ({ text, format })), createdBy: 'u', createdAt: '',
  });
  const hook = (id: string, angleId: string | undefined, format: string, status: Hook['status']): Hook => ({
    id, orgId: 'org-a', text: id, format, ...(angleId ? { angleId } : {}), status, createdBy: 'u', createdAt: '', updatedAt: '',
  });
  const A = angle('a1', 'Ships in a day', [['Why wait?', 'Question'], ['Still waiting?', ' question '], ['One day.', 'Bold claim']]);
  const B = angle('a2', 'No mis-picks', [['99.9% right', 'Statistic']]);
  const BANK = [
    hook('h1', 'a1', 'QUESTION', 'tested'), hook('h2', 'a1', 'question', 'candidate'),
    hook('h3', 'a2', 'Story', 'retired'), hook('h4', 'a2', 'Bold claim', 'candidate'),
    hook('h5', 'other', 'Statistic', 'tested'), hook('h6', undefined, 'Statistic', 'tested'),
  ];

  it('one column per format whatever its spelling, most used first, with every cell counted', () => {
    expect(['Question', ' question ', 'QUESTION', '  '].map(formatKey)).toEqual(['question', 'question', 'question', 'unspecified']);
    const m = angleMatrix([A, B], BANK);
    expect(m.formats).toEqual(['Question', 'Bold claim', 'Statistic', 'Story']);
    expect(m.rows[0]!.cells).toEqual([
      { written: 2, tested: 1, retired: 0, gap: false },
      { written: 1, tested: 0, retired: 0, gap: false },
      { written: 0, tested: 0, retired: 0, gap: true },
      { written: 0, tested: 0, retired: 0, gap: true },
    ]);
    expect(m.rows[1]!.cells).toEqual([
      { written: 0, tested: 0, retired: 0, gap: true },
      // Nothing written, but a candidate in the bank is still in use: not a gap.
      { written: 0, tested: 0, retired: 0, gap: false },
      // Another angle's tested hook, and one tied to no angle, are not this angle's.
      { written: 1, tested: 0, retired: 0, gap: false },
      // Only a retired hook: nothing in use, so it is a gap.
      { written: 0, tested: 0, retired: 1, gap: true },
    ]);
    expect([m.gaps, m.pairs]).toEqual([4, 8]);
    expect(angleMatrix([], BANK)).toEqual({ formats: [], rows: [], gaps: 0, pairs: 0 });
  });

  it('shows the table in words, and nothing when there is no angle or no format', () => {
    const { unmount } = render(<AngleMatrix angles={[A, B]} hooks={BANK} />);
    expect(screen.getByTestId('angle-matrix-summary').textContent).toBe('4 of 8 angle and format pairs have no hook.');
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Ad angle', 'Question', 'Bold claim', 'Statistic', 'Story']);
    const rows = screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell').map((c) => c.textContent));
    expect(rows).toEqual([
      ['2 written 1 tested', '1 written', 'No hook', 'No hook'],
      ['No hook', 'In the hook bank only', '1 written', 'No hook 1 retired'],
    ]);
    expect(screen.getByRole('rowheader', { name: /Ships in a day/ })).toBeTruthy();
    expect(screen.queryByTestId('angle-matrix-bank-unread')).toBeNull();
    unmount();
    render(<AngleMatrix angles={[angle('a3', 'Full', [['x', 'Question']])]} hooks={[]} />);
    expect(screen.getByTestId('angle-matrix-summary').textContent).toBe('Every angle has a hook in every format in use.');
    cleanup();
    render(<AngleMatrix angles={[]} hooks={BANK} />);
    render(<AngleMatrix angles={[angle('a4', 'Bare', [])]} hooks={[]} />);
    expect(screen.queryByTestId('angle-matrix')).toBeNull();
  });

  it('reads the brief\'s angles and the org\'s hook bank, re-reads on a change, and says when the bank could not be read', async () => {
    const asked: string[] = [];
    let bankFails = false; let angles: AdAngle[] = [A, B];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://host.test');
      asked.push(url.pathname.replace(/^.*\/campaign-brief/, '') + url.search);
      const json = (b: unknown, status = 200): Response => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
      if (url.pathname.endsWith('/briefs/b1/angles')) return json({ angles });
      if (url.pathname.endsWith('/hooks')) return bankFails ? json({ message: 'nope' }, 500) : json({ hooks: BANK });
      return json({}, 404);
    }));
    try {
      const { rerender } = render(<AngleMatrixSection briefId="b1" orgId="org-a" />);
      await screen.findByText('4 of 8 angle and format pairs have no hook.');
      expect(asked).toEqual(['/briefs/b1/angles', '/hooks?orgId=org-a']);
      angles = [A]; bankFails = true;
      rerender(<AngleMatrixSection briefId="b1" orgId="org-a" refreshKey={1} />);
      // Without the bank the written hooks still show; the tested chip is gone and the page says why.
      await screen.findByTestId('angle-matrix-bank-unread');
      expect(screen.getByTestId('angle-matrix-bank-unread').textContent).toBe('The hook bank could not be read, so tested and retired hooks are not shown.');
      expect(screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell').map((c) => c.textContent))).toEqual([['2 written', '1 written']]);
      expect(asked).toHaveLength(4);
    } finally { vi.unstubAllGlobals(); }
  });

  it('sits in the intel workspace, and follows a deleted angle and a hook marked retired', async () => {
    let angles: AdAngle[] = [A, B]; let bank: Hook[] = [hook('h4', 'a2', 'Bold claim', 'candidate')];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://host.test');
      const json = (b: unknown, status = 200): Response => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
      const p = url.pathname;
      if (init?.method === 'DELETE' && p.endsWith('/briefs/b1/angles/a1')) { angles = [B]; return json({}); }
      if (init?.method === 'POST' && p.endsWith('/hooks/h4/promote')) { bank = [{ ...bank[0]!, status: 'retired' }]; return json({ hook: bank[0] }); }
      if (p.endsWith('/briefs/b1/angles')) return json({ angles });
      if (p.endsWith('/hooks')) return json({ hooks: bank });
      if (p.endsWith('/briefs/b1/voc')) return json({ evidence: [] });
      if (p.endsWith('/briefs/b1/targeting')) return json({ packs: [] });
      return json({ message: `unexpected ${p}` }, 404);
    }));
    try {
      const brief = { id: 'b1', orgId: 'org-a' } as Partial<CampaignBrief> as CampaignBrief;
      render(<IntelWorkspace brief={brief} onError={() => undefined} onOpenStrategist={() => undefined} />);
      await screen.findByText('2 of 6 angle and format pairs have no hook.');
      // Retire the only bank hook: "No mis-picks" loses its Bold claim cover.
      fireEvent.click(screen.getByRole('button', { name: t('campaign-brief:intelRetire') }));
      await screen.findByText('3 of 6 angle and format pairs have no hook.');
      // Delete the first angle: its two formats leave with it.
      fireEvent.click(screen.getAllByRole('button', { name: t('common:delete') })[0]!);
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: t('common:delete') }));
      await screen.findByText('1 of 2 angle and format pairs has no hook.');
    } finally { vi.unstubAllGlobals(); }
  });
});

// ── Campaign Studio GEN-01 P2 (ADR 1270) — the brief's copy bank (CopyBankSection.tsx) ──
// Red when: the kernel state is not shown or a run can start without an approved,
// current kernel; an empty count is sent as anything but 0, or a count over the cap
// is sent; a shortfall or its reasons are not shown; lines land in the wrong format
// group; the panel does not re-read while a run works, or does not tell the hook
// bank that new lines landed; the form shows before the lines when there are lines
// (the board leads with them), a format filter shows the wrong lines or count, or a
// rejected line hides why.
describe('GEN-01 P2 — the copy bank panel', () => {
  type State = { lines: Hook[]; lastRun: unknown; kernel: { approved: boolean; stale: boolean }; maxPerFormat: number };
  const line = (id: string, format: string, text: string, status: Hook['status'] = 'candidate', verdict?: Hook['verdict']): Hook => ({ id, orgId: 'org-a', text, format, status, briefId: 'b1', createdBy: 'u', createdAt: '2026-12-19T00:00:00Z', updatedAt: '2026-12-19T00:00:00Z', ...(verdict ? { verdict } : {}) });
  const stub = (reads: State[], posts: unknown[]): void => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const json = (b: unknown, status = 200): Response => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
      const path = new URL(String(input), 'http://host.test').pathname;
      if (!path.endsWith('/briefs/b1/copy-bank')) return json({ message: `unexpected ${path}` }, 404);
      if (init?.method === 'POST') { posts.push(JSON.parse(String(init.body))); return json({ runId: 'run-9', reused: false }, 202); }
      return json(reads.length > 1 ? reads.shift() : reads[0]);
    }));
  };
  const show = (onLinesChanged = vi.fn()): ReturnType<typeof vi.fn> => {
    render(<MemoryRouter><Toaster /><CopyBankSection briefId="b1" onError={() => undefined} onLinesChanged={onLinesChanged} /></MemoryRouter>);
    return onLinesChanged;
  };
  const write = (): HTMLButtonElement => screen.getByRole('button', { name: new RegExp(t('campaign-brief:copyBankStart')) }) as HTMLButtonElement;
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('without an approved kernel it says so and cannot start; a stale kernel says so too', async () => {
    stub([{ lines: [], lastRun: null, kernel: { approved: false, stale: false }, maxPerFormat: 50 }], []);
    show();
    await screen.findByText(t('campaign-brief:copyBankKernelMissing'));
    expect(write().disabled).toBe(true);
    cleanup();
    stub([{ lines: [], lastRun: null, kernel: { approved: true, stale: true }, maxPerFormat: 50 }], []);
    show();
    await screen.findByText(t('campaign-brief:copyBankKernelStale'));
    expect(write().disabled).toBe(true);
  });

  it('shows lines by format and the last shortfall with its reasons, and starts with the chosen counts', async () => {
    const posts: unknown[] = [];
    stub([{
      lines: [line('h1', 'headline', 'Pick in half the time'), line('c1', 'cta', 'Book a demo', 'tested'), line('h2', 'headline', 'Fewer mis-picks')],
      lastRun: { runId: 'run-1', status: 'completed', createdAt: '2026-12-19T00:00:00Z', requested: { headline: 5, subhead: 0, cta: 1 }, complete: false,
        shortfall: [{ format: 'headline', requested: 5, got: 2, dropped: { tooLong: 2, duplicate: 1, empty: 0 } }] },
      kernel: { approved: true, stale: false }, maxPerFormat: 50,
    }], posts);
    show();
    const headlines = (await screen.findByRole('heading', { name: new RegExp(t('campaign-brief:copyBankFormat_headline')) })).parentElement!;
    expect(within(headlines).getAllByRole('listitem').map((li) => li.textContent)).toEqual([expect.stringContaining('Pick in half the time'), expect.stringContaining('Fewer mis-picks')]);
    const ctas = screen.getByRole('heading', { name: new RegExp(t('campaign-brief:copyBankFormat_cta')) }).parentElement!;
    expect(within(ctas).getByText(t('campaign-brief:hookStatus_tested'))).toBeTruthy();
    expect(screen.queryByRole('heading', { name: new RegExp(t('campaign-brief:copyBankFormat_subhead')) }), 'an empty format has no group').toBeNull();
    const shortfall = t('campaign-brief:copyBankShortfall', { format: t('campaign-brief:copyBankFormat_headline'), got: 2, requested: 5 });
    const item = screen.getByText((_, el) => el?.tagName === 'LI' && (el.textContent ?? '').startsWith(shortfall));
    expect(item.textContent).toContain(t('campaign-brief:copyBankDrop_tooLong', { count: 2 }));
    expect(item.textContent).toContain(t('campaign-brief:copyBankDrop_duplicate', { count: 1 }));
    expect(item.textContent).not.toContain(t('campaign-brief:copyBankDrop_empty', { count: 0 }));
    expect(screen.getByRole('link', { name: t('campaign-brief:copyBankOpenRun') }).getAttribute('href')).toBe('/runs/run-1');

    expect(screen.queryByLabelText(t('campaign-brief:copyBankFormat_headline')), 'with lines, the form waits behind Write more').toBeNull();
    fireEvent.click(screen.getByRole('button', { name: new RegExp(t('campaign-brief:copyBankWriteMore')) }));
    const count = (format: string): HTMLInputElement => screen.getByLabelText(t(`campaign-brief:copyBankFormat_${format}`)) as HTMLInputElement;
    fireEvent.change(count('headline'), { target: { value: '51' } });
    expect(write().disabled, 'over the cap').toBe(true);
    fireEvent.change(count('headline'), { target: { value: '7' } });
    fireEvent.change(count('subhead'), { target: { value: '' } });
    expect(write().disabled).toBe(false);
    fireEvent.click(write());
    await waitFor(() => expect(posts).toEqual([{ headlines: 7, subheads: 0, ctas: 5 }]));
    await screen.findByText(t('campaign-brief:copyBankStarted'));
  });

  it('filters by format with counts, and says why a line was rejected', async () => {
    stub([{
      lines: [
        line('h1', 'headline', 'Pick in half the time'),
        line('h2', 'headline', 'Fewer mis-picks', 'rejected', { reasonCode: 'sounds_generic', note: 'Every vendor says it.', decidedAt: '2026-12-20T00:00:00Z' }),
        line('c1', 'cta', 'Book a demo', 'tested'),
      ],
      lastRun: null, kernel: { approved: true, stale: false }, maxPerFormat: 50,
    }], []);
    show();
    const all = await screen.findByRole('button', { name: t('campaign-brief:copyBankFilterAll', { n: 3 }) });
    expect(all.getAttribute('aria-pressed')).toBe('true');
    const why = screen.getByText((_, el) => el?.tagName === 'SPAN' && (el.textContent ?? '').startsWith(t('campaign-brief:copyBankRejectedBecause', { reason: t('campaign-brief:copyBankReason_sounds_generic') })));
    expect(why.textContent).toContain('Every vendor says it.');
    const ctaChip = screen.getByRole('button', { name: t('campaign-brief:copyBankFilterFormat', { label: t('campaign-brief:copyBankFormat_cta'), n: 1 }) });
    fireEvent.click(ctaChip);
    expect(ctaChip.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Book a demo')).toBeTruthy();
    expect(screen.queryByText('Pick in half the time'), 'another format is hidden').toBeNull();
    expect(screen.queryByRole('button', { name: new RegExp(t('campaign-brief:copyBankFormat_subhead')) }), 'an empty format has no filter').toBeNull();
  });

  it('re-reads while the run works and tells the hook bank when lines land', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const running = { runId: 'run-2', status: 'running', createdAt: '2026-12-19T00:00:00Z' };
    stub([
      { lines: [], lastRun: running, kernel: { approved: true, stale: false }, maxPerFormat: 50 },
      { lines: [line('s1', 'subhead', 'Ship the same day')], lastRun: { ...running, status: 'completed', complete: true, shortfall: [] }, kernel: { approved: true, stale: false }, maxPerFormat: 50 },
    ], []);
    const changed = show();
    await screen.findByText(t('campaign-brief:copyBankRun_running'));
    expect((screen.getByRole('button', { name: new RegExp(t('campaign-brief:copyBankWriting')) }) as HTMLButtonElement).disabled, 'no second run while one works').toBe(true);
    await vi.advanceTimersByTimeAsync(4100);
    await screen.findByText('Ship the same day');
    expect(screen.getByText(t('campaign-brief:copyBankComplete'))).toBeTruthy();
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

it('the Personas tab shows each persona as a card: who they are, then the first line of each list', async () => {
  api.personas.mockResolvedValue([{ ...OLD, role: 'Runs the night shift', painPoints: ['', 'A line stopping'], objections: ['We have our own team'], proofNeeds: ['A named engineer'], language: ['It went again on Sunday'] }]);
  render(<MemoryRouter initialEntries={['/?tab=personas']}><CampaignBriefPage /></MemoryRouter>);
  const card = (await screen.findByRole('button', { name: /Ops Director/ })).closest('li')!;
  expect(within(card).getByText('Runs the night shift')).toBeTruthy();
  expect(within(card).getByText(t('campaign-brief:personaWorries'))).toBeTruthy();
  expect(within(card).getByText('A line stopping')).toBeTruthy(); // the first line with text, not the blank one
  expect(within(card).getByText('“We have our own team”')).toBeTruthy();
  expect(within(card).getByText('A named engineer')).toBeTruthy();
  expect(within(card).getByText('“It went again on Sunday”')).toBeTruthy();
  fireEvent.click(within(card).getByRole('button', { name: t('campaign-brief:personaEdit') }));
  expect(await screen.findByRole('dialog')).toBeTruthy();
});

it('a persona with nothing written says so instead of an empty card', async () => {
  api.personas.mockResolvedValue([OLD]);
  render(<MemoryRouter initialEntries={['/?tab=personas']}><CampaignBriefPage /></MemoryRouter>);
  const card = (await screen.findByRole('button', { name: /Ops Director/ })).closest('li')!;
  expect(within(card).getByText(t('campaign-brief:personaNothingYet'))).toBeTruthy();
  expect(within(card).queryByText(t('campaign-brief:personaWorries'))).toBeNull();
});
