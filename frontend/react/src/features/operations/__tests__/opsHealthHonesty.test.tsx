/**
 * UX_UPGRADE-operations P1 — a health console must not report what it failed to read.
 *
 * UX-OPS-1: `load()` did `Promise.all([getHealthSummary(), getDlqSummary()])`.
 * These are two INDEPENDENT reads, so either one poisoned the other:
 *   • DLQ 500s while health is fine → the catch runs, `health` is never set, and
 *     the Health panel renders `StateCard loading` FOREVER. A health console
 *     stuck on "loading" is a lie about its own state.
 *   • DLQ 403s for a tenant admin who CAN read health → `operatorOnly` was
 *     global, so BOTH panels claimed operator-only. The file header promises a
 *     non-superadmin sees "the honest operator-only notice, not a broken panel";
 *     over-applying it to a panel they may read is its own dishonesty.
 *   • Worst: a failed DLQ read must never fall through to `dlqEmpty` — an unread
 *     queue reported as an empty queue is this whole bug class in one line.
 *
 * UX-OPS-2: `checks.managedProviders` was typed `unknown` and dropped. The
 * backend surfaces it deliberately — routes/health.ts says an unconfigured
 * managed provider "used to be invisible until a user ran a workflow" — and it is
 * frequently the ONLY explanation for `degraded` while storage and config are ok.
 *
 * Every panel asserts BOTH arms: the failure says failed, and a genuine
 * empty/healthy answer still says empty/healthy.
 *
 * w52: fetch-free — the outbox, Kanban delivery, and SLO reads are mocked
 * too (they used to fetch live, hence a live-fetch allowlist line); the
 * "genuinely empty queue" arm now asserts the empty state itself (deleting it
 * was invisible in round 1); the 403 arm asserts EXACTLY one operator-only card.
 *
 * w117: every case waits for a SETTLE signal no probe touches (the outbox panel,
 * read in the same `allSettled` batch, or a refresh's own new outbox count) and
 * then asserts exact counts, so a sabotage reds on a value, not on a lookup that
 * times out. The shell live region is reset per case (module-level state). The
 * one exception is the spoken stale state, which is written by an effect after
 * commit and is read with `waitFor` on the region itself.
 * Sabotage that turns it red (w117 probes): dropping either stale Notice or its
 * `announce`, rendering a cold failure as loading, discarding the last-known
 * health on a failed refresh, a DLQ 403 or failure leaking into the health panel,
 * a provider chip without its ok/failed word, an empty provider row, a missing
 * web-search check shown as "not configured", the three web-search words swapped,
 * the source lane dropped, and a danger web-search chip.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { GlobalLiveRegion, announce } from '../../../ui/announce.js';

type Client = typeof import('../../../client/operationsClient.js');
const api = vi.hoisted(() => ({
  getHealthSummary: vi.fn<Client['getHealthSummary']>(), getDlqSummary: vi.fn<Client['getDlqSummary']>(),
  getOutboxSummary: vi.fn<Client['getOutboxSummary']>(), getKanbanWorkItemDeliverySummary: vi.fn<Client['getKanbanWorkItemDeliverySummary']>(), getSloSummary: vi.fn<Client['getSloSummary']>(),
  getAdmissionSummary: vi.fn<Client['getAdmissionSummary']>(),
  replayDlqMessage: vi.fn<Client['replayDlqMessage']>(),
  getWebhookSummary: vi.fn<Client['getWebhookSummary']>(),
  keepWebhook: vi.fn<Client['keepWebhook']>(), deleteWebhook: vi.fn<Client['deleteWebhook']>(),
}));
const confirmMock = vi.hoisted(() => vi.fn<(o: { title: string }) => Promise<boolean>>());
vi.mock('../../../ui/confirm.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), confirm: confirmMock }));
vi.mock('../../../client/accessClient.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), listOrgs: vi.fn(async () => []) }));
vi.mock('../../../client/operationsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});

import { OperationsHubPage } from '../OperationsHubPage.js';
import { OperationsWebhooksPage } from '../OperationsWebhooksPage.js';
import { OperationsRequestError, type AdmissionSummary, type DlqSummary, type HealthSummary, type KanbanWorkItemDeliverySummary, type OutboxSummary, type SloSummary } from '../../../client/operationsClient.js';
import { messages as en } from '../i18n/en.js';

const HEALTH: HealthSummary = {
  status: 'ready', version: '1.0.0',
  checks: { config: { ok: true }, storage: { ok: true } },
  sse: { totalStreams: 0, keys: 0, max: 10, top: [] },
  rateLimits: { ipReqsPerMin: 60, sessionRunsPerMin: 1, sessionRunsPerDay: 1, sessionConcurrent: 1, ipRunsPerDay: 1, mcpPrincipalReqsPerMin: 1 },
  daemon: {}, perInstance: false, fetchedAt: '2026-07-25T00:00:00Z',
};
const DLQ: DlqSummary = { subjects: [], backend: 'durable', perInstance: false, pointInTime: true, fetchedAt: '2026-07-25T00:00:00Z' };
const OUTBOX: OutboxSummary = {
  counts: { pending: 0, dead: 0 }, oldestPendingCreatedAt: null, oldestPendingAgeS: null,
  dead: [], deadSample: { limit: 20, truncated: false }, perInstance: false, fetchedAt: '2026-07-25T00:00:00Z',
};
const KANBAN_DELIVERY: KanbanWorkItemDeliverySummary = {
  queue: { pending: 0, claimed: 0, delivered: 0, deadLettered: 0, oldestPendingCreatedAt: null, oldestPendingAgeS: null },
  outcomes: { started: 0, 'not-eligible': 0, deferred: 0, 'workflow-unresolved': 0, retried: 0, 'dead-lettered': 0 },
  window: { startsAt: '2026-07-24T00:00:00Z', endsAt: '2026-07-25T00:00:00Z' }, perInstance: false, fetchedAt: '2026-07-25T00:00:00Z',
};
const SLO: SloSummary = {
  source: 'local-scrape',
  window: { kind: 'process_uptime', startedAt: '2026-07-25T00:00:00Z', seconds: 3600 },
  perInstance: true,
  series: { count: 1, limit: 20_000, overflowed: false },
  rows: [],
  alerts: [],
  runbookDoc: 'docs/runbooks/slo-alerts.md',
  fetchedAt: '2026-07-25T00:00:00Z',
};

/** The hub renders <Link>s, so it needs a Router in scope. */
function renderHub(): void {
  render(
    <MemoryRouter>
      <GlobalLiveRegion />
      <div data-testid="page"><OperationsHubPage /></div>
    </MemoryRouter>,
  );
}

/**
 * Page-scoped queries. The stale copy is now BOTH rendered and spoken, so a bare
 * `screen.findByText` matches twice. Keeping the two apart is the point: `page()`
 * proves what is on screen, `spoken()` proves what a screen reader hears.
 */
function page(): ReturnType<typeof within> {
  return within(screen.getByTestId('page'));
}

/** The app-shell polite live region — what a screen reader actually hears. */
function spoken(): string {
  return document.querySelector('[data-owp-live="polite"]')?.textContent ?? '';
}

/** One hub panel, found by its heading, so a count cannot include a neighbour. */
function section(heading: string): ReturnType<typeof within> {
  return within(page().getByRole('heading', { name: heading }).closest('section') as HTMLElement);
}

// ADR 0987 D6 — the hub's sixth read. Answered here so this file's panels stay the
// ones under test, and no live fetch leaves the test (ADR 0661).
const ADMISSION: AdmissionSummary = {
  profile: 'evaluation', families: [], holding: { count: 0, atLeast: false, limit: 1000 },
  concurrencyRefusals: {}, windowUnavailable: 0, perInstance: true, fetchedAt: '2026-10-31T00:00:00Z',
};

/**
 * The hub's reads settle in ONE `allSettled` batch, so once the outbox panel
 * (never a probe target here) shows its answer, every panel shows its final state.
 */
async function settled(): Promise<void> {
  await page().findByText(en.outboxHealthy);
}

/** Click Refresh and wait until THAT load landed: the outbox answers a new count. */
async function refreshAndSettle(): Promise<void> {
  api.getOutboxSummary.mockResolvedValue({ ...OUTBOX, counts: { pending: 4, dead: 0 } });
  fireEvent.click(screen.getByRole('button', { name: en.refresh }));
  await page().findByText('4 waiting to start');
}

/** The web-search chip, found by its fixed prefix. */
function webSearchChip(): HTMLElement {
  return page().getByText(new RegExp(`^${en.checkWebSearch} · `));
}

beforeEach(() => {
  vi.clearAllMocks();
  // The shell live region is module-level: a previous case's stale announcement
  // would otherwise be read by the next case's "not yet spoken" check.
  announce('');
  api.getHealthSummary.mockResolvedValue(HEALTH);
  api.getDlqSummary.mockResolvedValue(DLQ);
  api.getOutboxSummary.mockResolvedValue(OUTBOX);
  api.getKanbanWorkItemDeliverySummary.mockResolvedValue(KANBAN_DELIVERY);
  api.getSloSummary.mockResolvedValue(SLO);
  api.getAdmissionSummary.mockResolvedValue(ADMISSION);
});
afterEach(cleanup);

describe('DATA-OPS-STALE — a failed REFRESH must not pass last-known numbers off as live', () => {
  // Found by /grade-data. The `xFailed && !x` guards above only catch a failure
  // with nothing to show. This page POLLS on an interval and has a Refresh
  // button, so the common case is the other one: a good first load, then a
  // blip. The panel fell through to the data branch and rendered the previous
  // queue depth with no marker at all — an operator reads "2 dead-lettered" as
  // current when the current number is unknown. On a health console that is the
  // same lie as an empty state, better dressed.
  it('marks health as last-known after a refresh fails, without discarding it', async () => {
    renderHub();
    await settled();
    expect(page().getAllByText(/v1\.0\.0/)).toHaveLength(1);
    expect(page().queryAllByText(en.healthStale)).toHaveLength(0);

    api.getHealthSummary.mockRejectedValue(new Error('health_503'));
    await refreshAndSettle();

    expect(page().queryAllByText(en.healthStale)).toHaveLength(1);
    // The numbers STAY. Replacing them with a failure card would be dishonest in
    // the other direction — it discards the most recent truth we actually hold.
    expect(page().queryAllByText(/v1\.0\.0/)).toHaveLength(1);
    expect(page().queryByText(en.healthUnavailableTitle)).toBeNull();
  });

  it('marks the DLQ as last-known after a refresh fails', async () => {
    api.getDlqSummary.mockResolvedValue({ ...DLQ, subjects: [{ subject: 's1', depth: 2, tenantId: 't1', reasons: ['boom'], messageIds: ['m1'] }] });
    renderHub();
    await settled();
    expect(page().getAllByText('s1')).toHaveLength(1);
    expect(page().queryAllByText(en.dlqStale)).toHaveLength(0);

    api.getDlqSummary.mockRejectedValue(new Error('dlq_503'));
    await refreshAndSettle();

    expect(page().queryAllByText(en.dlqStale)).toHaveLength(1);
    expect(page().queryAllByText('s1')).toHaveLength(1);
    expect(page().queryByText(en.dlqUnavailableTitle)).toBeNull();
  });

  it('SPEAKS the stale state — the banner is invisible to a screen reader', async () => {
    // Found by /grade-data, and it is the sharpest gap in the whole effort: on the
    // stale path the numbers render and look completely normal, so the ONLY
    // signal is a warning banner. A user who cannot see it is left reading a
    // stale queue depth as current — the original defect, wearing the fix.
    renderHub();
    await settled();
    expect(spoken()).not.toContain(en.healthStale);

    api.getHealthSummary.mockRejectedValue(new Error('health_503'));
    await refreshAndSettle();

    // The region is written by the Notice's effect after commit (wave 43): wait
    // for the region itself, not for the banner.
    await waitFor(() => expect(spoken()).toContain(en.healthStale));
  });

  it('a FIRST-LOAD failure shows the failure card and NO stale marker', async () => {
    // The other arm. "Stale" claims we hold a previous answer; on a cold failure
    // we hold nothing, and saying "last known" would invent one.
    api.getHealthSummary.mockRejectedValue(new Error('health_500'));
    renderHub();
    await settled();

    expect(page().queryAllByText(en.healthUnavailableTitle)).toHaveLength(1);
    expect(page().queryByText(en.healthStale)).toBeNull();
  });
});

describe('UX-OPS-1 — one read failing never speaks for the other panel', () => {
  it('DLQ FAILS: the DLQ panel says unavailable and NEVER says the queue is empty', async () => {
    api.getDlqSummary.mockRejectedValue(new Error('dlq_500'));
    renderHub();
    await settled();
    expect(page().queryAllByText(en.dlqUnavailableTitle)).toHaveLength(1);
    // The claim that would send an operator home happy.
    expect(page().queryByText(en.dlqEmpty)).toBeNull();
  });

  it('DLQ FAILS: the Health panel still renders the health it DID read', async () => {
    // Before the fix this panel span forever on `StateCard loading`.
    api.getDlqSummary.mockRejectedValue(new Error('dlq_500'));
    renderHub();
    await settled();
    expect(page().queryByText(en.healthUnavailableTitle)).toBeNull();
    expect(page().queryAllByText(/v1\.0\.0/)).toHaveLength(1);
  });

  it('DLQ 403 ONLY: health is not claimed operator-only', async () => {
    api.getDlqSummary.mockRejectedValue(new OperationsRequestError('forbidden', 403));
    renderHub();
    await settled();
    expect(page().queryAllByText(/v1\.0\.0/)).toHaveLength(1); // health rendered
    // Exactly one operator-only card — the DLQ one, not both panels.
    expect(page().queryAllByText(en.operatorOnlyTitle)).toHaveLength(1);
    expect(section(en.dlqHeading).queryAllByText(en.operatorOnlyTitle)).toHaveLength(1);
    expect(page().queryByText(en.healthUnavailableTitle)).toBeNull();
  });

  it('BOTH OK + genuinely empty queue: the real empty state still renders', async () => {
    // The other arm. Without it, "always say unavailable" would pass the tests
    // above while destroying the accurate all-clear an operator relies on.
    renderHub();
    await settled();
    expect(page().queryAllByText(/v1\.0\.0/)).toHaveLength(1);
    expect(page().queryByText(en.dlqUnavailableTitle)).toBeNull();
    expect(page().queryByText(en.healthUnavailableTitle)).toBeNull();
    // The accurate all-clear itself — not merely the absence of a failure.
    expect(page().queryAllByText(en.dlqEmpty)).toHaveLength(1);
  });

  it('HEALTH FAILS: says unavailable rather than spinning, and does not claim degraded', async () => {
    api.getHealthSummary.mockRejectedValue(new Error('health_500'));
    renderHub();
    await settled();
    expect(page().queryAllByText(en.healthUnavailableTitle)).toHaveLength(1);
    // Assert the CLAIM, not the word. This used to be `queryByText(/Degraded/i)`,
    // which broke the moment the failure copy started saying "unknown rather than
    // degraded" — an honest sentence that mentions the word in order to deny it.
    // The claim is the status chip in the health card, so match that chip's exact
    // catalog string. A test that forbids a WORD forbids explaining yourself; a
    // test that forbids the CLAIM is the one worth having.
    expect(page().queryByText(en.statusDegraded)).toBeNull();
    expect(page().queryByText(en.statusReady)).toBeNull();
  });
});

describe('UX-OPS-2 — the server-computed provider block is rendered, not dropped', () => {
  const providerChips = (): HTMLElement[] => page().queryAllByText(/^(anthropic|openai) · /);

  it('shows a per-provider readiness chip when the server sends one', async () => {
    api.getHealthSummary.mockResolvedValue({
      ...HEALTH,
      status: 'degraded' as const,
      checks: {
        ...HEALTH.checks,
        managedProviders: [
          { providerId: 'anthropic', ready: true },
          { providerId: 'openai', ready: false, detail: 'no dispatch target configured' },
        ],
      },
    });
    renderHub();
    await settled();
    // The explanation for `degraded` that used to be discarded — each provider
    // with its readiness as a WORD (WCAG 1.4.1), not colour alone.
    expect(providerChips().map((c) => c.textContent)).toEqual([`anthropic · ${en.checkOk}`, `openai · ${en.checkFailed}`]);
    expect(providerChips().map((c) => c.className)).toEqual(['chip chip--success', 'chip chip--danger']);
  });

  it('renders no provider row when the server omits the block', async () => {
    // The other arm — an older host without the block must not gain an empty row.
    renderHub();
    await settled();
    expect(providerChips()).toHaveLength(0);
    // The health card holds exactly one paragraph: the checks row. An empty
    // provider row would be a second.
    const card = page().getByText(/v1\.0\.0/).closest('article');
    expect(card?.querySelectorAll('p')).toHaveLength(1);
  });
});

describe('UX-OPS-3 — the web-search check is three-valued, and "unknown" is not "no"', () => {
  // Same family as UX-OPS-2 directly above: a check the server computes on purpose
  // and the console must not drop. The reason it exists at all is that an operator
  // who set the Vault key had no way to confirm it landed except running a research
  // workflow and reading `engine: 'demo'` off a run event.
  //
  // The reason it is THREE-valued: the backend probe wraps the vault read in a
  // try/catch so it cannot 500 an unauthenticated endpoint. Rendering a caught
  // failure as "not configured" would tell an operator who HAD set the key that
  // they had not — which is precisely the false negative this surface removes.

  it('says configured, and names which lane the key came from', async () => {
    api.getHealthSummary.mockResolvedValue({
      ...HEALTH,
      checks: { ...HEALTH.checks, webSearch: { configured: true, source: 'host-vault' as const } },
    });
    renderHub();
    await settled();
    expect(webSearchChip().textContent).toBe('web search · configured (host-vault)');
  });

  it('says NOT configured when the probe answered cleanly and found nothing', async () => {
    api.getHealthSummary.mockResolvedValue({
      ...HEALTH,
      checks: { ...HEALTH.checks, webSearch: { configured: false, source: null } },
    });
    renderHub();
    await settled();
    expect(webSearchChip().textContent).toBe(`web search · ${en.webSearchAbsent}`);
  });

  it('says COULD NOT CHECK — never "not configured" — when the vault probe threw', async () => {
    // The load-bearing arm. Collapsing this into the absent case is the bug.
    api.getHealthSummary.mockResolvedValue({
      ...HEALTH,
      checks: {
        ...HEALTH.checks,
        webSearch: { configured: false, source: null, probeError: 'vault unreachable' },
      },
    });
    renderHub();
    await settled();
    expect(
      webSearchChip().textContent,
      'an unreadable vault reported as "not configured" is the false negative this fixes',
    ).toBe(`web search · ${en.webSearchUnknown}`);
  });

  it('never renders the chip as a failure — search is optional and does not gate readiness', async () => {
    api.getHealthSummary.mockResolvedValue({
      ...HEALTH,
      checks: { ...HEALTH.checks, webSearch: { configured: false, source: null } },
    });
    renderHub();
    await settled();
    expect(
      webSearchChip().className,
      'a danger chip would claim a healthy host is broken — the backend deliberately does not gate on this',
    ).not.toContain('danger');
  });

  it('renders no web-search chip when the server omits the block', async () => {
    // Older revisions have no such field. A missing check must not render as a
    // false negative — "we did not ask" is not "there is no key".
    renderHub();
    await settled();
    expect(page().queryAllByText(new RegExp(en.webSearchAbsent))).toHaveLength(0);
    expect(page().queryAllByText(new RegExp(en.checkWebSearch))).toHaveLength(0);
  });
});

describe('OperationsWebhooksPage: a webhook nobody is recorded for', () => {
  it('asks the admin to review it, and says nothing on a webhook with a known registrant', async () => {
    const row = { tenantId: 'ws:x', events: ['run.completed'], counts: { pending: 0, dead: 0, delivered: 1 }, recent: [] };
    api.getWebhookSummary.mockResolvedValue({
      webhooks: [
        { ...row, subscriptionId: 'old', url: 'https://old.example.test/hook', unknownRegistrant: true },
        { ...row, subscriptionId: 'new', url: 'https://new.example.test/hook' },
        { ...row, subscriptionId: 'left', url: 'https://left.example.test/hook', formerRegistrant: true },
      ],
      triggerSubscriptions: [], fetchedAt: '2026-12-23T00:00:00.000Z', crossTenant: false,
    });
    render(<MemoryRouter><OperationsWebhooksPage /></MemoryRouter>);
    const old = (await screen.findByText('https://old.example.test/hook')).closest('article')!;
    const known = screen.getByText('https://new.example.test/hook').closest('article')!;
    const text = 'Registered by an unknown member. Please review it.';
    expect(within(old).getAllByText(text)).toHaveLength(1);
    expect(within(known).queryByText(text)).toBeNull();
    // Someone who has left is named as such, and nothing is asked of the admin.
    const left = screen.getByText('https://left.example.test/hook').closest('article')!;
    expect(within(left).getAllByText('Registered by a former member.')).toHaveLength(1);
    expect(within(left).queryByText(text)).toBeNull();
    expect(within(known).queryByText('Registered by a former member.')).toBeNull();
  });

  it('an admin keeps one, or deletes it after confirming; another workspace\'s row offers neither', async () => {
    const row = { events: ['run.completed'], counts: { pending: 0, dead: 0, delivered: 1 }, recent: [], unknownRegistrant: true as const };
    const mine = { ...row, tenantId: 'ws:x', subscriptionId: 'mine', url: 'https://mine.example.test/hook', canReview: true as const };
    const theirs = { ...row, tenantId: 'ws:y', subscriptionId: 'theirs', url: 'https://theirs.example.test/hook' };
    api.getWebhookSummary.mockResolvedValue({ webhooks: [mine, theirs], triggerSubscriptions: [], fetchedAt: '2026-12-23T00:00:00.000Z', crossTenant: true });
    api.keepWebhook.mockReset().mockResolvedValue(undefined);
    api.deleteWebhook.mockReset().mockResolvedValue(undefined);
    render(<MemoryRouter><OperationsWebhooksPage /></MemoryRouter>);
    const card = (await screen.findByText(mine.url)).closest('article')!;
    const other = screen.getByText(theirs.url).closest('article')!;
    expect(within(other).queryAllByRole('button')).toEqual([]);

    fireEvent.click(within(card).getByRole('button', { name: 'Keep it' }));
    await waitFor(() => expect(api.keepWebhook).toHaveBeenCalledWith('mine'));
    await waitFor(() => expect(within(card).getByRole<HTMLButtonElement>('button', { name: 'Delete' }).disabled).toBe(false));

    confirmMock.mockReset().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(api.deleteWebhook).not.toHaveBeenCalled();
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.deleteWebhook).toHaveBeenCalledWith('ws:x', 'mine'));
  });
});
