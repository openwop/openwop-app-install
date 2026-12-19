/**
 * ADR 1212 Decision A3 — the ONE list of speech-synthesis providers this host
 * routes, as descriptors. `SPEECH_PROVIDERS`, `MANAGED_SPEECH_PROVIDERS` (and so
 * `CREDENTIAL_PROVIDERS`) in `aiProviders/aiProvidersHost.ts` are derived from
 * it, and `GET /host/openwop-app/speech/providers` serves it to the Keys page and
 * the agent voice panel, which used to carry their own hard-coded copies.
 *
 * Pure data, no imports: `aiProvidersHost.ts` reads it at module load.
 *
 * A speech provider is deliberately NOT in the repo-root `providers.json`: that
 * file is the CHAT catalog (its frontend validator requires chat models, and an
 * adopter that mounts its own copy would have to re-cut and re-hash it to see a
 * speech-only provider). ADR 1212 § 2.4, alternative A-d.
 *
 * The parity test (`test/adr1212-speech-provider-descriptors.test.ts`) pins the
 * ids to the dispatch arms of `callSpeechSynthesizer`.
 */

export interface SpeechProviderDescriptor {
  /** The `provider` a `ctx.callSpeechSynthesizer` request names. */
  id: string;
  /** Brand name (a proper noun, not translated). */
  label: string;
  /** A server-held key serves a request that names no `credentialRef`. */
  managed: boolean;
  /** A user's own key (`<id>:<name>` on the Keys page) can be used. */
  byok: boolean;
  /**
   * How `verifySpeechVoice` (ADR 1212 A1) answers for this provider:
   * `closed-set` from the host's own voice list, `api` from the provider with
   * the user's key, `none` when no lookup exists.
   */
  voiceLookup: 'closed-set' | 'api' | 'none';
  /** Where a user creates a key. */
  apiKeyConsoleUrl?: string;
  /** Example voice id for the voice field's placeholder. */
  voiceIdExample?: string;
  /** Conformance-only (no network, no key): served only under the test seam. */
  testOnly?: true;
}

export const SPEECH_PROVIDER_DESCRIPTORS: readonly SpeechProviderDescriptor[] = [
  { id: 'minimax', label: 'MiniMax', managed: true, byok: true, voiceLookup: 'closed-set', apiKeyConsoleUrl: 'https://www.minimax.io/platform', voiceIdExample: 'English_expressive_narrator' },
  { id: 'openai', label: 'OpenAI', managed: false, byok: true, voiceLookup: 'closed-set', apiKeyConsoleUrl: 'https://platform.openai.com/api-keys', voiceIdExample: 'alloy' },
  { id: 'google', label: 'Google', managed: false, byok: true, voiceLookup: 'closed-set', apiKeyConsoleUrl: 'https://aistudio.google.com/apikey', voiceIdExample: 'Kore' },
  { id: 'elevenlabs', label: 'ElevenLabs', managed: false, byok: true, voiceLookup: 'api', apiKeyConsoleUrl: 'https://elevenlabs.io/app/settings/api-keys', voiceIdExample: '21m00Tcm4TlvDq8ikWAM' },
  { id: 'mock', label: 'Mock', managed: true, byok: false, voiceLookup: 'none', testOnly: true },
];

/** Every provider id the speech dispatch routes, the test-only mock included. */
export const SPEECH_PROVIDER_IDS: readonly string[] = SPEECH_PROVIDER_DESCRIPTORS.map((d) => d.id);

/** Providers with a managed (server-held) speech key on this host. */
export const MANAGED_SPEECH_PROVIDER_IDS: readonly string[] = SPEECH_PROVIDER_DESCRIPTORS.filter((d) => d.managed).map((d) => d.id);

/** The descriptors a client may see: the test-only mock only under the test seam. */
export function servedSpeechProviders(testSeamOn: boolean): SpeechProviderDescriptor[] {
  return SPEECH_PROVIDER_DESCRIPTORS.filter((d) => !d.testOnly || testSeamOn).map((d) => ({ ...d }));
}
