/**
 * Production SAML 2.0 Service Provider — real enterprise SSO (Okta / Azure AD /
 * Ping…), distinct from the conformance `samlValidationService` (which validates
 * the synthetic §A test assertions). This wires a REAL IdP via the vetted
 * `@node-saml/node-saml` library (proper XML-DSig: canonicalization, enveloped
 * signatures, the XSW defenses) — hand-rolling that is the classic SAML footgun.
 *
 * EASY ENABLEMENT (white-label / per-company): the SP is OFF until the four
 * `OPENWOP_SAML_*` env vars are set. When set, the host advertises
 * `openwop-auth-saml` in /.well-known/openwop and exposes the SP routes. A company
 * enabling Okta SSO does exactly two things: (1) create a SAML app in Okta using
 * this SP's metadata URL + ACS URL, (2) paste Okta's SSO URL + signing cert into
 * the env. See `.env.example` and DEPLOY.md.
 *
 * @see docs/adr/0002-users-authentication.md  @see ../openwop/RFCS/0050 (openwop-auth-saml)
 */
import { SAML, ValidateInResponseTo, type SamlConfig, type CacheProvider, type CacheItem } from '@node-saml/node-saml';
import type { Storage } from '../../storage/storage.js';
import { createHash } from 'node:crypto';
import { registerKvAgeOut } from '../kvAgeOut.js';
import type { WorkspaceSsoConnection } from './workspaceSso.js';
import { samlEnv } from './samlEnv.js';

/** How long a pending SP-initiated AuthnRequest id stays replay-valid. */
const SAML_REQUEST_TTL_MS = 10 * 60 * 1000;

/**
 * Durable, multi-instance-safe replay cache backing node-saml's
 * `validateInResponseTo` (SEC-1). The SP-initiated login mints an AuthnRequest
 * id here; the ACS rejects any `SAMLResponse` whose `InResponseTo` isn't a
 * known, unconsumed id — so a captured-and-replayed assertion fails even within
 * its signature-validity window. Backed by the shared kv Storage (NOT process
 * memory), so the request may be minted on one instance and consumed on
 * another (Cloud Run scale-out). Single-use: the id is removed on consume.
 */
const REQUEST_ID_PREFIX = 'saml:reqid:';

/** The kv subset the replay cache needs — a full `Storage` satisfies it. */
type KvStore = Pick<Storage, 'kvGet' | 'kvSet' | 'kvDelete'>;

/** ADR-1345 D2 — `scope` is a workspace connection's id: a request minted for one
 *  connection is not a known request on another. Empty for the env provider, whose
 *  keys are unchanged.
 *
 *  `browser` is the session id of the browser that asked (workspace connections
 *  only). It is stored, hashed, with the request, and to any other browser the
 *  request does not exist: it can neither use it nor use it up. */
export function createSamlReplayCache(storage: KvStore, scope = '', browser?: string): CacheProvider {
  const k = (key: string | null) => `${REQUEST_ID_PREFIX}${scope ? `${scope}:` : ''}${key ?? ''}`;
  const browserHash = browser === undefined ? undefined : createHash('sha256').update(browser).digest('hex');
  const ownedByAnother = (item: { browser?: string }): boolean => item.browser !== browserHash;
  return {
    async saveAsync(key: string, value: string): Promise<CacheItem | null> {
      const item: CacheItem & { browser?: string } = { value, createdAt: Date.now(), ...(browserHash ? { browser: browserHash } : {}) };
      await storage.kvSet(k(key), JSON.stringify(item));
      return item;
    },
    async getAsync(key: string): Promise<string | null> {
      const raw = await storage.kvGet(k(key));
      if (!raw) return null;
      let item: CacheItem & { browser?: string };
      try {
        item = JSON.parse(raw) as CacheItem & { browser?: string };
      } catch {
        return null;
      }
      if (ownedByAnother(item)) return null;
      if (Date.now() - item.createdAt > SAML_REQUEST_TTL_MS) {
        await storage.kvDelete(k(key));
        return null;
      }
      return item.value;
    },
    async removeAsync(key: string | null): Promise<string | null> {
      // node-saml removes the request on ANY failure, so another browser's attempt
      // would otherwise cancel the real one.
      if (browserHash && key && (await this.getAsync(key)) === null) return null;
      await storage.kvDelete(k(key));
      return key;
    },
  };
}

export interface SamlSettings {
  /** Okta SSO URL (where SP-initiated AuthnRequests go). */
  entryPoint: string;
  /** Our SP entity id (the SAML `issuer`/audience the IdP is configured with). */
  issuer: string;
  /** Our ACS URL (where the IdP POSTs the SAMLResponse). */
  callbackUrl: string;
  /** The IdP's signing certificate (X.509), or the two of a rotation. */
  idpCert: string | string[];
  /** Tenant SAML-authenticated users belong to (a white-label org tenant). */
  tenantId: string;
  /** ADR-1345 — set when the provider is a WORKSPACE's own. Absent for the
   *  environment-configured provider. */
  connection?: {
    connectionId: string;
    /** The only issuer an assertion for this connection may name. */
    idpEntityId: string;
    assumeMfa: boolean;
    /** Stamped on the session: see `WorkspaceSsoConnection.trust`. */
    trust: number;
  };
}

/** Wrap a bare base64 cert (env-friendly, single line) as PEM; pass full PEM through. */
function normalizeCert(raw: string): string {
  const t = raw.trim();
  if (t.includes('BEGIN CERTIFICATE')) return t;
  const body = t.replace(/\s+/g, '').match(/.{1,64}/g)?.join('\n') ?? t;
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`;
}

/** The SAML SP config from env, or `null` when not configured (→ feature OFF,
 *  un-advertised, routes 404 — honest: never claim SAML we can't back). */
export function samlSettings(): SamlSettings | null {
  const env = samlEnv();
  return env && { ...env, idpCert: normalizeCert(env.idpCert) };
}

/**
 * ADR-1345 D2 — the settings of ONE provider: the environment's, or a workspace
 * connection's at this host's `serviceUrls`. Everything downstream (validation,
 * single use, metadata) reads this value and nothing else, so an assertion can
 * only be checked against the connection it was posted to.
 */
export function samlSettingsFor(source: 'env'): SamlSettings | null;
export function samlSettingsFor(source: WorkspaceSsoConnection, serviceUrls: { entityId: string; acsUrl: string }): SamlSettings;
export function samlSettingsFor(source: 'env' | WorkspaceSsoConnection, serviceUrls?: { entityId: string; acsUrl: string }): SamlSettings | null {
  if (source === 'env') return samlSettings();
  if (!serviceUrls) throw new Error('A workspace sign-on connection needs its service addresses.');
  return {
    entryPoint: source.saml.ssoUrl,
    issuer: serviceUrls.entityId,
    callbackUrl: serviceUrls.acsUrl,
    idpCert: source.saml.certs,
    tenantId: source.tenantId,
    connection: { connectionId: source.connectionId, idpEntityId: source.saml.idpEntityId, assumeMfa: source.assumeMfa, trust: source.trust },
  };
}

export function samlConfigured(): boolean {
  return samlSettings() !== null;
}

function client(s: SamlSettings, storage?: Storage, browser?: string): SAML {
  const cfg: SamlConfig = {
    idpCert: s.idpCert,
    issuer: s.issuer,
    callbackUrl: s.callbackUrl,
    entryPoint: s.entryPoint,
    audience: s.issuer,
    // Okta signs the ASSERTION by default; require it (the security guarantee).
    // The response wrapper signature is optional and IdP-dependent.
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    // Accept whatever NameID format the IdP is configured to send (email / unspecified).
    identifierFormat: null,
    // Replay protection (SEC-1): when a durable cache is available, validate
    // the assertion's InResponseTo against minted-and-unconsumed AuthnRequest
    // ids. `ifPresent` (default) protects SP-initiated flows while letting
    // IdP-initiated flows (no InResponseTo) work. (2026-07 vuln-scan) A
    // deployment that does NOT use IdP-initiated SSO can set
    // OPENWOP_SAML_VALIDATE_INRESPONSETO=always for full replay protection —
    // then an assertion with no InResponseTo is rejected (an IdP-initiated
    // assertion has no single-use record, so its residual replay window within
    // NotOnOrAfter is closed). Follow-up: a durable per-assertion-ID one-time
    // cache would let IdP-initiated flows keep replay protection too.
    ...(storage
      ? {
          // ADR-1345 — a workspace's provider may only ANSWER a sign-in started here.
          validateInResponseTo:
            s.connection || process.env.OPENWOP_SAML_VALIDATE_INRESPONSETO === 'always'
              ? ValidateInResponseTo.always
              : ValidateInResponseTo.ifPresent,
          requestIdExpirationPeriodMs: SAML_REQUEST_TTL_MS,
          cacheProvider: createSamlReplayCache(storage, s.connection?.connectionId, s.connection ? browser : undefined),
        }
      : {}),
  };
  return new SAML(cfg);
}

/** SP-initiated: the Okta redirect URL carrying a (relay-stated) AuthnRequest.
 *  Pass `storage` so the minted AuthnRequest id is persisted for replay
 *  validation at the ACS (SEC-1). `browser` is required for a workspace
 *  connection: only that browser may bring the answer back. */
export async function samlAuthorizeUrl(s: SamlSettings, relayState: string, storage?: Storage, browser?: string): Promise<string> {
  requireBrowser(s, storage, browser);
  return client(s, storage, browser).getAuthorizeUrlAsync(relayState, undefined, {});
}

/** ADR-1345 — fail closed: without the browser or the store there is nothing to bind to. */
function requireBrowser(s: SamlSettings, storage: Storage | undefined, browser: string | undefined): void {
  if (s.connection && (!storage || !browser)) throw new Error('A workspace sign-on needs the browser session that started it.');
}

export interface SamlIdentity {
  /** The IdP's stable subject (SAML NameID) — the durable User join key `saml:<nameId>`. */
  nameId: string;
  email?: string;
  displayName?: string;
  /** Raw IdP group attributes, verbatim (group→role mapping is ADR 0006). */
  groups: string[];
  /** The assertion's AuthnContextClassRef, when present (grade-pass SEC-G2) —
   *  lets the host judge whether the IdP sign-in was multi-factor instead of
   *  assuming it. Extracted from the validated assertion XML (node-saml does
   *  not surface it as a first-class field). */
  authnContextClassRef?: string;
  /** RFC 0163 §B — the assertion's `<saml:Issuer>` entityID (the SAML lane's
   *  trust-root identity). The ACS compares this against the SCIM connection's
   *  bound entityID before honouring a cross-lane link. Extracted from the
   *  VALIDATED assertion XML — node-saml has already verified the signature that
   *  covers this element, so the issuer cannot have been swapped post-signing. */
  issuer?: string;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function asGroups(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return typeof v === 'string' ? [v] : [];
}

/** Validate a POSTed SAMLResponse (full XML-DSig via node-saml) and extract the
 *  identity. Throws on any invalid/forged/expired assertion. */
export async function samlValidate(
  s: SamlSettings,
  samlResponse: string,
  relayState?: string,
  storage?: Storage,
  browser?: string,
): Promise<SamlIdentity> {
  requireBrowser(s, storage, browser);
  const { profile } = await client(s, storage, browser).validatePostResponseAsync({
    SAMLResponse: samlResponse,
    ...(relayState ? { RelayState: relayState } : {}),
  });
  if (!profile) throw new Error('SAML response carried no profile.');
  const a = profile as Record<string, unknown>;
  const getXml = (profile as { getAssertionXml?: () => string }).getAssertionXml;
  const assertionXml = typeof getXml === 'function' ? getXml.call(profile) : undefined;
  // ADR-1345 D2 — before the claim, so a misdirected assertion is not burned.
  if (s.connection) {
    const requestId = assertForConnection(s, s.connection.idpEntityId, assertionXml, asString(a.issuer), asString(a.nameIDFormat));
    // One request, one answer. node-saml's read-then-remove is not atomic, so two
    // different assertions for one request could both pass it.
    if (!(await claimOnce(storage, `request|${s.connection.connectionId}|${requestId}`))) throw new Error('SAML sign-in request was already answered.');
  }
  // ADR 0833 D5 — every accepted assertion is SINGLE-USE, on both lanes. The
  // InResponseTo cache alone is not that: its get + remove is not atomic, it is
  // skipped when the UNSIGNED outer `InResponseTo` is absent (node-saml reads
  // it from the Response wrapper), and an IdP-initiated assertion has none at
  // all — so one captured response replayed until `NotOnOrAfter` (S6). The ID
  // and Issuer are read from the SIGNATURE-VERIFIED assertion XML.
  await claimAssertionOnce(assertionXml, storage, s.connection?.connectionId);
  const acr = assertionXml
    ? /<(?:\w+:)?AuthnContextClassRef[^>]*>([^<]+)</.exec(assertionXml)?.[1]?.trim()
    : undefined;
  // RFC 0163 §B — the signed `<saml:Issuer>` (IdP entityID). node-saml also
  // exposes it on the profile as `issuer`; prefer that, fall back to the
  // validated assertion XML.
  const issuer =
    asString((a as { issuer?: unknown }).issuer) ??
    (assertionXml ? /<(?:\w+:)?Issuer[^>]*>([^<]+)</.exec(assertionXml)?.[1]?.trim() : undefined);
  return {
    ...(acr ? { authnContextClassRef: acr } : {}),
    ...(issuer ? { issuer } : {}),
    nameId: profile.nameID,
    email: profile.email ?? profile.mail ?? asString(a.email) ?? (profile.nameID.includes('@') ? profile.nameID : undefined),
    displayName: asString(a.displayName) ?? asString(a.name) ?? asString(a['urn:oid:2.16.840.1.113730.3.1.241']),
    groups: asGroups(a.groups ?? a.Groups ?? a['http://schemas.xmlsoap.org/claims/Group']),
  };
}

/**
 * ADR-1345 D2 — what node-saml leaves unchecked at sign-in and a workspace
 * connection must have: the assertion names THIS connection's provider and is
 * addressed to THIS connection's ACS. Two workspaces may share one provider (and
 * so one certificate); the signature alone would then accept either's assertion.
 * (node-saml has already checked the signature and the audience.) Everything is
 * read from the signature-verified assertion.
 *
 * Returns the request it answers. node-saml looks the UNSIGNED outer
 * `InResponseTo` up in the browser-bound cache and compares it to the signed one
 * only when there is a signed one, so an assertion that answers nothing could be
 * wrapped in a request id: the signed one is required here.
 */
function assertForConnection(s: SamlSettings, idpEntityId: string, assertionXml: string | undefined, issuer: string | undefined, nameIdFormat: string | undefined): string {
  if (!assertionXml || issuer?.trim() !== idpEntityId) throw new Error('SAML assertion names another identity provider.');
  const confirmations = assertionXml.match(/<(?:[\w.-]+:)?SubjectConfirmationData\b[^>]*>/g) ?? [];
  const recipients = confirmations.map((c) => /\sRecipient=(["'])([^"']*)\1/.exec(c)?.[2]);
  // Every one, not any one: a second confirmation for another service is refused.
  if (recipients.length === 0 || recipients.some((r) => r !== s.callbackUrl)) throw new Error('SAML assertion is addressed to another service.');
  const answers = new Set(confirmations.map((c) => /\sInResponseTo=(["'])([^"']+)\1/.exec(c)?.[2]));
  const [requestId] = answers;
  if (answers.size !== 1 || !requestId) throw new Error('SAML assertion does not answer one sign-in request.');
  // A transient NameID is a new name each time: every sign-in would be a new person.
  if (nameIdFormat?.endsWith(':nameid-format:transient')) throw new Error('SAML assertion carries a transient NameID.');
  return requestId;
}

/** How long a claimed assertion id is kept. Far longer than any IdP's
 *  `NotOnOrAfter` window plus clock skew, so a replay inside the assertion's
 *  validity always meets its claim. */
const ASSERTION_CLAIM_TTL_DAYS = 2;
const ASSERTION_CLAIM_PREFIX = 'saml:assertion:';

/** One sweep for both kinds of `saml:` row: assertion claims, and the request ids of
 *  sign-ins nobody finished. Anyone can start one, so those rows would pile up; an id
 *  is dead after ten minutes ({@link SAML_REQUEST_TTL_MS}), this removes the row. A
 *  request's `createdAt` is a number (node-saml's `CacheItem`), hence the derivation. */
registerKvAgeOut({
  id: 'saml',
  prefix: 'saml:',
  ttlDays: ASSERTION_CLAIM_TTL_DAYS,
  timestampField: 'claimedAt',
  deriveTimestamp: (row) => (typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? new Date(row.createdAt).toISOString() : undefined),
  // Keyed on the IdP's assertion id, or on a request id minted before anyone was
  // known; no tenant owns either.
  hostGlobal: true,
});

/**
 * ADR 0833 D5 — claim `(Issuer, Assertion@ID)` with an atomic put-if-absent.
 * Throws (the ACS's refusal) when the id is missing, already claimed, or there
 * is no storage to make the claim durable across instances: an ACS that cannot
 * prove single use does not accept the assertion.
 */
async function claimAssertionOnce(assertionXml: string | undefined, storage: Storage | undefined, scope?: string): Promise<void> {
  if (!storage) throw new Error('SAML assertion replay protection needs durable storage; refusing.');
  const root = assertionXml ? /<(?:[\w.-]+:)?Assertion\b[^>]*>/.exec(assertionXml)?.[0] : undefined;
  const id = root ? /\sID=(["'])([^"']+)\1/.exec(root)?.[2] : undefined;
  if (!id) throw new Error('SAML assertion carries no ID; it cannot be made single-use.');
  const issuer = assertionXml ? /<(?:[\w.-]+:)?Issuer[^>]*>([^<]+)</.exec(assertionXml)?.[1]?.trim() ?? '' : '';
  if (!(await claimOnce(storage, `${scope ? `${scope}|` : ''}${issuer}|${id}`))) throw new Error('SAML assertion was already used.');
}

/** Atomic put-if-absent; false when `what` was claimed before. */
async function claimOnce(storage: Storage | undefined, what: string): Promise<boolean> {
  if (!storage) return false;
  const key = `${ASSERTION_CLAIM_PREFIX}${createHash('sha256').update(what).digest('hex')}`;
  return (await storage.kvCompareAndSwap(key, null, JSON.stringify({ claimedAt: new Date().toISOString() }))).swapped;
}

/** SP metadata XML — the company uploads this (or its URL) to Okta. */
export function samlMetadata(s: SamlSettings): string {
  return client(s).generateServiceProviderMetadata(null, null);
}
