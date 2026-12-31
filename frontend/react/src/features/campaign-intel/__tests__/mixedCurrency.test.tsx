/**
 * UX_UPGRADE-campaign-intel — CI-G1 / CI-G2.
 *
 *  - CI-G1: `attribution.currency` collapses "all campaigns agree on USD" and
 *    "the campaigns disagree, here is a neutral default" into the same string.
 *    The page used it to label its org-wide budget / forecast / planner figures,
 *    so an EUR+GBP workspace saw `$` — a currency none of its campaigns use.
 *    There is no FX, so those sums are not in any single currency: the honest
 *    presentation is an unlabelled number plus a note.
 *  - CI-G2: the four reports were fetched with `Promise.all`, so one failing
 *    sub-report blanked ALL FOUR sections behind a single error line.
 *
 * Every failure case asserts the EXACT `sectionsFailed` sentence, so a case
 * cannot pass on a different section's failure. Sabotage (/grade-tests wave 113,
 * `w113g4-mc-*`): reading the label from the currency string instead of the
 * flag, guessing a currency when attribution failed, re-gating on the budget
 * read, dropping the stale-batch guard, or rendering an empty anomaly section
 * each turn a case red.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Anomaly, AttributionReport, BudgetRecommendation, CampaignForecast, CustomerCohortsReport, CustomerCohortsResult, PacingReport } from '../campaignIntelClient.js';

// Typed against the client's return types, so a fixture that drifts fails tsc.
const getBudget = vi.fn<() => Promise<BudgetRecommendation>>();
const getForecast = vi.fn<() => Promise<CampaignForecast[]>>();
const getAttribution = vi.fn<() => Promise<AttributionReport>>();
const getPacing = vi.fn<() => Promise<PacingReport>>();
const getAnomalies = vi.fn<() => Promise<Anomaly[]>>();
const getCustomerCohorts = vi.fn<(...a: unknown[]) => Promise<CustomerCohortsResult>>();

vi.mock('../campaignIntelClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
    getBudget: () => getBudget(),
    getForecast: () => getForecast(),
    getAttribution: () => getAttribution(),
    getPacing: () => getPacing(),
    getAnomalies: () => getAnomalies(),
    planBudget: vi.fn(async () => ({ plan: null })),
    // ADR 0956 D2 — the multi-touch sub-toggle is off by default: the section hides.
    getAttributionModels: vi.fn(async () => { throw new (actual.FeatureDisabledError as new (m: string) => Error)('not enabled'); }),
    getCampaignRevenue: vi.fn(async () => { throw new (actual.FeatureDisabledError as new (m: string) => Error)('not enabled'); }),
    getReconciliation: vi.fn(async () => { throw new (actual.FeatureDisabledError as new (m: string) => Error)('not enabled'); }),
    getAdMap: vi.fn(async () => { throw new (actual.FeatureDisabledError as new (m: string) => Error)('not enabled'); }),
    // ADR 0952 D3 — the reallocation panel's read (no plans).
    listReallocations: vi.fn(async () => []),
    // ADR 1305 D3 — the saved plans panel's read (none saved).
    listPredictions: vi.fn(async () => ({ predictions: [] })),
    // ADR 1305 D5 — the advice panel's read (nothing to advise).
    getAdvice: vi.fn(async () => ({ items: [], benchmark: { kind: 'none' } })),
    // ADR 0952 D2 — the caps panel's read (no caps).
    listSpendCaps: vi.fn(async () => []),
    // ADR 1343 D3 — the cohorts read; a case below sets its own answer.
    getCustomerCohorts: (...a: unknown[]) => getCustomerCohorts(...a),
  };
});

import { CampaignIntelPage } from '../CampaignIntelPage.js';
import { CustomerCohortsSection } from '../CustomerCohortsSection.js';
import { listOrgs } from '../campaignIntelClient.js';
import i18n from '../../../i18n/index.js';

// R2 CI-SP-11 — full literals, no `as`-casts: a cast fixture missing SSoT
// fields (totalSpend, changePercent, computedAt) meant SSoT drift never failed
// these tests (the incomplete-fixture trap).
const BUDGET: BudgetRecommendation = {
  note: 'Shift spend toward the better performer.',
  totalSpend: 12345,
  projectedRoasGain: 0,
  reallocations: [{ platform: 'google', currentSpend: 12345, suggestedSpend: 20000, changeAmount: 7655, changePercent: 62, reason: 'higher roas', roas: 2.5 }],
};

const attribution = (currency: string, currencyMixed: boolean): AttributionReport => ({
  rows: [], email: [], unattributedConversions: 0,
  currency, currencyMixed, computedAt: '2026-07-01T00:00:00.000Z',
} satisfies AttributionReport);

const view = async (): Promise<void> => {
  render(<MemoryRouter><CampaignIntelPage /></MemoryRouter>);
  await act(async () => {});
  await waitFor(() => expect(screen.getByText(/Shift spend toward/)).toBeTruthy());
};

beforeEach(() => {
  // The org-switch case widens this to two orgs; reset so no case inherits it.
  vi.mocked(listOrgs).mockResolvedValue([{ orgId: 'org-1', name: 'Acme' }]);
  getBudget.mockReset(); getForecast.mockReset(); getAttribution.mockReset(); getPacing.mockReset(); getAnomalies.mockReset().mockResolvedValue([]);
  getBudget.mockResolvedValue(BUDGET);
  getForecast.mockResolvedValue([]);
  getPacing.mockResolvedValue({ rows: [], unplanned: 0, computedAt: '2026-07-01T00:00:00.000Z' } satisfies PacingReport);
  getAttribution.mockResolvedValue(attribution('USD', false));
  getCustomerCohorts.mockReset().mockResolvedValue({ status: 'unavailable', reason: 'commerce_off' });
});
afterEach(cleanup);

describe('CI-G1: org-wide figures never claim a currency the org does not use', () => {
  it('a unanimous currency IS shown on the org-wide figures', async () => {
    getAttribution.mockResolvedValue(attribution('GBP', false));
    await view();
    expect(screen.getByText(/£12,345/)).toBeTruthy();
    expect(screen.queryByText(/more than one currency/i)).toBeNull();
  });

  it('a MIXED org drops the symbol rather than inventing one', async () => {
    getAttribution.mockResolvedValue(attribution('USD', true));
    await view();
    // The number is still there …
    expect(screen.getByText('12,345')).toBeTruthy();
    // … without a currency symbol it cannot justify.
    expect(screen.queryByText(/\$12,345/)).toBeNull();
    expect(screen.queryByText(/£12,345/)).toBeNull();
  });

  it('a MIXED org explains WHY the figures are unlabelled', async () => {
    getAttribution.mockResolvedValue(attribution('USD', true));
    await view();
    expect(screen.getByText(/more than one currency/i)).toBeTruthy();
    expect(screen.getByText(/not converted/i)).toBeTruthy();
    // R2 CI-SP-13 — and that the recommendations compare across currencies too.
    expect(screen.getByText(/across currencies without conversion/i)).toBeTruthy();
  });

  it('a genuinely-USD org still shows $ — the flag, not the string, decides', async () => {
    getAttribution.mockResolvedValue(attribution('USD', false));
    await view();
    // Same `currency` value as the mixed case; only `currencyMixed` differs.
    expect(screen.getByText(/\$12,345/)).toBeTruthy();
  });

  it('an OLDER backend with no flag keeps today\'s labelled behaviour', async () => {
    // `currencyMixed` is optional on the wire type: an older backend omits it.
    const legacy: AttributionReport = {
      rows: [], email: [], unattributedConversions: 0, currency: 'EUR', computedAt: '2026-07-01T00:00:00.000Z',
    };
    getAttribution.mockResolvedValue(legacy);
    await view();
    // Labelled in the report's own currency — not merely "a number is shown".
    expect(screen.getByText(/€12,345/)).toBeTruthy();
    expect(screen.queryByText(/more than one currency/i)).toBeNull();
  });
});

describe('CI-G2: one failing report does not blank the others', () => {
  it('renders the reports that succeeded and names only the one that failed', async () => {
    getAttribution.mockRejectedValue(new Error('attribution store down'));
    render(<MemoryRouter><CampaignIntelPage /></MemoryRouter>);
    await act(async () => {});
    // The budget section still renders — under `Promise.all` this was blank.
    await waitFor(() => expect(screen.getByText(/Shift spend toward/)).toBeTruthy());
    // And the failure is reported specifically — ONLY the failed section.
    expect(screen.getByText('Could not load: Attribution (last-click). The other sections are current.')).toBeTruthy();
  });

  it('no failures ⇒ no error line', async () => {
    await view();
    expect(screen.queryByText(/Could not load/i)).toBeNull();
  });
});

describe('R2 CI-SP-1/4 — the failure legs round 1 never covered', () => {
  const PACING_ROW = {
    campaignId: 'c-1', name: 'Paced campaign', budget: 200, currency: 'GBP', spend: 170,
    spentPct: 85, band: 'warning' as const, projectedMonthlySpend: 2550,
  };

  it('a FAILED budget read no longer hides the sections that succeeded', async () => {
    getBudget.mockRejectedValue(new Error('budget boom'));
    getPacing.mockResolvedValue({ rows: [PACING_ROW], unplanned: 0, computedAt: '2026-07-01T00:00:00.000Z' } satisfies PacingReport);
    render(<MemoryRouter><CampaignIntelPage /></MemoryRouter>);
    await act(async () => {});
    // The old page gated EVERYTHING on `budget === null`, so this state was a
    // perpetual "Analyzing performance…" spinner over three healthy sections.
    // The caps panel lists the campaign in its scope <select> too; the pacing row is the span.
    expect(await screen.findByText('Paced campaign', { selector: 'span' })).toBeTruthy();
    expect(screen.queryByText(/Analyzing performance/i)).toBeNull();
    // The failure is named — and only the failure.
    expect(screen.getByText('Could not load: Budget recommendation. The other sections are current.')).toBeTruthy();
  });

  it('a FAILED attribution read leaves org-wide figures UNLABELLED — never an arbitrary currency', async () => {
    getAttribution.mockRejectedValue(new Error('attribution boom'));
    getPacing.mockResolvedValue({ rows: [PACING_ROW], unplanned: 0, computedAt: '2026-07-01T00:00:00.000Z' } satisfies PacingReport);
    render(<MemoryRouter><CampaignIntelPage /></MemoryRouter>);
    await act(async () => {});
    await screen.findByText(/Shift spend toward/);
    // The mixed flag rides only attribution: its failure used to fall back to
    // pacing.rows[0].currency (an ARBITRARY campaign's GBP here) and re-label
    // the org figures — the exact defect round 1 fixed. Unknown = unlabelled:
    // the EXACT bare number (a regex also matched "£12,345" / "€12,345").
    expect(screen.getByText('12,345')).toBeTruthy();
    expect(screen.queryByText(/£12,345/)).toBeNull();
    expect(screen.queryByText(/\$12,345/)).toBeNull();
  });

  it('ALL reads failing never claims "Not enough data yet"', async () => {
    getBudget.mockRejectedValue(new Error('b'));
    getForecast.mockRejectedValue(new Error('f'));
    getAttribution.mockRejectedValue(new Error('a'));
    getPacing.mockRejectedValue(new Error('p'));
    getAnomalies.mockRejectedValue(new Error('an'));
    render(<MemoryRouter><CampaignIntelPage /></MemoryRouter>);
    await act(async () => {});
    expect(await screen.findByText('Could not load: Budget recommendation, Forecast, Attribution (last-click), Budget pacing, Anomalies. The other sections are current.')).toBeTruthy();
    // Five failed reads are NOT an empty-data assertion.
    expect(screen.queryByText(/Not enough data yet/i)).toBeNull();
  });
});

describe('R2 CI-SP-3 — the localized noteCode path (not just the prose fallback)', () => {
  it('renders the localized shift note with formatted money under the org rule', async () => {
    getBudget.mockResolvedValue({
      ...BUDGET,
      noteCode: 'shift',
      noteParams: { shift: 7655, from: 'meta', to: 'google' },
      note: 'Shift ~7655 from meta to google.',
    });
    getAttribution.mockResolvedValue(attribution('GBP', false));
    render(<MemoryRouter><CampaignIntelPage /></MemoryRouter>);
    await act(async () => {});
    // The localized template, with the amount through the org money rule —
    // never the raw backend prose. CS-012: platform codes show their names.
    expect(await screen.findByText(/Shift about £7,655 from Meta Ads to Google Ads\./)).toBeTruthy();
    expect(screen.queryByText(/Shift ~7655/)).toBeNull();
  });
});

describe('R2 CI-SP-2 — the org-switch race', () => {
  it('the OLD org\'s slower batch never lands under the NEW org', async () => {
    vi.mocked(listOrgs).mockResolvedValue([{ orgId: 'org-1', name: 'Acme' }, { orgId: 'org-2', name: 'Beta' }]);
    // org-1's budget hangs until WE release it — after org-2 has landed.
    let releaseOrg1: (v: BudgetRecommendation) => void = () => {};
    getBudget
      .mockImplementationOnce(() => new Promise<BudgetRecommendation>((res) => { releaseOrg1 = res; }))
      .mockResolvedValueOnce({ ...BUDGET, note: 'ORG TWO NOTE.' });
    render(<MemoryRouter><CampaignIntelPage /></MemoryRouter>);
    await act(async () => {});
    // Switch to org-2 while org-1's batch is still in flight.
    fireEvent.change(screen.getByLabelText(/Organization/i), { target: { value: 'org-2' } });
    await act(async () => {});
    expect(await screen.findByText(/ORG TWO NOTE/)).toBeTruthy();
    // org-1's stale batch resolves LAST — it must not overwrite org-2's data.
    releaseOrg1({ ...BUDGET, note: 'STALE ORG ONE NOTE.' });
    await act(async () => {});
    expect(screen.queryByText(/STALE ORG ONE NOTE/)).toBeNull();
    expect(screen.getByText(/ORG TWO NOTE/)).toBeTruthy();
  });
});

describe('R3 CI-SP-8 remainder — the anomaly detector gets its reader', () => {
  const mountWithOrg = async (): Promise<void> => {
    render(<MemoryRouter><CampaignIntelPage /></MemoryRouter>);
    await act(async () => {});
  };
  it('renders spikes/drops with metric + z', async () => {
    getAnomalies.mockResolvedValue([
      { platform: 'meta', campaignName: 'Spring Push', metric: 'spend', date: '2026-08-12', value: 900, mean: 300, z: 4.2, direction: 'spike' },
      { platform: 'google', campaignName: 'Brand', metric: 'ctr', date: '2026-08-13', value: 0.1, mean: 1.2, z: -3.4, direction: 'drop' },
    ]);
    await mountWithOrg();
    expect(await screen.findByText('Anomalies')).toBeTruthy();
    expect(screen.getByText(/spend spike/)).toBeTruthy();
    expect(screen.getByText(/CTR drop/)).toBeTruthy();
    expect(screen.getByText(/z 4.2/)).toBeTruthy();
  });

  it('a clean scan (no anomalies) renders no section; a FAILED read lands in sectionsFailed', async () => {
    await mountWithOrg(); // beforeEach: []
    // Settle first: while loading the section is absent anyway.
    await screen.findByText(/Shift spend toward/);
    expect(screen.queryByText('Anomalies')).toBeNull();
    cleanup();
    getAnomalies.mockRejectedValue(new Error('boom'));
    await mountWithOrg();
    expect(await screen.findByText('Could not load: Anomalies. The other sections are current.')).toBeTruthy();
    expect(screen.queryByText(/spend spike/)).toBeNull();
  });
});

// Campaign Studio ANL-17 — an attribution figure the platform did not report is shown
// as "not reported", never as 0.
// Sabotage (CampaignIntelPage attribution table): rendering `platformConversions ?? 0`
// reds the first case; dropping the `attributedCpa !== null` guard reds the second.
describe('ANL-17: unreported is not zero in the attribution table', () => {
  const row = (over: Partial<AttributionReport['rows'][number]>): AttributionReport['rows'][number] => ({
    campaignId: 'c1', name: 'Spring launch', joinKey: 'spring', currency: 'USD', spend: 150, revenue: 500,
    platformConversions: 7, webConversions: 3, attributedCpa: 50, reportedRoas: 3.3333, ...over,
  }) as AttributionReport['rows'][number];
  const cells = (): string[] => {
    const tr = screen.getByText('Spring launch').closest('tr');
    if (!tr) throw new Error('no attribution row');
    return [...tr.querySelectorAll('td')].map((td) => td.textContent ?? '');
  };

  it('platform conversions the platform did not report read "Not reported", and a reported 0 reads 0', async () => {
    getAttribution.mockResolvedValue({ ...attribution('USD', false), rows: [row({ platformConversions: null })] });
    await view();
    expect(cells()[2]).toBe('Platform conv.—Not reported'.replace('Platform conv.', i18n.t('campaign-intel:colPlatformConv')));
    cleanup();
    getAttribution.mockResolvedValue({ ...attribution('USD', false), rows: [row({ platformConversions: 0 })] });
    await view();
    expect(cells()[2]).toBe(`${i18n.t('campaign-intel:colPlatformConv')}0`);
  });

  it('a cost per result with nothing to divide is a dash, not $0.00; a real one is money', async () => {
    getAttribution.mockResolvedValue({ ...attribution('USD', false), rows: [row({ attributedCpa: null })] });
    await view();
    const last = cells().at(-1) ?? '';
    expect(last).toContain('—');
    expect(last).not.toContain('$');
    cleanup();
    getAttribution.mockResolvedValue({ ...attribution('USD', false), rows: [row({})] });
    await view();
    expect(cells().at(-1)).toBe(`${i18n.t('campaign-intel:colCpa')}$50`);
  });
});

// ADR 1343 D3/D4 (ANL-12) — the server's cohorts, laid out without arithmetic of its
// own. Red when: two currencies are shown as one sum; a month still running is not
// marked; an average below the floor is shown as a figure; `unknown` is dropped;
// the store being off reads as an empty table; the basis or source is not sent.
describe('ADR 1343 — customers over time', () => {
  const REPORT: CustomerCohortsReport = {
    status: 'ok', basis: 'purchase', timeZone: 'UTC', openMonth: '2026-12', source: null,
    cohorts: [{ cohort: '2026-09', size: 2, retention: [
      { month: 0, active: 1, share: 0.5, open: false }, { month: 1, active: 0, share: 0, open: false },
      { month: 2, active: 1, share: 0.5, open: false }, { month: 3, active: 1, share: 0.5, open: true },
    ], value: [
      { currency: 'EUR', totalMinor: 3000, customers: 1, perCustomerMinor: null },
      { currency: 'USD', totalMinor: 400000, customers: 25, perCustomerMinor: 16000 },
    ] }],
    sources: [
      { source: 'cpc', customers: 20, ltv: [{ months: 3, eligible: 20, value: [{ currency: 'USD', avgMinor: 4000 }] }, { months: 6, eligible: 20, value: [{ currency: 'USD', avgMinor: 4000 }] }, { months: 12, eligible: 0, value: [] }] },
      { source: 'unknown', customers: 19, ltv: [{ months: 3, eligible: 19, value: [{ currency: 'USD', avgMinor: null }] }, { months: 6, eligible: 0, value: [] }, { months: 12, eligible: 0, value: [] }] },
    ],
    coverage: { ordersWithoutContact: 1, customers: 39, customersWithTouch: 3 },
    minCustomersForAverage: 20, note: 'computed_from_data_held_today',
  };
  const t = (k: string, o: Record<string, unknown> = {}) => i18n.t(`campaign-intel:${k}`, o);

  it('each currency is its own figure, the running month says so, and a small cell has no average', async () => {
    getCustomerCohorts.mockResolvedValue(REPORT);
    render(<CustomerCohortsSection orgId="org-1" />);
    const card = await screen.findByTestId('customer-cohorts');
    const values = screen.getAllByTestId('cohort-value').map((v) => v.textContent);
    expect(values).toEqual([`€30.00 · ${t('cohortTooFew', { n: '1' })}`, `$4,000.00 · ${t('cohortPerCustomer', { value: '$160.00' })}`]);
    expect(screen.getAllByTestId('cohort-open')).toHaveLength(1);
    const cells = screen.getAllByTestId('cohort-row')[0]!.querySelectorAll('td');
    expect(cells[5]!.textContent).toContain(t('cohortOpen'));
    expect(cells[4]!.textContent).not.toContain(t('cohortOpen'));
    const ltv = screen.getAllByTestId('ltv-row').map((r) => [...r.querySelectorAll('td')].map((c) => c.textContent));
    expect(ltv[0]!.slice(2)).toEqual([`${t('colLtvAfter', { n: 3 })}$40.00`, `${t('colLtvAfter', { n: 6 })}$40.00`, `${t('colLtvAfter', { n: 12 })}${t('cohortTooFew', { n: '0' })}`]);
    expect(ltv[1]![0]).toBe(`${t('colLtvSource')}${t('cohortSourceUnknown')}`);
    expect(ltv[1]![2]).toBe(`${t('colLtvAfter', { n: 3 })}${t('cohortTooFew', { n: '19' })}`);
    expect(card.textContent).toContain(t('cohortsHeldToday'));
    // The months are in the zone the server says it used, and the line names it.
    expect(screen.getByTestId('cohorts-coverage').textContent).toContain('UTC');
  });

  it('the coverage line names the zone the server answered, not the browser\'s', async () => {
    getCustomerCohorts.mockResolvedValue({ ...REPORT, timeZone: 'Pacific/Auckland' });
    render(<CustomerCohortsSection orgId="org-1" />);
    expect((await screen.findByTestId('cohorts-coverage')).textContent).toContain('Pacific/Auckland');
  });

  it('the store being off is said, not shown as an empty table', async () => {
    render(<CustomerCohortsSection orgId="org-1" />);
    expect((await screen.findByTestId('cohorts-unavailable')).textContent).toContain(t('cohortsUnavailable'));
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('the basis and the source are sent to the server', async () => {
    getCustomerCohorts.mockResolvedValue(REPORT);
    render(<CustomerCohortsSection orgId="org-1" />);
    await screen.findByTestId('customer-cohorts');
    fireEvent.change(screen.getByLabelText(t('cohortBasisLabel')), { target: { value: 'signup' } });
    await waitFor(() => expect(getCustomerCohorts).toHaveBeenLastCalledWith('org-1', expect.objectContaining({ basis: 'signup' })));
    fireEvent.change(screen.getByLabelText(t('cohortSourceLabel')), { target: { value: 'cpc' } });
    await waitFor(() => expect(getCustomerCohorts).toHaveBeenLastCalledWith('org-1', expect.objectContaining({ basis: 'signup', source: 'cpc' })));
  });
});
