/**
 * ADR 1212 Decision A3 — the host's speech-provider descriptors
 * (`GET /host/openwop-app/speech/providers`), the ONE list the Keys page and the
 * agent voice panel read instead of hard-coding their own.
 *
 * The backend SSoT is `backend/typescript/src/providers/speechProviders.ts`.
 * A speech-only provider (ElevenLabs) is not in `providers.json`, which is the
 * chat catalog.
 */
import { requestJson } from '../../client/requestJson.js';

export const SPEECH_PROVIDERS_PATH = '/host/openwop-app/speech/providers';

export interface SpeechProviderDescriptor {
  id: string;
  label: string;
  /** A server-held key serves a request that names no key. */
  managed: boolean;
  /** A user's own key can be used. */
  byok: boolean;
  voiceLookup: 'closed-set' | 'api' | 'none';
  apiKeyConsoleUrl?: string;
  voiceIdExample?: string;
  testOnly?: true;
}

function isDescriptor(v: unknown): v is SpeechProviderDescriptor {
  if (!v || typeof v !== 'object') return false;
  const d = v as Record<string, unknown>;
  return typeof d.id === 'string' && d.id.length > 0 && typeof d.label === 'string'
    && typeof d.managed === 'boolean' && typeof d.byok === 'boolean';
}

/** Throws on a failed or malformed read: a caller must tell "unknown" from "none". */
export async function listSpeechProviders(): Promise<SpeechProviderDescriptor[]> {
  const body = await requestJson<{ providers: SpeechProviderDescriptor[] }>(SPEECH_PROVIDERS_PATH, {
    guard: (v): v is { providers: SpeechProviderDescriptor[] } =>
      !!v && typeof v === 'object' && Array.isArray((v as { providers?: unknown }).providers)
      && ((v as { providers: unknown[] }).providers).every(isDescriptor),
  });
  return body.providers;
}
