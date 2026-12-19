/**
 * ADR 1212 A3 — the agent voice panel reads the host's speech-provider list and
 * offers only the keys that name the chosen provider.
 *
 * Before A3 the panel had its own provider list and offered EVERY stored ref, so
 * a Google key could be paired with ElevenLabs and was refused only at synthesis.
 *
 * Red when (sabotage-witnessed 2026-12-03): the key picker lists every stored ref
 * again; the provider list stops coming from the host (a provider the host adds
 * does not appear); a managed provider asks for a key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { AgentProfile } from '../rosterClient.js';
import type { SpeechProviderDescriptor } from '../../byok/lib/speechProvidersClient.js';

type RosterClient = typeof import('../rosterClient.js');
const { getAgentProfile, listStoredRefs, listSpeechProviders } = vi.hoisted(() => ({
  getAgentProfile: vi.fn<RosterClient['getAgentProfile']>(),
  listStoredRefs: vi.fn<typeof import('../../byok/lib/byokClient.js')['listStoredRefs']>(),
  listSpeechProviders: vi.fn<() => Promise<SpeechProviderDescriptor[]>>(),
}));
vi.mock('../rosterClient.js', async (orig) => ({ ...(await orig<RosterClient>()), getAgentProfile }));
vi.mock('../../byok/lib/byokClient.js', async (orig) => ({
  ...(await orig<typeof import('../../byok/lib/byokClient.js')>()),
  listStoredRefs,
}));
vi.mock('../../byok/lib/speechProvidersClient.js', async (orig) => ({
  ...(await orig<typeof import('../../byok/lib/speechProvidersClient.js')>()),
  listSpeechProviders,
}));

import { AgentVoicePanel } from '../AgentVoicePanel.js';

const profile = (voice: Record<string, string>): AgentProfile => ({
  profileId: 'p-1', tenantId: 't1', roleKey: 'custom',
  autonomy: { level: 'review', specLevel: 'draft-only' },
  configParameters: { voice },
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
});

const DESCRIPTORS: SpeechProviderDescriptor[] = [
  { id: 'minimax', label: 'MiniMax', managed: true, byok: true, voiceLookup: 'closed-set' },
  { id: 'openai', label: 'OpenAI', managed: false, byok: true, voiceLookup: 'closed-set' },
  { id: 'elevenlabs', label: 'ElevenLabs', managed: false, byok: true, voiceLookup: 'api', voiceIdExample: '21m00Tcm4TlvDq8ikWAM' },
  { id: 'newvoice', label: 'NewVoice', managed: false, byok: true, voiceLookup: 'none' },
];

const mount = async (): Promise<void> => {
  render(<AgentVoicePanel rosterId="agent-1" />);
  await act(async () => {});
};
const optionNames = (label: string): string[] =>
  [...(screen.getByLabelText(label) as HTMLSelectElement).options].map((o) => o.textContent ?? '');

afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  listStoredRefs.mockResolvedValue(['elevenlabs:main', 'byok:elevenlabs', 'google:prod', 'openai:prod', 'my-key']);
  listSpeechProviders.mockResolvedValue(DESCRIPTORS);
});

describe('ADR 1212 A3 — AgentVoicePanel on the shared speech-provider list', () => {
  it('offers only keys naming the chosen provider', async () => {
    getAgentProfile.mockResolvedValue(profile({ provider: 'elevenlabs', voiceId: 'v1' }));
    await mount();
    expect(optionNames('API key (BYOK)').slice(1).sort()).toEqual(['byok:elevenlabs', 'elevenlabs:main']);
  });

  it('the provider list comes from the host (a new provider appears)', async () => {
    getAgentProfile.mockResolvedValue(profile({ provider: 'elevenlabs', voiceId: 'v1' }));
    await mount();
    expect(optionNames('Provider')).toContain('NewVoice');
  });

  it('a managed provider does not ask for a key', async () => {
    getAgentProfile.mockResolvedValue(profile({ provider: 'minimax', voiceId: 'v1' }));
    await mount();
    expect(screen.queryByLabelText('API key (BYOK)')).toBeNull();
  });

  it('a failed providers read is stated, and the saved provider stays selected', async () => {
    listSpeechProviders.mockRejectedValue(new Error('503'));
    getAgentProfile.mockResolvedValue(profile({ provider: 'elevenlabs', voiceId: 'v1', credentialRef: 'elevenlabs:main' }));
    await mount();
    expect(screen.getByText(/voice providers couldn.t be loaded/i)).toBeTruthy();
    expect((screen.getByLabelText('Provider') as HTMLSelectElement).value).toBe('elevenlabs');
    expect((screen.getByLabelText('API key (BYOK)') as HTMLSelectElement).value).toBe('elevenlabs:main');
  });
});
