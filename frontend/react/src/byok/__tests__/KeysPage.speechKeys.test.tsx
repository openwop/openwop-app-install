/**
 * ADR 1212 A3 — a speech-only key (ElevenLabs) has a home on the Keys page.
 *
 * ElevenLabs is not in `providers.json` (the chat catalog), so before A3 a stored
 * `elevenlabs:main` landed in the "Unscoped" warning bucket and there was no way
 * to add one here. The page now reads the host's speech-provider list and gives
 * each speech-only provider its own card under "Voice and narration keys".
 *
 * Red when (sabotage-witnessed 2026-12-03): the speech ids are left out of the
 * ref grouping (the ref falls back to Unscoped); OpenAI/Google are given a
 * second, speech card (chat ids not excluded); a failed providers read renders
 * as nothing (the notice is dropped).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { EffectiveAccess } from '../../client/accessClient.js';
import type { SpeechProviderDescriptor } from '../lib/speechProvidersClient.js';

type AccessModule = typeof import('../../client/useEffectiveAccess.js');
type ByokClient = typeof import('../lib/byokClient.js');
const OWNER: EffectiveAccess = { roles: [], scopes: [], basis: 'tenant-owner' };
vi.mock('../../client/useEffectiveAccess.js', async (orig) => ({
  ...(await orig<AccessModule>()),
  useEffectiveAccessState: () => ({ access: OWNER, resolved: true }),
}));
const listStoredRefs = vi.fn<ByokClient['listStoredRefs']>();
vi.mock('../lib/byokClient.js', async (orig) => ({
  ...(await orig<ByokClient>()),
  listStoredRefs: () => listStoredRefs(),
  getActiveConfig: vi.fn<ByokClient['getActiveConfig']>(async () => ({ config: null, valid: false, anonymous: false })),
  getAiDefault: vi.fn<ByokClient['getAiDefault']>(async () => null),
}));
const listSpeechProviders = vi.fn<() => Promise<SpeechProviderDescriptor[]>>();
vi.mock('../lib/speechProvidersClient.js', async (orig) => ({
  ...(await orig<typeof import('../lib/speechProvidersClient.js')>()),
  listSpeechProviders: () => listSpeechProviders(),
}));
vi.mock('../../chrome/hubContext.js', () => ({ useHub: () => ({ embedded: true }) }));
vi.mock('../SubscriptionCredentialCard.js', () => ({ SubscriptionCredentialCard: () => null }));

const { KeysPage } = await import('../KeysPage.js');

const DESCRIPTORS: SpeechProviderDescriptor[] = [
  { id: 'minimax', label: 'MiniMax', managed: true, byok: true, voiceLookup: 'closed-set' },
  { id: 'openai', label: 'OpenAI', managed: false, byok: true, voiceLookup: 'closed-set' },
  { id: 'google', label: 'Google', managed: false, byok: true, voiceLookup: 'closed-set' },
  { id: 'elevenlabs', label: 'ElevenLabs', managed: false, byok: true, voiceLookup: 'api', apiKeyConsoleUrl: 'https://elevenlabs.example/keys' },
];

beforeEach(() => {
  listStoredRefs.mockReset();
  listSpeechProviders.mockReset();
});
afterEach(cleanup);

const table = (caption: string): HTMLElement => {
  const t = screen.getByText(caption, { selector: 'caption' }).closest('table');
  if (!t) throw new Error(`no table for caption ${caption}`);
  return t;
};

describe('ADR 1212 A3 — speech-only keys on the Keys page', () => {
  it('an elevenlabs:main ref lists under ElevenLabs, not Unscoped', async () => {
    listStoredRefs.mockResolvedValue(['elevenlabs:main', 'openai:prod']);
    listSpeechProviders.mockResolvedValue(DESCRIPTORS);
    render(<KeysPage />);
    expect(within(await screen.findByText('Stored ElevenLabs keys', { selector: 'caption' }).then(() => table('Stored ElevenLabs keys'))).getByText('elevenlabs:main')).toBeTruthy();
    expect(screen.getByText('Voice and narration keys')).toBeTruthy();
    expect(screen.queryByText('Unscoped')).toBeNull();
  });

  it('"Use for chat" is offered on a chat key and never on a speech-only key', async () => {
    listStoredRefs.mockResolvedValue(['openai:prod', 'elevenlabs:main']);
    listSpeechProviders.mockResolvedValue(DESCRIPTORS);
    render(<KeysPage />);
    await screen.findByText('Stored ElevenLabs keys', { selector: 'caption' });
    // The chat key's button proves the action is live before its absence means anything.
    await within(table('Stored OpenAI keys')).findByRole('button', { name: /openai:prod.*chat|chat.*openai:prod/i });
    expect(within(table('Stored ElevenLabs keys')).queryByRole('button', { name: /chat/i })).toBeNull();
  });

  it('OpenAI and Google keep one card each (their chat card covers speech)', async () => {
    listStoredRefs.mockResolvedValue(['openai:prod', 'elevenlabs:main']);
    listSpeechProviders.mockResolvedValue(DESCRIPTORS);
    render(<KeysPage />);
    await screen.findByText('Stored ElevenLabs keys', { selector: 'caption' });
    expect(screen.getAllByText('Stored OpenAI keys', { selector: 'caption' })).toHaveLength(1);
    expect(screen.queryByText('Stored MiniMax keys', { selector: 'caption' })).toBeNull();
  });

  it('a failed providers read is a stated state with a retry, not silence', async () => {
    listStoredRefs.mockResolvedValue(['elevenlabs:main']);
    listSpeechProviders.mockRejectedValue(new Error('503'));
    render(<KeysPage />);
    expect(await screen.findByText(/voice providers couldn.t be loaded/i)).toBeTruthy();
    // Without the list the ref cannot be attributed; the notice says so.
    expect((await screen.findAllByText('Unscoped keys')).length).toBeGreaterThan(0);
  });
});
