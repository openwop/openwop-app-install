/**
 * ADR 0779 D7 — the Keys page offers only the writes the server accepts, and a
 * refused delete says what the server said.
 *
 *  - a member without `host:byok:manage` sees no add / delete controls and one
 *    read-only notice (they used to be offered every control and read
 *    `POST … → 403: Missing required scope`);
 *  - a 409 opens a SEPARATE danger confirmation (never a button that replaces
 *    the one just pressed) that NAMES the consumers (or says they could not be
 *    checked); only confirming it sends `force`;
 *  - a failed load reads as the localized message, not transport text.
 *
 * The 403-on-load message is guarded TWICE (an honest double guard): with no server
 * sentence a 403 falls through `writeErrorMessage`'s forbidden arm to
 * `loadErrorMessage`, which classifies it identically. The forbidden arm alone is
 * witnessed by byokWriteAccess.test.ts "a 403 is the localized permission message".
 * This file's case is held by `readOk` (no empty state on a failed read).
 *
 * Sabotage that turns these red (KeysPage.tsx): the read-only notice / delete /
 * add gates on `canManage`; the forced delete losing `force`; a declined confirm
 * still deleting; the consumer list or the "could not check" title dropped;
 * `readOk` ignoring a failed read; the override confirm not `danger`.
 * Zero keys (2026-10-17 fix, re-graded /grade-tests wave 108): one button per
 * BYOK provider (never only the first, never a hidden/managed one), each opening
 * ITS provider's form, the zero state gone once one is chosen, and none of it for
 * a member without the scope.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ApiError } from '../../client/requestJson.js';
import type * as ByokClient from '../lib/byokClient.js';

const access = { current: { access: { basis: 'tenant-owner', scopes: [] as string[] }, resolved: true } };
vi.mock('../../client/useEffectiveAccess.js', async (orig) => ({
  ...(await orig<object>()),
  useEffectiveAccessState: () => access.current,
}));
const listStoredRefs = vi.fn<typeof ByokClient.listStoredRefs>();
const deleteKey = vi.fn<typeof ByokClient.deleteKey>();
const putActiveConfig = vi.fn<typeof ByokClient.putActiveConfig>();
const activeConfig: { current: ByokClient.ActiveConfigEnvelope['config'] } = { current: null };
// ADR 1212 A3 — the page reads the host's speech-provider list; stub it (ADR 0661).
vi.mock('../lib/speechProvidersClient.js', async (orig) => ({
  ...(await orig<typeof import('../lib/speechProvidersClient.js')>()),
  listSpeechProviders: async () => [],
}));
vi.mock('../lib/byokClient.js', async (orig) => ({
  ...(await orig<object>()),
  listStoredRefs: () => listStoredRefs(),
  deleteKey: (...a: Parameters<typeof ByokClient.deleteKey>) => deleteKey(...a),
  getActiveConfig: () => Promise.resolve({ config: activeConfig.current, valid: false, anonymous: false }),
  putActiveConfig: (...a: Parameters<typeof ByokClient.putActiveConfig>) => putActiveConfig(...a),
  getAiDefault: () => Promise.resolve(null),
}));
vi.mock('../../chrome/hubContext.js', () => ({ useHub: () => ({ embedded: true }) }));
vi.mock('../SubscriptionCredentialCard.js', () => ({ SubscriptionCredentialCard: () => null }));
interface ConfirmOpts { title: string; body?: ReactNode; confirmLabel?: string; danger?: boolean }
const confirmMock = vi.fn<(o: ConfirmOpts) => Promise<boolean>>();
vi.mock('../../ui/confirm.js', () => ({ confirm: (o: ConfirmOpts) => confirmMock(o) }));

const { KeysPage } = await import('../KeysPage.js');

beforeEach(() => {
  // mockReset: a `…Once` queued by a case that failed early must not answer the next.
  deleteKey.mockReset();
  activeConfig.current = null;
  putActiveConfig.mockReset().mockImplementation(async (c) => ({ config: c, valid: true, anonymous: false }));
  confirmMock.mockReset();
  access.current = { access: { basis: 'tenant-owner', scopes: [] }, resolved: true };
  listStoredRefs.mockReset().mockResolvedValue(['anthropic:prod']);
});
afterEach(cleanup);

describe('KeysPage — ADR 0779 D7', () => {
  it('a member without host:byok:manage is offered no add or delete control', async () => {
    access.current = { access: { basis: 'member', scopes: ['workspace:read', 'workspace:write'] }, resolved: true };
    render(<KeysPage />);
    await screen.findAllByText('anthropic:prod');
    expect(screen.getByText(/Only workspace admins can add or remove AI keys/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Delete anthropic:prod' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add .* key/ })).toBeNull();
  });

  it('an admin (polarity) is offered delete and add, with no read-only notice', async () => {
    render(<KeysPage />);
    expect(await screen.findByRole('button', { name: 'Delete anthropic:prod' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add Anthropic key' })).toBeTruthy();
    expect(screen.queryByText(/Only workspace admins can add or remove AI keys/)).toBeNull();
  });

  it('a 409 opens a separate danger confirmation naming the consumers; confirming sends force', async () => {
    deleteKey.mockRejectedValueOnce(new ApiError({ status: 409, statusText: 'Conflict', url: '/x', body: { error: 'conflict', details: { references: ['realtime voice (gemini-live)'] } } }));
    deleteKey.mockResolvedValueOnce(undefined);
    confirmMock.mockResolvedValueOnce(true);
    render(<KeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete anthropic:prod' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete key' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    const opts = confirmMock.mock.calls[0]![0];
    expect(opts).toMatchObject({ danger: true, confirmLabel: 'Delete anyway' });
    expect(opts.title).toMatch(/still in use, so it was not deleted/);
    render(<>{opts.body}</>);
    expect(screen.getByText('realtime voice (gemini-live)')).toBeTruthy();
    await waitFor(() => expect(deleteKey).toHaveBeenLastCalledWith('anthropic:prod', { force: true }));
    // The in-page button never became the override (a weak check: `confirm` is
    // mocked, so it guards only against the page rendering its own override button).
    expect(screen.queryByRole('button', { name: 'Delete anyway' })).toBeNull();
  });

  it('declining the confirmation deletes nothing more', async () => {
    deleteKey.mockRejectedValueOnce(new ApiError({ status: 409, statusText: 'Conflict', url: '/x', body: { error: 'conflict', details: { references: ['x'] } } }));
    confirmMock.mockResolvedValueOnce(false);
    render(<KeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete anthropic:prod' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete key' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    expect(deleteKey).toHaveBeenCalledTimes(1);
  });

  it('a 409 the server could not verify says so instead of listing nothing', async () => {
    deleteKey.mockRejectedValueOnce(new ApiError({ status: 409, statusText: 'Conflict', url: '/x', body: { error: 'conflict', details: { referencesKnown: false } } }));
    confirmMock.mockResolvedValueOnce(false);
    render(<KeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete anthropic:prod' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete key' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalled());
    expect(confirmMock.mock.calls[0]![0].title).toMatch(/couldn’t check what uses this key/);
  });

  it('a 403 on load reads as the permission message, not transport text', async () => {
    listStoredRefs.mockRejectedValue(new ApiError({ status: 403, statusText: 'Forbidden', url: '/host/openwop-app/byok/secrets' }));
    render(<KeysPage />);
    expect(await screen.findByText(/You don't have permission to do that here/)).toBeTruthy();
    expect(screen.queryByText(/byok\/secrets/)).toBeNull();
    // A failed read is not an empty store: no "No API keys yet", no add CTA.
    expect(screen.queryByText('No API keys yet')).toBeNull();
    expect(screen.queryByRole('button', { name: /Add .* key/ })).toBeNull();
  });

  // 2026-10-17 — a fresh workspace (zero keys) could add only the FIRST provider's key:
  // the single "Add your first key" opened Anthropic's form, and the other provider
  // sections stay hidden until a key exists. Sabotage: back to one first-provider button.
  it('with zero keys, every BYOK provider is offered, and choosing Google opens the Google form', async () => {
    listStoredRefs.mockReset().mockResolvedValue([]);
    render(<KeysPage />);
    expect(await screen.findByText('No API keys yet')).toBeTruthy();
    // Exactly the BYOK providers of providers.json (MiniMax is hidden, "Try it free"
    // is managed): no first-provider-only button, and no hidden/managed one either.
    expect(screen.getAllByRole('button', { name: /^Add .* key$/ }).map((b) => b.textContent?.trim()))
      .toEqual(['Add Anthropic key', 'Add OpenAI key', 'Add Google key']);
    fireEvent.click(screen.getByRole('button', { name: 'Add Google key' }));
    expect(await screen.findByPlaceholderText('AIza…')).toBeTruthy();
    expect(screen.queryByPlaceholderText('sk-ant-…')).toBeNull();
    expect(screen.queryByText('No API keys yet')).toBeNull();
  });

  it('with zero keys, a member without host:byok:manage is offered no add control', async () => {
    access.current = { access: { basis: 'member', scopes: ['workspace:read', 'workspace:write'] }, resolved: true };
    listStoredRefs.mockReset().mockResolvedValue([]);
    render(<KeysPage />);
    expect(await screen.findByText('No API keys yet')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add .* key/ })).toBeNull();
  });
});

describe('KeysPage — the chat\'s saved model left the catalog', () => {
  const RETIRED = { provider: 'google', model: 'gemini-3.5-flash', credentialRef: 'google:prod' };

  it('says so, changes nothing by itself, and a pick changes the model only (same key)', async () => {
    activeConfig.current = RETIRED;
    render(<KeysPage />);
    expect(await screen.findByText('Gemini 3.5 Flash is no longer in our list')).toBeTruthy();
    expect(putActiveConfig, 'never changed silently').not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Choose a model from our list'), { target: { value: 'gemini-3.6-flash' } });
    expect(putActiveConfig, 'choosing is not saving').not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use this model' }));
    await waitFor(() => expect(putActiveConfig).toHaveBeenCalledWith({ ...RETIRED, model: 'gemini-3.6-flash' }));
    await waitFor(() => expect(screen.queryByText('Gemini 3.5 Flash is no longer in our list')).toBeNull());
  });

  it('a member is told, and offered no change', async () => {
    access.current = { access: { basis: 'member', scopes: ['workspace:read'] }, resolved: true };
    activeConfig.current = RETIRED;
    render(<KeysPage />);
    expect(await screen.findByText('Gemini 3.5 Flash is no longer in our list')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Use this model' })).toBeNull();
  });
});
