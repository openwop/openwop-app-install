/**
 * FP-2 — component coverage for the superadmin OAuth-client admin panel. The
 * load-bearing behavior is the FE-is-never-authority gate: the backend 403s a
 * non-superadmin (`ForbiddenError`), and the panel must HIDE itself rather than
 * render an action that would fail. Also covers the no-oauth-providers hide and
 * the set/remove mutation flows. Clients mocked.
 *
 * Every "renders nothing" case first SETTLES the load (the panel also renders
 * nothing while `loading`, so an emptiness check made before the reads land
 * passes for the wrong reason — wave 52). Since OAUTHADMIN-ERR-1 (#4882) a
 * non-403 failure is shown, so the 403 hide is load-bearing on the
 * `ForbiddenError` → `setHidden(true)` branch alone: drop it and the 403 renders
 * the error Notice ("forbidden") and the case goes red. The non-403 contrast
 * case is what keeps that distinction honest.
 *
 * Sabotage that turns it red: dropping the ForbiddenError branch, the
 * `oauthProviders.length === 0` hide, the not-configured chip, the trim on save,
 * the draft clear after save, or the confirm gate on Remove.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';

// Defined via vi.hoisted so it exists when the hoisted vi.mock factory runs.
const { MockForbiddenError } = vi.hoisted(() => {
  class MockForbiddenError extends Error {}
  return { MockForbiddenError };
});

vi.mock('../connectionsClient.js', () => ({
  ForbiddenError: MockForbiddenError,
  listProviders: vi.fn(),
  listOAuthClientsWithRedirects: vi.fn(),
  setOAuthClient: vi.fn(),
  deleteOAuthClient: vi.fn(),
}));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../ui/copyToClipboard.js', () => ({ copyToClipboard: vi.fn().mockResolvedValue({ ok: true }) }));

import {
  listProviders, listOAuthClientsWithRedirects, setOAuthClient, deleteOAuthClient,
  type Provider, type OAuthClientConfig,
} from '../connectionsClient.js';
import { OAuthClientAdminPanel } from '../OAuthClientAdminPanel.js';
import { copyToClipboard } from '../../../ui/copyToClipboard.js';

const mProviders = vi.mocked(listProviders);
const mList = vi.mocked(listOAuthClientsWithRedirects);
/** The server's read: its clients plus its own redirect URI per provider. */
const withUris = (clients: OAuthClientConfig[], redirectUris: Record<string, string> | null = {}, nextRedirectUris: Record<string, string> = {}) => ({ clients, redirectUris, nextRedirectUris });
const mSet = vi.mocked(setOAuthClient);
const mDelete = vi.mocked(deleteOAuthClient);

const google = (over: Partial<Provider> = {}): Provider =>
  ({ id: 'google', label: 'Google', kind: 'oauth2', reach: 'user', refreshable: true, oauthConfigured: true, ...over });
const cfg = (over: Partial<OAuthClientConfig> = {}): OAuthClientConfig =>
  ({ provider: 'google', clientId: 'abc.apps', configured: false, updatedAt: '2026-06-22T00:00:00Z', ...over });

const editableText = (): HTMLInputElement =>
  Array.from(document.querySelectorAll<HTMLInputElement>('input[type="text"]')).find((i) => !i.readOnly)!;
const secretInput = (): HTMLInputElement => document.querySelector<HTMLInputElement>('input[type="password"]')!;
/** Let both reads settle and the `.then/.catch/.finally` chain commit. */
const settle = (): Promise<void> => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => { setImmediate(r); }); });

beforeEach(() => { mProviders.mockReset(); mList.mockReset(); mSet.mockReset(); mDelete.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('OAuthClientAdminPanel (FP-2)', () => {
  it('HIDES itself for a non-superadmin (backend 403 → ForbiddenError)', async () => {
    mProviders.mockResolvedValue([google()]);
    mList.mockRejectedValue(new MockForbiddenError('forbidden'));
    const { container } = render(<OAuthClientAdminPanel />);
    await settle();
    expect(mList).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Google')).toBeNull(); // not rendered
    expect(screen.queryByText('forbidden')).toBeNull(); // not shown as an error either
    expect(container.textContent).toBe(''); // hidden entirely
  });

  // OAUTHADMIN-ERR-1 — the contrast that gives the 403 case meaning. A failed
  // read left `providers` empty and the panel returned null for that too, so
  // its error Notice was dead code and a superadmin whose read failed saw what
  // a non-superadmin sees. Only a 403 hides; any other failure is SHOWN, with a
  // Retry that re-reads. Sabotage: restore `if (oauthProviders.length === 0)
  // return null;` (drop `&& !error`) → red.
  it('a non-403 load failure is SHOWN, not hidden like a 403, and Retry re-reads (OAUTHADMIN-ERR-1)', async () => {
    mProviders.mockResolvedValue([google()]);
    mList.mockRejectedValueOnce(new Error('upstream 503'));
    render(<OAuthClientAdminPanel />);
    expect(await screen.findByText('upstream 503')).toBeTruthy();

    mList.mockResolvedValueOnce(withUris([cfg({ configured: false })]));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Google')).toBeTruthy();
    expect(screen.queryByText('upstream 503')).toBeNull();
    expect(mList).toHaveBeenCalledTimes(2);
  });

  it('renders for a superadmin with oauth providers (shows the not-configured state)', async () => {
    mProviders.mockResolvedValue([google()]);
    mList.mockResolvedValue(withUris([cfg({ configured: false })]));
    render(<OAuthClientAdminPanel />);
    await waitFor(() => expect(screen.getByText('Google')).toBeTruthy());
    expect(screen.getByText('Not configured')).toBeTruthy();
    expect(screen.queryByText('Configured')).toBeNull();
  });

  it('hides when there are no oauth providers (even for a superadmin)', async () => {
    mProviders.mockResolvedValue([{ id: 'sn', label: 'SN', kind: 'api_key', reach: 'user', refreshable: false }]);
    mList.mockResolvedValue(withUris([]));
    const { container } = render(<OAuthClientAdminPanel />);
    await settle();
    expect(mList).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('');
  });

  it('saves a client id + secret for an unconfigured provider', async () => {
    mProviders.mockResolvedValue([google()]);
    mList.mockResolvedValue(withUris([])); // no existing config → the button is "Save" (not "Replace")
    mSet.mockResolvedValue(undefined);
    render(<OAuthClientAdminPanel />);
    await waitFor(() => expect(screen.getByText('Google')).toBeTruthy());
    fireEvent.change(editableText(), { target: { value: '  my-client-id  ' } });
    fireEvent.change(secretInput(), { target: { value: '  my-secret  ' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(mSet).toHaveBeenCalledWith('google', 'my-client-id', 'my-secret'));
    // The secret is write-only: it leaves the DOM once saved.
    await waitFor(() => expect(secretInput().value).toBe(''));
    expect(editableText().value).toBe('');
  });

  it('removes a configured client', async () => {
    // The destructive action is confirm()-gated (XC-1); without a mounted
    // <ConfirmRoot> it falls back to window.confirm — accept it.
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mProviders.mockResolvedValue([google()]);
    mList.mockResolvedValue(withUris([cfg({ configured: true })]));
    mDelete.mockResolvedValue(undefined);
    render(<OAuthClientAdminPanel />);
    await waitFor(() => expect(screen.getByText('Google')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /remove/i }));
    await waitFor(() => expect(mDelete).toHaveBeenCalledWith('google'));
  });

  it('a declined confirm removes nothing (XC-1)', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    mProviders.mockResolvedValue([google()]);
    mList.mockResolvedValue(withUris([cfg({ configured: true })]));
    mDelete.mockResolvedValue(undefined);
    render(<OAuthClientAdminPanel />);
    await waitFor(() => expect(screen.getByText('Google')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /remove/i }));
    await settle();
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(mDelete).not.toHaveBeenCalled();
  });

  it('shows the redirect URI the server sends, exactly, and never a guess', async () => {
    mProviders.mockResolvedValue([google()]);
    const sent = 'https://casavoga.example/host/openwop-app/connections/google/callback';
    mList.mockResolvedValue(withUris([cfg()], { google: sent }));
    render(<OAuthClientAdminPanel />);
    await waitFor(() => expect(screen.getByText('Google')).toBeTruthy());
    const shown = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="text"]')).filter((i) => i.readOnly).map((i) => i.value);
    expect(shown).toEqual([sent]);
    cleanup();
    // An older server without `redirectUris`: no URI is shown, rather than a guess.
    mList.mockResolvedValue(withUris([cfg()], null));
    render(<OAuthClientAdminPanel />);
    await waitFor(() => expect(screen.getByText('Google')).toBeTruthy());
    expect(Array.from(document.querySelectorAll<HTMLInputElement>('input[type="text"]')).filter((i) => i.readOnly)).toEqual([]);
    expect(document.body.textContent ?? '').not.toContain('/api/host/openwop-app/connections/google/callback');
  });

  // ADR 1204 — Meta takes Facebook Login for Business configuration ids; nothing else shows the fields.
  it('shows the login configuration fields for Meta only, and saves them trimmed', async () => {
    const meta = google({ id: 'meta-ads', label: 'Meta Ads' });
    mProviders.mockResolvedValue([google(), meta]);
    mList.mockResolvedValue(withUris([cfg({ provider: 'meta-ads', clientId: '111', configured: true, loginConfig: { read: '5550001' } })]));
    mSet.mockResolvedValue(undefined);
    render(<OAuthClientAdminPanel />);
    await settle();
    const metaCard = screen.getByText('Meta Ads').closest('.surface-card') as HTMLElement;
    const googleCard = screen.getByText('Google').closest('.surface-card') as HTMLElement;
    expect(googleCard.querySelectorAll('input[inputmode="numeric"]')).toHaveLength(0);
    const ids = metaCard.querySelectorAll<HTMLInputElement>('input[inputmode="numeric"]');
    expect(ids).toHaveLength(2);
    expect(metaCard.textContent).toContain('5550001'); // the current read config is shown
    const [clientId] = Array.from(metaCard.querySelectorAll<HTMLInputElement>('input[type="text"]')).filter((i) => !i.readOnly && i.inputMode !== 'numeric');
    fireEvent.change(clientId!, { target: { value: ' 111 ' } });
    fireEvent.change(metaCard.querySelector<HTMLInputElement>('input[type="password"]')!, { target: { value: ' s ' } });
    fireEvent.change(ids[1]!, { target: { value: ' 5550002 ' } });
    const saveBtn = Array.from(metaCard.querySelectorAll('button')).find((b) => !b.disabled && /replace|save/i.test(b.textContent ?? ''))!;
    fireEvent.click(saveBtn);
    await waitFor(() => expect(mSet).toHaveBeenCalledWith('meta-ads', '111', 's', { write: '5550002' }));
  });

  // ADR 1194 O0 — while the host sends the `/v1` twin, the server also reports
  // the NEXT (unversioned) URI. Both render, labelled, each with its own Copy
  // that copies exactly that URI, plus the "add beside, keep both" line.
  // Sabotage: drop the `next` field (render `current` only), swap the two
  // values, or copy `current` from both buttons, and this goes red.
  it('shows the current and the next redirect URI, each copyable (ADR 1194 O0)', async () => {
    mProviders.mockResolvedValue([google()]);
    const current = 'https://app.example/api/v1/host/openwop-app/connections/google/callback';
    const next = 'https://app.example/api/host/openwop-app/connections/google/callback';
    mList.mockResolvedValue(withUris([cfg()], { google: current }, { google: next }));
    render(<OAuthClientAdminPanel />);
    await waitFor(() => expect(screen.getByText('Google')).toBeTruthy());
    expect((screen.getByLabelText('Registered now') as HTMLInputElement).value).toBe(current);
    expect((screen.getByLabelText('Add next (for the v2 move)') as HTMLInputElement).value).toBe(next);
    expect(screen.getByText(/beside the one registered now, and keep both/)).toBeTruthy();
    const copies = screen.getAllByRole('button', { name: 'Copy the Google redirect URI (Registered now)' })
      .concat(screen.getAllByRole('button', { name: 'Copy the Google redirect URI (Add next (for the v2 move))' }));
    expect(copies).toHaveLength(2);
    fireEvent.click(copies[0]!);
    fireEvent.click(copies[1]!);
    expect(vi.mocked(copyToClipboard).mock.calls.map((c) => c[0])).toEqual([current, next]);
  });

  it('with no next URI (the host already sends the unversioned one) shows the single URI as before (ADR 1194 O0)', async () => {
    mProviders.mockResolvedValue([google()]);
    const sent = 'https://app.example/api/host/openwop-app/connections/google/callback';
    mList.mockResolvedValue(withUris([cfg()], { google: sent }));
    render(<OAuthClientAdminPanel />);
    await waitFor(() => expect(screen.getByText('Google')).toBeTruthy());
    expect((screen.getByLabelText('Redirect URI to register with Google') as HTMLInputElement).value).toBe(sent);
    expect(screen.queryByText('Add next (for the v2 move)')).toBeNull();
  });

  it('a URI the server could not build shows a warning, never a guess (ADR 1194 O0)', async () => {
    mProviders.mockResolvedValue([google()]);
    mList.mockResolvedValue(withUris([cfg()], {}, {}));
    render(<OAuthClientAdminPanel />);
    await waitFor(() => expect(screen.getByText('Google')).toBeTruthy());
    expect(screen.getByText(/can't build the redirect URI for Google/)).toBeTruthy();
    expect(Array.from(document.querySelectorAll<HTMLInputElement>('input[type="text"]')).filter((i) => i.readOnly)).toEqual([]);
  });
});
