/**
 * ADR 1212 Decision A2 — speech host-extension routes (non-normative, under
 * `/host/openwop-app/*`, never on the OpenWOP wire).
 *
 *   GET /host/openwop-app/speech/voices/verify?provider=…&voiceId=…&credentialRef=…
 *
 * A PREFLIGHT, not a run step: it answers "does this voice exist for this key"
 * before a paid synthesis, outside any run, so no replay fork ever has to serve
 * or refuse it. The body is exactly `verifySpeechVoice`'s verdict union.
 *
 * Authorization is the predicate that gates USING the credential for synthesis in
 * this tenant: an anonymous principal is refused; the ref is read from the
 * caller's own tenant vault only (a ref another tenant holds simply is not
 * there); a ref named for another vendor is refused before its value is read
 * (`explicitRefNamesOtherProvider`); a reserved ref is refused by the one
 * user-named-ref door; and the same `enforcePolicy` + `resolveCredential` path
 * synthesis takes decides the rest. The key never leaves the process except to
 * the provider.
 */
import type { Express, Request, Response, NextFunction } from 'express';
import { AiProviderError, CREDENTIAL_PROVIDERS, type AdapterScope } from '../aiProviders/aiProvidersHost.js';
import { explicitRefNamesOtherProvider, pickCredentialRef } from '../aiProviders/credentialRefLadder.js';
import { resolveUserNamedSecret } from '../byok/userNamedSecret.js';
import { listSecretRefs } from '../byok/secretResolver.js';
import type { HostAdapterSuite } from '../host/index.js';
import { requireNonAnonymousPrincipal } from '../middleware/auth.js';
import { sendError } from '../middleware/errorEnvelope.js';
import { OpenwopError } from '../types.js';
import { assertLookupVoiceId, verifySpeechVoice } from '../providers/speechVoices.js';

export const SPEECH_VOICE_VERIFY_PATH = '/host/openwop-app/speech/voices/verify';

function queryString(req: Request, name: string): string | undefined {
  const v = req.query[name];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * The secrets view for ONE lookup: only the ref the ladder would pick for this
 * provider, read from the caller's own tenant. A ref named for another vendor is
 * never read (it reaches `resolveCredential` absent, which refuses it by name).
 */
async function lookupSecrets(tenantId: string, provider: string, credentialRef: string | undefined): Promise<Record<string, string>> {
  if (explicitRefNamesOtherProvider(provider, credentialRef, CREDENTIAL_PROVIDERS) !== null) return {};
  let ref = credentialRef;
  if (!ref) {
    const pick = pickCredentialRef(provider, undefined, await listSecretRefs({ tenantId }));
    if (pick.ref === null) return {};
    ref = pick.ref;
  }
  const value = await resolveUserNamedSecret(ref, { tenantId });
  return value ? { [ref]: value } : {};
}

/** HTTP status for a typed refusal: the caller's request or key, never a 5xx. */
function statusFor(err: AiProviderError): number {
  if (err.code === 'provider_policy_denied') return 403;
  return 400;
}

export function registerSpeechRoutes(app: Express, deps: { hostSuite?: HostAdapterSuite }): void {
  const signedIn = requireNonAnonymousPrincipal('the speech voice lookup');

  app.get(SPEECH_VOICE_VERIFY_PATH, signedIn, async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!deps.hostSuite) {
        sendError(res, 503, 'host_capability_missing', 'aiProviders adapter not wired.');
        return;
      }
      const provider = queryString(req, 'provider');
      const voiceId = queryString(req, 'voiceId');
      const credentialRef = queryString(req, 'credentialRef');
      if (!provider) { sendError(res, 400, 'invalid_request', 'provider is required.', { field: 'provider' }); return; }
      if (!voiceId) { sendError(res, 400, 'invalid_request', 'voiceId is required.', { field: 'voiceId' }); return; }
      // The voice id goes into a URL path: refused before any secret is read.
      assertLookupVoiceId(voiceId);
      const tenantId = req.tenantId ?? 'default';
      const scope: AdapterScope = {
        runId: 'speech-voice-lookup',
        nodeId: 'speech.voices.verify',
        tenantId,
        attempt: 1,
        secrets: await lookupSecrets(tenantId, provider, credentialRef),
        policyResolver: deps.hostSuite.providerPolicyResolver,
      };
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const verdict = await verifySpeechVoice(scope, { provider, voiceId, ...(credentialRef ? { credentialRef } : {}) }, { signal: ac.signal });
      res.json(verdict);
    } catch (err) {
      if (err instanceof AiProviderError) {
        sendError(res, statusFor(err), err.code, err.message, err.details);
        return;
      }
      // A reserved ref (`credential_ref_reserved`, 403) from the user-named-ref door.
      if (err instanceof OpenwopError) {
        sendError(res, err.httpStatus, err.code, err.message, err.details);
        return;
      }
      next(err);
    }
  });
}
