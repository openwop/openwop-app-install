/** ADR 0959 recovery: a superseded preview cannot authorize another selection;
 * partial writes must be shown as requiring attention, never as all-success.
 * Sabotage: drop the preview ticket or `invalidatePlan` → the old preview enables
 * the request; drop the `failed` check in the ring or the client → "applied" shows.
 * A switched-off feature (404 naming `details.feature`) shows the not-enabled card, not
 * a failed read; a 404 that names no feature stays a failed read. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { t } from 'i18next';
import { loadLocaleNamespace } from '../../../i18n/resources.js';
const h = vi.hoisted(() => ({ listPlaybooks: vi.fn(), listVersions: vi.fn(), listInstallations: vi.fn(), listRollouts: vi.fn(), planRollout: vi.fn(), requestRollout: vi.fn(), applyRing: vi.fn(), applyTarget: vi.fn(), listClients: vi.fn() }));
vi.mock('../playbooksClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...h }));
vi.mock('../../campaign-ops/campaignOpsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listClients: h.listClients }));
import { PlaybooksPage } from '../PlaybooksPage.js';
import { config } from '../../../client/config.js';
import type { Installation, PlaybookSummary, PlaybookVersion, Rollout, TargetPlan } from '../playbooksClient.js';

const copy = (key: string, options: Record<string, unknown> = {}) => t(`campaign-playbooks:${key}`, options);
const plan: TargetPlan = { orgId: 'client-a', fromVersion: '1.0.0', class: 'clean', drift: 'none', chainDiff: { added: [], removed: [], changed: ['draft'] }, configDiff: { changes: [], truncated: 0 }, conflicts: [], contentDiff: [] };
const AT = '2026-10-20T00:00:00Z';
const SUMMARY: PlaybookSummary = { playbookId: 'method', title: 'Method', latestVersion: '3.0.0', publishedAt: AT, changelog: '' };
const VERSIONS: PlaybookVersion[] = ['3.0.0', '2.0.0', '1.0.0'].map((version) => ({ playbookId: 'method', version, title: 'Method', changelog: '', publishedAt: AT, contentHash: `hash-${version}` }));
const INSTALL: Installation = { orgId: 'client-a', playbookId: 'method', pinnedVersion: '1.0.0', drift: 'none', ring: 'general', history: [] };
const ROLLOUT: Rollout = { rolloutId: 'rollout', playbookId: 'method', approvalId: 'appr-1', toVersion: '3.0.0', createdAt: AT, status: 'approved', plan: [plan], mode: 'rings', rings: [{ name: 'general', orgIds: ['client-a'], soakHours: 0 }], targets: { 'client-a': { status: 'pending' } } };

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
  h.listPlaybooks.mockResolvedValue([SUMMARY]);
  h.listVersions.mockResolvedValue(VERSIONS);
  h.listInstallations.mockResolvedValue([INSTALL]);
  h.listRollouts.mockResolvedValue([]);
  h.listClients.mockResolvedValue({ clients: [{ orgId: 'client-a', displayName: 'Client A' }] });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('PlaybooksPage recovery', () => {
  it('ignores an old preview after the target version changes and requires a new preview', async () => {
    let finish!: (value: TargetPlan[]) => void;
    h.planRollout.mockImplementationOnce(() => new Promise<TargetPlan[]>((resolve) => { finish = resolve; })).mockResolvedValueOnce([plan]);
    render(<PlaybooksPage />);
    fireEvent.click(await screen.findByRole('button', { name: copy('previewPlan') }));
    fireEvent.change(screen.getByLabelText(copy('toVersionLabel')), { target: { value: '2.0.0' } });
    await act(async () => { finish([plan]); });
    expect((screen.getByRole('button', { name: copy('requestApproval') }) as HTMLButtonElement).disabled).toBe(true);
    expect(h.requestRollout).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: copy('previewPlan') }));
    await vi.waitFor(() => expect((screen.getByRole('button', { name: copy('requestApproval') }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: copy('requestApproval') }));
    expect(h.requestRollout).toHaveBeenCalledWith('method', '2.0.0', { rings: true });
  });

  it('reports failed ring targets without announcing that the ring was upgraded', async () => {
    h.listRollouts.mockResolvedValue([ROLLOUT]);
    h.applyRing.mockResolvedValue({ applied: [], manual: [], failed: [{ orgId: 'client-a', reason: 'content_partial' }] });
    render(<PlaybooksPage />);
    fireEvent.click(await screen.findByRole('button', { name: copy('applyRing') }));
    expect(await screen.findByText(copy('ringNeedsAttention', { clients: 'Client A' }))).toBeTruthy();
    expect(screen.queryByText(copy('ringApplied'))).toBeNull();
  });

  it('the real API client refuses an all-success result when content needs review', async () => {
    const api = await vi.importActual<typeof import('../playbooksClient.js')>('../playbooksClient.js');
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ content: { failed: [{ message: 'A human edited this page; review it first.' }] } }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(api.applyTarget('rollout', 'client-a', false)).rejects.toMatchObject({ message: 'A human edited this page; review it first.', reason: 'content_partial' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${config.baseUrl}/host/openwop-app/campaign-playbooks/rollouts/rollout/targets/client-a/apply`);
    expect(init).toMatchObject({ method: 'POST', body: '{}' });
  });

  // ADR 1377. Sabotage: return nothing from `applyTarget`; show "upgraded" alone.
  it('what the content kept over a limit is handed on, and said beside "upgraded" in words of ours', async () => {
    const api = await vi.importActual<typeof import('../playbooksClient.js')>('../playbooksClient.js');
    const kept = [{ reason: 'too_long', field: 'alt', size: 230, max: 200 }];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ content: { failed: [], applied: [{ slot: 'landing', kept }, { slot: 'b' }] } }), { status: 200, headers: { 'content-type': 'application/json' } })));
    h.applyTarget.mockImplementation(api.applyTarget);
    h.listRollouts.mockResolvedValue([ROLLOUT]);
    render(<PlaybooksPage />);
    fireEvent.click(await screen.findByRole('button', { name: copy('apply') }));
    expect(await screen.findByText(`${copy('applied')} ${copy('keptLongText', { slot: 'landing', size: 230, max: 200 })}`)).toBeTruthy();
    for (const lng of ['es', 'fr', 'pt-BR']) {
      const theirs = await loadLocaleNamespace(lng, 'campaign-playbooks');
      for (const key of ['keptLongText', 'keptPartOfList']) {
        expect(theirs?.[key], `${lng} ${key}`).toBeTruthy();
        expect(theirs?.[key], `${lng} ${key}`).not.toBe(copy(key));
      }
    }
  });

  it('a workspace with Playbooks switched off is told so, not shown a failed read with Retry', async () => {
    // The real client, so the 404 body the server sends is what decides the card.
    const api = await vi.importActual<typeof import('../playbooksClient.js')>('../playbooksClient.js');
    const off = { error: 'not_found', message: 'Campaign playbooks is not enabled for this tenant.', details: { feature: 'campaign-playbooks' } };
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(off), { status: 404, headers: { 'content-type': 'application/json' } })));
    h.listPlaybooks.mockImplementation(api.listPlaybooks);
    render(<PlaybooksPage />);
    expect(await screen.findByText(copy('notEnabledTitle'))).toBeTruthy();
    expect(screen.queryByText(copy('loadFailedTitle'))).toBeNull();
    expect(screen.queryByRole('button', { name: copy('retry') })).toBeNull();
  });

  it('a 404 that names no feature is still a failed read, with Retry', async () => {
    const api = await vi.importActual<typeof import('../playbooksClient.js')>('../playbooksClient.js');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: 'not_found', message: 'No such route.' }), { status: 404, headers: { 'content-type': 'application/json' } })));
    h.listPlaybooks.mockImplementation(api.listPlaybooks);
    render(<PlaybooksPage />);
    expect(await screen.findByText(copy('loadFailedTitle'))).toBeTruthy();
    expect(screen.queryByText(copy('notEnabledTitle'))).toBeNull();
  });
});
