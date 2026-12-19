/**
 * Connections feature client (host-extension, non-normative). Wraps
 * /host/openwop-app/{connections,providers}/*. Always-on — Connections graduated
 * off its feature toggle to a permanent admin surface (ADR 0024 § Correction).
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { ApiError } from '../../client/requestJson.js';

export interface Provider {
  id: string;
  label: string;
  kind: string;
  reach: string;
  refreshable: boolean;
  /** True when this host can run the OAuth consent flow for the provider
   *  (oauth2 provider AND host-side client creds configured). */
  oauthConfigured?: boolean;
  /** The provider's WRITE scope strings — present means a write re-consent is
   *  offerable (ADR 0024 Phase C). */
  writeScopes?: string[];
  /** Commercial vendor/ecosystem ("Microsoft 365", "Google", …) — groups the
   *  catalog so a company connects by the vendors it uses. Presentational. */
  vendor?: string;
}

export interface Connection {
  connectionId: string;
  provider: string;
  kind: string;
  displayName: string;
  status: string;
  scopes: string[];
  connectedAt: string;
  updatedAt?: string;
  /** Which provider-side account granted it (oauth2), when the provider says. */
  externalSubject?: string;
  /** Per-user connection owner (absent for org/workspace). */
  userId?: string;
  /** Org-shared connection (absent for user/workspace). */
  orgId?: string;
  /** ADR 0783 D1 — set when workflows may call this connection as a data source. */
  dataSource?: { baseUrl: string; updatedAt: string };
  /** When the access token ends (oauth2), if the provider says. */
  expiresAt?: string;
  /** ADR 1204 P2 — set when the connection cannot refresh and ends within a week:
   *  the moment to reconnect by. */
  reconnectBy?: string;
  /** ADR 1214 D4 / P3 — the token expired and the last 3+ refreshes could not reach the
   *  provider. The connection is still valid; reconnecting does not help. */
  unreachable?: { lastFailureAt: string; attempts: number; nextAttemptAt?: string };
}

const base = `${config.baseUrl}/host/openwop-app`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

/** ADR 0780 (grade-ux `CONNUX-3`) — a refusal keeps its STATUS and parsed body.
 *  It used to throw `new Error(message)`, so a 403, a 409 and a 400 were the same
 *  string, `classifyHttpError` could not find a status in a server sentence, and
 *  the SPA could never say "you don't have permission". */
async function refusal(res: Response, ctx: string): Promise<ApiError> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    /* non-JSON */
  }
  const said = body && typeof body === 'object' ? (body as { message?: unknown }).message : undefined;
  return new ApiError({
    status: res.status,
    statusText: res.statusText,
    url: res.url,
    body,
    message: typeof said === 'string' && said ? said : `${ctx} returned ${res.status}`,
  });
}

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) throw await refusal(res, ctx);
  return (await res.json()) as T;
}

export async function listProviders(): Promise<Provider[]> {
  const res = await fetch(`${base}/providers`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ providers: Provider[] }>(res, 'listProviders')).providers;
}

export async function listConnections(): Promise<Connection[]> {
  const res = await fetch(`${base}/connections`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ connections: Connection[] }>(res, 'listConnections')).connections;
}

export async function createConnection(input: { provider: string; kind: string; secret: string; displayName?: string; scope?: 'user' | 'org' | 'workspace' }): Promise<Connection> {
  const { scope = 'user', ...rest } = input;
  const res = await fetch(`${base}/connections`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ ...rest, scope }) }));
  return asJson<Connection>(res, 'createConnection');
}

export async function revokeConnection(connectionId: string): Promise<void> {
  const res = await fetch(`${base}/connections/${encodeURIComponent(connectionId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok && res.status !== 204) throw await refusal(res, 'revokeConnection');
}

/** Begin the OAuth2 PKCE consent flow: ask the host for a provider consent URL
 *  (bound server-side to this user + a single-use state), then hand it back so
 *  the caller can navigate the browser to it. `returnTo` is where the callback
 *  bounces back (a same-origin SPA path). */
export async function beginOAuth(provider: string, returnTo = '/connections', opts: { write?: boolean } = {}): Promise<string> {
  const res = await fetch(
    `${base}/connections/${encodeURIComponent(provider)}/authorize`,
    fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ returnTo, ...(opts.write ? { write: true } : {}) }) }),
  );
  return (await asJson<{ authorizeUrl: string }>(res, 'beginOAuth')).authorizeUrl;
}

/** Health-probe a connection (refreshes an oauth2 token on the way). Never
 *  returns the secret — only `{ ok, status }`. */
/** `providerUnavailable` (ADR 1214 P3): no credential because the provider could not be
 *  reached, not because the connection needs reconnecting. */
export async function testConnection(connectionId: string): Promise<{ ok: boolean; status: string; providerUnavailable?: true }> {
  const res = await fetch(
    `${base}/connections/${encodeURIComponent(connectionId)}/test`,
    fetchOpts({ method: 'POST', headers: jsonHeaders() }),
  );
  return asJson<{ ok: boolean; status: string; providerUnavailable?: true }>(res, 'testConnection');
}

/** ADR 0783 D1 — make a connection a workflow data source rooted at `baseUrl`
 *  (validated by the host against the provider's API hosts), or clear it (`null`). */
export async function setDataSource(connectionId: string, baseUrl: string | null): Promise<void> {
  const url = `${base}/connections/${encodeURIComponent(connectionId)}/data-source`;
  const res = baseUrl === null
    ? await fetch(url, fetchOpts({ method: 'DELETE', headers: authedHeaders() }))
    : await fetch(url, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ baseUrl }) }));
  if (!res.ok && res.status !== 204) throw await refusal(res, 'setDataSource');
}

// ── Host OAuth client config (superadmin) — ADR 0024 § host-managed OAuth ──────

/** A provider's host OAuth client configuration. The client SECRET is never
 *  returned by the API — only `clientId` + `configured` + audit metadata. */
export interface OAuthClientConfig {
  provider: string;
  clientId: string;
  /** ADR 1204 — Facebook Login for Business configuration ids (not secret). */
  loginConfig?: { read?: string; write?: string };
  configured: boolean;
  updatedAt: string;
  updatedBy?: string;
}

/** A typed marker so the admin panel can distinguish "you're not a superadmin"
 *  (403) from a real error and hide itself rather than show a scary notice. */
export class ForbiddenError extends Error {}

/** List host-configured OAuth clients (superadmin only). Throws `ForbiddenError`
 *  on 403 so the caller can hide the panel for non-superadmins. */
export async function listOAuthClients(): Promise<OAuthClientConfig[]> {
  return (await listOAuthClientsWithRedirects()).clients;
}

/** The configured clients plus the redirect URI the SERVER sends for each
 *  provider (its own `redirectUri()`), which is what an operator must register.
 *  An older server without `redirectUris` yields `null`: the panel then shows no
 *  URI rather than a guess. A provider missing from a reported map is one whose
 *  URI the server could not build (e.g. no callback base configured).
 *
 *  ADR 1194 O0 — `nextRedirectUris` is the unversioned URI the v2 move
 *  registers next, from the same server builder. The server omits it once it
 *  already sends the unversioned URI (current equals next), so `{}` then. */
export interface OAuthClientsRead {
  clients: OAuthClientConfig[];
  redirectUris: Record<string, string> | null;
  nextRedirectUris: Record<string, string>;
}
export async function listOAuthClientsWithRedirects(): Promise<OAuthClientsRead> {
  const res = await fetch(`${base}/connections-oauth-clients`, fetchOpts({ headers: authedHeaders() }));
  if (res.status === 403) throw new ForbiddenError('not a superadmin');
  const body = await asJson<{ clients: OAuthClientConfig[]; redirectUris?: Record<string, string>; nextRedirectUris?: Record<string, string> }>(res, 'listOAuthClients');
  return { clients: body.clients, redirectUris: body.redirectUris ?? null, nextRedirectUris: body.nextRedirectUris ?? {} };
}

/** Configure a provider's OAuth client (superadmin). The secret is write-only —
 *  it is sealed server-side and never read back. */
export async function setOAuthClient(
  provider: string, clientId: string, clientSecret: string,
  loginConfig?: { read?: string; write?: string },
): Promise<void> {
  const body = {
    clientId, clientSecret,
    ...(loginConfig?.read ? { loginConfigRead: loginConfig.read } : {}),
    ...(loginConfig?.write ? { loginConfigWrite: loginConfig.write } : {}),
  };
  const res = await fetch(
    `${base}/connections-oauth-clients/${encodeURIComponent(provider)}`,
    fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify(body) }),
  );
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    throw new Error(detail || `setOAuthClient returned ${res.status}`);
  }
}

/** Remove a provider's host OAuth client (superadmin). It then falls back to env
 *  vars, or reads as unconfigured. */
export async function deleteOAuthClient(provider: string): Promise<void> {
  const res = await fetch(
    `${base}/connections-oauth-clients/${encodeURIComponent(provider)}`,
    fetchOpts({ method: 'DELETE', headers: authedHeaders() }),
  );
  if (!res.ok && res.status !== 204) throw new Error(`deleteOAuthClient returned ${res.status}`);
}

// ─── Secrets vault (ADR 0389 P2 — superadmin projection over the credential owners) ───

export interface VaultSecretEntry {
  credentialRef: string;
  kind: 'raw' | 'connection-token';
  revealable: boolean;
}

export interface VaultInventory {
  tenantSecrets: VaultSecretEntry[];
  hostSecrets: VaultSecretEntry[];
  connections: Array<{ connectionId: string; provider: string; kind: string; status: string; displayName: string }>;
  oauthClients: Array<{ provider: string; configured: boolean }>;
  apiKeys: Array<{ keyId: string; label?: string; createdAt: string }>;
}

/** Raised by reveal when the session needs a fresh re-authentication. */
export class StepUpRequiredError extends Error {}

const vaultBase = `${base}/vault`;

/** Masked inventory (superadmin). Throws `ForbiddenError` on 403 → hide the panel. */
export async function getVaultInventory(): Promise<VaultInventory> {
  const res = await fetch(vaultBase, fetchOpts({ headers: authedHeaders() }));
  if (res.status === 403) throw new ForbiddenError('not a superadmin');
  return asJson<VaultInventory>(res, 'getVaultInventory');
}

export async function vaultAddSecret(credentialRef: string, value: string, scope: 'tenant' | 'host'): Promise<void> {
  const res = await fetch(`${vaultBase}/secrets`, fetchOpts({
    method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ credentialRef, value, scope }),
  }));
  await asJson(res, 'vaultAddSecret');
}

/** Reveal-once. Throws `StepUpRequiredError` when the host demands a fresh sign-in. */
export async function vaultRevealSecret(credentialRef: string, scope: 'tenant' | 'host'): Promise<string> {
  const res = await fetch(`${vaultBase}/secrets/${encodeURIComponent(credentialRef)}/reveal`, fetchOpts({
    method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ scope }),
  }));
  if (res.status === 403) {
    let reason = '';
    try { reason = JSON.stringify(await res.json()); } catch { /* non-JSON */ }
    if (reason.includes('stepup_required')) throw new StepUpRequiredError('re-authentication required');
    throw new ForbiddenError('reveal refused');
  }
  return (await asJson<{ value: string }>(res, 'vaultRevealSecret')).value;
}

export async function vaultRotateSecret(credentialRef: string, value: string, scope: 'tenant' | 'host'): Promise<void> {
  const res = await fetch(`${vaultBase}/secrets/${encodeURIComponent(credentialRef)}/rotate`, fetchOpts({
    method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ value, scope }),
  }));
  await asJson(res, 'vaultRotateSecret');
}

/** Raised by delete when live references exist (retry with force). */
export class VaultReferencesError extends Error {
  constructor(public readonly references: string[]) {
    super('secret has live references');
    this.name = 'VaultReferencesError';
  }
}

export async function vaultDeleteSecret(credentialRef: string, scope: 'tenant' | 'host', force = false): Promise<void> {
  const res = await fetch(
    `${vaultBase}/secrets/${encodeURIComponent(credentialRef)}?scope=${scope}${force ? '&force=true' : ''}`,
    fetchOpts({ method: 'DELETE', headers: authedHeaders() }),
  );
  if (res.status === 409) {
    let refs: string[] = [];
    try { refs = (((await res.json()) as { details?: { references?: string[] } })?.details?.references) ?? []; } catch { /* non-JSON */ }
    throw new VaultReferencesError(refs);
  }
  await asJson(res, 'vaultDeleteSecret');
}
