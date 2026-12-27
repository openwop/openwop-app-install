/**
 * OAuth2 PKCE consent flow (ADR 0024 Phase B / §3). Drives the consent
 * round-trip for `kind:'oauth2'` providers (Google, Slack):
 *
 *   authorize → builds a consent URL bound to (tenantId, userId|orgId) with a
 *               single-use, server-stored `state` + a PKCE `code_verifier`.
 *   callback  → verifies `state`, exchanges `code`→tokens at the provider's
 *               token endpoint, and hands the token material back to the
 *               connections store (KMS-enveloped at rest, never returned).
 *
 * SECURITY POSTURE
 *   - The OAuth CLIENT secret is host-side only — sealed at rest in the
 *     `oauthClientStore` (UI-managed, ADR 0024 § host-managed OAuth client
 *     config) or read from a Cloud Run env var — never sent to the browser,
 *     never stored per-connection.
 *   - `state` is a random 256-bit id; the verifier + scoping live ONLY in the
 *     server-side pending-auth store (a DurableCollection, so the callback can
 *     land on a different Cloud Run instance than `authorize`). Single-use:
 *     consumed (deleted) on the first callback, TTL-expired otherwise.
 *   - Token endpoints are the FIXED, host-controlled URLs from the built-in
 *     manifest — not user-supplied — so the exchange has no SSRF surface. We
 *     still hard-require https.
 */

import { createHash, randomBytes } from 'node:crypto';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { createLogger } from '../../observability/logger.js';
import { getProvider, type ProviderManifest } from './providerRegistry.js';
import { getHostOAuthClient, getHostOAuthLoginConfig } from './oauthClientStore.js';
import { META_LOGIN_PROVIDERS, finishMetaLogin } from './metaLogin.js';
import { guardedEgressFetch, WebhookEgressDeniedError } from '../../host/webhookEgressGuard.js';
import { OpenwopError } from '../../types.js';
import { HELD_BUILTIN_MCP_REACH, canonicalResourceUri, isMcpReachOAuth, verifyAndPinMcpReach } from './mcpReachVerifier.js';
import { VENDOR_ROOT, retiredVendorTwinPath } from '../../middleware/protocolVersion.js';
import { safeInAppPathOr } from '../../host/safeRedirect.js';

const log = createLogger('connections.oauth');

/** A pending consent round-trip, stored server-side between authorize + callback. */
interface PendingAuth {
  state: string;
  provider: string;
  tenantId: string;
  userId?: string;
  scopes: string[];
  codeVerifier: string;
  /** Where to bounce the browser after the callback completes (SPA route). */
  returnTo: string;
  createdAt: string;
  /** RFC 0199 §C (ADR 0753 D9) — the `credential` interrupt this grant was
   *  started from (via its `connectUrl`). Rides the single-use `state`, so the
   *  grant that completes is the only thing that can resolve it. */
  interruptId?: string;
  /** ADR 0806 — the `redirect_uri` the authorize request SENT. The token
   *  exchange MUST present the identical value, and `redirectUri()` changes at
   *  the v1 cut, so a flow that starts before the flip and returns after it
   *  replays this rather than recomputing. Absent on rows minted before it. */
  redirectUri?: string;
}

const pending = new DurableCollection<PendingAuth>('connections:pendingAuth', (p) => p.state);
declareCollection('connections:pendingAuth', { // ADR 1169 P2
  owner: 'connections', description: 'One in-flight OAuth consent: state, provider, tenant, consenting user, scopes, the PKCE verifier, return path, interrupt and redirect URI', tenantKey: 'field', pii: ['userId'], erasure: 'eraser', eraser: 'eraseSubjectConnections', retention: { kind: 'scratch', hours: 1 },
});

/** Pending-auth TTL — a consent round-trip that takes longer than this is stale. */
const PENDING_TTL_MS = 10 * 60_000;

/** Hard ceiling on a token-endpoint request, so a hung provider can't stall the
 *  callback browser navigation or block node execution during a refresh. */
const TOKEN_REQUEST_TIMEOUT_MS = 10_000;

/** Token material we persist (KMS-enveloped) per oauth2 connection. The access
 *  token is short-lived; the refresh token is the durable credential. */
export interface OAuthTokenMaterial {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  /** Absolute expiry of `accessToken` (ISO); absent when the provider omits expires_in. */
  expiresAt?: string;
  /** The provider-side subject/account the consent was granted by, when known. */
  externalSubject?: string;
  scopes: string[];
  /** ADR 0780 D3.1 — the owning row's `generation` when this material was written. */
  generation?: string;
}

const base64url = (buf: Buffer): string =>
  buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// ── OAuth client credentials (host-side; Cloud Run secrets via env) ──────────

interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

/** Read a provider's OAuth client credentials. Resolution order (ADR 0024
 *  § host-managed OAuth client config):
 *    1. the UI-configured host client (sealed at rest in `oauthClientStore`),
 *    2. else the `OPENWOP_OAUTH_<PROVIDER>_CLIENT_ID` / `…_CLIENT_SECRET` env vars.
 *  Returns null when neither is set — the host then honestly cannot offer OAuth
 *  connect for that provider (ADR 0024 RFC-gate honesty rule). The store read
 *  fails closed (a decrypt error reads as absent), so we fall through to env. */
/**
 * Operator kill-switch: `OPENWOP_OAUTH_DISABLED_PROVIDERS=google,slack` makes each
 * listed provider UNCONFIGURED on this deployment — no authorization URL, no token
 * exchange, no refresh, not advertised — whatever client the store or env holds.
 * The honest way to run a deployment (e.g. an RFC 0199 witness side revision) on
 * which a provider held out of §B must not be grantable (ADR 0753 D6/D11).
 */
export function oauthProviderDisabled(provider: string): boolean {
  return (process.env.OPENWOP_OAUTH_DISABLED_PROVIDERS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(provider);
}

export async function oauthClient(provider: string): Promise<OAuthClient | null> {
  if (oauthProviderDisabled(provider)) return null;
  const stored = await getHostOAuthClient(provider);
  if (stored) return stored;
  const key = provider.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const clientId = process.env[`OPENWOP_OAUTH_${key}_CLIENT_ID`];
  const clientSecret = process.env[`OPENWOP_OAUTH_${key}_CLIENT_SECRET`];
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/** True when this host is configured to run OAuth consent for the provider — it
 *  is an oauth2/pkce provider AND its client credentials are present (via the
 *  UI-managed store or env). Drives the `oauthConfigured` honesty flag the UI
 *  uses to enable the Connect button. */
export async function isOAuthConfigured(provider: string): Promise<boolean> {
  const m = getProvider(provider);
  if (!m || m.kind !== 'oauth2' || m.authFlow !== 'pkce') return false;
  return (await oauthClient(provider)) !== null;
}

const stripTrailingSlash = (u: string): string => u.replace(/\/+$/, '');

/** The app (SPA) origin we bounce the browser back to after the callback. Prefer
 *  `OPENWOP_PUBLIC_BASE_URL` (e.g. https://app.openwop.dev); fall back to the
 *  request's own origin for local dev where the backend serves the SPA directly. */
export function appBaseUrl(reqOrigin: string): string {
  const env = process.env.OPENWOP_PUBLIC_BASE_URL;
  return stripTrailingSlash(env && env.trim() ? env.trim() : reqOrigin);
}

/** The backend base the BROWSER can reach for the OAuth callback. In production
 *  the SPA reaches the API through a `/api` rewrite, so the callback the provider
 *  redirects to is NOT the same origin as the run.app backend — set
 *  `OPENWOP_OAUTH_CALLBACK_BASE_URL` to the browser-reachable backend base
 *  (e.g. https://app.openwop.dev/api). Falls back to the app origin, then the
 *  request origin (local dev, where backend === app origin). This MUST match the
 *  redirect URI registered with the provider. */
export function callbackBaseUrl(reqOrigin: string): string {
  const explicit = process.env.OPENWOP_OAUTH_CALLBACK_BASE_URL;
  if (explicit && explicit.trim()) return stripTrailingSlash(explicit.trim());
  // ONE FIXED REDIRECT URI PER PROVIDER (RFC 0199 / oauth.md rule 5). In
  // production the redirect URI must not be derived from the inbound request's
  // origin — a request arriving on a different host would mint an authorization
  // URL whose redirect_uri the attacker's origin chose. Local dev (backend serves
  // the SPA, no env set) keeps the request-origin fallback; production refuses
  // unless a base is configured. Production sets OPENWOP_OAUTH_CALLBACK_BASE_URL,
  // so this changes nothing there.
  const publicBase = process.env.OPENWOP_PUBLIC_BASE_URL;
  if (process.env.NODE_ENV === 'production' && !(publicBase && publicBase.trim())) {
    throw new Error('OAuth redirect URI base is not configured: set OPENWOP_OAUTH_CALLBACK_BASE_URL (or OPENWOP_PUBLIC_BASE_URL) — production never derives it from the request origin');
  }
  return appBaseUrl(reqOrigin);
}

/** The public URL a provider posts inbound events to for a connection (ADR 0024
 *  §6). Same browser/provider-reachable backend base as the OAuth callback.
 *  ADR 0806 — unversioned: it is what an operator pastes into a provider's
 *  console, and the `/v1` twin of it answers `410` once v1 is retired. A
 *  provider still configured with the twin keeps working until then. */
export function inboundIngestUrl(connectionId: string, reqOrigin: string): string {
  return `${callbackBaseUrl(reqOrigin)}${VENDOR_ROOT}/connections-inbound/${encodeURIComponent(connectionId)}`;
}

/** ADR 1053 D3 — the same URL `inboundIngestUrl` shows the operator, for a lane
 *  with no request (a WhatsApp send asking Twilio for status callbacks). Read
 *  from configuration only: `undefined` when no base is configured, never a
 *  request origin and never a throw, so the caller simply asks for no callback. */
export function configuredInboundIngestUrl(connectionId: string): string | undefined {
  const base = [process.env.OPENWOP_OAUTH_CALLBACK_BASE_URL, process.env.OPENWOP_PUBLIC_BASE_URL].map((v) => v?.trim()).find((v) => v);
  return base ? `${stripTrailingSlash(base)}${VENDOR_ROOT}/connections-inbound/${encodeURIComponent(connectionId)}` : undefined;
}

/**
 * The OAuth `redirect_uri`. Unlike the ingest URL it must EQUAL what the
 * provider console holds, on the authorize request and the token exchange,
 * so it cannot move ahead of the operator: it stays on the `/v1` twin (its GET
 * is forwarded, ADR 0806) until the operator has registered the unversioned URI
 * at every provider and sets `OPENWOP_OAUTH_REDIRECT_UNVERSIONED=true`.
 */
/**
 * ADR 0806 — whether a `/v<N>` path is the OAuth callback. It is not on the
 * auth layer's public list (the browser arrives with its session cookie), but
 * a provider holds it, so a flow in flight at the cut must still land: the
 * negotiator forwards a READ of it like any other held address.
 */
// Matched on the UNVERSIONED remainder `retiredVendorTwinPath` yields, never with
// an anchored `/v<N>` literal: that spelling is how a host-owned unversioned
// root is recognised, and `unversioned-mount-guard-complete` reads it as a
// mount named `/v`.
const OAUTH_CALLBACK = new RegExp(`^${VENDOR_ROOT}/connections/[^/]+/callback$`);
export function isOAuthCallbackTwin(versionedPath: string): boolean {
  const rest = retiredVendorTwinPath(versionedPath);
  return rest !== null && OAUTH_CALLBACK.test(rest);
}

/**
 * ADR 1194 O0 — which spelling of the redirect URI to build. `versioned` is the
 * provider-registered `/v1` twin; `unversioned` is the URI the v2 move registers
 * next. A parameter, so the admin read can build the NEXT URI with this same
 * builder without re-reading or faking the env (and so a later opt-back, ADR 1194
 * Q6, is one more caller, not a second builder).
 */
export type RedirectUriVariant = 'versioned' | 'unversioned';

/** The variant this host SENDS today: `unversioned` only under
 *  `OPENWOP_OAUTH_REDIRECT_UNVERSIONED=true`. */
export function configuredRedirectUriVariant(): RedirectUriVariant {
  return (process.env.OPENWOP_OAUTH_REDIRECT_UNVERSIONED ?? '').trim().toLowerCase() === 'true' ? 'unversioned' : 'versioned';
}

export function redirectUri(provider: string, reqOrigin: string, variant: RedirectUriVariant = configuredRedirectUriVariant()): string {
  const rest = `/connections/${encodeURIComponent(provider)}/callback`;
  // CORRECTED 2026-10-04 (v1 end-of-support moved to today): this used to switch
  // to the unversioned URI AT THE CUT, which breaks every provider whose console
  // still holds the `/v1` URI — measured: production's Gmail client does, and a
  // provider console is not something the host can edit. The `/v1` callback GET
  // is forwarded (bodiless 308, ADR 0806 — conformant under the 2.45.11 errata),
  // and the token exchange replays the URI the authorize request sent, so
  // staying on the registered twin works on BOTH sides of the cut. The
  // unversioned URI is an operator opt-in, for once every console holds it.
  const unversioned = variant === 'unversioned';
  // ADR 0812 KEEP: the provider-registered `/v1` twin, byte-identical to what `vendorTwin` built.
  return `${callbackBaseUrl(reqOrigin)}${unversioned ? '' : '/v1'}${VENDOR_ROOT}${rest}`;
}

/** Build the post-callback SPA redirect (success or error), preserving the
 *  same-origin relative `returnTo` from the authorize step. */
export function appReturnUrl(reqOrigin: string, returnTo: string, params: Record<string, string>): string {
  const url = new URL(`${appBaseUrl(reqOrigin)}${returnTo.startsWith('/') ? returnTo : `/${returnTo}`}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

function assertHttps(url: string, label: string): void {
  if (!/^https:\/\//i.test(url)) {
    throw Object.assign(new Error(`${label} MUST be https`), { code: 'insecure_endpoint' });
  }
}

/**
 * RFC 0199 §B.1 — the RFC 8707 `resource` this provider's grant is bound to, or
 * null when §B does not apply (not an MCP reach, or a built-in held out of §B —
 * ADR 0753 D6). Derived from the manifest alone, so the authorize, token and
 * refresh requests of one grant always agree.
 */
export function grantResourceOf(manifest: ProviderManifest): string | null {
  if (!isMcpReachOAuth(manifest) || HELD_BUILTIN_MCP_REACH.has(manifest.id)) return null;
  return canonicalResourceUri(manifest.mcpServer!.url);
}

/**
 * RFC 0199 §B.4 — run §B.3 when an MCP-reach provider is REGISTERED, and pin the
 * verified tuple. Only for a provider this host can actually grant (its OAuth
 * client is configured): an unconfigured one can never reach a grant, so
 * contacting its server would verify nothing that matters. Never throws; a
 * failure here just leaves the pin to the first grant, which runs the same check
 * and refuses on the same terms.
 */
export function verifyMcpReachOnRegistration(manifest: ProviderManifest): void {
  if (grantResourceOf(manifest) === null) return;
  void (async () => {
    if (!(await isOAuthConfigured(manifest.id))) return;
    await verifyAndPinMcpReach(manifest);
  })().catch((err: unknown) => {
    log.warn('mcp reach registration check failed', { provider: manifest.id, error: err instanceof Error ? err.message : String(err) });
  });
}

/** Flatten a provider's WRITE scope groups into the scope strings a write
 *  re-consent must request (ADR 0024 §3 — write is a separate consent step). */
export function writeScopesOf(provider: string): string[] {
  const manifest = getProvider(provider);
  return [...new Set((manifest?.scopes.write ?? []).flatMap((g) => g.scopes))];
}

// ── authorize ────────────────────────────────────────────────────────────────

/**
 * Mint a consent URL (ADR 0024 §3, read-scopes-first). Stores the PKCE verifier
 * + scoping under a single-use `state`. Returns the URL the browser navigates to.
 */
export async function beginAuthorization(input: {
  provider: string;
  tenantId: string;
  userId?: string;
  scopes?: string[];
  /** Phase C re-consent: also request the provider's WRITE scope groups on top
   *  of the read defaults (a separate, explicit consent — ADR 0024 §3). */
  includeWrite?: boolean;
  reqOrigin: string;
  returnTo?: string;
  interruptId?: string;
}): Promise<{ authorizeUrl: string; state: string }> {
  const manifest = getProvider(input.provider);
  if (!manifest) throw Object.assign(new Error(`unknown provider '${input.provider}'`), { code: 'unknown_provider' });
  if (manifest.kind !== 'oauth2' || manifest.authFlow !== 'pkce') {
    throw Object.assign(new Error(`provider '${input.provider}' is not an oauth2/pkce provider`), { code: 'not_oauth2' });
  }
  const client = await oauthClient(input.provider);
  if (!client) {
    throw Object.assign(new Error(`OAuth is not configured for '${input.provider}' on this host`), { code: 'oauth_not_configured' });
  }
  // RFC 0199 §B — an MCP-reach provider is verified (and pinned) BEFORE any
  // authorization URL exists; a refusal means none is issued (§B.3, §E.2).
  const resource = grantResourceOf(manifest);
  if (resource !== null) {
    const verdict = await verifyAndPinMcpReach(manifest);
    if (!verdict.ok) {
      throw new OpenwopError('connection_auth_metadata_mismatch', `The authorization metadata for '${input.provider}' could not be verified against its manifest.`, 422, { provider: input.provider });
    }
  }
  const authorizeEndpoint = manifest.endpoints?.authorize;
  if (!authorizeEndpoint) throw Object.assign(new Error(`provider '${input.provider}' has no authorize endpoint`), { code: 'no_authorize_endpoint' });
  assertHttps(authorizeEndpoint, 'authorize endpoint');

  // Read scopes first; a write re-consent adds the WRITE groups on top of the
  // read defaults so the upgraded grant still covers reads (ADR 0024 §3).
  const baseScopes = input.scopes && input.scopes.length > 0 ? input.scopes : manifest.defaultScopes;
  const withWrite = input.includeWrite ? [...baseScopes, ...writeScopesOf(input.provider)] : baseScopes;
  const scopes = [...new Set([...withWrite, ...(manifest.identityScopes ?? [])])];

  const state = base64url(randomBytes(32));
  const codeVerifier = base64url(randomBytes(64));
  const codeChallenge = base64url(createHash('sha256').update(codeVerifier).digest());

  const sentRedirectUri = redirectUri(input.provider, input.reqOrigin);
  await pending.put({
    state,
    provider: input.provider,
    tenantId: input.tenantId,
    scopes,
    codeVerifier,
    returnTo: sanitizeReturnTo(input.returnTo),
    createdAt: new Date().toISOString(),
    redirectUri: sentRedirectUri,
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.interruptId ? { interruptId: input.interruptId } : {}),
  });

  const url = new URL(authorizeEndpoint);
  url.searchParams.set('client_id', client.clientId);
  url.searchParams.set('redirect_uri', sentRedirectUri);
  url.searchParams.set('response_type', 'code');
  // ADR 1204 — a Meta Business app signs in with Facebook Login for Business: the
  // operator's login configuration (`config_id`) names the permissions, in place of
  // `scope`. Without one configured, the classic `scope` list is sent.
  const loginConfig = META_LOGIN_PROVIDERS.has(input.provider) ? await getHostOAuthLoginConfig(input.provider) : null;
  const configId = loginConfig ? (input.includeWrite ? loginConfig.write : loginConfig.read) : undefined;
  if (configId) url.searchParams.set('config_id', configId);
  else url.searchParams.set('scope', scopes.join(' '));
  url.searchParams.set('state', state);
  // RFC 0199 §A.1 — S256 always, `plain` never; omitted ONLY for a provider that
  // declares `pkce: "unsupported"` (and advertises it, so the weaker posture is visible).
  if (manifest.pkce !== 'unsupported') {
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  if (resource !== null) url.searchParams.set('resource', resource);
  // Google needs these to actually return a refresh_token on re-consent. Meta issues
  // no refresh token at all (ADR 1204), so it gets neither.
  if (manifest.refreshable && !META_LOGIN_PROVIDERS.has(input.provider)) {
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
  }
  return { authorizeUrl: url.toString(), state };
}

/** Only allow same-origin relative return paths — never an open redirect. */
function sanitizeReturnTo(raw: string | undefined): string {
  // ADR 0833 D5 — the shared predicate (this copy accepted `/\evil.com`).
  return safeInAppPathOr(raw, '/connections');
}

// ── callback ─────────────────────────────────────────────────────────────────

/**
 * RFC 0199 §A.4 / RFC 9207 §2.4 — mix-up defense on the authorization response.
 * For a provider with a known issuer: an `iss` that differs by simple string
 * comparison is refused, and a MISSING `iss` is refused when the provider's
 * metadata promises one. Called before any token request. An issuer-less
 * provider is defended by its host-unique redirect URI instead, so its `iss`
 * (if any) is not interpreted.
 */
export function authorizationResponseIssuerOk(provider: string, iss: unknown): boolean {
  const manifest = getProvider(provider);
  if (!manifest?.issuer) return true;
  if (iss === undefined) return manifest.issResponseParameter !== true;
  return typeof iss === 'string' && iss === manifest.issuer;
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * The body of a REFUSED callback (ADR 0753 D1). A refusal must be observable as a
 * 4xx, yet the browser still has to land back in the SPA with the same
 * `?connectError=…&reason=…` a 302 used to carry — so the page meta-refreshes
 * there. `target` is always an `appReturnUrl` (same-origin by construction); it is
 * escaped as an attribute anyway, and the page renders nothing else of the request.
 */
export function callbackRefusalPage(target: string): string {
  const href = target.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!);
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${href}"><title>Connection not completed</title><p><a href="${href}">Continue</a></p>`;
}

/** Consume a pending-auth by `state` (single-use). Returns null if absent,
 *  expired, or already consumed. */
export async function consumePendingAuth(state: string, now: number = Date.now()): Promise<PendingAuth | null> {
  const p = await pending.get(state);
  if (!p) return null;
  // SINGLE-USE IS THE DELETE, not the read (RFC 0199 §A.2). This used to be
  // get-then-delete with `delete()`'s result ignored, so two callbacks carrying the
  // same `state` could both read the row before either deleted it and BOTH go on
  // to exchange the code — a replayed or raced callback minting a second
  // connection. `delete()` reports whether THIS call removed the row, so exactly
  // one concurrent caller wins the claim; every other caller is refused.
  const claimed = await pending.delete(state);
  if (!claimed) return null;
  if (now - new Date(p.createdAt).getTime() > PENDING_TTL_MS) {
    // Never log the `state` itself: it is a bearer handle for an in-flight grant.
    log.warn('oauth state expired', { provider: p.provider });
    return null;
  }
  return p;
}

/**
 * GC abandoned pending-auths. `consumePendingAuth` deletes a row when the
 * callback lands, but a consent the user never completes (closes the tab at the
 * provider) would otherwise leave its row in kv forever. The refresh daemon
 * calls this each tick to keep the store bounded. Returns the count swept.
 */
export async function sweepExpiredPendingAuth(now: number = Date.now()): Promise<number> {
  const stale = (await pending.list()).filter((p) => now - new Date(p.createdAt).getTime() > PENDING_TTL_MS);
  let swept = 0;
  for (const p of stale) {
    if (await pending.delete(p.state)) swept++;
  }
  return swept;
}

/**
 * ADR 0780 D4 — drop a subject's in-flight grants in one tenant. The callback
 * completes without a session (RFC 0199 §A.3 refuses only a MISMATCHED one), so a
 * grant started before an erasure would otherwise land a fresh connection for the
 * erased subject afterwards. Returns the count removed.
 */
export async function deletePendingAuthFor(tenantId: string, userIds: ReadonlySet<string>): Promise<number> {
  let removed = 0;
  for (const p of await pending.list()) {
    if (p.tenantId === tenantId && p.userId !== undefined && userIds.has(p.userId) && (await pending.delete(p.state))) removed++;
  }
  return removed;
}

/** Exchange an authorization code for tokens at the provider's token endpoint. */
export async function exchangeCodeForTokens(input: {
  provider: string;
  code: string;
  codeVerifier: string;
  scopes: string[];
  reqOrigin: string;
  /** The value the authorize request sent (`PendingAuth.redirectUri`). */
  redirectUri?: string;
}): Promise<OAuthTokenMaterial> {
  const manifest = getProvider(input.provider);
  if (!manifest) throw Object.assign(new Error(`unknown provider '${input.provider}'`), { code: 'unknown_provider' });
  const client = await oauthClient(input.provider);
  if (!client) throw Object.assign(new Error('oauth_not_configured'), { code: 'oauth_not_configured' });
  const tokenEndpoint = manifest.endpoints?.token;
  if (!tokenEndpoint) throw Object.assign(new Error('no token endpoint'), { code: 'no_token_endpoint' });
  assertHttps(tokenEndpoint, 'token endpoint');

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri ?? redirectUri(input.provider, input.reqOrigin),
    client_id: client.clientId,
    client_secret: client.clientSecret,
    ...(manifest.pkce !== 'unsupported' ? { code_verifier: input.codeVerifier } : {}),
    ...(grantResourceOf(manifest) !== null ? { resource: grantResourceOf(manifest)! } : {}),
  });
  const tokens = await postTokenRequest(tokenEndpoint, form, manifest);
  const material = shapeTokenMaterial(tokens, input.scopes, { manifest, clientId: client.clientId });
  // ADR 1204 — Meta: long-lived token, the permissions actually granted, the real expiry.
  if (META_LOGIN_PROVIDERS.has(input.provider)) {
    return finishMetaLogin(material, { tokenEndpoint, clientId: client.clientId, clientSecret: client.clientSecret });
  }
  return material;
}

/** Mint a fresh access token from a stored refresh token (ADR 0024 §4). */
export async function refreshAccessToken(input: {
  provider: string;
  refreshToken: string;
  scopes: string[];
}): Promise<OAuthTokenMaterial> {
  const manifest = getProvider(input.provider);
  if (!manifest) throw Object.assign(new Error(`unknown provider '${input.provider}'`), { code: 'unknown_provider' });
  const client = await oauthClient(input.provider);
  if (!client) throw Object.assign(new Error('oauth_not_configured'), { code: 'oauth_not_configured' });
  const tokenEndpoint = manifest.endpoints?.token;
  if (!tokenEndpoint) throw Object.assign(new Error('no token endpoint'), { code: 'no_token_endpoint' });
  assertHttps(tokenEndpoint, 'token endpoint');

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: input.refreshToken,
    client_id: client.clientId,
    client_secret: client.clientSecret,
    ...(grantResourceOf(manifest) !== null ? { resource: grantResourceOf(manifest)! } : {}),
  });
  const tokens = await postTokenRequest(tokenEndpoint, form, manifest);
  const material = shapeTokenMaterial(tokens, input.scopes, { manifest, clientId: client.clientId });
  // Token-rotation: providers may omit a fresh refresh_token (keep the old one).
  if (!material.refreshToken) material.refreshToken = input.refreshToken;
  return material;
}

interface RawTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  // Slack returns the granted identity differently; capture what we can.
  authed_user?: { id?: string; access_token?: string; scope?: string };
  /** OIDC (`openid` granted): the account identity, read for `sub` only. */
  id_token?: string;
  bot_user_id?: string;
  team?: { id?: string };
  ok?: boolean;
  error?: string;
}

/**
 * ADR 1214 D1 — whether a failed token request may clear on its own. Only failures known
 * to be temporary are `transient`: a network error or timeout, a 5xx or 429, or an OAuth
 * `temporarily_unavailable` / `server_error`. Everything else, including every RFC 6749
 * §5.2 refusal (`invalid_grant`, `invalid_client`, …) and anything unclear, is
 * `permanent`, which is how every failure was treated before this ADR.
 */
export type RefreshFailureClass = 'transient' | 'permanent';
/** ADR 1214 D2 — the closed reason a transient failure is recorded under. Never the
 *  provider's body, which can echo a token. */
export type RefreshFailureReason = 'network' | 'timeout' | 'http_5xx' | 'http_429' | 'provider_unavailable';

/** The OAuth `error` values a refusal is logged under; anything else logs as `other`. */
const RFC6749_TOKEN_ERRORS: ReadonlySet<string> = new Set([
  'invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope',
]);
const TRANSIENT_OAUTH_ERRORS: ReadonlySet<string> = new Set(['temporarily_unavailable', 'server_error']);

/** A failed token request, classified (ADR 1214 D1). `code` stays `token_exchange_failed`. */
export type TokenRequestError = Error & {
  code: 'token_exchange_failed';
  refreshFailure: RefreshFailureClass;
  /** Set on a transient failure only. */
  reason?: RefreshFailureReason;
  /** The OAuth `error` on a refusal, from the closed RFC 6749 §5.2 set, else `other`. */
  oauthError?: string;
};

function tokenRequestError(message: string, refreshFailure: RefreshFailureClass, extra: { reason?: RefreshFailureReason; oauthError?: string } = {}): TokenRequestError {
  return Object.assign(new Error(message), { code: 'token_exchange_failed' as const, refreshFailure, ...extra });
}

/** ADR 1214 D1 — true only for an error `postTokenRequest` classified as transient. */
export function isTransientTokenError(err: unknown): err is TokenRequestError & { reason: RefreshFailureReason } {
  return typeof err === 'object' && err !== null && (err as Partial<TokenRequestError>).refreshFailure === 'transient';
}

async function postTokenRequest(endpoint: string, form: URLSearchParams, manifest: ProviderManifest): Promise<RawTokenResponse> {
  let res: Awaited<ReturnType<typeof guardedEgressFetch>>;
  try {
    // Bound the request: a hung provider token endpoint would otherwise stall the
    // browser on the callback and (via liveSecretFor) node execution mid-run.
    // (2026-07 vuln-scan) SSRF-guarded egress (defense-in-depth for a compromised/
    // unsigned pack manifest whose token endpoint points at an internal address).
    res = await guardedEgressFetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    log.warn('token request failed', { provider: manifest.id, timedOut, error: err instanceof Error ? err.message : String(err) });
    // ADR 1214 D1 — only a timeout or a real network failure may clear on its own.
    // The egress guard's own refusals (a private address, a non-https or invalid
    // URL, a redirect) are configuration, and no retry fixes them.
    const network = !timedOut && isNetworkFailure(err);
    throw tokenRequestError(timedOut ? 'token endpoint timed out' : 'token request failed', timedOut || network ? 'transient' : 'permanent', timedOut ? { reason: 'timeout' } : network ? { reason: 'network' } : {});
  }
  const text = await res.text();
  let parsed: RawTokenResponse;
  try {
    parsed = JSON.parse(text) as RawTokenResponse;
  } catch {
    // A 5xx/429 page is the provider being down or busy; a non-JSON 2xx/4xx is not.
    const httpTransient = httpTransientReason(res.status);
    throw tokenRequestError(`token endpoint returned non-JSON (${res.status})`, httpTransient ? 'transient' : 'permanent', httpTransient ? { reason: httpTransient } : {});
  }
  // Slack returns HTTP 200 with `{ok:false, error}` on failure — treat as error.
  if (!res.ok || parsed.ok === false || parsed.error) {
    log.warn('token exchange failed', { provider: manifest.id, status: res.status, error: parsed.error });
    const oauthError = typeof parsed.error === 'string' ? parsed.error : undefined;
    // A named refusal decides it whatever the status; otherwise the status does.
    const reason: RefreshFailureReason | undefined = oauthError !== undefined
      ? (TRANSIENT_OAUTH_ERRORS.has(oauthError) ? 'provider_unavailable' : undefined)
      : httpTransientReason(res.status);
    throw tokenRequestError(`token exchange failed: ${parsed.error ?? res.status}`, reason ? 'transient' : 'permanent', reason
      ? { reason }
      : { oauthError: oauthError !== undefined && RFC6749_TOKEN_ERRORS.has(oauthError) ? oauthError : 'other' });
  }
  return parsed;
}

/** ADR 1214 D1 — undici reports a network failure as `TypeError: fetch failed`
 *  with the cause attached. An egress-guard denial or a refused redirect arrives
 *  the same way, so the cause chain decides. */
function isNetworkFailure(err: unknown): boolean {
  if (!(err instanceof TypeError)) return false;
  for (let cur: unknown = err, depth = 0; cur instanceof Error && depth < 5; cur = cur.cause, depth++) {
    if (cur instanceof WebhookEgressDeniedError) return false;
    if (/redirect/i.test(cur.message)) return false;
  }
  return true;
}

/** ADR 1214 D1 — a 5xx or 429 is the provider down or busy; any other status is not. */
function httpTransientReason(status: number): RefreshFailureReason | undefined {
  if (status === 429) return 'http_429';
  if (status >= 500 && status <= 599) return 'http_5xx';
  return undefined;
}

/** Normalize a provider's token response into our stored shape. Slack nests the
 *  user token under `authed_user`; Google/standard OAuth use the top level. */
/**
 * #5983 — the account `sub` of an OIDC `id_token` that came straight back from the
 * provider's token endpoint. OIDC Core §3.1.3.7 lets TLS to the token endpoint stand
 * in for the signature check on that channel; the claims are still checked: `iss`
 * is the manifest's issuer (Google also sends it without the scheme), `aud` names
 * this host's client, and the token has not expired. Anything else is `undefined`,
 * never a guess.
 *
 * Do NOT drop the `iss`/`aud`/`exp` checks to "simplify": with no signature check
 * they are what makes reading this token legal. And never call this on an id_token
 * from any other channel (a redirect, a body, a header): only the token endpoint's
 * own TLS response qualifies.
 */
export function idTokenSubject(idToken: string | undefined, expected: { issuer: string | undefined; clientId: string }, nowMs: number = Date.now()): string | undefined {
  if (!idToken || !expected.issuer) return undefined;
  const part = idToken.split('.')[1];
  if (!part) return undefined;
  let claims: { iss?: unknown; aud?: unknown; exp?: unknown; sub?: unknown };
  try {
    claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as typeof claims;
  } catch {
    return undefined;
  }
  const issuer = expected.issuer;
  const issOk = claims.iss === issuer || (typeof claims.iss === 'string' && `https://${claims.iss}` === issuer);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const expOk = typeof claims.exp === 'number' && claims.exp * 1000 > nowMs;
  if (!issOk || !aud.includes(expected.clientId) || !expOk) return undefined;
  return typeof claims.sub === 'string' && claims.sub.length > 0 && claims.sub.length <= 255 ? claims.sub : undefined;
}

function shapeTokenMaterial(raw: RawTokenResponse, requestedScopes: string[], oidc?: { manifest: ProviderManifest; clientId: string }): OAuthTokenMaterial {
  const accessToken = raw.authed_user?.access_token ?? raw.access_token;
  if (!accessToken) throw Object.assign(new Error('token response had no access_token'), { code: 'token_exchange_failed' });
  const grantedScopes = (raw.authed_user?.scope ?? raw.scope)?.split(/[ ,]+/).filter(Boolean);
  const material: OAuthTokenMaterial = {
    accessToken,
    tokenType: raw.token_type ?? 'Bearer',
    scopes: grantedScopes && grantedScopes.length > 0 ? grantedScopes : requestedScopes,
  };
  if (raw.refresh_token) material.refreshToken = raw.refresh_token;
  if (typeof raw.expires_in === 'number' && raw.expires_in > 0) {
    material.expiresAt = new Date(Date.now() + raw.expires_in * 1000).toISOString();
  }
  const subject = raw.authed_user?.id ?? raw.team?.id
    ?? (oidc ? idTokenSubject(raw.id_token, { issuer: oidc.manifest.issuer, clientId: oidc.clientId }) : undefined);
  if (subject) material.externalSubject = subject;
  return material;
}

export async function __resetPendingAuth(): Promise<void> {
  await pending.__clear();
}
