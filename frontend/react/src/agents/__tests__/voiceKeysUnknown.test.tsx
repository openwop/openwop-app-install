/**
 * FRGATE-5 — a failed key read must not tell you to go create a key you have.
 *
 * `listStoredRefs().catch(() => [])` fed the BYOK credential-ref picker, and an
 * empty list rendered:
 *
 *     voiceNoKeys: "No keys stored yet — add one on the Keys page, then pick it here."
 *
 * On a FAILED read that is an instructive positive claim — the exact shape
 * `check-failed-read-sentinels.mjs` names by example ("create one first") — and
 * it sends the user off to duplicate a key they may already have stored.
 *
 * The read still fails SOFT on purpose: the rest of the panel (provider, voice
 * id, save) works without it. What changed is that the claim now knows the
 * difference between "none" and "unknown".
 *
 * The select stays ENABLED deliberately. Its placeholder option ("no key") is a
 * legitimate choice that does not depend on this read, so disabling it would
 * remove a working option because a DIFFERENT read failed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';

type RosterClient = typeof import('../rosterClient.js');
const { getAgentProfile, putAgentProfile, listStoredRefs } = vi.hoisted(() => ({
  getAgentProfile: vi.fn<RosterClient['getAgentProfile']>(),
  putAgentProfile: vi.fn<RosterClient['putAgentProfile']>(),
  listStoredRefs: vi.fn<typeof import('../../byok/lib/byokClient.js')['listStoredRefs']>(),
}));
vi.mock('../rosterClient.js', async (orig) => ({
  ...(await orig<typeof import('../rosterClient.js')>()),
  getAgentProfile, putAgentProfile,
}));
// ADR 1212 A3 — the panel reads the host's speech-provider list.
vi.mock('../../byok/lib/speechProvidersClient.js', async (orig) => ({
  ...(await orig<typeof import('../../byok/lib/speechProvidersClient.js')>()),
  listSpeechProviders: async () => [
    { id: 'minimax', label: 'MiniMax', managed: true, byok: true, voiceLookup: 'closed-set' },
    { id: 'elevenlabs', label: 'ElevenLabs', managed: false, byok: true, voiceLookup: 'api' },
  ],
}));
vi.mock('../../byok/lib/byokClient.js', async (orig) => ({
  ...(await orig<typeof import('../../byok/lib/byokClient.js')>()),
  listStoredRefs,
}));

import { AgentVoicePanel } from '../AgentVoicePanel.js';
import type { AgentProfile } from '../rosterClient.js';

// A BYOK provider, so the credential-ref picker actually renders.
const PROFILE: AgentProfile = {
  profileId: 'p-1', tenantId: 't1', roleKey: 'custom',
  autonomy: { level: 'review', specLevel: 'draft-only' },
  configParameters: { voice: { provider: 'elevenlabs', voiceId: 'v1', credentialRef: '' } },
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};

const mount = async (): Promise<void> => {
  render(<AgentVoicePanel rosterId="agent-1" />);
  await act(async () => {});
};

const UNKNOWN = /couldn.t be read|it is unknown/i;
const NO_KEYS = /No key for this provider yet/i;

afterEach(cleanup);
beforeEach(() => {
  // reset, not clear: a clear keeps queued `mockResolvedValueOnce` values and
  // the previous case's implementation, which would answer this case's read.
  vi.resetAllMocks();
  getAgentProfile.mockResolvedValue(PROFILE);
});

describe('FRGATE-5 — "no keys" vs "keys unknown"', () => {
  it('read FAILS: says UNKNOWN with a retry, and NEVER the go-create-one line', async () => {
    listStoredRefs.mockRejectedValue(new Error('503'));
    await mount();

    expect(screen.getByText(UNKNOWN)).toBeTruthy();
    expect(screen.getByRole('button', { name: /try again|retry/i })).toBeTruthy();
    // THE DEFECT: this told the user to create a key they may already have.
    expect(screen.queryByText(NO_KEYS)).toBeNull();
  });

  it('read SUCCEEDS with []: the genuine "none yet" instruction SURVIVES', async () => {
    listStoredRefs.mockResolvedValue([]);
    await mount();

    expect(screen.getByText(NO_KEYS)).toBeTruthy();
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });

  it('the select stays ENABLED on failure — the placeholder is still a valid choice', async () => {
    listStoredRefs.mockRejectedValue(new Error('503'));
    await mount();

    expect(screen.getByText(UNKNOWN)).toBeTruthy(); // the failure state, not loading
    const select = screen.getByLabelText('API key (BYOK)') as HTMLSelectElement;
    expect(select.tagName).toBe('SELECT');
    expect(select.disabled).toBe(false);
  });

  it('retry RE-RUNS only the key read and recovers', async () => {
    listStoredRefs.mockRejectedValueOnce(new Error('503')).mockResolvedValueOnce(['byok:elevenlabs']);
    await mount();

    expect(screen.getByText(UNKNOWN)).toBeTruthy();
    const profileCalls = getAgentProfile.mock.calls.length;

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /try again|retry/i })); });

    expect(screen.queryByText(UNKNOWN)).toBeNull();
    // Recovered: the key the retry read is now offered, and no "none yet" line.
    expect(screen.getByRole('option', { name: 'byok:elevenlabs' })).toBeTruthy();
    expect(screen.queryByText(NO_KEYS)).toBeNull();
    // Only the refs read re-runs: re-reading the profile would discard edits the
    // user made to provider/voiceId since load.
    expect(getAgentProfile.mock.calls.length).toBe(profileCalls);
  });

  it('a failed profile read offers Retry, never Save, and a first save is create-only', async () => {
    getAgentProfile.mockReset();
    getAgentProfile.mockRejectedValueOnce(new Error('503')).mockResolvedValue(null);
    listStoredRefs.mockResolvedValue([]);
    putAgentProfile.mockResolvedValue(PROFILE);
    await mount();
    expect(screen.getByText('Couldn’t load the voice settings')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save voice' })).toBeNull();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save voice' })); });
    expect(putAgentProfile.mock.lastCall![2]).toEqual({ createOnly: true });
  });

  it('the form is disabled until the profile read lands', async () => {
    let release!: () => void;
    getAgentProfile.mockReturnValue(new Promise((r) => { release = () => r(PROFILE); }));
    listStoredRefs.mockResolvedValue([]);
    await mount();
    const provider = screen.getByLabelText('Provider') as HTMLSelectElement;
    const save = screen.getByRole('button', { name: 'Save voice' }) as HTMLButtonElement;
    expect([provider.disabled, save.disabled]).toEqual([true, true]);
    await act(async () => { release(); });
    expect([provider.disabled, save.disabled]).toEqual([false, false]);
  });
});
