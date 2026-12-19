/**
 * ADR 1212 Decision A3 — `GET /host/openwop-app/speech/providers` (non-normative,
 * under `/host/openwop-app/*`, never on the OpenWOP wire).
 *
 * Serves the speech-provider descriptors (`providers/speechProviders.ts`) so the
 * Keys page and the agent voice panel read the host's ONE list instead of
 * hard-coding their own. Descriptors only: no secret, no per-tenant state, so
 * the read is open to any session that can reach the Keys page (anonymous
 * sessions can store keys too). The test-only `mock` provider is served only
 * under the test seam.
 */
import type { Express, Request, Response } from 'express';
import { mockProviderEnabled } from '../aiProviders/aiProvidersHost.js';
import { servedSpeechProviders } from '../providers/speechProviders.js';

export const SPEECH_PROVIDERS_PATH = '/host/openwop-app/speech/providers';

export function registerSpeechProviderRoutes(app: Express): void {
  app.get(SPEECH_PROVIDERS_PATH, (_req: Request, res: Response) => {
    res.json({ providers: servedSpeechProviders(mockProviderEnabled()) });
  });
}
