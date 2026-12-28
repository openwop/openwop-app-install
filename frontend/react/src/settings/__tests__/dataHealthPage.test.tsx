/**
 * ADR 1167 — the Data Health page renders the backend's report, localized from
 * each check's id + code, and never invents a state the backend did not send.
 *
 * Sabotage that turns it red: fetch before the access state resolves; treat a
 * 403 as a failed read; render backends' English `detail` instead of the
 * localized string; show an `unknown` check with the "fine" chip; leave the pause
 * button enabled when every conversion is done; resume calls the pause route
 * with the wrong value; the feature-store section shows zeros (or nothing)
 * before a full count, renders an unsupported or failed measurement as a table,
 * or marks a group's kind by colour alone; a failed refresh after a good load
 * shows nothing (DH-1); a busy button goes natively disabled and drops focus
 * (DH-2); a clean scan reads "0 references could not be checked" (DH-4); pause
 * re-runs the deep scans (UI-2).
 * ADR 1201: the recovery tier renders declared vs assumed, the targets as
 * durations, and the tier's limits; an assumed tier is never shown with the
 * declared chip, nothing in the section carries the success chip, and an old
 * backend without `recovery` renders no section rather than an empty one.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';
import type { EffectiveAccess } from '../../client/accessClient.js';
import type { DataHealthReport } from '../../client/dataHealthClient.js';

type DhClient = typeof import('../../client/dataHealthClient.js');
type AccessHooks = typeof import('../../client/useEffectiveAccess.js');
const { getDataHealth, setConversionsPaused, useEffectiveAccessState, getRetention, confirmRetentionClass } = vi.hoisted(() => ({
  getRetention: vi.fn<DhClient['getRetention']>(),
  confirmRetentionClass: vi.fn<DhClient['confirmRetentionClass']>(),
  getDataHealth: vi.fn<DhClient['getDataHealth']>(),
  setConversionsPaused: vi.fn<DhClient['setConversionsPaused']>(),
  useEffectiveAccessState: vi.fn<AccessHooks['useEffectiveAccessState']>(),
}));
vi.mock('../../client/useEffectiveAccess.js', async (orig) => ({ ...(await orig<AccessHooks>()), useEffectiveAccessState }));
vi.mock('../../client/dataHealthClient.js', async (orig) => ({ ...(await orig<DhClient>()), getDataHealth, setConversionsPaused, getRetention, confirmRetentionClass }));

import { DataHealthPage } from '../DataHealthPage.js';
import { DataRetentionPage, confirmBlockedReason } from '../DataRetentionPage.js';
import type { RetentionView } from '../../client/dataHealthClient.js';
import { DataHealthBanner } from '../../chrome/DataHealthBanner.js';
import { MemoryRouter } from 'react-router-dom';
import { DataHealthRequestError } from '../../client/dataHealthClient.js';
import { currentAnnouncements } from '../../ui/announce.js';

const SUPERADMIN: EffectiveAccess = { roles: [], scopes: [], basis: 'tenant-owner', superadmin: true };

const REPORT: DataHealthReport = {
  generatedAt: '2026-11-27T12:00:00.000Z',
  appVersion: '0.23.0',
  install: { stamp: 'pre:0.22.0', predatesStamp: true, version: '0.22.0' },
  profile: 'evaluation',
  conversions: {
    paused: false,
    jobs: [
      { id: 'audit-tenant-column', description: 'Fill the audit log tenant column', status: 'running', processed: 40, remaining: 10, lastError: null, updatedAt: null, finishedAt: null },
    ],
  },
  checks: [
    { id: 'database', label: 'Database', status: 'attention', code: 'sqlite', detail: 'BACKEND ENGLISH sqlite', action: 'x' },
    { id: 'backups', label: 'Backups and restore', status: 'unknown', code: 'unobservable', detail: 'BACKEND ENGLISH backups', action: 'y' },
    { id: 'run-retention', label: 'Run history retention', status: 'ok', code: 'bounded', params: { days: 180 }, detail: 'BACKEND ENGLISH retention' },
    { id: 'future-check', label: 'A check this UI predates', status: 'info', code: 'new-code', detail: 'Shown in the backend wording' },
  ],
  summary: { ok: 1, attention: 1, unknown: 1, info: 1 },
};

const mount = async (): Promise<void> => {
  render(<DataHealthPage />);
  await act(async () => {});
};
const chipFor = (labelText: string): HTMLElement => {
  const strong = screen.getByText(labelText, { selector: 'strong' });
  return strong.parentElement!.querySelector('.chip') as HTMLElement;
};

afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  useEffectiveAccessState.mockReturnValue({ access: SUPERADMIN, resolved: true, failed: false, retry: vi.fn() });
});

describe('data health page', () => {
  it('waits for the access state before reading', async () => {
    useEffectiveAccessState.mockReturnValue({ access: SUPERADMIN, resolved: false, failed: false, retry: vi.fn() });
    await mount();
    expect(getDataHealth).not.toHaveBeenCalled();
  });

  it('an in-memory database says nothing survives a restart (RT-10)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{ id: 'database', label: 'Database', status: 'attention', code: 'sqlite', params: { memory: 1 }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' }],
      summary: { ok: 0, attention: 1, unknown: 0, info: 0 },
    });
    await mount();
    expect(screen.getByText('Running on an in-memory SQLite database: everything is lost when the process stops.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('BACKEND ENGLISH');
  });

  it('renders each check localized from its code, never the backend English', async () => {
    getDataHealth.mockResolvedValue(REPORT);
    await mount();
    expect(getDataHealth).toHaveBeenCalledWith(false);
    expect(screen.getByText('Running on SQLite, which is for evaluation only.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('in-memory');
    expect(screen.getByText('Finished runs are removed after 180 days.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('BACKEND ENGLISH');
    // A check this UI does not know falls back to the backend's own words, not a raw key.
    expect(screen.getByText('Shown in the backend wording')).toBeTruthy();
    expect(document.body.textContent).not.toContain('dhFuture');
  });

  it('the orphan scan check is localized from its code and params (ADR 1181)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'orphans', label: 'Dangling references', status: 'info', code: 'found',
        params: { orphans: 3, references: 2, checked: 263, unresolvable: 100, truncated: 1, at: '2026-11-28T03:00:00.000Z' },
        detail: 'BACKEND ENGLISH orphans', action: 'BACKEND ENGLISH orphans action',
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    expect(document.body.textContent).not.toContain('BACKEND ENGLISH');
    expect(screen.getByText('Dangling references', { selector: 'strong' })).toBeTruthy();
    const text = document.body.textContent ?? '';
    expect(text).toContain('found 3 rows pointing at missing records. 2 references are affected.');
    expect(text).not.toContain('reference(s)');
    expect(text).toContain('100 references could not be checked.');
    expect(text).toContain('1 reference was sampled, not read whole, so its count is a minimum.');
    expect(text).toContain('Nothing was deleted.');
  });

  it('the run-child integrity check is localized in all four codes, with its enforcement (ADR 1222 D2–D4)', async () => {
    const at = '2026-12-10T03:00:00.000Z';
    const cases: Array<[string, Record<string, string | number>, string[]]> = [
      ['not-run', { enforcement: 'application', keyedTables: 0 }, ['has not run on this install yet', 'through the application, not through database foreign keys']],
      ['scanning', { enforcement: 'keys', keyedTables: 5, completeTables: 3, tables: 9, at }, ['3 of 9 tables have been read whole', '5 tables have a database foreign key to their run']],
      ['orphans', { enforcement: 'keys', keyedTables: 1, orphanRuns: 4, orphanTables: 1, completeTables: 0, tables: 9, at }, ['found 4 deleted runs whose rows remain', '1 table is affected.', '1 table has a database foreign key to its run', 'Nothing was deleted.']],
      ['clean', { enforcement: 'application', keyedTables: 0, completeTables: 9, tables: 9, at }, ['read whole with no leftover rows']],
    ];
    for (const [code, params, wants] of cases) {
      getDataHealth.mockResolvedValue({
        ...REPORT,
        checks: [{ id: 'run-child-integrity', label: 'Run history integrity', status: code === 'clean' ? 'ok' : 'info', code, params, detail: 'BACKEND ENGLISH run children', ...(code === 'orphans' ? { action: 'BACKEND ENGLISH action' } : {}) }],
        summary: { ok: code === 'clean' ? 1 : 0, attention: 0, unknown: 0, info: code === 'clean' ? 0 : 1 },
      });
      await mount();
      const text = document.body.textContent ?? '';
      expect(text, code).not.toContain('BACKEND ENGLISH');
      for (const w of wants) expect(text, `${code}: ${w}`).toContain(w);
      cleanup();
    }
  });

  it('a clean scan with nothing unchecked does not end in "0 references could not be checked" (DH-4)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'orphans', label: 'Dangling references', status: 'ok', code: 'clean',
        params: { checked: 12, unresolvable: 0, truncated: 0, at: '2026-11-28T03:00:00.000Z' },
        detail: 'BACKEND ENGLISH orphans',
      }],
      summary: { ok: 1, attention: 0, unknown: 0, info: 0 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).toContain('in 12 checked references.');
    expect(text).not.toContain('could not be checked');
    expect(text).not.toContain('sampled');
  });

  it('unchecked references are counted as "could not be checked" and get an action, never read as clean (review, PR #6455)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'orphans', label: 'Dangling references', status: 'info', code: 'unchecked',
        params: { checked: 9, unresolvable: 1, unchecked: 2, truncated: 0, at: '2026-11-28T03:00:00.000Z' },
        detail: 'BACKEND ENGLISH orphans',
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).toContain('in 9 checked references.');
    expect(text).toContain('3 references could not be checked.');
    expect(text).toContain('usually has a declared field or value prefix');
    expect(text).not.toContain('BACKEND ENGLISH');
  });

  it('a failed refresh after a good load keeps the report and says it is the last one, with a retry (DH-1)', async () => {
    getDataHealth.mockResolvedValueOnce(REPORT);
    await mount();
    getDataHealth.mockRejectedValueOnce(new Error('503'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Count everything' })); });
    // The report is still there, and a warning says it is stale.
    expect(screen.getByRole('heading', { name: 'Checks' })).toBeTruthy();
    expect(screen.getByText(/Showing the report from .*; refreshing it failed\./)).toBeTruthy();
    expect(currentAnnouncements().polite).toMatch(/refreshing it failed/);
    // Retry repeats the read that failed (the deep one), and a success clears the notice.
    getDataHealth.mockResolvedValueOnce(REPORT);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(getDataHealth).toHaveBeenLastCalledWith(true);
    expect(screen.queryByText(/refreshing it failed/)).toBeNull();
  });

  it('a 403 on a refresh after a good load keeps the report and says why it cannot refresh (DH-1)', async () => {
    getDataHealth.mockResolvedValueOnce(REPORT);
    await mount();
    getDataHealth.mockRejectedValueOnce(new DataHealthRequestError('forbidden', 403));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Count everything' })); });
    expect(screen.getByRole('heading', { name: 'Checks' })).toBeTruthy();
    expect(screen.getByText(/you can no longer refresh it/)).toBeTruthy();
    expect(screen.queryByText('Only a superadmin can see data health')).toBeNull();
  });

  it('Count everything stays focusable while counting and refuses a second press (DH-2)', async () => {
    getDataHealth.mockResolvedValueOnce(REPORT);
    await mount();
    let finish: (r: DataHealthReport) => void = () => {};
    getDataHealth.mockImplementationOnce(() => new Promise<DataHealthReport>((res) => { finish = res; }));
    const button = screen.getByRole('button', { name: 'Count everything' });
    button.focus();
    await act(async () => { fireEvent.click(button); });
    const busyButton = screen.getByRole('button', { name: 'Counting…' });
    expect(busyButton).toBe(button);
    expect((busyButton as HTMLButtonElement).disabled).toBe(false);
    expect(busyButton.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(busyButton);
    await act(async () => { fireEvent.click(busyButton); });
    expect(getDataHealth).toHaveBeenCalledTimes(2);
    await act(async () => { finish(REPORT); });
    expect(document.activeElement).toBe(button);
  });

  it('pause keeps focus on its button while busy and re-reads only the cheap report (DH-2, UI-2)', async () => {
    getDataHealth.mockResolvedValue(REPORT);
    let done: (v: { paused: boolean }) => void = () => {};
    setConversionsPaused.mockImplementationOnce(() => new Promise((res) => { done = res; }));
    await mount();
    // Count everything first, so the page holds a deep report.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Count everything' })); });
    expect(getDataHealth).toHaveBeenLastCalledWith(true);
    const pause = screen.getByRole('button', { name: 'Pause conversions' }) as HTMLButtonElement;
    pause.focus();
    await act(async () => { fireEvent.click(pause); });
    expect(pause.disabled).toBe(false);
    expect(pause.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(pause);
    await act(async () => { fireEvent.click(pause); });
    expect(setConversionsPaused).toHaveBeenCalledTimes(1);
    await act(async () => { done({ paused: true }); });
    expect(getDataHealth).toHaveBeenLastCalledWith(false);
    expect(getDataHealth).toHaveBeenCalledTimes(3);
  });

  it('the headline summary is pluralised per count: "1 needs attention", never "1 need attention" (DH4-1)', async () => {
    getDataHealth.mockResolvedValue(REPORT);
    await mount();
    expect(screen.getByText(/1 fine · 1 needs attention · 1 can't be checked from here/)).toBeTruthy();
    cleanup();
    getDataHealth.mockResolvedValue({ ...REPORT, summary: { ok: 3, attention: 2, unknown: 0, info: 1 } });
    await mount();
    expect(screen.getByText(/3 fine · 2 need attention · 0 can't be checked from here/)).toBeTruthy();
  });

  it('the cheap re-read after Pause does not say "Counting…" on the Count button (DH4-2)', async () => {
    getDataHealth.mockResolvedValue(REPORT);
    await mount();
    let release: (r: DataHealthReport) => void = () => {};
    setConversionsPaused.mockResolvedValue({ paused: true });
    getDataHealth.mockImplementationOnce(() => new Promise((res) => { release = res; }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pause conversions' })); });
    expect(getDataHealth).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole('button', { name: 'Counting…' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Count everything' }).getAttribute('aria-busy')).toBe('true');
    await act(async () => { release(REPORT); });
    // The deep count still says it.
    let releaseDeep: (r: DataHealthReport) => void = () => {};
    getDataHealth.mockImplementationOnce(() => new Promise((res) => { releaseDeep = res; }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Count everything' })); });
    expect(screen.getByRole('button', { name: 'Counting…' })).toBeTruthy();
    await act(async () => { releaseDeep(REPORT); });
  });

  it('a cross-tenant finding is its own localized code, with suspect references shown (ADR 1181, ORS-4)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'orphans', label: 'Dangling references', status: 'info', code: 'cross-tenant',
        params: { orphans: 0, references: 0, checked: 263, unresolvable: 100, truncated: 0, crossTenant: 4, crossTenantReferences: 2, suspect: 1, at: '2026-11-28T03:00:00.000Z' },
        detail: 'BACKEND ENGLISH cross', action: 'BACKEND ENGLISH cross action',
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    expect(document.body.textContent).not.toContain('BACKEND ENGLISH');
    const text = document.body.textContent ?? '';
    expect(text).toContain('found no rows pointing at missing records.');
    expect(text).toContain('4 referenced rows belong to another tenant. References affected: 2.');
    expect(text).toContain('1 reference looks misdeclared (none of its ids resolved), so it was not counted.');
    expect(text).toContain('a tenant-isolation question');
  });

  it('the delete-engine compare check is localized from its code and params (ADR 1188)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'delete-engine', label: 'Delete cascades', status: 'info', code: 'diff',
        params: { compares: 40, withDiff: 3, references: 2, days: 1, since: '2026-11-20T03:00:00.000Z', skipped: 0, complete: 31, incomplete: 6 },
        detail: 'BACKEND ENGLISH delete', action: 'BACKEND ENGLISH delete action',
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    expect(document.body.textContent).not.toContain('BACKEND ENGLISH');
    const text = document.body.textContent ?? '';
    expect(text).toContain('Delete cascades');
    expect(text).toContain('3 of 40 compared deletes since');
    expect(text).toContain('References affected: 2. Days since the last difference: 1.');
    expect(text).not.toContain('(s)');
    // Review HIGH-1: incomplete compares are shown, never folded into clean.
    expect(text).toContain('31 fully checked, 6 incomplete');
    expect(text).toContain('Read the delete_engine_compare log lines.');
  });

  it('the delete-engine check says how many delete paths meet the evidence bar, and what the rest wait for (ADR 1188 P2 / REF-2b)', async () => {
    const since = '2026-11-20T03:00:00.000Z';
    const base = { compares: 7, complete: 7, incomplete: 0, since };
    const seen: string[] = [];
    for (const params of [
      { ...base, seams: 10, ready: 2, blocked: 4, needsAction: 1, waitingOnScan: 3, waitingOnCompare: 1, waitingOnCoverage: 5, needsDecision: 1, compareEnabled: true, censusMaxAgeHours: 48 },
      { ...base, seams: 10, ready: 10, blocked: 0, needsAction: 0, waitingOnScan: 0, waitingOnCompare: 0, censusMaxAgeHours: 48 },
      base, // a report written before the bar existed: no sentence
      { ...base, seams: 10, ready: 0, compareEnabled: false, censusMaxAgeHours: 48 },
    ]) {
      getDataHealth.mockResolvedValue({
        ...REPORT,
        checks: [{ id: 'delete-engine', label: 'x', status: 'info', code: 'clean', params, detail: 'BACKEND ENGLISH' }],
        summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
      });
      await mount();
      seen.push(document.body.textContent ?? '');
      cleanup();
    }
    for (const text of seen) expect(text).not.toContain('BACKEND ENGLISH');
    expect(seen[0]).toContain('Ready to move to the catalog delete engine: 2 of 10 delete paths.');
    expect(seen[0]).toContain('5 have a reference the automated delete test does not show handled in this version.');
    // Review M1: three census sentences. A blocked path is never "waiting for the scan".
    expect(seen[0]).toContain('4 cannot be checked yet and need a code change.');
    expect(seen[0]).toContain('1 needs action: remove the rows the scan found pointing at missing records, or raise OPENWOP_ORPHAN_SCAN_ROWS_PER_REF');
    expect(seen[0]).toContain('3 are waiting for the nightly reference scan');
    expect(seen[0]).toContain('within the last 48 hours');
    expect(seen[0]).toContain('1 had a compared delete that left rows or was not fully checked since that scan.');
    expect(seen[0]).toContain('1 would delete differently under the catalog engine and needs a decision first.');
    expect(seen[0]).not.toContain('Delete comparing is off');
    expect(seen[1]).toContain('Ready to move to the catalog delete engine: 10 of 10 delete paths.');
    expect(seen[1]).not.toContain('waiting for the nightly reference scan');
    expect(seen[1]).not.toContain('automated delete test');
    expect(seen[1]).not.toContain('cannot be checked yet');
    expect(seen[2]).toContain('7 compared deletes since');
    expect(seen[2]).not.toContain('Ready to move');
    // Review M4: compare mode off is said once, with the setting.
    expect(seen[3]).toContain('Delete comparing is off (OPENWOP_DELETE_ENGINE_COMPARE=false), so no delete path can be ready.');
  });

  it('the delete-engine check lists every delete path with its state as a labelled chip and a localized reason (ADR 1188 P2 / REF-2b)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'delete-engine', label: 'x', status: 'info', code: 'not-run', detail: 'BACKEND ENGLISH',
        params: { seams: 5, ready: 1, blocked: 2, needsAction: 1, waitingOnScan: 1, censusMaxAgeHours: 48 },
        seams: [
          { collection: 'roster', state: 'ready', reasons: [] },
          { collection: 'crm:company', state: 'blocked', reasons: [{ code: 'census-blind', kind: 'blocked', references: [] }, { code: 'census-not-read', kind: 'waiting', references: ['csm:account.crmRef.companyId'] }] },
          { collection: 'crm:contact', state: 'needs-action', reasons: [{ code: 'census-orphans', kind: 'needs-action', references: ['a:one.contactId', 'b:two.contactId', 'c:three.contactId', 'd:four.contactId', 'e:five.contactId'] }] },
          { collection: 'wfreg', state: 'waiting', reasons: [{ code: 'census-stale', kind: 'waiting', references: ['workflow:budget.workflowId'] }] },
          { collection: 'access-orgs', state: 'blocked', reasons: [{ code: 'behaviour-change', kind: 'blocked', references: [] }, { code: 'a-code-this-page-predates', kind: 'waiting', references: [] }] },
        ],
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    expect(document.body.textContent).not.toContain('BACKEND ENGLISH');
    const list = screen.getByRole('list', { name: 'Delete paths' });
    const rows = Array.from(list.querySelectorAll('li'));
    expect(rows.map((li) => li.querySelector('code')?.textContent)).toEqual(['roster', 'crm:company', 'crm:contact', 'wfreg', 'access-orgs']);
    // The state is a chip WITH its label, never colour alone.
    const chips = rows.map((li) => li.querySelector('.chip'));
    expect(chips.map((c) => c?.textContent)).toEqual(['Ready', 'Blocked', 'Needs action', 'Waiting', 'Blocked']);
    expect(chips.map((c) => c?.className)).toEqual(['chip chip--success', 'chip chip--muted', 'chip chip--warning', 'chip', 'chip chip--muted']);
    // A ready path says nothing more.
    expect(rows[0]?.textContent).toBe('roster Ready');
    expect(rows[1]?.textContent).toContain('The scan cannot see rows this delete misses. This needs a code change.');
    expect(rows[1]?.textContent).toContain('The scan has not read every row of these references yet. References: csm:account.crmRef.companyId.');
    // More than three references: the first three, then a count.
    expect(rows[2]?.textContent).toContain('The scan found rows pointing at missing records. Remove them. References: a:one.contactId, b:two.contactId, c:three.contactId and 2 more.');
    expect(rows[2]?.textContent).not.toContain('d:four.contactId');
    expect(rows[3]?.textContent).toContain('The last full clean scan is older than 48 hours.');
    expect(rows[4]?.textContent).toContain('The catalog engine would delete differently here. This needs a decision first.');
    // A reason code this page predates is shown as is, not as a missing-key string.
    expect(rows[4]?.textContent).toContain('a-code-this-page-predates');
  });

  it('a path ready on CI evidence alone is its own labelled chip and sentence, and a moved path that regressed asks for its flag off (ADR 1235 A1, A3)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'delete-engine', label: 'x', status: 'attention', code: 'owned-regressed', detail: 'BACKEND ENGLISH', action: 'BACKEND ACTION',
        params: { compares: 3, complete: 3, incomplete: 0, since: '2026-11-20T03:00:00.000Z', seams: 3, ready: 1, vacuous: 1, waitingOnScan: 1, censusMaxAgeHours: 48, regressed: 1 },
        seams: [
          { collection: 'roster', state: 'ready', reasons: [] },
          { collection: 'wfreg', state: 'ready-vacuous', reasons: [] },
          { collection: 'crm:contact', state: 'waiting', reasons: [{ code: 'census-stale', kind: 'waiting', references: [] }], regressed: true },
        ],
      }],
      summary: { ok: 0, attention: 1, unknown: 0, info: 0 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND');
    expect(text).toContain('1 delete path already moved to the catalog delete engine no longer meets the evidence bar.');
    expect(text).toContain('Remove those paths from OPENWOP_DELETE_ENGINE_OWNS');
    expect(text).toContain('1 more passes every check, but no row on this install references it yet');
    expect(text).toContain('Moving it needs it listed in OPENWOP_DELETE_ENGINE_ACCEPT_VACUOUS.');
    const rows = Array.from(screen.getByRole('list', { name: 'Delete paths' }).querySelectorAll('li'));
    const chip = rows[1]?.querySelector('.chip');
    expect(chip?.textContent).toBe('Ready, build tests only');
    // An info state: the neutral chip (accent means running on this page).
    expect(chip?.className).toBe('chip');
    expect(rows[1]?.textContent).toContain('ready on the delete tests that ship with this build alone');
    // The moved path that regressed carries its own labelled warning chip.
    const flagged = Array.from(rows[2]?.querySelectorAll('.chip') ?? []);
    expect(flagged.map((c) => [c.textContent, c.className])).toEqual([['Moved, regressed', 'chip chip--warning']]);
  });

  it('a delete-engine check from a backend without the per-path list renders no list', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{ id: 'delete-engine', label: 'x', status: 'info', code: 'not-run', params: { seams: 10, ready: 0, waitingOnScan: 10, censusMaxAgeHours: 48 }, detail: 'BACKEND ENGLISH' }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    expect(screen.queryByRole('list', { name: 'Delete paths' })).toBeNull();
    expect(document.body.textContent).toContain('10 are waiting for the nightly reference scan');
  });

  it('the tenant-context check is localized in all four states (ADR 1189)', async () => {
    const checks: DataHealthReport['checks'] = [
      { id: 'tenant-context', label: 'BACKEND ENGLISH label', status: 'info', code: 'not-applicable', detail: 'BACKEND ENGLISH na' },
      { id: 'tenant-context', label: 'BACKEND ENGLISH label', status: 'info', code: 'off', detail: 'BACKEND ENGLISH off', action: 'BACKEND ENGLISH off action' },
      {
        id: 'tenant-context', label: 'BACKEND ENGLISH label', status: 'attention', code: 'latched-off',
        params: { at: '2026-11-29T12:00:00.000Z', error: 'unrecognized configuration parameter "app.tenant_id"' },
        detail: 'BACKEND ENGLISH latched', action: 'BACKEND ENGLISH latched action',
      },
      {
        id: 'tenant-context', label: 'BACKEND ENGLISH label', status: 'info', code: 'counting',
        params: {
          since: '2026-11-29T10:00:00.000Z', txTenant: 120, txBypass: 30, txNone: 4,
          stmtTenant: 70, stmtBypass: 10, stmtNone: 20, mismatches: 0,
          untenantedTxSites: 'deleteRun=4', untenantedStatementSites: 'getRun=15, listRuns=5', untenantedStatementSiteCount: 2,
          txAfterResponse: 2, stmtAfterResponse: 1, afterResponseSites: 'appendChatMessage=2', txUnbindable: 1, stmtUnbindable: 0,
          foreignLatchedSites: 'pgvectorAnnQuery',
          foreignTxTenant: 7, foreignTxBypass: 0, foreignTxNone: 3, foreignTxAfterResponse: 0, foreignTxUnbindable: 0, foreignTxAborted: 0,
        },
        detail: 'BACKEND ENGLISH counting', action: 'BACKEND ENGLISH counting action',
      },
    ];
    const seen: Record<string, { text: string; chip: string }> = {};
    for (const check of checks) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 0, [check.status]: 1 } });
      await mount();
      seen[check.code] = { text: document.body.textContent ?? '', chip: chipFor('Tenant on database transactions').className };
      cleanup();
    }
    for (const { text } of Object.values(seen)) expect(text).not.toContain('BACKEND ENGLISH');
    expect(seen['not-applicable']!.text).toContain('SQLite has no per-transaction tenant setting.');
    expect(seen.off!.text).toContain('Transactions do not carry the tenant (OPENWOP_DB_TENANT_CONTEXT=off).');
    expect(seen.off!.text).toContain('Unset OPENWOP_DB_TENANT_CONTEXT to turn it back on.');
    expect(seen['latched-off']!.text).toContain('the database refused set_config for app.tenant_id (unrecognized configuration parameter "app.tenant_id")');
    expect(seen['latched-off']!.text).toContain('Read the pg_tenant_context_latched_off log line');
    // DH3-6: a warning chip never sits next to "Nothing is broken".
    expect(seen['latched-off']!.text).not.toContain('Nothing is broken');
    expect(seen['latched-off']!.text).toContain('tenant enforcement (ISO-6) will need it');
    // Latched off without anyone asking: attention, never the fine chip.
    expect(seen['latched-off']!.chip).toContain('chip--warning');
    const counting = seen.counting!.text;
    expect(counting).toContain('Transactions with a tenant: 120; run as a host job: 30; with neither: 4.');
    // Grade fix TXC-8 — a foreign-database latch is named on the page, not only in a log line.
    expect(counting).toContain('open transactions without it on this instance: pgvectorAnnQuery.');
    // TXC-N8 — foreign-database transactions are counted apart and shown, not dropped.
    expect(counting).toContain('counted apart from the totals above. With a tenant: 7; run as a host job: 0; with neither: 3;');
    expect(counting).toContain('with no tenant and no host job: 20 of 100, from this many call sites: 2.');
    expect(counting).not.toContain('(s)');
    // DH3-10: no "No action" line; the not-enforced note is part of the finding.
    expect(counting).toContain('Nothing enforces the tenant yet');
    expect(counting).not.toContain('No action');
    expect(counting).toContain('Most frequent: getRun=15, listRuns=5.');
    expect(counting).toContain('3 ran after their request\'s response had finished and 1 carried a tenant id with a NUL byte');
    expect(seen.counting!.chip).not.toContain('chip--success');
  });

  it('the secret-keys check is localized in every code; a missing key with damaged rows carries both actions (KEY-2, B6UX-4/5/10)', async () => {
    const label = 'BACKEND ENGLISH label';
    const cases: Array<[string, DataHealthReport['checks'][number]]> = [
      ['none', { id: 'secret-keys', label, status: 'info', code: 'none', params: { rows: 0 }, detail: 'BACKEND ENGLISH none' }],
      ['complete', { id: 'secret-keys', label, status: 'ok', code: 'complete', params: { rows: 3 }, detail: 'BACKEND ENGLISH complete' }],
      ['complete-0', { id: 'secret-keys', label, status: 'ok', code: 'complete', params: { rows: 0 }, detail: 'BACKEND ENGLISH complete 0' }],
      ['missing', { id: 'secret-keys', label, status: 'attention', code: 'missing-key', params: { rows: 4, keys: 2, ids: 'k0, legacy-v1', unreadable: 0 }, detail: 'BACKEND ENGLISH missing', action: 'BACKEND ENGLISH missing action' }],
      ['missing-unreadable', { id: 'secret-keys', label, status: 'attention', code: 'missing-key', params: { rows: 4, keys: 1, ids: 'k0', unreadable: 2 }, detail: 'BACKEND ENGLISH both', action: 'BACKEND ENGLISH both action' }],
      ['unreadable', { id: 'secret-keys', label, status: 'attention', code: 'unreadable', params: { rows: 1 }, detail: 'BACKEND ENGLISH unreadable', action: 'BACKEND ENGLISH unreadable action' }],
      ['failed', { id: 'secret-keys', label, status: 'unknown', code: 'failed', detail: 'BACKEND ENGLISH failed', action: 'BACKEND ENGLISH failed action' }],
    ];
    const seen: Record<string, { text: string; chip: string }> = {};
    for (const [name, check] of cases) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 0, [check.status]: 1 } });
      await mount();
      seen[name] = { text: document.body.textContent ?? '', chip: chipFor('Encryption keys for stored secrets').className };
      cleanup();
    }
    for (const { text } of Object.values(seen)) expect(text).not.toContain('BACKEND ENGLISH');
    const missingAction = 'Put the old key back in OPENWOP_BYOK_ENCRYPTION_KEY_PREVIOUS';
    const unreadableAction = 'Re-enter or delete those secrets.';
    // KEY-W4-1 — no secrets is a note, never an "All 0" line or the fine chip.
    expect(seen.none!.text).toContain('No secrets are stored yet, so no key is needed.');
    expect(seen.none!.text).not.toContain('All 0');
    expect(seen.none!.chip).not.toContain('chip--success');
    expect(seen['complete-0']!.text).toContain('No secrets are stored yet');
    expect(seen.complete!.text).toContain('All 3 stored secrets are sealed under a key this server has.');
    // B6UX-5 — the count is of secrets, not of keys.
    expect(seen.missing!.text).toContain('This server no longer has the key that 4 stored secrets were sealed under (key IDs: k0, legacy-v1), so they cannot be decrypted.');
    expect(seen.missing!.text).toContain(missingAction);
    expect(seen.missing!.text).not.toContain(unreadableAction);
    // B6UX-4 — damaged rows reported with a missing key get their own action too.
    expect(seen['missing-unreadable']!.text).toContain('2 stored secret rows are not readable sealed records.');
    expect(seen['missing-unreadable']!.text).toContain(missingAction);
    expect(seen['missing-unreadable']!.text).toContain(unreadableAction);
    expect(seen.unreadable!.text).toContain('1 stored secret row is not a readable sealed record.');
    expect(seen.unreadable!.text).toContain(unreadableAction);
    expect(seen.failed!.text).toContain('The stored secrets could not be counted by key.');
    expect(seen.failed!.text).toContain('data_health_secret_keys_failed');
    for (const name of ['missing', 'missing-unreadable', 'unreadable']) expect(seen[name]!.chip, name).toContain('chip--warning');
  });

  it('the undeclared-collections check is localized, lists the names, and is never a warning (ADR 1217 D3, WL-11)', async () => {
    const checks: DataHealthReport['checks'] = [
      { id: 'undeclared-collections', label: 'BACKEND ENGLISH label', status: 'ok', code: 'none', params: { count: 0 }, detail: 'BACKEND ENGLISH none' },
      { id: 'undeclared-collections', label: 'BACKEND ENGLISH label', status: 'info', code: 'found', params: { count: 21, shown: 2, ns0: 'acme:widgets', ns1: 'acme:gadgets' }, detail: 'BACKEND ENGLISH found', action: 'BACKEND ENGLISH action' },
    ];
    const seen: Record<string, { text: string; chip: string }> = {};
    for (const check of checks) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 0, [check.status]: 1 } });
      await mount();
      seen[check.code] = { text: document.body.textContent ?? '', chip: chipFor('Undeclared collections').className };
      cleanup();
    }
    for (const { text } of Object.values(seen)) expect(text).not.toContain('BACKEND ENGLISH');
    expect(seen.none!.text).toContain('Every collection has a declaration.');
    expect(seen.found!.text).toContain('Collections with no declaration: 21 (acme:widgets, acme:gadgets, …).');
    expect(seen.found!.text).toContain('Declare each one with declareCollection');
    expect(seen.found!.chip).not.toContain('chip--warning');
  });

  it('the tenant-index-agreement check is localized in every code and is never a warning (ADR 1220 P10)', async () => {
    const base = { at: '2026-12-25T03:00:00.000Z', collections: 12, tenantsDiffering: 0, missingMarkers: 0, extraMarkers: 0, strayMarkers: 0, unstampedRows: 0, truncatedCollections: 0, failedCollections: 0, zeroSince: '2026-12-10T03:00:00.000Z', gateDays: 30, cleanDays: 15 };
    const checks: DataHealthReport['checks'] = [
      { id: 'tenant-index-agreement', label: 'BACKEND ENGLISH label', status: 'info', code: 'not-run', detail: 'BACKEND ENGLISH not-run' },
      { id: 'tenant-index-agreement', label: 'BACKEND ENGLISH label', status: 'info', code: 'unsupported', params: { at: base.at }, detail: 'BACKEND ENGLISH unsupported' },
      { id: 'tenant-index-agreement', label: 'BACKEND ENGLISH label', status: 'ok', code: 'agree', params: base, detail: 'BACKEND ENGLISH agree' },
      { id: 'tenant-index-agreement', label: 'BACKEND ENGLISH label', status: 'info', code: 'differ', params: { ...base, tenantsDiffering: 2, missingMarkers: 1, extraMarkers: 1, strayMarkers: 1200, zeroSince: '', cleanDays: 0 }, detail: 'BACKEND ENGLISH differ' },
    ];
    const seen: Record<string, { text: string; chip: string }> = {};
    for (const check of checks) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 0, [check.status]: 1 } });
      await mount();
      seen[check.code] = { text: document.body.textContent ?? '', chip: chipFor('Tenant index agreement').className };
      cleanup();
    }
    for (const { text, chip } of Object.values(seen)) { expect(text).not.toContain('BACKEND ENGLISH'); expect(chip).not.toContain('chip--warning'); }
    expect(seen['not-run']!.text).toContain('The nightly tenant index check has not run on this install yet.');
    expect(seen.unsupported!.text).toContain('cannot count rows per tenant');
    expect(seen.agree!.text).toContain("in 12 indexed collections");
    expect(seen.agree!.text).toContain('15 of the 30 days');
    expect(seen.differ!.text).toContain('tenants whose index entries and rows differ: 2 (entries missing: 1, extra: 1). Entries of tenants with no rows: 1,200.');
    expect(seen.differ!.text).toContain('the hourly reconcile adds missing entries but does not remove these');
  });

  it('the collection-schemas check is localized in every code, and an invalid count is a warning only under enforce (ADR 1182 P5, CS-3)', async () => {
    const base = { since: '2026-11-30T10:00:00.000Z', mode: 'warn', declared: 2, writesChecked: 1200, writesInvalid: 0, readsInvalid: 0, namespaces: '' };
    const checks: DataHealthReport['checks'] = [
      { id: 'collection-schemas', label: 'BACKEND ENGLISH label', status: 'info', code: 'off', params: { declared: 2 }, detail: 'BACKEND ENGLISH off', action: 'BACKEND ENGLISH off action' },
      { id: 'collection-schemas', label: 'BACKEND ENGLISH label', status: 'info', code: 'none', params: { ...base, declared: 0 }, detail: 'BACKEND ENGLISH none' },
      { id: 'collection-schemas', label: 'BACKEND ENGLISH label', status: 'ok', code: 'clean', params: base, detail: 'BACKEND ENGLISH clean' },
      { id: 'collection-schemas', label: 'BACKEND ENGLISH label', status: 'info', code: 'unchecked', params: { ...base, writesChecked: 0 }, detail: 'BACKEND ENGLISH unchecked' },
      { id: 'collection-schemas', label: 'BACKEND ENGLISH label', status: 'info', code: 'invalid', params: { ...base, writesInvalid: 3, readsInvalid: 1, topCount: 2, ns0: 'workflow:ownership', nsInvalid0: 1500, ns1: 'workflow:revision', nsInvalid1: 4 }, detail: 'BACKEND ENGLISH invalid', action: 'BACKEND ENGLISH invalid action' },
    ];
    const enforced = { ...checks[4]!, status: 'attention' as const, params: { ...checks[4]!.params, mode: 'enforce' } };
    const seen: Record<string, { text: string; chip: string }> = {};
    for (const check of checks) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 0, [check.status]: 1 } });
      await mount();
      seen[check.code] = { text: document.body.textContent ?? '', chip: chipFor('Collection schemas').className };
      cleanup();
    }
    for (const { text } of Object.values(seen)) expect(text).not.toContain('BACKEND ENGLISH');
    expect(seen.off!.text).toContain('Collection schemas are not checked (OPENWOP_HOSTEXT_SCHEMA_MODE=off).');
    expect(seen.none!.text).toContain('No collection declares a schema yet.');
    expect(seen.clean!.text).toContain('On this server, since it started at');
    expect(seen.clean!.text).toContain('collections with a declared schema: 2. Writes checked: 1,200; every one matched.');
    // DATA-SCH-1 — declared schemas with nothing checked is never shown as clean.
    expect(seen.unchecked!.text).toContain('No write to them has been checked yet, so nothing is proven.');
    expect(seen.unchecked!.chip).not.toContain('chip--success');
    const invalid = seen.invalid!.text;
    expect(invalid).toContain("writes that did not match their collection's declared schema: 3 of 1,200. Stored rows read that did not match: 1. Collections: workflow:ownership (1,500), workflow:revision (4).");
    expect(invalid).toContain('The writes were stored anyway.');
    expect(invalid).toContain('Read the hostext_value_schema_invalid log lines');
    expect(seen.invalid!.chip).not.toContain('chip--warning');
    expect(invalid).toContain('not lost data');
    // Under enforce the writes were refused: no "stored anyway", no "not lost data".
    getDataHealth.mockResolvedValue({ ...REPORT, checks: [enforced], summary: { ok: 0, attention: 1, unknown: 0, info: 0 } });
    await mount();
    const enforcedText = document.body.textContent ?? '';
    cleanup();
    expect(enforcedText).toContain('the writes were refused (OPENWOP_HOSTEXT_SCHEMA_MODE=enforce)');
    expect(enforcedText).not.toContain('not lost data');
    expect(enforcedText).not.toContain('The writes were stored anyway.');
    // CS-3 — under enforce data was refused, so the chip is a warning.
    await mount();
    expect(chipFor('Collection schemas').className).toContain('chip--warning');
    cleanup();
  });


  it('the value-cap check is localized in every code, and only a refusal is a warning (ADR 1220 P1)', async () => {
    const base = { since: '2026-12-25T10:00:00.000Z', mode: 'warn', cap: 262144, overCap: 0, refused: 0, topCount: 0 };
    const listed = { topCount: 2, ns0: 'cms:page', nsCount0: 1200, nsExempt0: 1, ns1: 'crm:note', nsCount1: 3, nsExempt1: 0 };
    const checks: DataHealthReport['checks'] = [
      { id: 'value-cap', label: 'BACKEND ENGLISH label', status: 'info', code: 'off', params: { cap: 262144 }, detail: 'BACKEND ENGLISH off' },
      { id: 'value-cap', label: 'BACKEND ENGLISH label', status: 'ok', code: 'clean', params: base, detail: 'BACKEND ENGLISH clean' },
      { id: 'value-cap', label: 'BACKEND ENGLISH label', status: 'info', code: 'over-cap', params: { ...base, ...listed, overCap: 1203 }, detail: 'BACKEND ENGLISH over' },
      { id: 'value-cap', label: 'BACKEND ENGLISH label', status: 'attention', code: 'refused', params: { ...base, ...listed, mode: 'enforce', overCap: 1203, refused: 3 }, detail: 'BACKEND ENGLISH refused', action: 'BACKEND ENGLISH action' },
    ];
    const seen: Record<string, { text: string; chip: string }> = {};
    for (const check of checks) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 0, [check.status]: 1 } });
      await mount();
      seen[check.code] = { text: document.body.textContent ?? '', chip: chipFor('Value size cap').className };
      cleanup();
    }
    for (const { text } of Object.values(seen)) expect(text).not.toContain('BACKEND ENGLISH');
    expect(seen.off!.text).toContain('Value sizes are not checked (OPENWOP_HOSTEXT_VALUE_CAP_MODE=off).');
    expect(seen.clean!.text).toContain('no write was over the 262,144-byte cap.');
    expect(seen['over-cap']!.text).toContain('writes over the 262,144-byte cap: 1,203, all stored. Collections: cms:page (1,200, exempt), crm:note (3).');
    expect(seen['over-cap']!.chip).not.toContain('chip--warning');
    expect(seen.refused!.text).toContain('that were refused: 3.');
    expect(seen.refused!.text).toContain('That data was not saved.');
    expect(seen.refused!.chip).toContain('chip--warning');
  });
  it('the db-isolation-posture check is localized in every code (ADR 1185 ISO-12)', async () => {
    const counts = { role: 'openwop', tables: 42, owned: 42, rls: 0, force: 0, inherit: 1, missing: 0, unmapped: 0 };
    const checks: Array<DataHealthReport['checks'][number] & { key?: string }> = [
      { id: 'db-isolation-posture', label: 'BACKEND ENGLISH label', status: 'info', code: 'not-applicable', detail: 'BACKEND ENGLISH na' },
      { id: 'db-isolation-posture', label: 'BACKEND ENGLISH label', status: 'unknown', code: 'unreadable', params: { error: 'connect ECONNREFUSED db.internal:5432' }, detail: 'BACKEND ENGLISH unreadable', action: 'BACKEND ENGLISH unreadable action' },
      { id: 'db-isolation-posture', label: 'BACKEND ENGLISH label', status: 'attention', code: 'superuser', params: { ...counts, role: 'postgres' }, detail: 'BACKEND ENGLISH superuser', action: 'BACKEND ENGLISH superuser action' },
      { id: 'db-isolation-posture', label: 'BACKEND ENGLISH label', status: 'attention', code: 'bypassrls', params: counts, detail: 'BACKEND ENGLISH bypass', action: 'BACKEND ENGLISH bypass action' },
      { id: 'db-isolation-posture', label: 'BACKEND ENGLISH label', status: 'info', code: 'observed', params: { ...counts, owned: 40, rls: 3, force: 1, missing: 2, inherit: 0, unmapped: 4 }, detail: 'BACKEND ENGLISH observed' },
      { key: 'observed-one', id: 'db-isolation-posture', label: 'BACKEND ENGLISH label', status: 'info', code: 'observed', params: { ...counts, tables: 1, owned: 1, rls: 1, force: 1, inherit: 1, missing: 1, unmapped: 1 }, detail: 'BACKEND ENGLISH observed' },
    ];
    const seen: Record<string, { text: string; chip: string }> = {};
    for (const { key, ...check } of checks) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 0, [check.status]: 1 } });
      await mount();
      seen[key ?? check.code] = { text: document.body.textContent ?? '', chip: chipFor('Database isolation posture').className };
      cleanup();
    }
    const at = (k: string): { text: string; chip: string } => {
      const v = seen[k];
      if (!v) throw new Error(`no render recorded for ${k}`);
      return v;
    };
    for (const { text } of Object.values(seen)) expect(text).not.toContain('BACKEND ENGLISH');
    expect(at('not-applicable').text).toContain('SQLite has no row-level security.');
    // Not applicable is a plain note: neither fine, nor act, nor unobservable.
    expect(at('not-applicable').chip).toBe('chip');
    // The driver error stays in the server log, never on the page.
    expect(at('unreadable').text).toContain('The database catalog could not be read.');
    expect(at('unreadable').text).not.toContain('db.internal');
    expect(at('unreadable').chip).toContain('chip--muted');
    expect(at('superuser').text).toContain('The database login "postgres" is a superuser.');
    expect(at('superuser').text).toContain('Run the app as an ordinary login role');
    expect(at('superuser').chip).toContain('chip--warning');
    expect(at('bypassrls').text).toContain('The database login "openwop" has BYPASSRLS.');
    expect(at('bypassrls').text).toContain('Remove the attribute as a superuser: ALTER ROLE "openwop" NOBYPASSRLS;');
    expect(at('bypassrls').chip).toContain('chip--warning');
    const observed = at('observed').text;
    expect(observed).toContain('The database login "openwop" is not a superuser');
    expect(observed).toContain('It owns, directly or through a role it inherits, 40 of 42 mapped tables;');
    expect(observed).toContain('Row-level security is on for 3 of 42 tables, with FORCE on 1.');
    expect(observed).toContain('It does not inherit the privileges of roles it is a member of.');
    expect(observed).toContain('2 mapped tables are missing from the database.');
    expect(observed).toContain("4 tables in the app's schema are not in the RLS shape map.");
    expect(observed).toContain('Nothing enforces tenant isolation in the database yet.');
    expect(at('observed').chip).not.toContain('chip--success');
    // The singular forms.
    const one = at('observed-one').text;
    expect(one).toContain('1 of 1 mapped table;');
    expect(one).toContain('Row-level security is on for 1 of 1 table, with FORCE on 1.');
    expect(one).toContain('It inherits the privileges of roles it is a member of.');
    expect(one).toContain('1 mapped table is missing from the database.');
    expect(one).toContain("1 table in the app's schema is not in the RLS shape map.");
  });

  it('db-isolation-posture shows no unmapped sentence when every table is mapped', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{ id: 'db-isolation-posture', label: 'x', status: 'info', code: 'observed', params: { role: 'openwop', tables: 42, owned: 0, rls: 0, force: 0, inherit: 0, missing: 0, unmapped: 0 }, detail: 'x' }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    expect(document.body.textContent ?? '').not.toContain('RLS shape map');
    expect(document.body.textContent ?? '').not.toContain('missing from the database');
  });

  it('the rls-shadow check is localized in every code, with plural forms (ADR 1185 ISO-6a)', async () => {
    const base = { appLayer: 'log', dbLayer: 'off', since: '2026-11-30T10:00:00.000Z', lastAt: '', tables: '', statements: '' };
    const checks: Array<DataHealthReport['checks'][number] & { key: string }> = [
      { key: 'off-sqlite', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'info', code: 'off', params: { appLayer: 'off', dbLayer: 'not-applicable' }, detail: 'BACKEND ENGLISH off', action: 'BACKEND ENGLISH off action' },
      { key: 'shadow', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'info', code: 'shadow', params: { ...base, inspected: 1200, crossTenant: 0, globalRead: 2 }, detail: 'BACKEND ENGLISH shadow' },
      { key: 'shadow-one', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'info', code: 'shadow', params: { ...base, inspected: 1, crossTenant: 0, globalRead: 1 }, detail: 'BACKEND ENGLISH shadow' },
      { key: 'violations', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'attention', code: 'violations', params: { ...base, inspected: 50, crossTenant: 3, globalRead: 0, lastAt: '2026-11-30T11:00:00.000Z', tables: 'runs=2, chat_sessions=1', statements: 'runs: SELECT * FROM runs WHERE run_id = $?' }, detail: 'BACKEND ENGLISH violations', action: 'BACKEND ENGLISH violations action' },
      { key: 'violations-one', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'attention', code: 'violations', params: { ...base, inspected: 5, crossTenant: 1, globalRead: 0, lastAt: '2026-11-30T11:00:00.000Z', tables: 'runs=1', statements: '' }, detail: 'BACKEND ENGLISH violations', action: 'BACKEND ENGLISH violations action' },
    ];
    const seen: Record<string, { text: string; chip: string }> = {};
    for (const { key, ...check } of checks) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 0, [check.status]: 1 } });
      await mount();
      seen[key] = { text: document.body.textContent ?? '', chip: chipFor('Tenant isolation shadow').className };
      cleanup();
    }
    const at = (k: string): { text: string; chip: string } => {
      const v = seen[k];
      if (!v) throw new Error(`no render recorded for ${k}`);
      return v;
    };
    for (const { text } of Object.values(seen)) expect(text).not.toContain('BACKEND ENGLISH');
    expect(at('off-sqlite').text).toContain('The tenant isolation shadow is off.');
    expect(at('off-sqlite').text).toContain('Set OPENWOP_TENANT_SHADOW=log and restart');
    expect(at('off-sqlite').text).toContain('SQLite has no row-level security, so only the app checks.');
    expect(at('shadow').text).toContain('1200 query results returned to a tenant were checked, and none held');
    expect(at('shadow').text).toContain('2 rows with the shared __global__ tenant were read');
    expect(at('shadow').text).toContain('The shadow only counts');
    expect(at('shadow').text).not.toContain('SQLite');
    expect(at('shadow').chip).not.toContain('chip--warning');
    expect(at('shadow-one').text).toContain('1 query result returned to a tenant was checked, and it held no other');
    expect(at('shadow-one').text).toContain('1 row with the shared __global__ tenant was read');
    expect(at('violations').text).toContain('3 rows of another tenant were returned');
    expect(at('violations').text).toContain('By table: runs=2, chat_sessions=1.');
    expect(at('violations').text).toContain('Statements: runs: SELECT * FROM runs WHERE run_id = $?.');
    expect(at('violations').text).toContain('Read the rls_shadow_violation log lines (layer app or db).');
    expect(at('violations').chip).toContain('chip--warning');
    expect(at('violations-one').text).toContain('1 row of another tenant was returned');
    expect(at('violations-one').text).not.toContain('Statements:');
  });

  it('the rls-enforce check is localized in every code (ADR 1185 correction 2026-12-03)', async () => {
    const base = { backend: 'postgres', mode: 'rehearse', asked: 'rehearse', minHours: 4, minCoveragePct: 25, total: 2, enforced: 0, ready: 0, blocked: 2, progress: '', denials: '' };
    const checks: Array<DataHealthReport['checks'][number] & { key: string }> = [
      { key: 'sqlite', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'info', code: 'not-applicable', params: { backend: 'sqlite' }, detail: 'BACKEND ENGLISH' },
      { key: 'no-rls', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'info', code: 'not-applicable', params: { backend: 'postgres' }, detail: 'BACKEND ENGLISH' },
      { key: 'unreadable', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'unknown', code: 'unreadable', params: { mode: 'rehearse' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      // RLS fix 10: a census that cannot be read never hides what the database enforces.
      { key: 'unreadable-enforced', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'unknown', code: 'unreadable', params: { mode: 'enforce', dbEnforced: 'chat_sessions,runs', enforced: 2 }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'off', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'info', code: 'off', params: { ...base, mode: 'shadow', asked: 'shadow', tables: 'runs=blocked:census-missing' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      {
        key: 'rehearsing', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'info', code: 'rehearsing', detail: 'BACKEND ENGLISH',
        params: { ...base, tables: 'runs=blocked:census-short+replay-uncovered+some-new-code;chat_sessions=blocked:not-eligible+unclassified-methods+tenant-context-off+login-bypasses-rls+census-missing+census-stale+census-no-traffic+census-coverage+no-gate+census-escaped+marker-ambient+other-login-has-access+other-policies+probe-unreadable', progress: 'runs 1.5/4 h 12/40', denials: 'runs: scope-missing:getRun (3)' },
      },
      { key: 'ready', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'info', code: 'ready', params: { ...base, total: 1, ready: 1, blocked: 0, tables: 'runs=ready' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'ready-escape', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'info', code: 'ready', params: { ...base, asked: 'enforce', total: 1, ready: 1, blocked: 0, tables: 'runs=ready' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'blocked', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'attention', code: 'blocked', params: { ...base, mode: 'enforce', asked: 'enforce', enforced: 1, blocked: 1, tables: 'runs=enforced;chat_sessions=blocked:census-short' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'enforcing', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'ok', code: 'enforcing', params: { ...base, mode: 'enforce', asked: 'enforce', total: 2, enforced: 1, blocked: 0, tables: 'runs=enforced;chat_sessions=rehearsing:census-short' }, detail: 'BACKEND ENGLISH' },
      // Review 2026-12-03: the database's own state, and enforcement made void.
      { key: 'mixed', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'attention', code: 'mixed', params: { ...base, mode: 'off', asked: 'off', total: 1, enforced: 1, blocked: 0, tables: 'runs=enforced', dbEnforced: 'runs' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'marker', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'attention', code: 'marker-ambient', params: { ...base, mode: 'enforce', asked: 'enforce', total: 1, enforced: 1, blocked: 0, tables: 'runs=enforced' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'other-login', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'attention', code: 'other-login-has-access', params: { ...base, mode: 'enforce', asked: 'enforce', total: 1, enforced: 1, blocked: 0, tables: 'runs=enforced', otherLogins: 'runs: reporting' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      // RLS-2 and RLS-3 (grade 2026-12-06).
      { key: 'other-policies', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'attention', code: 'other-policies', params: { ...base, mode: 'enforce', asked: 'enforce', total: 1, enforced: 1, blocked: 0, tables: 'runs=enforced', otherPolicies: 'runs (1)' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'probe-unreadable', id: 'rls-enforce', label: 'BACKEND ENGLISH label', status: 'unknown', code: 'probe-unreadable', params: { ...base, mode: 'enforce', asked: 'enforce', total: 1, enforced: 1, blocked: 0, tables: 'runs=enforced', unreadProbes: 'ambient-marker' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
    ];
    const seen: Record<string, { text: string; chip: string }> = {};
    for (const { key, ...check } of checks) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 0, [check.status]: 1 } });
      await mount();
      seen[key] = { text: document.body.textContent ?? '', chip: chipFor('Tenant isolation enforcement').className };
      cleanup();
    }
    const at = (k: string): { text: string; chip: string } => {
      const v = seen[k];
      if (!v) throw new Error(`no render recorded for ${k}`);
      return v;
    };
    for (const { text } of Object.values(seen)) expect(text).not.toContain('BACKEND ENGLISH');
    expect(at('sqlite').text).toContain('SQLite has no row-level security. Tenant isolation is enforced by the app only.');
    expect(at('no-rls').text).toContain('This database has no row-level security.');
    expect(at('unreadable').text).toContain('The rehearsal census could not be read');
    expect(at('off').text).toContain('no rehearsal is running (OPENWOP_PG_RLS=shadow)');
    expect(at('off').text).toContain('Set OPENWOP_PG_RLS=rehearse and restart');
    expect(at('off').text).toContain('rehearsed it for 4 h');
    expect(at('rehearsing').text).toContain('Rehearsal is running');
    expect(at('rehearsing').text).toContain('0 of 2 tables enforced, 0 ready, 2 blocked.');
    // B6UX-3: the locale's list format, not a hard-coded '; '.
    expect(at('rehearsing').text).toContain('runs: blocked (the clean rehearsal window is still too short, this build has not run every storage method on it under enforcement, some-new-code).');
    for (const words of [
      'this table cannot carry a policy yet', 'with no declared scope', 'transactions do not carry the tenant', 'bypasses row-level security',
      'never rehearsed on this install', 'more than an hour ago', 'rolled back less than a full rehearsal window ago',
      'already carries the host marker (app.tenant_bypass)', 'another database role holds privileges on it',
      'another permissive row-security policy is on it', 'a probe of the database (the host marker or other roles) could not be read', 'no call was seen during rehearsal', 'too few of its storage methods', 'the readiness gate could not be read',
    ]) expect(at('rehearsing').text).toContain(words);
    expect(at('rehearsing').text).toContain('storage methods seen): runs 1.5/4 h 12/40.');
    expect(at('rehearsing').text).toContain('Last calls that enforcement would refuse: runs: scope-missing:getRun (3).');
    expect(at('ready').text).toContain('0 of 1 table enforced, 1 ready, 0 blocked.');
    expect(at('ready').text).toContain('runs: ready.');
    expect(at('ready').text).toContain('Set OPENWOP_PG_RLS=enforce and restart.');
    expect(at('ready-escape').text).toContain('OPENWOP_PG_RLS_ESCAPE is holding enforcement back.');
    expect(at('blocked').text).toContain('some tables are still only rehearsed');
    expect(at('blocked').text).toContain('runs: enforced.');
    expect(at('blocked').chip).toContain('chip--warning');
    expect(at('enforcing').text).toContain('Row-level security is enforced');
    expect(at('enforcing').chip).not.toContain('chip--warning');
    expect(at('enforcing').text).toContain('chat_sessions: rehearsed on purpose, not named in OPENWOP_PG_RLS_ENFORCE_TABLES (the clean rehearsal window is still too short).');
    expect(at('mixed').text).toContain('The database enforces some tables (runs) that this instance does not ask to enforce (OPENWOP_PG_RLS=off).');
    expect(at('mixed').text).toContain('only OPENWOP_PG_RLS_ESCAPE=1 rolls a table back');
    expect(at('mixed').chip).toContain('chip--warning');
    expect(at('marker').text).toContain('already carries the host marker');
    expect(at('marker').chip).toContain('chip--warning');
    expect(at('other-login').text).toContain('(runs: reporting)');
    expect(at('other-login').text).toContain('exactly one database login');
    expect(at('unreadable-enforced').text).toContain('The database enforces chat_sessions, runs.');
    expect(at('unreadable').text).not.toContain('The database enforces');
    expect(at('other-policies').text).toContain('another permissive policy is on runs (1)');
    expect(at('other-policies').text).toContain('AS RESTRICTIVE');
    expect(at('other-policies').chip).toContain('chip--warning');
    expect(at('probe-unreadable').text).toContain('could not be read. Whether anything undermines it is not known.');
    expect(at('probe-unreadable').text).toContain('never reported as none');
  });

  it('the rls-shadow database layer is localized in every state, with plural forms (ADR 1185 ISO-6b)', async () => {
    const app = { backend: 'postgres', appLayer: 'log', since: '2026-11-30T10:00:00.000Z', inspected: 10, crossTenant: 0, globalRead: 0, tables: '', statements: '', lastAt: '' };
    const db = { dbShadowed: 5, dbShadowedTables: 'chat_sessions, dispatch_outbox, idempotent_response, runs, workspace_files', dbPending: 0, dbPendingTables: '', dbSince: '2026-11-30T09:00:00.000Z', dbCrossTenant: 0, dbNullRow: 0, dbTables: '', dbSites: '', dbLastAt: '' };
    const checks: Array<DataHealthReport['checks'][number] & { key: string }> = [
      { key: 'off-pg', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'info', code: 'off', params: { ...app, appLayer: 'off', ...db, dbLayer: 'off' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'shadow-both', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'info', code: 'shadow', params: { ...app, ...db, dbLayer: 'shadow', dbNullRow: 2 }, detail: 'BACKEND ENGLISH' },
      { key: 'shadow-db-only', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'info', code: 'shadow', params: { ...app, appLayer: 'off', ...db, dbLayer: 'shadow', dbShadowed: 1, dbShadowedTables: 'runs', dbNullRow: 1 }, detail: 'BACKEND ENGLISH' },
      { key: 'violations-db', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'attention', code: 'violations', params: { ...app, ...db, dbLayer: 'shadow', dbCrossTenant: 4, dbTables: 'runs=4', dbSites: 'runs: deleteRun=4' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'not-observable', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'attention', code: 'not-observable', params: { ...app, ...db, dbLayer: 'not-observable' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'pending', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'attention', code: 'pending', params: { ...app, ...db, dbLayer: 'pending', dbPending: 2, dbPendingTables: 'runs (55P03), chat_sessions (migration-lock-busy)' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'failed', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'attention', code: 'failed', params: { ...app, ...db, dbLayer: 'failed', dbPending: 2, dbPendingTables: 'runs (42501), chat_sessions (42501)' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'failed-one', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'attention', code: 'failed', params: { ...app, ...db, dbLayer: 'failed', dbPending: 1, dbPendingTables: 'runs (42501)' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'pending-one', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'attention', code: 'pending', params: { ...app, ...db, dbLayer: 'pending', dbPending: 1, dbPendingTables: 'runs (55P03)', dbCrossTenant: 1, dbTables: 'runs=1', dbSites: 'runs: deleteRun=1' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { key: 'no-rls', id: 'rls-shadow', label: 'BACKEND ENGLISH label', status: 'info', code: 'shadow', params: { ...app, ...db, dbLayer: 'not-applicable' }, detail: 'BACKEND ENGLISH' },
    ];
    const seen: Record<string, { text: string; chip: string }> = {};
    for (const { key, ...check } of checks) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 0, [check.status]: 1 } });
      await mount();
      seen[key] = { text: document.body.textContent ?? '', chip: chipFor('Tenant isolation shadow').className };
      cleanup();
    }
    const at = (k: string): { text: string; chip: string } => {
      const v = seen[k];
      if (!v) throw new Error(`no render recorded for ${k}`);
      return v;
    };
    for (const { text } of Object.values(seen)) expect(text).not.toContain('BACKEND ENGLISH');
    expect(at('off-pg').text).toContain('OPENWOP_PG_RLS=shadow (database layer)');
    expect(at('shadow-both').text).toContain('10 query results returned to a tenant were checked');
    expect(at('shadow-both').text).toContain('In the database, shadow policies are on for 5 tables: chat_sessions, dispatch_outbox, idempotent_response, runs, workspace_files.');
    expect(at('shadow-both').text).toContain('the database reported no row of another tenant.');
    expect(at('shadow-both').text).toContain("2 rows with no tenant were reached by a tenant's transaction.");
    expect(at('shadow-db-only').text).toContain('The app layer is off (OPENWOP_TENANT_SHADOW=log turns it on).');
    expect(at('shadow-db-only').text).toContain('In the database, shadow policies are on for 1 table: runs.');
    expect(at('shadow-db-only').text).toContain("1 row with no tenant was reached by a tenant's transaction.");
    expect(at('violations-db').text).toContain('the database reported 4 rows of another tenant (by table: runs=4; by transaction: runs: deleteRun=4).');
    expect(at('violations-db').text).toContain('Read the rls_shadow_violation log lines (layer app or db).');
    expect(at('violations-db').chip).toContain('chip--warning');
    expect(at('not-observable').text).toContain('the database login is a superuser or has BYPASSRLS');
    expect(at('not-observable').text).toContain('or set OPENWOP_PG_RLS=off.');
    expect(at('not-observable').chip).toContain('chip--warning');
    expect(at('pending').text).toContain('2 tables are waiting on a lock for their policy change (runs (55P03), chat_sessions (migration-lock-busy)); they are retried');
    expect(at('pending').text).toContain('each try waiting at most 2 s for the lock.');
    expect(at('pending-one').text).toContain('1 table is waiting on a lock for its policy change (runs (55P03))');
    // A failure is NOT retried: its wording says so, and names the SQLSTATE.
    expect(at('failed').text).toContain('The policy change failed on 2 tables (runs (42501), chat_sessions (42501), by SQLSTATE); they need a fix and a restart.');
    expect(at('failed').text).not.toContain('retried');
    expect(at('failed').text).toContain('Read pg_rls_shadow_failed in the server log');
    expect(at('failed').chip).toContain('chip--warning');
    expect(at('failed-one').text).toContain('failed on 1 table (runs (42501), by SQLSTATE); it needs a fix and a restart.');
    expect(at('shadow-both').text).toContain('On this instance since');
    expect(at('pending-one').text).toContain('the database reported 1 row of another tenant');
    expect(at('no-rls').text).toContain('This database has no row-level security, so the database layer cannot run.');
    expect(at('no-rls').text).not.toContain('SQLite');
  });

  it('unfinished teardowns name what to do per lane, and an unreadable list is not fine (ADR 1191 review)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [
        {
          id: 'teardown-progress', label: 'Unfinished teardowns', status: 'attention', code: 'stalled',
          params: { stalled: 1, failed: 1, running: 0, anon: 1, account: 1, old: 0, truncated: 1, accountSteps: 'sql-tables' },
          detail: 'BACKEND ENGLISH progress', action: 'BACKEND ENGLISH progress action',
        },
        { id: 'org-subscribers', label: 'Org delete cascades', status: 'info', code: 'clean', params: { generated: 5, coveredByKey: 3 }, detail: 'BACKEND ENGLISH org' },
      ],
      summary: { ok: 0, attention: 1, unknown: 0, info: 1 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    expect(text).toContain('2 tenant teardowns did not finish (1 stalled, 1 failed)');
    expect(text).toContain('these counts are a floor');
    expect(text).toContain('retried automatically by the next retention sweep');
    // DH3-11: a step is named in words, never by its code id.
    expect(text).toContain('Last finished steps: database tables.');
    expect(text).not.toContain('sql-tables');
    expect(text).toContain('no progress for 15 minutes');
    // DH3-9: a report without the failed/stalled split never claims an error was shown.
    expect(text).not.toContain('was shown an error');
    expect(text).not.toContain('nothing to do');
    expect(text).toContain('3 handled stores are covered by their key');
    cleanup();

    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{ id: 'teardown-progress', label: 'Unfinished teardowns', status: 'unknown', code: 'unreadable', detail: 'BACKEND ENGLISH unreadable', action: 'x' }],
      summary: { ok: 0, attention: 0, unknown: 1, info: 0 },
    });
    await mount();
    expect(document.body.textContent).toContain('The teardown progress records could not be read.');
    const chip = chipFor('Unfinished teardowns');
    expect(chip.textContent).toBe('Can\'t check from here');
    expect(chip.className).not.toContain('chip--success');
  });

  it('shows "can\'t check from here" for backups, never the fine chip', async () => {
    getDataHealth.mockResolvedValue(REPORT);
    await mount();
    const chip = chipFor('Backups and restore');
    expect(chip.textContent).toBe('Can\'t check from here');
    expect(chip.className).toContain('chip--muted');
    expect(chip.className).not.toContain('chip--success');
    expect(chipFor('Database').className).toContain('chip--warning');
  });

  it('a 403 is an authority answer, not a failed read', async () => {
    getDataHealth.mockRejectedValue(new DataHealthRequestError('forbidden', 403));
    await mount();
    expect(screen.getByText('Only a superadmin can see data health')).toBeTruthy();
    expect(screen.queryByText('Could not load data health')).toBeNull();
  });

  it('a failed read says so and retries', async () => {
    getDataHealth.mockRejectedValueOnce(new Error('503'));
    await mount();
    expect(screen.getByText('Could not load data health')).toBeTruthy();
    getDataHealth.mockResolvedValueOnce(REPORT);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(getDataHealth).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('heading', { name: 'Checks' })).toBeTruthy();
  });

  it('pauses, then resumes, through the audited route, and re-reads', async () => {
    getDataHealth.mockResolvedValue(REPORT);
    setConversionsPaused.mockResolvedValue({ paused: true });
    await mount();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pause conversions' })); });
    expect(setConversionsPaused).toHaveBeenCalledWith(true);
    expect(getDataHealth).toHaveBeenCalledTimes(2);
    expect(getDataHealth).toHaveBeenLastCalledWith(false);

    cleanup();
    getDataHealth.mockResolvedValue({ ...REPORT, conversions: { ...REPORT.conversions, paused: true } });
    setConversionsPaused.mockResolvedValue({ paused: false });
    await mount();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resume conversions' })); });
    expect(setConversionsPaused).toHaveBeenLastCalledWith(false);
  });

  it('with every conversion done there is no pause button, and the page says why', async () => {
    getDataHealth.mockResolvedValue({ ...REPORT, conversions: { paused: false, jobs: [{ ...REPORT.conversions.jobs[0]!, status: 'done', remaining: 0 }] } });
    await mount();
    expect(screen.queryByRole('button', { name: 'Pause conversions' })).toBeNull();
    expect(screen.getByText('Every conversion is complete, so there is nothing to pause.')).toBeTruthy();
  });

  it('a conversion that does not apply here is a muted chip with its own words, and does not keep Pause on screen (ADR 1235 E1)', async () => {
    const job = REPORT.conversions.jobs[0]!;
    getDataHealth.mockResolvedValue({ ...REPORT, conversions: { paused: false, jobs: [{ ...job, status: 'done', remaining: 0 }, { ...job, id: 'kv-json-copy', status: 'not-applicable', remaining: null, processed: 0 }] } });
    await mount();
    const chip = screen.getByText('Doesn’t apply here');
    expect(chip.className).toContain('chip--muted');
    expect(screen.getByText(/Only Postgres has the JSON copy column/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pause conversions' })).toBeNull();
    expect(screen.getByText('Every conversion that applies to this install is complete, so there is nothing to pause.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Every conversion is complete');
  });

  it('a running conversion uses the running chip and its localized name (DESIGN.md §5.3)', async () => {
    getDataHealth.mockResolvedValue(REPORT);
    await mount();
    const name = screen.getByText('Tag audit records with their tenant', { selector: 'strong' });
    const chip = name.parentElement!.querySelector('.chip') as HTMLElement;
    expect(chip.className).toContain('chip--accent');
    expect(chip.textContent).toBe('Running');
    expect(document.body.textContent).not.toContain('Fill the audit log tenant column');
    // A note is the neutral chip, never the "running" accent.
    expect(chipFor('A check this UI predates').className).toBe('chip');
  });

  it('"count everything" asks for the deep report', async () => {
    getDataHealth.mockResolvedValue(REPORT);
    await mount();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Count everything' })); });
    expect(getDataHealth).toHaveBeenLastCalledWith(true);
  });

  describe('feature store (ADR 1180 P1)', () => {
    const MEASURED: DataHealthReport = {
      ...REPORT,
      storeShape: {
        status: 'measured',
        tableBytes: 3 * 1024 * 1024,
        totalRows: 1234,
        totalBytes: 2048,
        groupCount: 7,
        registeredCollections: 40,
        top: [
          { keyPrefix: 'hostext:workflow:ownership:', kind: 'registered', rows: 1000, bytes: 1536, maxBytes: 300, oldestUpdatedAt: '2026-01-02T03:04:05.000Z' },
          { keyPrefix: 'hostext:legacy:', kind: 'unregistered', rows: 200, bytes: 400, maxBytes: 90, oldestUpdatedAt: null },
          { keyPrefix: 'other', kind: 'other', rows: 34, bytes: 112, maxBytes: 12, oldestUpdatedAt: null },
        ],
      },
    };

    it('before a full count, says it is not measured instead of showing zeros', async () => {
      getDataHealth.mockResolvedValue(REPORT);
      await mount();
      expect(screen.getByRole('heading', { name: 'Feature store' })).toBeTruthy();
      expect(screen.getByText('Decides which collections move to their own tables.')).toBeTruthy();
      expect(screen.getByText('Not measured yet. Count everything to measure it.')).toBeTruthy();
      expect(screen.queryByRole('table')).toBeNull();
    });

    it('renders the totals and the groups, each kind with a text label', async () => {
      getDataHealth.mockResolvedValue(MEASURED);
      await mount();
      const table = screen.getByRole('table', { name: 'The 3 largest groups in the feature store, by value size' });
      expect(table.querySelectorAll('tbody tr')).toHaveLength(3);
      expect(screen.getByText('hostext:workflow:ownership:')).toBeTruthy();
      expect(screen.getByText('1,234')).toBeTruthy(); // total rows
      expect(screen.getByText('3 MB')).toBeTruthy(); // table on disk, human-readable
      const chips = Array.from(table.querySelectorAll('.chip')).map((c) => [c.textContent, c.className]);
      expect(chips).toEqual([
        ['Registered', 'chip'],
        ['Unregistered', 'chip chip--warning'],
        ['Other', 'chip chip--muted'],
      ]);
      expect(screen.getAllByText('Not recorded')).toHaveLength(2);
    });

    it('an unsupported store says so, with no table', async () => {
      getDataHealth.mockResolvedValue({ ...REPORT, storeShape: { status: 'unsupported' } });
      await mount();
      expect(screen.getByText('This database cannot measure the feature store.')).toBeTruthy();
      expect(screen.queryByRole('table')).toBeNull();
    });

    it('a failed measurement is a warning in the section, and the rest of the page still renders', async () => {
      getDataHealth.mockResolvedValue({ ...REPORT, storeShape: { status: 'failed', message: 'BACKEND ENGLISH failed' } });
      await mount();
      expect(screen.getByText(/The feature store could not be measured/)).toBeTruthy();
      expect(currentAnnouncements().polite).toMatch(/The feature store could not be measured/); // DH-6
      expect(document.body.textContent).not.toContain('BACKEND ENGLISH');
      expect(screen.getByRole('heading', { name: 'Checks' })).toBeTruthy();
    });

    it('an empty store shows the empty state', async () => {
      const shape = MEASURED.storeShape;
      if (shape?.status !== 'measured') throw new Error('fixture');
      getDataHealth.mockResolvedValue({ ...REPORT, storeShape: { ...shape, totalRows: 0, totalBytes: 0, groupCount: 0, tableBytes: null, top: [] } });
      await mount();
      expect(screen.getByText('The feature store is empty.')).toBeTruthy();
      expect(screen.getByText('Not reported')).toBeTruthy();
    });
  });

  it('the analytics export check is localized from its code and params (ADR 1192)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [
        {
          id: 'analytics-export', label: 'Analytics export', status: 'attention', code: 'store-ephemeral',
          params: { pending: 12, deadLettered: 0, kind: 'local', location: '/app/data/analytics' },
          detail: 'BACKEND ENGLISH store', action: 'BACKEND ENGLISH store action',
        },
      ],
      summary: { ok: 0, attention: 1, unknown: 0, info: 0 },
    });
    await mount();
    expect(document.body.textContent).not.toContain('BACKEND ENGLISH');
    expect(screen.getByText('Analytics export', { selector: 'strong' })).toBeTruthy();
    const text = document.body.textContent ?? '';
    expect(text).toContain('the only store available is local storage at /app/data/analytics, which a restart wipes. 12 events are waiting.');
    expect(text).toContain('OPENWOP_ANALYTICS_DIR');
  });

  it('vector search: a missing extension and a large full-scan collection are localized from code and params (ADR 1225 D5)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [
        { id: 'vector-search', label: 'Vector search', status: 'attention', code: 'extension-missing', detail: 'BACKEND ENGLISH ext', action: 'BACKEND ENGLISH ext action' },
        {
          id: 'vector-search', label: 'Vector search', status: 'attention', code: 'scan-large',
          params: { backend: 'durable', rows: 12000, warnRows: 10000, maxRows: 25000, limit: 'enforce' },
          detail: 'BACKEND ENGLISH scan', action: 'BACKEND ENGLISH scan action',
        },
      ],
      summary: { ok: 0, attention: 2, unknown: 0, info: 0 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    expect(text).toContain('The vector extension is missing, so search matches keywords only.');
    expect(text).toContain('CREATE EXTENSION vector;');
    expect(text).toContain('one has 12,000 vectors (warning at 10,000). Writes past 25,000 are refused.');
    expect(text).toContain('OPENWOP_SURFACE_VECTOR=pgvector');
  });

  it('the retention-class report is localized from its code and params, and says nothing was deleted (ADR 1221 P2b)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [
        {
          id: 'class-retention', label: 'Retention classes', status: 'info', code: 'reported',
          params: { at: '2026-12-23T04:00:00.000Z', namespaces: 85, withExpired: 4, expired: 1234, heldKept: 2, unresolved: 7 },
          detail: 'BACKEND ENGLISH class',
        },
      ],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    expect(text).toContain('85 collections have a retention class. 1,234 rows in 4 of them are past their class’s window; 2 are kept by a legal hold and 7 need their tenant resolved first. Nothing has been deleted.');
  });

  it('dead-lettered analytics rows are their own localized code (ADR 1192 review M2)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [
        {
          id: 'analytics-export', label: 'Analytics export', status: 'attention', code: 'dead-lettered',
          params: { pending: 3, deadLettered: 1, engine: 'available' },
          detail: 'BACKEND ENGLISH dead', action: 'BACKEND ENGLISH dead action',
        },
      ],
      summary: { ok: 0, attention: 1, unknown: 0, info: 0 },
    });
    await mount();
    expect(document.body.textContent).not.toContain('BACKEND ENGLISH');
    const text = document.body.textContent ?? '';
    expect(text).toContain('1 analytics event failed to export several times and was set aside. Still waiting: 3.');
    expect(text).toContain('analytics_export_dead_lettered');
    // DH3-11: no hand-SQL retry advice.
    expect(text).not.toContain('exported_at');
  });
  it('sorts attention first, then unknown, fine and notes, stable inside a group (DH3-8)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [
        { id: 'run-retention', label: 'r', status: 'ok', code: 'bounded', params: { days: 30 }, detail: 'x' },
        { id: 'orphans', label: 'o', status: 'info', code: 'not-run', detail: 'x' },
        { id: 'backups', label: 'b', status: 'unknown', code: 'unobservable', detail: 'x', action: 'y' },
        { id: 'database', label: 'd', status: 'attention', code: 'sqlite', detail: 'x', action: 'y' },
        { id: 'object-storage', label: 's', status: 'attention', code: 'none', detail: 'x', action: 'y' },
      ],
      summary: { ok: 1, attention: 2, unknown: 1, info: 1 },
    });
    await mount();
    const labels = Array.from(document.querySelectorAll('#dh-checks ~ ul > li > strong')).map((el) => el.textContent);
    expect(labels).toEqual(['Database', 'File storage', 'Backups and restore', 'Run history', 'Dangling references']);
  });

  it('a failed org-subscriber compare is shown as unreadable, never dropped (DH3-2)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{ id: 'org-subscribers', label: 'Org delete cascades', status: 'unknown', code: 'unreadable', detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' }],
      summary: { ok: 0, attention: 0, unknown: 1, info: 0 },
    });
    await mount();
    expect(document.body.textContent).not.toContain('BACKEND ENGLISH');
    expect(document.body.textContent).toContain('The org-delete handlers could not be compared with the data catalog.');
    expect(document.body.textContent).toContain('org_subscriber_compare_failed');
    expect(chipFor('Org delete cascades').className).toContain('chip--muted');
  });

  it('the org-subscriber diff says the comparison deletes nothing, with formatted counts (DH3-5, DH3-11)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{ id: 'org-subscribers', label: 'x', status: 'info', code: 'diff', params: { generated: 9, missing: 12345, undeclared: 1, unmapped: 0 }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).toContain('The data catalog implies 9 org-delete handlers. Not registered: 12,345.');
    expect(text).toContain('This comparison deletes nothing.');
    expect(text).not.toContain('Nothing changes when an org is deleted');
  });

  it('only anonymous unfinished teardowns are a retrying note, not attention (DH3-1)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'teardown-progress', label: 'x', status: 'info', code: 'retrying',
        params: { stalled: 0, failed: 2, running: 0, anon: 2, account: 0, old: 0, truncated: 0, accountFailed: 0, accountStalled: 0, recentAccount: 0, recentAnon: 2 },
        detail: 'BACKEND ENGLISH',
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    expect(text).toContain('Every recent one is an anonymous tenant, which the next retention sweep retries.');
    // Nothing stalled: the crash-window sentence is not shown.
    expect(text).not.toContain('no progress for 15 minutes');
    expect(chipFor('Unfinished teardowns').className).not.toContain('chip--warning');
  });

  it('a failed account deletion says an error was shown; a stalled one does not (DH3-9)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'teardown-progress', label: 'x', status: 'attention', code: 'stalled',
        params: { stalled: 1, failed: 1, running: 0, anon: 0, account: 2, old: 0, truncated: 0, accountFailed: 1, accountStalled: 1, recentAccount: 2, recentAnon: 0, accountSteps: 'kanban, owned-workflow-defs' },
        detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH',
      }],
      summary: { ok: 0, attention: 1, unknown: 0, info: 0 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).toContain('1 account deletion failed, so its data may be partly deleted. The person was shown an error');
    expect(text).toContain('1 account deletion stopped without finishing');
    expect(text).toContain('The request may have ended without an answer');
    expect(text).toContain('Last finished steps: kanban boards, owned workflows.');
    cleanup();

    // Every unfinished record older than a week: info, still with what to do.
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'teardown-progress', label: 'x', status: 'info', code: 'stalled-old',
        params: { stalled: 0, failed: 3, running: 0, anon: 3, account: 0, old: 3, truncated: 0, accountFailed: 0, accountStalled: 0, recentAccount: 0, recentAnon: 0 },
        detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH',
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    const old = document.body.textContent ?? '';
    expect(old).toContain('none has been updated in the last 7 days');
    expect(old).toContain('3 anonymous-tenant teardowns are retried automatically by the next retention sweep.');
    expect(old).not.toContain('BACKEND ENGLISH');
  });

  it('the teardown and delete compares are localized in every code, unverified included (ADR 1191, TDW-3)', async () => {
    const since = '2026-11-20T03:00:00.000Z';
    const checks: DataHealthReport['checks'] = [
      { id: 'teardown-walk', label: 'x', status: 'info', code: 'not-run', detail: 'BACKEND ENGLISH' },
      { id: 'teardown-walk', label: 'x', status: 'info', code: 'clean', params: { compares: 4, withLeftover: 0, stores: 0, undeclared: 0, complete: 4, incomplete: 0, since }, detail: 'BACKEND ENGLISH' },
      { id: 'teardown-walk', label: 'x', status: 'info', code: 'leftover', params: { compares: 5, withLeftover: 2, stores: 3, undeclared: 1, complete: 3, incomplete: 2, since }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { id: 'teardown-walk', label: 'x', status: 'info', code: 'unverified', params: { compares: 2, withLeftover: 0, stores: 0, undeclared: 0, complete: 0, incomplete: 2, since }, detail: 'BACKEND ENGLISH' },
      { id: 'delete-engine', label: 'x', status: 'info', code: 'not-run', detail: 'BACKEND ENGLISH' },
      { id: 'delete-engine', label: 'x', status: 'info', code: 'clean', params: { compares: 7, complete: 7, incomplete: 0, since }, detail: 'BACKEND ENGLISH' },
      { id: 'delete-engine', label: 'x', status: 'info', code: 'unverified', params: { compares: 3, complete: 0, incomplete: 3, since }, detail: 'BACKEND ENGLISH' },
    ];
    const seen: Record<string, string> = {};
    for (const check of checks) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 1 } });
      await mount();
      seen[`${check.id}/${check.code}`] = document.body.textContent ?? '';
      cleanup();
    }
    for (const text of Object.values(seen)) expect(text).not.toContain('BACKEND ENGLISH');
    // DH3-10: the not-run checks carry the switch-off in the finding and no "Nothing to do" action.
    expect(seen['teardown-walk/not-run']).toContain('OPENWOP_TEARDOWN_COMPARE=false turns it off.');
    expect(seen['delete-engine/not-run']).toContain('OPENWOP_DELETE_ENGINE_COMPARE=false turns it off.');
    for (const k of ['teardown-walk/not-run', 'delete-engine/not-run']) expect(seen[k]).not.toContain('Nothing to do');
    expect(seen['teardown-walk/clean']).toContain('4 compared teardowns since');
    expect(seen['teardown-walk/leftover']).toContain('2 of 5 compared teardowns since');
    expect(seen['teardown-walk/leftover']).toContain('Stores affected: 3.');
    expect(seen['teardown-walk/leftover']).toContain('1 store the teardown touches is not declared');
    expect(seen['teardown-walk/unverified']).toContain('2 compared teardowns since');
    expect(seen['teardown-walk/unverified']).toContain('finding no leftovers is not proof yet');
    // Caveats only when non-zero: no unprobed stores, no sentence.
    expect(seen['teardown-walk/unverified']).not.toContain('the walk cannot read');
    expect(seen['delete-engine/clean']).toContain('7 compared deletes since');
    expect(seen['delete-engine/unverified']).toContain('3 compared deletes since');
    expect(seen['delete-engine/unverified']).toContain('do not count as clean');
  });

  it('the teardown walk names the stores it cannot read (ADR 1191 grade fixes, TDW-4)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'teardown-walk', label: 'x', status: 'info', code: 'unverified',
        params: { compares: 3, withLeftover: 0, stores: 0, undeclared: 0, unprobed: 2, unprobedStores: 'blob, wfreg', complete: 1, incomplete: 2, since: '2026-11-20T03:00:00.000Z' },
        detail: 'BACKEND ENGLISH',
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    expect(text).toContain('3 compared teardowns since');
    expect(text).toContain('finding no leftovers is not proof yet');
    expect(text).toContain('2 stores the walk cannot read.');
    expect(text).not.toContain('not declared in the data catalog');
    expect(chipFor('Tenant teardown').className).not.toContain('chip--success');
  });

  it('anonymous teardowns out of retries need an operator, and are never promised a retry (ADR 1191 grade fixes, TDW-1)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'teardown-progress', label: 'x', status: 'attention', code: 'failed-permanent',
        params: { stalled: 0, failed: 3, running: 0, anon: 3, account: 0, old: 0, truncated: 0, accountFailed: 0, accountStalled: 0, recentAccount: 0, recentAnon: 3, failedPermanent: 2, maxAttempts: 5 },
        detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH',
      }],
      summary: { ok: 0, attention: 1, unknown: 0, info: 0 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    expect(text).toContain('3 tenant teardowns did not finish (0 stalled, 3 failed)');
    expect(text).toContain('2 anonymous teardowns failed 5 times and are no longer retried; an operator needs to look.');
    // Only the one still retryable is promised a retry.
    expect(text).toContain('1 anonymous-tenant teardown is retried automatically by the next retention sweep.');
    expect(text).toContain('anon tenant teardown retry failed');
    expect(chipFor('Unfinished teardowns').className).toContain('chip--warning');
    cleanup();

    // One permanent failure beside an account deletion: the singular, inside the stalled code.
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'teardown-progress', label: 'x', status: 'attention', code: 'stalled',
        params: { stalled: 0, failed: 2, running: 0, anon: 1, account: 1, old: 0, truncated: 0, accountFailed: 1, accountStalled: 0, recentAccount: 1, recentAnon: 1, failedPermanent: 1, maxAttempts: 5 },
        detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH',
      }],
      summary: { ok: 0, attention: 1, unknown: 0, info: 0 },
    });
    await mount();
    const one = document.body.textContent ?? '';
    expect(one).toContain('1 anonymous teardown failed 5 times and is no longer retried');
    expect(one).not.toContain('retried automatically by the next retention sweep');
    cleanup();

    // None out of retries: no sentence.
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'teardown-progress', label: 'x', status: 'info', code: 'retrying',
        params: { stalled: 0, failed: 1, running: 0, anon: 1, account: 0, old: 0, truncated: 0, recentAccount: 0, recentAnon: 1, failedPermanent: 0, maxAttempts: 5 },
        detail: 'BACKEND ENGLISH',
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    expect(document.body.textContent).not.toContain('no longer retried');
  });

  it('a deferred tenant-context probe is its own state, and aborted requests are counted (ADR 1189 grade fixes, TXC-2/TXC-3)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'tenant-context', label: 'x', status: 'attention', code: 'deferred',
        params: { at: '2026-11-29T12:00:00.000Z', error: 'connect ECONNREFUSED', attempts: 3 },
        detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH',
      }],
      summary: { ok: 0, attention: 1, unknown: 0, info: 0 },
    });
    await mount();
    const deferred = document.body.textContent ?? '';
    expect(deferred).not.toContain('BACKEND ENGLISH');
    expect(deferred).toContain('Could not reach the database to probe tenant context');
    expect(deferred).toContain('attempt 3: connect ECONNREFUSED');
    expect(deferred).toContain('it stays off until a re-probe succeeds.');
    expect(deferred).toContain('pg_tenant_context_probe_deferred');
    // Distinct from the latched-off refusal.
    expect(deferred).not.toContain('refused set_config');
    expect(chipFor('Tenant on database transactions').className).toContain('chip--warning');
    cleanup();

    const counting = (aborted: number): DataHealthReport => ({
      ...REPORT,
      checks: [{
        id: 'tenant-context', label: 'x', status: 'info', code: 'counting',
        params: { since: '2026-11-29T10:00:00.000Z', txTenant: 1, txBypass: 0, txNone: 0, stmtTenant: 0, stmtBypass: 0, stmtNone: 0, untenantedStatementSiteCount: 0, txAborted: aborted, stmtAborted: aborted > 0 ? 1 : 0 },
        detail: 'BACKEND ENGLISH',
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    getDataHealth.mockResolvedValue(counting(2));
    await mount();
    expect(document.body.textContent).toContain('3 ran for requests whose client disconnected before the response finished (aborted requests, tenant kept).');
    cleanup();
    getDataHealth.mockResolvedValue(counting(0));
    await mount();
    expect(document.body.textContent).not.toContain('aborted requests');
    expect(document.body.textContent).not.toContain('Counted on revision');
    cleanup();
    // TXC-5 — the revision these per-instance counters belong to, when the server names one.
    const onRun = counting(0);
    onRun.checks[0]!.params = { ...onRun.checks[0]!.params, revision: 'openwop-app-backend-00999-abc' };
    getDataHealth.mockResolvedValue(onRun);
    await mount();
    expect(document.body.textContent).toContain('Counted on revision openwop-app-backend-00999-abc, on this instance only.');
  });

  it('tenant keys: rows no conversion can fill are named apart from rows still being tagged (TK-W3-2)', async () => {
    const report = (code: string, params: Record<string, string | number>): DataHealthReport => ({
      ...REPORT,
      checks: [{ id: 'tenant-keys', label: 'x', status: 'info', code, params, detail: 'BACKEND ENGLISH' }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    getDataHealth.mockResolvedValue(report('unfillable', { unfillable: 3, tables: 'events, run_budget' }));
    await mount();
    let text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    expect(text).toContain('3 records have no tenant and nothing left to read one from, because their run, chat session or relay device is gone (events, run_budget).');
    cleanup();
    getDataHealth.mockResolvedValue(report('filling', { total: 4, unfillable: 1 }));
    await mount();
    text = document.body.textContent ?? '';
    expect(text).toContain('4 older records are still being tagged with their tenant. 1 more has no tenant and nothing left to read one from.');
    cleanup();
    getDataHealth.mockResolvedValue(report('filling', { total: 4, unfillable: 0 }));
    await mount();
    expect(document.body.textContent).not.toContain('nothing left to read one from');
  });

  it('delete compares with unverified references say the orphan scan must verify them (ADR 1188 grade fixes)', async () => {
    const report = (unverified: number): DataHealthReport => ({
      ...REPORT,
      checks: [{
        id: 'delete-engine', label: 'x', status: 'info', code: 'clean',
        params: { compares: 6, withDiff: 0, references: 0, days: 2, since: '2026-11-20T03:00:00.000Z', complete: 2, incomplete: 4, unverified },
        detail: 'BACKEND ENGLISH',
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    getDataHealth.mockResolvedValue(report(4));
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    expect(text).toContain('4 compares had references not yet marked verified; compares stay incomplete until the nightly orphan scan has marked those references verified.');
    cleanup();
    getDataHealth.mockResolvedValue(report(0));
    await mount();
    expect(document.body.textContent).not.toContain('not yet marked verified');
  });

  it('analytics behind, current and off are localized, and the last error is carried (DH3-7, PQ-4)', async () => {
    const checks: DataHealthReport['checks'] = [
      { id: 'analytics-export', label: 'x', status: 'attention', code: 'behind', params: { pending: 40, deadLettered: 0, engine: 'available', hours: 26, lastError: 'batch 1: 2 partitions failed' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { id: 'analytics-export', label: 'x', status: 'ok', code: 'current', params: { pending: 2, deadLettered: 0, engine: 'available', lastExportAt: '2026-11-29T11:00:00.000Z' }, detail: 'BACKEND ENGLISH' },
      { id: 'analytics-export', label: 'x', status: 'info', code: 'off', params: { pending: 5, deadLettered: 0 }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
      { id: 'analytics-export', label: 'x', status: 'attention', code: 'engine-unavailable', params: { pending: 5, deadLettered: 0, engine: 'unavailable' }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' },
    ];
    const seen: Record<string, { text: string; chip: string }> = {};
    for (const check of checks) {
      getDataHealth.mockResolvedValue({ ...REPORT, checks: [check], summary: { ok: 0, attention: 0, unknown: 0, info: 0, [check.status]: 1 } });
      await mount();
      seen[check.code] = { text: document.body.textContent ?? '', chip: chipFor('Analytics export').className };
      cleanup();
    }
    for (const { text } of Object.values(seen)) expect(text).not.toContain('BACKEND ENGLISH');
    expect(seen.behind!.text).toContain('40 analytics events are waiting. Longest wait past its export time: 26 h.');
    expect(seen.behind!.text).toContain('Last error: batch 1: 2 partitions failed');
    expect(seen.current!.text).toContain('Analytics events are exported. 2 events are waiting');
    expect(seen.current!.text).not.toContain('Last error');
    expect(seen.off!.text).toContain('Analytics export is switched off. 5 events are waiting in the queue.');
    // PQ-4: the backend's status is what the chip shows.
    expect(seen['engine-unavailable']!.chip).toContain('chip--warning');
  });

  it('the JSONB-copy and secret-envelope conversions are localized, and quarantine counts show when sent (DH3-3)', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      conversions: {
        paused: false,
        jobs: [
          { id: 'kv-json-copy', description: 'BACKEND ENGLISH kv', status: 'running', processed: 5, remaining: null, lastError: null, updatedAt: null, finishedAt: null },
          { id: 'secret-envelope', description: 'BACKEND ENGLISH secret (ADR 1190)', status: 'running', processed: 2, remaining: null, lastError: null, updatedAt: null, finishedAt: null, details: { quarantined: 2, legacySecrets: 1, duplicateCopies: 0, unknownKey: 9 } },
        ],
      },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    expect(text).toContain('Store a JSON copy of each feature-store value');
    expect(text).toContain('Re-encrypt stored credentials in the current format');
    expect(text).toContain('2 credentials could not be converted and were set aside.');
    expect(text).toContain('1 credential is still in the old format.');
    expect(text).not.toContain('duplicate copy');
    expect(text).not.toContain('unknownKey');
  });
});

describe('ADR 1201 — the recovery tier', () => {
  const SMALL_TEAM = {
    tier: 'small-team' as const, declared: false, pitr: false, pitrDeclared: false,
    targets: {
      rpoSeconds: 86400, rtoMinutes: 240, failoverMinutes: null, drillRestoreBudgetMinutes: 120, newestBackupMaxAgeHours: 25,
      backupRetentionDays: 7, pitrLogRetentionDays: null, ha: false, pitr: false, deletionProtection: true,
    },
    observed: { database: 'postgres' as const, profile: 'evaluation' as const },
    limits: ['zone-outage-downtime', 'day-of-writes'],
  };

  it('shows the assumed tier, its targets as durations and its limits, with no success chip', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      recovery: SMALL_TEAM,
      checks: [
        { id: 'recovery-tier', label: 'Recovery tier', status: 'info', code: 'assumed', params: { tier: 'small-team' }, detail: 'BACKEND ENGLISH tier', action: 'BACKEND ENGLISH act' },
        { id: 'backups', label: 'Backups and restore', status: 'unknown', code: 'unobservable-targets', params: { tier: 'small-team', rpoMinutes: 1440, rtoMinutes: 240, drillBudgetMinutes: 120, pitr: 'off' }, detail: 'BACKEND ENGLISH backups', action: 'BACKEND ENGLISH drill' },
      ],
      summary: { ok: 0, attention: 0, unknown: 1, info: 1 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    // UX RT-3 — the tier's name inside a sentence is not the title-case label.
    expect(text).toContain('No recovery tier is declared, so the small team tier is assumed.');
    expect(text).toContain('The small team tier targets losing at most 24 hours of data and serving again within 4 hours.');
    expect(text).toContain('Run scripts/restore-drill.sh --tier small-team --pitr off against a scratch database');
    expect(text).toContain('It fails if the restore takes longer than 2 hours.');
    const section = screen.getByRole('region', { name: 'Recovery tier' });
    expect(section.textContent).toContain('Assumed, not declared');
    expect(section.textContent).not.toContain('Declared');
    expect(section.textContent).toContain('Point-in-time recovery off');
    expect(section.textContent).toContain('24 hours');
    expect(section.textContent).toContain('Restore from backup');
    // UX RT-2 / data RT-7 — the proof line names the full command, and an assumed tier is not "declared".
    expect(section.textContent).toContain('prove them with scripts/restore-drill.sh --tier small-team --pitr off and keep the report.');
    expect(section.textContent).toContain('the targets of the assumed tier');
    expect(section.textContent).not.toContain('targets you declared');
    expect(section.textContent).toContain('7 days');
    expect(section.textContent).toContain('up to a day of writes can be lost');
    expect(section.querySelector('.chip--success')).toBeNull();
  });

  it('ADR 1218 D4 — an operator\'s backup and drill reports are localized, and none shows a success chip', async () => {
    const at = '2026-12-09T04:00:00.000Z';
    getDataHealth.mockResolvedValue({
      ...REPORT,
      recovery: SMALL_TEAM,
      checks: [
        { id: 'backups', label: 'Backups and restore', status: 'info', code: 'reported-fresh', params: { ageHours: 3, maxAgeHours: 25, source: 'gcp', newestBackupAt: at }, detail: 'BACKEND ENGLISH fresh' },
        { id: 'backups', label: 'Backups and restore', status: 'attention', code: 'backup-stale', params: { ageHours: 26, reportAgeHours: 0, maxAgeHours: 25, source: 'gcp', newestBackupAt: at }, detail: 'BACKEND ENGLISH stale', action: 'BACKEND ENGLISH act' },
        { id: 'backups', label: 'Backups and restore', status: 'attention', code: 'report-stale', params: { ageHours: 30, reportAgeHours: 27, maxAgeHours: 25, source: 'compose', newestBackupAt: at }, detail: 'BACKEND ENGLISH report', action: 'BACKEND ENGLISH act' },
        { id: 'restore-drill', label: 'Restore drill', status: 'attention', code: 'drill-overdue', params: { tier: 'small-team', pitr: 'off', drillAt: at, days: 120, overdueDays: 100 }, detail: 'BACKEND ENGLISH overdue', action: 'BACKEND ENGLISH act' },
        { id: 'restore-drill', label: 'Restore drill', status: 'attention', code: 'drill-failed', params: { tier: 'small-team', pitr: 'off', drillAt: at, drillTier: 'small-team' }, detail: 'BACKEND ENGLISH failed', action: 'BACKEND ENGLISH act' },
        { id: 'restore-drill', label: 'Restore drill', status: 'info', code: 'fresh', params: { tier: 'small-team', pitr: 'off', drillAt: at, days: 10, overdueDays: 100 }, detail: 'BACKEND ENGLISH drill fresh' },
        { id: 'restore-drill', label: 'Restore drill', status: 'info', code: 'none-reported', params: { tier: 'production', drillAt: at, overdueDays: 100 }, detail: 'BACKEND ENGLISH none', action: 'BACKEND ENGLISH act' },
      ],
      summary: { ok: 0, attention: 4, unknown: 0, info: 3 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    // ADR 1242 D4 — the drill has its own check and label.
    expect(text).toMatch(/You reported a passing restore drill on .*, 10 days ago\. This is your report: the app did not observe the drill\./);
    expect(text).toContain('No restore drill has been reported. Run one every quarter.');
    expect(text).toContain('Run scripts/restore-drill.sh --tier production --newest-backup and report it with --report-to.');
    expect(text).toMatch(/You reported a backup from .*, 3 hours ago\. That is within the 25 hours your tier allows\. This is your report: the app cannot see backups itself\./);
    expect(text).toMatch(/The newest backup you reported is from .*, 26 hours ago\. Your tier allows at most 25 hours\./);
    expect(text).toContain('No backup report has arrived for 27 hours.');
    expect(text).toContain('Check that the daily scripts/backup-age.sh --pack compose --report-to job still runs.');
    expect(text).toMatch(/The last restore drill you reported was on .*, 120 days ago\. Run one every quarter\./);
    expect(text).toContain('Run scripts/restore-drill.sh --tier small-team --pitr off --newest-backup and report it with --report-to.');
    expect(text).toMatch(/The last restore drill you reported, on .*, failed\./);
    expect(document.querySelector('.chip--success')).toBeNull();
  });

  it('ADR 1242 D7 — the alerting check is localized and the alerts section reads the last pass', async () => {
    const at = '2026-12-17T12:00:00.000Z';
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [
        { id: 'alerting', label: 'Alerting', status: 'unknown', code: 'unobservable', detail: 'BACKEND ENGLISH none', action: 'BACKEND ENGLISH act' },
        { id: 'alerting', label: 'Alerting', status: 'attention', code: 'evaluator-stalled', params: { delivery: 'notifier-home', lastPassAt: at, minutes: 46, intervalMinutes: 15 }, detail: 'BACKEND ENGLISH stalled', action: 'BACKEND ENGLISH act' },
        { id: 'alerting', label: 'Alerting', status: 'info', code: 'declared', params: { delivery: 'gcp-monitoring', intervalMinutes: 15 }, detail: 'BACKEND ENGLISH declared' },
      ],
      summary: { ok: 0, attention: 1, unknown: 1, info: 1 },
      alerts: { lastPassAt: at, intervalMinutes: 15, firing: [{ signal: 'data.secrets.unreadable', alertSeverity: 'page', checkId: 'secret-keys', code: 'unreadable', since: at }] },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    expect(text).toContain('No alert delivery is declared, so nobody is told when a check here needs attention.');
    expect(text).toContain('The last alert pass ran 46 minutes ago; passes are due every 15 minutes.');
    expect(text).toContain('Alerts are declared as delivered by gcp-monitoring. No alert pass has run yet.');
    const section = screen.getByRole('region', { name: 'Alerts' });
    expect(section.textContent).toContain('data.secrets.unreadable');
    expect(section.textContent).toContain('Page');
    expect(document.querySelector('.chip--success')).toBeNull();
    cleanup();

    getDataHealth.mockResolvedValue({ ...REPORT, alerts: { lastPassAt: null, intervalMinutes: 15, firing: [] } });
    await mount();
    expect(screen.queryByRole('region', { name: 'Alerts' })).toBeNull();
    cleanup();

    getDataHealth.mockResolvedValue({ ...REPORT, alerts: { lastPassAt: null, intervalMinutes: 15, firing: [], instance: { evaluatedAt: null, firing: [] } } });
    await mount();
    expect(screen.queryByRole('region', { name: 'Alerts' })).toBeNull();
  });

  it('ADR 1242 P5 — tested and test-stale are localized and say whose report it is', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [
        { id: 'alerting', label: 'Alerting', status: 'info', code: 'tested', params: { delivery: 'gcp-monitoring', intervalMinutes: 15, testedAt: '2026-12-10T12:00:00.000Z', days: 7, pageSeconds: 42, ticketSeconds: 310 }, detail: 'BACKEND ENGLISH tested' },
        { id: 'alerting', label: 'Alerting', status: 'attention', code: 'test-stale', params: { delivery: 'gcp-monitoring', intervalMinutes: 15, testedAt: '2026-08-01T12:00:00.000Z', days: 138, pageSeconds: 5, ticketSeconds: 5 }, detail: 'BACKEND ENGLISH stale', action: 'BACKEND ENGLISH act' },
      ],
      summary: { ok: 0, attention: 1, unknown: 0, info: 1 },
    });
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('BACKEND ENGLISH');
    expect(text).toContain('Someone reported receiving both test alerts 7 days ago (the page after 42 s, the ticket after 310 s). This is their report: the app has not seen an alert arrive.');
    expect(text).toContain('The last test alerts were reported received 138 days ago; a test is due every quarter.');
    expect(text).toContain('Run scripts/alert-test.sh, then report when each alert arrived.');
  });

  it('ADR 1242 P1c — the serving instance\'s own alerts show even before an install pass', async () => {
    const at = '2026-12-17T12:00:00.000Z';
    getDataHealth.mockResolvedValue({
      ...REPORT,
      alerts: {
        lastPassAt: null, intervalMinutes: 15, firing: [],
        instance: { evaluatedAt: at, firing: [{ signal: 'data.tenant.context-latched', alertSeverity: 'page', checkId: 'tenant-context', code: 'latched-off', since: at }] },
      },
    });
    await mount();
    const section = screen.getByRole('region', { name: 'Alerts' });
    expect(section.textContent).toContain('This server instance');
    expect(section.textContent).toContain('data.tenant.context-latched');
    expect(section.textContent).toContain('Page');
    expect(section.textContent).not.toContain('Last alert pass');
    expect(section.querySelector('.chip--success')).toBeNull();
  });

  it('a declared production tier shows failover and minutes; evaluation shows no targets', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      recovery: {
        ...SMALL_TEAM, tier: 'production', declared: true, pitr: true, limits: [],
        targets: { ...SMALL_TEAM.targets, rpoSeconds: 300, rtoMinutes: 60, failoverMinutes: null, drillRestoreBudgetMinutes: 30, backupRetentionDays: 30, ha: true, pitr: true },
      },
    });
    await mount();
    let section = screen.getByRole('region', { name: 'Recovery tier' });
    expect(section.textContent).toContain('Declared');
    expect(section.textContent).toContain('5 minutes');
    expect(section.textContent).toContain('1 hour');
    // RT-4 — ADR 1201 D2: "minutes", no invented figure.
    expect(section.textContent).toContain('Automatic, in minutes');
    expect(section.textContent).not.toContain('Fails over in about');
    expect(section.textContent).toContain('Prove them with scripts/restore-drill.sh --tier production and keep the report.');
    expect(section.textContent).not.toContain('Point-in-time recovery');
    expect(section.textContent).not.toContain('What this tier does not give you');
    cleanup();

    getDataHealth.mockResolvedValue({ ...REPORT, recovery: { ...SMALL_TEAM, tier: 'evaluation', targets: null, limits: ['no-backup-assumed', 'no-targets', 'a-limit-this-ui-predates'] } });
    await mount();
    section = screen.getByRole('region', { name: 'Recovery tier' });
    // UX RT-4 — the limits list already says no target is promised: once, not three times.
    expect(section.textContent).not.toContain('The evaluation tier has no recovery targets.');
    expect(section.textContent).toContain('No recovery target is promised');
    expect(section.textContent).toContain('No backup is assumed.');
    expect(section.textContent).not.toContain('Prove them');
    expect(section.textContent).not.toContain('a-limit-this-ui-predates');
    expect(section.textContent).not.toContain('Most data you can lose');
  });

  it('UX RT-1 — an evaluation install on Postgres is told to declare a tier, not to use Postgres', async () => {
    const evalCheck = (database: string): DataHealthReport['checks'][number] => ({
      id: 'recovery-tier', label: 'Recovery tier', status: 'info', code: 'evaluation', params: { declared: 'yes', database }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH',
    });
    getDataHealth.mockResolvedValue({ ...REPORT, checks: [evalCheck('postgres')], summary: { ok: 0, attention: 0, unknown: 0, info: 1 } });
    await mount();
    let text = document.body.textContent ?? '';
    expect(text).toContain('Declare OPENWOP_RECOVERY_TIER=small-team (daily backups, no extra spend) or production.');
    expect(text).not.toContain('use Postgres');
    cleanup();
    getDataHealth.mockResolvedValue({ ...REPORT, checks: [evalCheck('sqlite')], summary: { ok: 0, attention: 0, unknown: 0, info: 1 } });
    await mount();
    text = document.body.textContent ?? '';
    expect(text).toContain('use Postgres with daily backups');
  });

  it('an older backend with no recovery block renders no recovery section', async () => {
    getDataHealth.mockResolvedValue(REPORT);
    await mount();
    expect(screen.queryByRole('region', { name: 'Recovery tier' })).toBeNull();
  });
  it('ADR 1221 P6 — storage-growth renders localized, names the over-budget namespaces, and never the backend English', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{
        id: 'storage-growth', label: 'x', status: 'info', code: 'over-budget',
        params: { day: '2026-12-01', namespaces: 40, rows: 1000, bytes: 5000, provisional: true, over: 2 },
        overBudget: [
          { namespace: 'chat:scratch', class: 'scratch', rows: 200_000, bytes: 1, rule: 'rows' },
          { namespace: 'audit:events', class: 'event', rows: 1, bytes: 2_000_000_000, rule: 'bytes' },
        ],
        detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH',
      }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    let text = document.body.textContent ?? '';
    expect(text).toContain('2 namespaces are over their retention class\'s budget on 2026-12-01');
    expect(text).toContain('chat:scratch');
    expect(text).toContain('audit:events');
    expect(text).not.toContain('BACKEND ENGLISH');
    cleanup();
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{ id: 'storage-growth', label: 'x', status: 'unknown', code: 'unmeasured', params: { reason: 'timeout', day: '2026-12-01' }, detail: 'BACKEND ENGLISH', action: 'x' }],
      summary: { ok: 0, attention: 0, unknown: 1, info: 0 },
    });
    await mount();
    text = document.body.textContent ?? '';
    expect(text).toContain('The namespace measurement on 2026-12-01 did not finish, so that day has no counts.');
    expect(text).not.toContain('BACKEND ENGLISH');
  });
  it('ADR 1226 D6 — run-cost renders localized: mismatch with its amount, clean with its count', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{ id: 'run-cost', label: 'x', status: 'attention', code: 'mismatch', params: { day: '2026-12-22', compared: 40, mismatches: 3, maxDiffUsd: 0.25 }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' }],
      summary: { ok: 0, attention: 1, unknown: 0, info: 0 },
    });
    await mount();
    let text = document.body.textContent ?? '';
    expect(text).toContain('On 2026-12-22, 3 of 40 run costs checked differ from the spend recorded in their events, by up to $0.250000.');
    expect(text).toContain('Nothing was changed.');
    expect(text).not.toContain('BACKEND ENGLISH');
    cleanup();
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{ id: 'run-cost', label: 'x', status: 'ok', code: 'clean', params: { day: '2026-12-22', compared: 1 }, detail: 'BACKEND ENGLISH' }],
      summary: { ok: 1, attention: 0, unknown: 0, info: 0 },
    });
    await mount();
    text = document.body.textContent ?? '';
    expect(text).toContain('On 2026-12-22, the 1 run cost checked matches the spend recorded in its events.');
    expect(text).not.toContain('BACKEND ENGLISH');
  });
  it('ADR 1223 P5 — lock-fence renders localized: none, and refused with its count', async () => {
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{ id: 'lock-fence', label: 'x', status: 'ok', code: 'none', detail: 'BACKEND ENGLISH' }],
      summary: { ok: 1, attention: 0, unknown: 0, info: 0 },
    });
    await mount();
    let text = document.body.textContent ?? '';
    expect(text).toContain('No write has been refused by the tenant operation lock on this server since it started.');
    expect(text).not.toContain('BACKEND ENGLISH');
    cleanup();
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [{ id: 'lock-fence', label: 'x', status: 'info', code: 'refused', params: { refused: 2 }, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' }],
      summary: { ok: 0, attention: 0, unknown: 0, info: 1 },
    });
    await mount();
    text = document.body.textContent ?? '';
    expect(text).toContain('2 writes on this server were refused because their tenant operation lock had passed to another holder.');
    expect(text).toContain('Run again the operation that failed with merge_lock_lost.');
    expect(text).not.toContain('BACKEND ENGLISH');
  });
});

describe('ADR 1227 D7 — the subject-rights check', () => {
  it('renders every code localized from its params, never the backend English', async () => {
    const cases: Array<[string, 'ok' | 'attention' | 'info' | 'unknown', Record<string, number>, string[]]> = [
      ['clean', 'ok', { uncovered: 0, overdue: 0, dueSoon: 0, tenantOnly: 0 }, ['Every eraser has an exporter, and no data subject request is past day 20.']],
      ['tenant-only', 'info', { uncovered: 0, overdue: 0, dueSoon: 0, tenantOnly: 39 }, ['39 stores hold personal data that is removed only when the workspace is deleted.']],
      ['uncovered', 'attention', { uncovered: 1, overdue: 0, dueSoon: 0, tenantOnly: 39 }, ['1 eraser has no exporter', 'data subject-rights uncovered']],
      ['requests-due', 'attention', { uncovered: 0, overdue: 2, dueSoon: 1, tenantOnly: 39 }, ['2 data subject requests are past their due date.', '1 is past day 20.', 'data subject-rights requests-due']],
      ['unreadable', 'unknown', {}, ['The eraser and exporter registries or the request log could not be read.']],
    ];
    for (const [code, status, params, expected] of cases) {
      cleanup();
      getDataHealth.mockResolvedValue({
        ...REPORT,
        checks: [{ id: 'subject-rights', label: 'x', status, code, params, detail: 'BACKEND ENGLISH', action: 'BACKEND ENGLISH' }],
        summary: { ok: 0, attention: 0, unknown: 0, info: 0 },
      });
      await mount();
      const text = document.body.textContent ?? '';
      for (const e of expected) expect(text, code).toContain(e);
      expect(text, code).not.toContain('BACKEND ENGLISH');
    }
  });
});

describe('ADR 1217 D6 — the shell banner (P9)', () => {
  const NON_SUPER: EffectiveAccess = { roles: ['owner'], scopes: ['workspace:write'], basis: 'tenant-owner', superadmin: false };
  const mountBanner = async (): Promise<void> => {
    render(<MemoryRouter><DataHealthBanner /></MemoryRouter>);
    await act(async () => {});
  };
  const banner = (): HTMLElement | null => document.querySelector('[data-testid="data-health-banner"]');
  beforeEach(() => { try { sessionStorage.clear(); } catch { /* jsdom always has it */ } });

  it('shows on one attention check, with the count, linking to /data-health', async () => {
    getDataHealth.mockResolvedValue(REPORT);
    await mountBanner();
    expect(getDataHealth).toHaveBeenCalledWith(false);
    expect(banner()?.textContent).toContain('1 thing on this install needs an operator.');
    expect(banner()?.querySelector('a')?.getAttribute('href')).toBe('/data-health');
  });

  it('stays hidden when only info and unknown checks remain', async () => {
    getDataHealth.mockResolvedValue({ ...REPORT, checks: REPORT.checks.filter((c) => c.status !== 'attention') });
    await mountBanner();
    expect(banner()).toBeNull();
  });

  it('makes no request for a non-superadmin, and none before access resolves', async () => {
    useEffectiveAccessState.mockReturnValue({ access: NON_SUPER, resolved: true, failed: false, retry: vi.fn() });
    await mountBanner();
    cleanup();
    useEffectiveAccessState.mockReturnValue({ access: SUPERADMIN, resolved: false, failed: false, retry: vi.fn() });
    await mountBanner();
    expect(getDataHealth).not.toHaveBeenCalled();
    expect(banner()).toBeNull();
  });

  it('stays hidden when the operator turned it off (banner: false)', async () => {
    getDataHealth.mockResolvedValue({ ...REPORT, banner: false });
    await mountBanner();
    expect(banner()).toBeNull();
  });

  it('a dismissal holds for the same codes and shows again when the code set changes', async () => {
    getDataHealth.mockResolvedValue(REPORT);
    await mountBanner();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(banner()).toBeNull();
    cleanup();
    await mountBanner();
    expect(banner()).toBeNull();
    cleanup();
    getDataHealth.mockResolvedValue({
      ...REPORT,
      checks: [...REPORT.checks, { id: 'object-store', label: 'Media', status: 'attention', code: 'missing', detail: 'x' }],
    });
    await mountBanner();
    expect(banner()?.textContent).toContain('2 things on this install need an operator.');
  });
});

/* ── ADR 1221 D6 / P5 — the Data retention page ─────────────────────────────── */
describe('data retention page (ADR 1221 P5)', () => {
  const HOUR = 3600_000;
  const view = (reportAgeHours: number | null, over: Partial<RetentionView> = {}): RetentionView => ({
    paused: false,
    report: reportAgeHours === null ? null : { generatedAt: new Date(Date.now() - reportAgeHours * HOUR).toISOString(), holdsUnreadable: false },
    firstReportAt: null,
    minReportDays: 14,
    wouldDelete: reportAgeHours === null ? {} : { scratch: 1200, event: 0, operational: 3 },
    confirmations: {},
    namespaces: [
      { namespace: 'chat:draft', class: 'scratch', windowMs: 24 * HOUR, expired: 1200, heldKept: 2, total: 1500, confirmed: false, newSinceConfirmed: false, auto: null, keep: false },
      { namespace: 'crm:note-log', class: 'operational', windowMs: 90 * 24 * HOUR, expired: 3, heldKept: 0, total: 40, confirmed: false, newSinceConfirmed: false, auto: null, keep: false },
    ],
    ...over,
  });
  const mountRetention = async (): Promise<void> => {
    render(<MemoryRouter><DataRetentionPage /></MemoryRouter>);
    await act(async () => {});
  };
  const confirmButtons = (): HTMLButtonElement[] => screen.getAllByRole('button', { name: 'Confirm' }) as HTMLButtonElement[];

  it('confirm is disabled without a fresh report, and the reason is shown', async () => {
    getRetention.mockResolvedValue(view(30));
    await mountRetention();
    expect(confirmButtons().every((b) => b.disabled)).toBe(true);
    expect(document.body.textContent).toContain('The report is more than 24 hours old.');
    cleanup();
    getRetention.mockResolvedValue(view(null));
    await mountRetention();
    expect(confirmButtons().every((b) => b.disabled)).toBe(true);
    expect(document.body.textContent).toContain('No report yet');
    expect(confirmBlockedReason(view(2, { report: { generatedAt: new Date().toISOString(), holdsUnreadable: true } }), 'scratch', Date.now())).toBe('holds');
    expect(confirmBlockedReason(view(2, { namespaces: [{ ...view(2).namespaces[0]!, expired: null }] }), 'scratch', Date.now())).toBe('uncounted');
  });

  it('a fresh report enables confirm; the dialog names the count and sends exactly it; a 409 stays in the dialog', async () => {
    getRetention.mockResolvedValue(view(2));
    confirmRetentionClass.mockRejectedValueOnce(new DataHealthRequestError('The report has changed since you read it.', 409));
    await mountRetention();
    const scratch = confirmButtons()[0]!;
    expect(scratch.disabled).toBe(false);
    fireEvent.click(scratch);
    await act(async () => {});
    expect(document.body.textContent).toContain('Confirm the Scratch class?');
    expect(document.body.textContent).toContain('delete 1,200 rows past their window');
    const dialogConfirm = screen.getAllByRole('button', { name: 'Confirm' }).at(-1)!;
    fireEvent.click(dialogConfirm);
    await act(async () => {});
    expect(confirmRetentionClass).toHaveBeenCalledWith('scratch', 1200);
    expect(document.body.textContent).toContain('The report has changed since you read it.');
  });

  it('a non-superadmin gets the denied card, not the tables', async () => {
    getRetention.mockRejectedValue(new DataHealthRequestError('superadmin only', 403));
    await mountRetention();
    expect(document.body.textContent).toContain('Superadmins only');
    expect(screen.queryAllByRole('button', { name: 'Confirm' })).toHaveLength(0);
  });
});
