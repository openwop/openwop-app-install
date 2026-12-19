/**
 * ADR 0517 correction (2026-12-16) — a workspace with SEVERAL saved keys for one
 * provider must be able to choose which one the chat uses.
 *
 * Reported on a white-label build: two Anthropic keys (`anthropic:casavoga`, no
 * credit; `anthropic:casa-voga-api-key`, funded). The wizard's key step offered
 * one "Use my saved key" button that always bound `refsForProvider(...)[0]` — the
 * unfunded one — and nothing anywhere bound the other, so every chat turn failed
 * with "credit balance is too low".
 *
 * Sabotage that turns these red: binding `existingRef` instead of the chosen ref
 * in KeyEntry.adopt; storing a replacement under `targetRef` instead of the chosen
 * ref; dropping the picker or showing it for one ref; ignoring `boundRef` in
 * BYOKWizard; keeping a stale choice after the list refreshes; dropping the
 * Keys-page `chat` prop or its PUT; keeping another provider's model; offering
 * the action while the binding is unread.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderConfig, ProviderModel } from '../lib/providers.js';

// A STABLE `t`, as react-i18next's is: KeysPage's `refresh` depends on `t`, so a
// fresh function per render re-runs its read effect on every render, re-reading
// the mocked binding over the one the test just bound.
const { t } = vi.hoisted(() => ({ t: (key: string, o?: Record<string, unknown>) => (o?.ref ? `${key}:${String(o.ref)}` : key) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));
vi.mock('../../auth/useAuth.js', () => ({ useAuth: () => ({ user: { uid: 'qa' }, signIn: vi.fn() }) }));
const { storeKey, putActiveConfig, getActiveConfig, listStoredRefs, canManage } = vi.hoisted(() => ({
  storeKey: vi.fn(),
  putActiveConfig: vi.fn(),
  getActiveConfig: vi.fn(),
  listStoredRefs: vi.fn(),
  canManage: { value: true },
}));
// ADR 1212 A3 — the Keys page reads the host's speech-provider list; stub it (ADR 0661).
vi.mock('../lib/speechProvidersClient.js', async (orig) => ({
  ...(await orig<typeof import('../lib/speechProvidersClient.js')>()),
  listSpeechProviders: async () => [],
}));
vi.mock('../lib/byokClient.js', () => ({
  storeKey, putActiveConfig, getActiveConfig, listStoredRefs,
  clearActiveConfig: vi.fn(), deleteKey: vi.fn(), getAiDefault: vi.fn(async () => null),
}));
vi.mock('../lib/byokWriteAccess.js', () => ({
  useByokWriteAccess: () => canManage.value,
  byokErrorMessage: (_t: unknown, e: Error) => e.message,
  deleteConflictOf: () => null,
}));
vi.mock('../ProviderGrid.js', async () => {
  const { PROVIDERS } = await import('../lib/providers.js');
  return { TryItFreeCard: () => null, ProviderGrid: ({ onPick }: { onPick: (p: ProviderConfig) => void }) => <>{PROVIDERS.filter((p) => p.id === 'anthropic').map((p) => <button key={p.id} onClick={() => onPick(p)}>pick-{p.id}</button>)}</> };
});
vi.mock('../ModelGrid.js', () => ({ ModelGrid: ({ provider, onPick }: { provider: ProviderConfig; onPick: (m: ProviderModel) => void }) => <button onClick={() => onPick(provider.models[0]!)}>use-model</button> }));
vi.mock('../../chrome/hubContext.js', () => ({ useHub: () => ({ embedded: true }) }));
vi.mock('../SubscriptionCredentialCard.js', () => ({ SubscriptionCredentialCard: () => null }));
vi.mock('../AiDefaultCard.js', () => ({ AiDefaultCard: () => null }));

const { BYOKWizard } = await import('../BYOKWizard.js');
const { KeysPage } = await import('../KeysPage.js');
const { KeyEntry } = await import('../KeyEntry.js');
const { getDefaultModel, getProvider } = await import('../lib/providers.js');

const UNFUNDED = 'anthropic:casavoga';
const FUNDED = 'anthropic:casa-voga-api-key';

beforeEach(() => {
  storeKey.mockResolvedValue({ credentialRef: FUNDED, masked: '••' });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); canManage.value = true; });

function openKeyStep(storedRefs: string[], boundRef?: string | null) {
  const onComplete = vi.fn();
  render(<BYOKWizard onComplete={onComplete} storedRefs={storedRefs} {...(boundRef !== undefined ? { boundRef } : {})} />);
  fireEvent.click(screen.getByRole('button', { name: 'pick-anthropic' }));
  fireEvent.click(screen.getByRole('button', { name: 'use-model' }));
  return onComplete;
}

describe('wizard key step — choosing among saved keys', () => {
  it('two saved refs show a picker of ref names, pre-set to the usual preference', () => {
    openKeyStep([UNFUNDED, FUNDED]);
    const picker = screen.getByLabelText('savedKeyChoose');
    expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual([UNFUNDED, FUNDED]);
    expect(picker).toHaveValue(UNFUNDED);
    expect(screen.getByText('savedKeysFound')).toBeVisible();
  });

  it('pre-selects the ref the chat is bound to when it belongs to the provider', () => {
    openKeyStep([UNFUNDED, FUNDED], FUNDED);
    expect(screen.getByLabelText('savedKeyChoose')).toHaveValue(FUNDED);
  });

  it('choosing the second ref binds it, without storing a key', async () => {
    const onComplete = openKeyStep([UNFUNDED, FUNDED]);
    fireEvent.change(screen.getByLabelText('savedKeyChoose'), { target: { value: FUNDED } });
    fireEvent.click(screen.getByRole('button', { name: 'savedKeyUse' }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ provider: 'anthropic', credentialRef: FUNDED })));
    expect(storeKey).not.toHaveBeenCalled();
  });

  it('replacing with the second ref chosen stores under that ref (no new row)', async () => {
    const onComplete = openKeyStep([UNFUNDED, FUNDED]);
    fireEvent.change(screen.getByLabelText('savedKeyChoose'), { target: { value: FUNDED } });
    fireEvent.change(screen.getByLabelText('apiKeyLabel'), { target: { value: 'test-placeholder' } });
    fireEvent.click(screen.getByRole('button', { name: 'replaceKey' }));
    await waitFor(() => expect(storeKey).toHaveBeenCalledWith(FUNDED, 'test-placeholder'));
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ credentialRef: FUNDED })));
  });

  it('one saved ref keeps the single-key UI: no picker, binds that ref', async () => {
    const onComplete = openKeyStep([UNFUNDED]);
    expect(screen.queryByLabelText('savedKeyChoose')).toBeNull();
    expect(screen.getByText('savedKeyFound')).toBeVisible();
    expect(screen.getByText('savedKeyReplaceHint')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'savedKeyUse' }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ credentialRef: UNFUNDED })));
  });

  it('a choice that leaves the saved list falls back to the current ref, never the stale one', async () => {
    const anthropic = getProvider('anthropic');
    const onStored = vi.fn();
    const props = { provider: anthropic, model: anthropic.models[0]!, onBack: vi.fn(), onStored };
    const { rerender } = render(<KeyEntry {...props} targetRef={UNFUNDED} existingRef={UNFUNDED} existingRefs={[UNFUNDED, FUNDED]} />);
    fireEvent.change(screen.getByLabelText('savedKeyChoose'), { target: { value: FUNDED } });
    // FUNDED was deleted elsewhere; the refreshed list no longer has it.
    rerender(<KeyEntry {...props} targetRef={UNFUNDED} existingRef={UNFUNDED} existingRefs={[UNFUNDED]} />);
    fireEvent.click(screen.getByRole('button', { name: 'savedKeyUse' }));
    await waitFor(() => expect(onStored).toHaveBeenCalledWith(UNFUNDED));
  });
});

describe('Keys page — set the chat key', () => {
  it('"Use for chat" binds the workspace chat to that key and moves the indicator', async () => {
    listStoredRefs.mockResolvedValue([UNFUNDED, FUNDED]);
    getActiveConfig.mockResolvedValue({ config: { provider: 'anthropic', model: 'claude-sonnet-5-5', credentialRef: UNFUNDED }, valid: true, anonymous: false });
    putActiveConfig.mockResolvedValue({ config: { provider: 'anthropic', model: 'claude-sonnet-5-5', credentialRef: FUNDED }, valid: true, anonymous: false, stored: true });
    render(<KeysPage />);
    const useFunded = await screen.findByRole('button', { name: `useForChatLabel:${FUNDED}` });
    // The bound key carries the indicator, not the action.
    expect(screen.queryByRole('button', { name: `useForChatLabel:${UNFUNDED}` })).toBeNull();
    expect(screen.getAllByText('chatKeyInUse')).toHaveLength(1);
    fireEvent.click(useFunded);
    await waitFor(() => expect(putActiveConfig).toHaveBeenCalledWith({ provider: 'anthropic', model: 'claude-sonnet-5-5', credentialRef: FUNDED }));
    await waitFor(() => expect(screen.getByRole('button', { name: `useForChatLabel:${UNFUNDED}` })).toBeVisible());
    expect(screen.queryByRole('button', { name: `useForChatLabel:${FUNDED}` })).toBeNull();
    expect(screen.getAllByText('chatKeyInUse')).toHaveLength(1);
  });

  it('binding while the chat uses another provider sends this provider\'s recommended model', async () => {
    listStoredRefs.mockResolvedValue([UNFUNDED, FUNDED, 'google:qa']);
    getActiveConfig.mockResolvedValue({ config: { provider: 'google', model: 'gemini-custom', credentialRef: 'google:qa' }, valid: true, anonymous: false });
    putActiveConfig.mockResolvedValue({ config: null, valid: true, anonymous: false, stored: true });
    render(<KeysPage />);
    fireEvent.click(await screen.findByRole('button', { name: `useForChatLabel:${FUNDED}` }));
    const model = getDefaultModel('anthropic')?.id;
    expect(model).toBeTruthy();
    await waitFor(() => expect(putActiveConfig).toHaveBeenCalledWith({ provider: 'anthropic', model, credentialRef: FUNDED }));
  });

  it('an unread binding offers no "Use for chat" (it could rebind the live key)', async () => {
    listStoredRefs.mockResolvedValue([UNFUNDED, FUNDED]);
    getActiveConfig.mockRejectedValue(new Error('offline'));
    render(<KeysPage />);
    await screen.findAllByText(FUNDED);
    expect(screen.queryByRole('button', { name: /^useForChatLabel/ })).toBeNull();
    expect(screen.queryByText('chatKeyInUse')).toBeNull();
  });

  it('a member without write access sees the indicator but no action', async () => {
    canManage.value = false;
    listStoredRefs.mockResolvedValue([UNFUNDED, FUNDED]);
    getActiveConfig.mockResolvedValue({ config: { provider: 'anthropic', model: 'claude-sonnet-5-5', credentialRef: FUNDED }, valid: true, anonymous: false });
    render(<KeysPage />);
    expect(await screen.findByText('chatKeyInUse')).toBeVisible();
    expect(screen.queryByRole('button', { name: /^useForChatLabel/ })).toBeNull();
    expect(putActiveConfig).not.toHaveBeenCalled();
  });
});
