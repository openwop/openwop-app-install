/**
 * ADR 0419 P3 — the feature-access `entitled` / `locked` signal. `enabled` stays
 * toggle-only; `locked` = toggle on AND the plan/bundles don't entitle it (a paid
 * feature not yet bought). Billing off / unrestricted plan ('*') ⇒ nothing locked.
 *
 * The first-load failure case is the ADR 0419 decision (lines 266-267): an HTTP
 * failure of the entitlement read degrades to '*' for PRESENTATION — the backend
 * paywall stays the authority. (A REFRESH failure is the D12 follow-up's concern,
 * pinned in offlineEntitlement.test.tsx.)
 *
 * Sabotage that turns it red: `locked: !entitled` (toggle-OFF case), dropping the
 * `'*'` arm of `isEntitled` (unrestricted case), `allowed.length > 0` for
 * `includes` (narrowed case), or degrading a failed read to `[]` (failure case).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
const { fetchAssignments, fetchEntitlements } = vi.hoisted(() => ({ fetchAssignments: vi.fn(), fetchEntitlements: vi.fn() }));
vi.mock('../../client/featureTogglesClient.js', () => ({ fetchAssignments, fetchEntitlements }));
vi.mock('../../client/config.js', () => ({ onAuthChange: () => () => {} }));
vi.mock('../../platform/telemetry.js', () => ({ telemetry: { reportError: vi.fn() } }));
vi.mock('../LockedLine.js', () => ({ LockedLine: ({ parts }: { parts: Array<{ label: string }> }) => <p>{`locked: ${parts.map((p) => p.label).join(' + ')}`}</p> }));
import { FeatureAccessProvider, useFeatureAccess, useFeatureLocked } from '../FeatureAccessContext.js';
import { FeatureGate, LockedParts } from '../FeatureGate.js';

function Probe({ id }: { id: string }): JSX.Element {
  const a = useFeatureAccess(id);
  const isLocked = useFeatureLocked()(id);
  if (a.loading) return <div>loading</div>;
  return <div>{`enabled=${a.enabled} entitled=${a.entitled} locked=${a.locked} hook=${isLocked}`}</div>;
}
const view = (id: string) => render(<FeatureAccessProvider><Probe id={id} /></FeatureAccessProvider>);

beforeEach(() => {
  fetchAssignments.mockReset();
  fetchEntitlements.mockReset();
  // crm toggle ON by default
  fetchAssignments.mockResolvedValue({ assignments: [{ id: 'crm', status: 'on', enabled: true, variant: null }] });
});
afterEach(cleanup);

describe('feature-access entitlement signal (ADR 0419)', () => {
  it('unrestricted plan ("*") → entitled, never locked', async () => {
    fetchEntitlements.mockResolvedValue('*');
    view('crm');
    await waitFor(() => expect(screen.getByText(/enabled=true/)).toBeTruthy());
    expect(screen.getByText('enabled=true entitled=true locked=false hook=false')).toBeTruthy();
  });

  it('narrowed plan without the feature → LOCKED (toggle on, not entitled)', async () => {
    fetchEntitlements.mockResolvedValue(['billing']); // crm not entitled
    view('crm');
    await waitFor(() => expect(screen.getByText(/entitled=false/)).toBeTruthy());
    expect(screen.getByText('enabled=true entitled=false locked=true hook=true')).toBeTruthy();
  });

  it('toggle OFF → never locked even when not entitled', async () => {
    fetchAssignments.mockResolvedValue({ assignments: [{ id: 'crm', status: 'off', enabled: false, variant: null }] });
    fetchEntitlements.mockResolvedValue(['billing']);
    view('crm');
    await waitFor(() => expect(screen.getByText(/enabled=false/)).toBeTruthy());
    expect(screen.getByText('enabled=false entitled=false locked=false hook=false')).toBeTruthy();
  });

  it('entitlements failure degrades to unrestricted (never spuriously locks)', async () => {
    // The client's real failure shape (`ToggleAdminError` carries `status`).
    fetchEntitlements.mockRejectedValue(Object.assign(new Error('fetchEntitlements returned 503'), { status: 503 }));
    view('crm');
    await waitFor(() => expect(screen.getByText(/enabled=true/)).toBeTruthy());
    expect(screen.getByText('enabled=true entitled=true locked=false hook=false')).toBeTruthy();
  });
});

/** `FeatureGate` — the same signal, for a part of an open page. Sabotage: `off`
 *  decided after `locked`; `unknown` read as `off`; `quiet` ignored. */
describe('FeatureGate', () => {
  const on = (id: string, enabled = true) => ({ id, status: enabled ? 'on' : 'off', enabled, variant: null });
  const Card = (): JSX.Element => <p>the card</p>;
  const page = (quiet = false) => render(
    <FeatureAccessProvider>
      <FeatureGate featureId="crm" label="Deals" off={<p>switched off</p>} quiet={quiet}><Card /></FeatureGate>
      <LockedParts parts={quiet ? [{ featureId: 'crm', label: 'Deals' }, { featureId: 'email', label: 'Email' }, { featureId: 'cms', label: 'Pages' }] : []} />
    </FeatureAccessProvider>,
  );

  it('in the plan, or an exempt operator ("*"): the card, and no lock', async () => {
    fetchEntitlements.mockResolvedValue('*');
    page();
    expect(await screen.findByText('the card')).toBeTruthy();
    expect(screen.queryByText(/^locked:/)).toBeNull();
  });

  it('not in the plan: the lock instead of the card, which never mounts', async () => {
    fetchEntitlements.mockResolvedValue([]);
    page();
    expect(await screen.findByText('locked: Deals')).toBeTruthy();
    expect(screen.queryByText('the card')).toBeNull();
    expect(screen.queryByText('switched off')).toBeNull();
  });

  it('switched off by the workspace says so, even when the plan lacks it too', async () => {
    fetchAssignments.mockResolvedValue({ assignments: [on('crm', false)] });
    fetchEntitlements.mockResolvedValue([]);
    page();
    expect(await screen.findByText('switched off')).toBeTruthy();
    expect(screen.queryByText(/^locked:/)).toBeNull();
    expect(screen.queryByText('the card')).toBeNull();
  });

  it('a failed read is not "off": the card shows and asks the server itself', async () => {
    fetchAssignments.mockRejectedValue(Object.assign(new Error('503'), { status: 503 }));
    fetchEntitlements.mockResolvedValue([]);
    page();
    expect(await screen.findByText('the card')).toBeTruthy();
    expect(screen.queryByText('switched off')).toBeNull();
  });

  it('a failed PLAN read locks nothing: the card shows', async () => {
    fetchEntitlements.mockRejectedValue(Object.assign(new Error('fetchEntitlements returned 500'), { status: 500 }));
    page();
    expect(await screen.findByText('the card')).toBeTruthy();
    expect(screen.queryByText(/^locked:/)).toBeNull();
    expect(screen.queryByText('switched off')).toBeNull();
  });

  it('several locked parts are one line that names only the locked ones', async () => {
    fetchAssignments.mockResolvedValue({ assignments: [on('crm'), on('email'), on('cms')] });
    fetchEntitlements.mockResolvedValue(['cms']);
    page(true);
    expect(await screen.findByText('locked: Deals + Email')).toBeTruthy();
    expect(screen.getAllByText(/^locked:/)).toHaveLength(1);
    expect(screen.queryByText('the card')).toBeNull();
  });
});
