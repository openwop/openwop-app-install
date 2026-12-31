/**
 * Inbound provider webhooks (ADR 0024 §6 / Phase C). A provider that PUSHES
 * events (Slack Events API today) delivers them to a per-connection public URL;
 * the host verifies the provider signature, then rides the EXISTING RFC 0083
 * trigger bridge — keyed by `connectionId` — to start a per-tenant workflow run.
 * An inbound integration is therefore a *subscription*, not a new ingestion
 * subsystem (the ADR's design rule).
 *
 * SECURITY POSTURE
 *   - The public ingest endpoint (`/connections-inbound/:connectionId`) carries
 *     NO host credential — the provider signature IS the credential (the same
 *     posture as the published-site / share-link public surfaces). Tenant comes
 *     from the stored inbound config, never the request.
 *   - The signing secret is host-side, KMS-enveloped via the BYOK envelope under
 *     `connection-inbound:<connectionId>` — never returned on any response.
 *   - Signature verification is constant-time (`timingSafeEqual`) and rejects a
 *     stale timestamp (replay window) BEFORE doing any work.
 *   - Configuring inbound is admin/owner-gated at the route boundary (the same
 *     `authorizeManage` guard as revoke/test); only the resulting public ingest
 *     is unauthenticated.
 */

import { inboundText, notifyInboundMessage } from '../../host/inboundMessageObservers.js';
import { createHmac, timingSafeEqual, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { OpenwopError, type InterruptRecord } from '../../types.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { onWorkflowForked } from '../../host/workflowsRegistry.js';
import { casRepoint } from '../../host/forkRepoint.js';
import { setSecret, resolveSecret, removeSecret } from '../../byok/secretResolver.js';
import { registerCredentialRefConsumer } from '../../host/credentialRefRegistry.js';
import { createLogger } from '../../observability/logger.js';
import { startWorkflowRun } from '../../host/runStarter.js';
import { markRunUntrustedContext } from '../../host/approvalTrust.js';
import { isAuthoredByOtherTenant } from '../../host/workflowOwnership.js';
import { deliver, registerSubscription, rekeySubscription, setSubscriptionState, makeDedupKey, hostDerivedSubscriptionId, type SubscriptionSource } from '../../host/triggerBridgeService.js';
import { getConnection } from './connectionsService.js';
import { withoutReplyCredentials } from './channelReplySecrets.js';
import type { Storage } from '../../storage/storage.js';
import type { HostAdapterSuite } from '../../host/index.js';
import { checkExternalEventCorrelation, needsNamedApprover, resolveAndResume } from '../../routes/interrupts.js';
import { assertResumeMatchesSchema } from '../../host/resumeSchemaValidation.js';
import { isDispatchWaitInterrupt } from '../../host/dispatchWaitAll.js';
import { pairConnection } from './messagingOutbound.js';
import {
  ingestExternalEvent,
  streamCdcIngestionEnabled,
  type ChangeIngressInput,
  type StreamIngressInput,
} from '../../host/triggerIngestionService.js';
import { OWNED_REF_PREFIXES } from '../../byok/refNamespaces.js';
import { registerIngestBudgetExemption, takeChannelInbound } from '../../middleware/rateLimit.js';

/** Deps the inbound handler needs — the FULL host suite (resume needs more of it than a
 *  run-start does; a full `HostAdapterSuite` also satisfies `startWorkflowRun`'s Pick). */
interface InboundDeps { storage: Storage; hostSuite: HostAdapterSuite }

/** Per-connection conversational session (ADR 0175 Phase 3): the run an inbound stream is
 *  currently "in", so a follow-up message RESUMES it instead of starting a new run. */
interface ConnectionSession { connectionId: string; activeRunId: string; updatedAt: string }
const sessions = new DurableCollection<ConnectionSession>('connections:inbound-session', (s) => s.connectionId);
declareCollection('connections:inbound-session', { // ADR 1169 P2
  owner: 'connections', description: 'The run an inbound message stream of one connection is currently in, so a follow-up resumes it; it carries no tenant id and is reached through its connection', tenantKey: 'host-global', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'overwritten per conversation; deleted when its connection is revoked or its tenant torn down' }, references: [{ field: 'connectionId', target: 'connections:connection', onDelete: 'cascade' }],
});
const TERMINAL_RUN = new Set(['succeeded', 'failed', 'canceled', 'cancelled', 'completed']);
const nowIso = (): string => new Date().toISOString();

const log = createLogger('connections.inbound');

/** Providers whose push-event signature scheme this host can verify. Slack (HMAC),
 *  Discord (Ed25519), and Telegram (secret-token) — the Messaging Gateway trio
 *  (ADR 0175). Each is a signature-verified webhook source; the platform is
 *  host-private metadata, NOT a wire `TriggerEvent.source` (which stays `webhook`). */
export type InboundProvider = 'slack' | 'discord' | 'telegram' | 'whatsapp-twilio' | 'whatsapp-cloud' | 'zoom-webinar'
  /** ADR 0955 D3 — inbound SMS on a Twilio connection (the connection's own provider id). */
  | 'twilio';

/** RFC 0127 / ADR 0286 — the streaming/CDC INGRESS provider. A broker (Kafka/Kinesis/
 *  Pub-Sub/EventBridge) or a warehouse CDC feed PUSHES a signed message/row here; the
 *  host verifies the push signature (host-side), then dispatches to `ingestExternalEvent`
 *  → a NEW run (source `stream`/`change`), NOT `resolveAndResume` (a broker message is a
 *  fresh trigger, never a HITL reply). Ingress-only — no outbound publish. */
export const STREAM_INBOUND_PROVIDER = 'core.openwop.streams';
export function isStreamInbound(provider: string): boolean {
  return provider === STREAM_INBOUND_PROVIDER;
}
/** Providers this host can CONFIGURE inbound for: the messaging trio (resolveAndResume
 *  dispatch) OR the streaming/CDC ingress provider (ingestExternalEvent dispatch). */
export function inboundConfigurable(provider: string): boolean {
  return inboundSupported(provider) || isStreamInbound(provider);
}

/** Slack rejects (and we reject) a callback whose timestamp is older than this —
 *  the standard replay window. Discord uses the same window over its Ed25519 ts. */
const SLACK_REPLAY_WINDOW_MS = 5 * 60_000;
const DISCORD_REPLAY_WINDOW_MS = 5 * 60_000;
/** Broker-push replay window (RFC 0127). The push carries an HMAC over
 *  `${timestamp}.${rawBody}`; a push older than this is rejected before any work. */
const STREAM_REPLAY_WINDOW_MS = 5 * 60_000;

/** DER SPKI prefix for an Ed25519 public key — prepended to the raw 32-byte key so
 *  Node's `createPublicKey` accepts it (the standard Discord-verify trick). */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface InboundConfig {
  connectionId: string;
  tenantId: string;
  provider: string;
  /** The workflow a verified inbound event starts. Absent for OBSERVER-ONLY
   *  providers (ADR 0404 zoom-webinar) — a feature observer processes the event
   *  instead of dispatching a workflow. */
  workflowId?: string;
  /** RFC 0127 — for the streaming/CDC ingress provider, which trigger source this
   *  connection's broker delivers (`stream` = broker message; `change` = CDC row). Fixed
   *  per connection (one topic/feed is one source); absent for the messaging providers. */
  streamSource?: 'stream' | 'change';
  /** ADR 0853 D4 — the project this connection's `decision:` messages are
   *  suggested to (set by someone with edit access to the project). */
  projectId?: string;
  /** ADR 1042 D7 — `conversation`: a verified chat message becomes a turn in the
   *  paired owner's main-chat conversation (the channel-ingress feature), and
   *  the reply goes back to the chat. Absent or `workflow`: the configured
   *  workflow fires, exactly as before. */
  mode?: 'workflow' | 'conversation';
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** ADR 1042 D7 — the chat providers a conversation-mode config may use. */
export const CONVERSATIONAL_INBOUND_PROVIDERS: ReadonlySet<string> = new Set(['slack', 'discord', 'telegram', 'whatsapp-twilio', 'whatsapp-cloud']);

/** What the conversation-mode handler receives: verified, tenant from the stored config. */
export interface ConversationalInboundInput {
  tenantId: string;
  connectionId: string;
  provider: string;
  body: Record<string, unknown>;
  /** The provider event id the delivery was deduped on, when any. */
  eventId?: string;
  deliveryId: string;
}
export interface ConversationalIngress {
  /** Whether conversation mode is on for this tenant (the `channel-ingress` toggle). */
  enabled(tenantId: string): Promise<boolean>;
  /** Security review M6 — is this verified message from an approved sender (and
   *  addressed, in a group)? Asked BEFORE the connection's inbound budget is spent:
   *  a stranger is acknowledged and dropped without costing anything. */
  admit(input: ConversationalInboundInput): Promise<{ admitted: boolean }>;
  /** Handle one admitted message. Never waits for the turn (security review (c)). */
  ingest(input: ConversationalInboundInput): Promise<{ runId: string | null }>;
}
let conversationalIngress: ConversationalIngress | null = null;
/** Dependency inversion (the observer pattern above): the channel-ingress
 *  feature registers itself; connections never imports it. */
export function registerConversationalIngress(handler: ConversationalIngress | null): void {
  conversationalIngress = handler;
}
/** Can a conversation-mode config be saved for this tenant right now? */
export async function conversationalIngressAvailable(tenantId: string): Promise<boolean> {
  return conversationalIngress !== null && (await conversationalIngress.enabled(tenantId).catch(() => false));
}

const store = new DurableCollection<InboundConfig>('connections:inbound', (c) => c.connectionId);
declareCollection('connections:inbound', { // ADR 1169 P2
  owner: 'connections', description: 'The inbound webhook configuration of one connection: provider, the workflow or observer it drives, stream source, project, conversation mode and enabled flag', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'kept until a user removes it; a revoked connection only disables it' }, references: [{ field: 'connectionId', target: 'connections:connection', onDelete: 'keep' }],
});

/**
 * ADR 1053 D8b (grade-code WA85CD-17) — the connections whose ingest POST is not
 * charged to the per-IP write bucket: an ENABLED inbound config for a WhatsApp
 * provider (Twilio does not retry a 429 by default, and these deliveries carry
 * opt-outs). Kept IN MEMORY so the limiter's check, which runs before auth on every
 * inbound POST, never reads the store: an unknown or disabled id is not exempt.
 * Filled at boot, updated on this instance's writes, and re-listed lazily at most
 * once a minute to see other instances' writes, so a disable elsewhere can stay
 * exempt for up to about a minute (the per-connection budget still applies).
 * The re-list is bounded: a stuck one is abandoned after two minutes, never left
 * to block every later refresh (the #3056 lesson).
 */
const INGEST_EXEMPT_PROVIDERS: ReadonlySet<string> = new Set(['whatsapp-twilio', 'whatsapp-cloud']);
const ingestExemptIds = new Set<string>();
const INGEST_RELIST_MS = 60_000;
const INGEST_RELIST_STUCK_MS = 120_000;
let ingestListedAt = 0;
let ingestRelistStartedAt: number | null = null;
function noteIngestExemption(config: InboundConfig | null, connectionId: string): void {
  if (config && config.enabled && INGEST_EXEMPT_PROVIDERS.has(config.provider)) ingestExemptIds.add(connectionId);
  else ingestExemptIds.delete(connectionId);
}
/** Re-list the stored configs into the in-memory set. Exported for boot and tests. */
export async function relistIngestExemptions(): Promise<void> {
  const rows = await store.list();
  ingestExemptIds.clear();
  for (const c of rows) noteIngestExemption(c, c.connectionId);
  ingestListedAt = Date.now();
}
function maybeRelist(now: number): void {
  if (now - ingestListedAt < INGEST_RELIST_MS) return;
  if (ingestRelistStartedAt !== null && now - ingestRelistStartedAt < INGEST_RELIST_STUCK_MS) return;
  const startedAt = now;
  ingestRelistStartedAt = startedAt;
  void (ingestRelistOverride ?? relistIngestExemptions)()
    .catch((err: unknown) => { log.warn('ingest exemption re-list failed', { error: err instanceof Error ? err.message : String(err) }); })
    .finally(() => { if (ingestRelistStartedAt === startedAt) ingestRelistStartedAt = null; });
}
function cloudHasMessages(body: Record<string, unknown>): boolean {
  const entry = Array.isArray(body.entry) ? (body.entry as Record<string, unknown>[]) : [];
  return entry.some((e) => (Array.isArray(e.changes) ? (e.changes as Record<string, unknown>[]) : [])
    .some((c) => Array.isArray(((c.value ?? {}) as Record<string, unknown>).messages) && (((c.value ?? {}) as Record<string, unknown>).messages as unknown[]).length > 0));
}
export function isIngestBudgetExempt(connectionId: string): boolean {
  maybeRelist(Date.now());
  return ingestExemptIds.has(connectionId);
}
registerIngestBudgetExemption(isIngestBudgetExempt);
/** Test-only: replace the re-list (a hung one) and reset its clock. */
let ingestRelistOverride: (() => Promise<void>) | null = null;
export function __setIngestRelistForTest(fn: (() => Promise<void>) | null, opts: { listedAt?: number; startedAt?: number | null } = {}): void {
  ingestRelistOverride = fn;
  if (opts.listedAt !== undefined) ingestListedAt = opts.listedAt;
  if (opts.startedAt !== undefined) ingestRelistStartedAt = opts.startedAt;
}
const signingSecretRef = (connectionId: string): string => `${OWNED_REF_PREFIXES.connectionInbound}${connectionId}`;
/** The trigger-bridge subscription id for one connection's inbound stream. */
// ADR 0726 — grammar-safe (was `host:connections:<connectionId>`, unbindable on the wire).
const subscriptionIdFor = (connectionId: string): string => hostDerivedSubscriptionId('connections', connectionId).id;

/** Slack / Discord / Telegram (ADR 0175) + WhatsApp via Twilio BSP (ADR 0394);
 *  keep the check in one place. */
export function inboundSupported(provider: string): provider is InboundProvider {
  return provider === 'slack' || provider === 'discord' || provider === 'telegram' || provider === 'whatsapp-twilio' || provider === 'whatsapp-cloud' || provider === 'zoom-webinar' || provider === 'twilio';
}

/** ADR 0404 — providers whose inbound is OBSERVER-ONLY: a verified event is
 *  processed by a feature-registered observer (CRM activities + host events),
 *  NOT dispatched to a configured workflow. So their config carries no
 *  `workflowId` and no trigger-bridge subscription. */
export function inboundObserverOnly(provider: string): boolean {
  // ADR 0955 D3 — inbound SMS feeds the keyword ladder (and, with ADR 0954 D7, the
  // conversation lane); it never fires a configured workflow.
  return provider === 'zoom-webinar' || provider === 'twilio';
}

// ADR 0499 — `connection-inbound:<id>` is the webhook SIGNING secret. Deleting it
// does not stop deliveries; it makes every one of them fail verification, so the
// symptom is a silent inbound outage rather than an obvious misconfiguration.
registerCredentialRefConsumer({
  id: 'connections:inbound-signing',
  async describe(tenantId, ref) {
    if (!ref.startsWith('connection-inbound:')) return [];
    const config = await getInboundConfig(tenantId, ref.slice('connection-inbound:'.length));
    return config ? [`inbound webhook signing secret for connection "${config.connectionId}"`] : [];
  },
});

export async function getInboundConfig(tenantId: string, connectionId: string): Promise<InboundConfig | null> {
  const c = await store.get(connectionId);
  return c && c.tenantId === tenantId ? c : null;
}

/** PUBLIC-webhook-side config lookup (no session tenant exists on the ingest
 *  path — the config row IS the tenant authority, exactly as handleInboundEvent
 *  resolves it). ADR 0394 P4: the Meta GET-subscription handshake needs it. */
export async function getInboundConfigForWebhook(connectionId: string): Promise<InboundConfig | null> {
  return store.get(connectionId);
}

/** The connection's inbound signing secret (ADR 0394 P4 — the Meta hub.verify_token
 *  check reuses the stored app secret; never returned to any client). */
export async function resolveInboundSigningSecret(connectionId: string, tenantId: string): Promise<string | null> {
  return resolveSecret(signingSecretRef(connectionId), { tenantId });
}

/**
 * Configure (or re-configure) inbound delivery for a connection: persist the
 * signing secret KMS-enveloped, store the non-secret config, and register the
 * trigger-bridge subscription. Idempotent — re-calling rotates the secret +
 * updates the workflow.
 */
export async function setInboundConfig(input: {
  tenantId: string;
  connectionId: string;
  provider: string;
  /** Absent for OBSERVER-ONLY providers (ADR 0404 zoom-webinar). */
  workflowId?: string;
  signingSecret: string;
  /** RFC 0127 — the trigger source for a streaming/CDC ingress connection (default
   *  `stream`); ignored for the messaging providers (which always ride `webhook`). */
  streamSource?: 'stream' | 'change';
  /** ADR 0853 D4 — validated by the route (write on the project). */
  projectId?: string;
  /** ADR 1042 D7 — validated by the route (provider + toggle). */
  mode?: 'workflow' | 'conversation';
}): Promise<InboundConfig> {
  const existing = await store.get(input.connectionId);
  // The route checks the connection; the row is checked here, before any write.
  if (existing && existing.tenantId !== input.tenantId) {
    throw new OpenwopError('not_found', 'Connection not found.', 404, { connectionId: input.connectionId });
  }
  const streamProvider = isStreamInbound(input.provider);
  const observerOnly = inboundObserverOnly(input.provider);
  const streamSource: 'stream' | 'change' = input.streamSource ?? 'stream';
  const config: InboundConfig = {
    connectionId: input.connectionId,
    tenantId: input.tenantId,
    provider: input.provider,
    ...(input.workflowId ? { workflowId: input.workflowId } : {}),
    ...(streamProvider ? { streamSource } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.mode === 'conversation' ? { mode: 'conversation' as const } : {}),
    enabled: true,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await setSecret(signingSecretRef(input.connectionId), input.signingSecret, { tenantId: input.tenantId });
  await store.put(config);
  noteIngestExemption(config, input.connectionId);
  // OBSERVER-ONLY providers (zoom-webinar) fire no workflow, so they register no
  // trigger-bridge subscription — the verified event is handed to a feature
  // observer inside handleInboundEvent. The messaging trio register a `webhook`
  // subscription (no workflowId — handleInboundEvent fires the run itself); a
  // streaming/CDC connection registers a `stream`/`change` subscription bound to
  // its workflow so `ingestExternalEvent` (the single ingest owner) starts the run.
  if (!observerOnly) {
    // ADR 0726 — a row registered under the legacy colon spelling moves to the
    // grammar-safe id on first use (the migration-21 pattern; never fatal).
    const legacy = hostDerivedSubscriptionId('connections', input.connectionId);
    await rekeySubscription(legacy.legacyId, legacy.id).catch(() => undefined);
    await registerSubscription({
      subscriptionId: subscriptionIdFor(input.connectionId),
      tenantId: input.tenantId,
      source: streamProvider ? (streamSource as SubscriptionSource) : 'webhook',
      label: `inbound:${input.provider}:${input.connectionId}`,
      ...(streamProvider && input.workflowId
        ? { workflowId: input.workflowId, verificationMode: 'none' as const, dedupEnabled: true }
        : {}),
    });
  }
  return config;
}

/**
 * ADR 0285 — the connections feature's OWN revoke consumer: when the underlying
 * credential is revoked, DISABLE the inbound config (never delete — the
 * user-authored provider/workflow binding survives, visibly broken, and
 * re-connecting is a resume). The trigger-bridge subscription pauses so
 * deliveries stop; the signing secret stays (it is inbound-specific, not the
 * revoked credential). Idempotent.
 */
export async function disableInboundForRevokedConnection(tenantId: string, connectionId: string): Promise<boolean> {
  const existing = await getInboundConfig(tenantId, connectionId);
  if (!existing || !existing.enabled) return false;
  await store.put({ ...existing, enabled: false, updatedAt: new Date().toISOString() });
  noteIngestExemption(null, connectionId);
  await setSubscriptionState(subscriptionIdFor(connectionId), 'paused').catch(() => undefined);
  return true;
}

export async function removeInboundConfig(tenantId: string, connectionId: string): Promise<boolean> {
  const existing = await getInboundConfig(tenantId, connectionId);
  if (!existing) return false;
  await removeSecret(signingSecretRef(connectionId), { tenantId }).catch(() => undefined);
  // Pause the trigger-bridge subscription so it stops accepting deliveries —
  // leaves the delivery history queryable rather than hard-deleting it.
  await setSubscriptionState(subscriptionIdFor(connectionId), 'paused').catch(() => undefined);
  noteIngestExemption(null, connectionId);
  return store.delete(connectionId);
}

/** Verify a Slack request signature (`v0=<hmac>` over `v0:${ts}:${rawBody}`),
 *  constant-time, with the replay-window check. Returns a typed reason on
 *  failure so the caller can choose the status without leaking detail. */
export function verifySlackSignature(input: {
  signingSecret: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  rawBody: string;
  now: number;
}): { ok: true } | { ok: false; reason: 'missing_headers' | 'stale' | 'bad_signature' } {
  const { timestampHeader, signatureHeader } = input;
  if (!timestampHeader || !signatureHeader) return { ok: false, reason: 'missing_headers' };
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(input.now - ts * 1000) > SLACK_REPLAY_WINDOW_MS) {
    return { ok: false, reason: 'stale' };
  }
  const expected = `v0=${createHmac('sha256', input.signingSecret).update(`v0:${timestampHeader}:${input.rawBody}`).digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
  return { ok: true };
}

/** Verify a Discord interaction signature: Ed25519 over `timestamp + rawBody`, the
 *  connection's "signing secret" being the Discord app's PUBLIC KEY (hex). Constant-
 *  time by construction (Ed25519 verify); rejects a stale timestamp first. */
export function verifyDiscordSignature(input: {
  publicKeyHex: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  rawBody: string;
  now: number;
}): { ok: true } | { ok: false; reason: 'missing_headers' | 'stale' | 'bad_signature' } {
  const { timestampHeader, signatureHeader } = input;
  if (!timestampHeader || !signatureHeader) return { ok: false, reason: 'missing_headers' };
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(input.now - ts * 1000) > DISCORD_REPLAY_WINDOW_MS) {
    return { ok: false, reason: 'stale' };
  }
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(input.publicKeyHex, 'hex')]), format: 'der', type: 'spki' });
    const ok = cryptoVerify(null, Buffer.from(`${timestampHeader}${input.rawBody}`, 'utf8'), key, Buffer.from(signatureHeader, 'hex'));
    return ok ? { ok: true } : { ok: false, reason: 'bad_signature' };
  } catch {
    return { ok: false, reason: 'bad_signature' };
  }
}

/** Verify a Telegram webhook: the bot API secret token header must match the stored
 *  secret, constant-time. Telegram has no signature/timestamp — the secret token IS
 *  the credential (configured via `setWebhook`). */
export function verifyTelegramSecret(input: { expected: string; provided: string | undefined }): { ok: true } | { ok: false; reason: 'missing_headers' | 'bad_signature' } {
  if (!input.provided) return { ok: false, reason: 'missing_headers' };
  const a = Buffer.from(input.expected);
  const b = Buffer.from(input.provided);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
  return { ok: true };
}

/**
 * ADR 0394 — per-provider VERIFIED-inbound observers (dependency inversion, the
 * `onConnectionRevoked` pattern): a feature that needs to see verified inbound
 * events for its provider (the whatsapp 24h-window ledger) registers here from
 * its own package; connections never imports a feature. Best-effort — an
 * observer failure never blocks the dispatch.
 */
export interface VerifiedInboundEvent { tenantId: string; connectionId: string; body: Record<string, unknown>; now: number }
const inboundObservers = new Map<string, Array<(event: VerifiedInboundEvent) => Promise<void>>>();
/** ADR 1053 D5 — the observers whose failure must NOT be acked (a legal opt-out
 *  write): they run first on the provider's branch and their error propagates. */
const strictInboundObservers = new Map<string, Array<(event: VerifiedInboundEvent) => Promise<void>>>();
/** ADR 0422 P2 seam upgrade — MULTIPLE observers per provider (append). The
 *  original single-slot Map silently clobbered an earlier registrant when a
 *  second feature observed the same provider (whatsapp window-ledger vs the
 *  service-desk intake). Observers stay non-blocking + fail-soft, run in
 *  registration order; re-registering the SAME fn is a no-op (idempotent boot).
 *  `{ strict: true }` (ADR 1053 D5) registers a blocking one instead. */
export function registerInboundObserver(provider: InboundProvider, fn: (event: VerifiedInboundEvent) => Promise<void>, opts: { strict?: boolean } = {}): void {
  const map = opts.strict ? strictInboundObservers : inboundObservers;
  const list = map.get(provider) ?? [];
  if (!list.includes(fn)) list.push(fn);
  map.set(provider, list);
}
/** ADR 1053 D3 — observers of a verified provider DELIVERY-STATUS callback (a
 *  Twilio `MessageStatus` post, a Meta `statuses[]` batch). Called before the
 *  status-only `ignored` return; fail-soft (a status is evidence, not a legal act). */
const statusObservers = new Map<string, Array<(event: VerifiedInboundEvent) => Promise<void>>>();
export function registerInboundStatusObserver(provider: InboundProvider, fn: (event: VerifiedInboundEvent) => Promise<void>): void {
  const list = statusObservers.get(provider) ?? [];
  if (!list.includes(fn)) list.push(fn);
  statusObservers.set(provider, list);
}
async function notifyStatusObservers(provider: string, event: VerifiedInboundEvent): Promise<void> {
  for (const fn of statusObservers.get(provider) ?? []) {
    await fn(event).catch((err: unknown) => {
      log.warn('inbound status observer failed', { provider, error: err instanceof Error ? err.message : String(err) });
    });
  }
}
/**
 * ADR 0955 D3 — the BLOCKING variant, for a provider whose observer records a legal opt-out
 * (inbound SMS). A failed write must not be acked as delivered: it throws, the route answers
 * 5xx, and the observer releases its dedup claim so a redelivery can land it.
 */
async function notifyInboundObserverStrict(provider: string, event: VerifiedInboundEvent): Promise<void> {
  for (const fn of inboundObservers.get(provider) ?? []) await fn(event);
}
/** ADR 1053 D5 — the strict observers (error propagates: the route answers 5xx and
 *  the provider redelivers), then the fail-soft ones. */
async function notifyInboundObserver(provider: string, event: VerifiedInboundEvent): Promise<void> {
  for (const fn of strictInboundObservers.get(provider) ?? []) await fn(event);
  const list = inboundObservers.get(provider) ?? [];
  for (const fn of list) {
    await fn(event).catch((err: unknown) => {
      log.warn('inbound observer failed', { provider, error: err instanceof Error ? err.message : String(err) });
    });
  }
}

/**
 * ADR 0394 Phase 2 — per-provider DISPATCH gates (same inversion as the
 * observers, but blocking): a feature may refuse to fire the configured
 * workflow for a verified inbound event (the WhatsApp no-training-attestation
 * gate — message data must not reach a model path the tenant has not attested
 * for). A gate error fails CLOSED (deny). The delivery is still acked to the
 * provider (a 2xx) so it is not retried into a wall.
 */
const inboundGates = new Map<string, (event: VerifiedInboundEvent) => Promise<{ allow: true } | { allow: false; reason: string }>>();
export function registerInboundGate(provider: InboundProvider, fn: (event: VerifiedInboundEvent) => Promise<{ allow: true } | { allow: false; reason: string }>): void {
  inboundGates.set(provider, fn);
}
async function checkInboundGate(provider: string, event: VerifiedInboundEvent): Promise<{ allow: true } | { allow: false; reason: string }> {
  const fn = inboundGates.get(provider);
  if (!fn) return { allow: true };
  try {
    return await fn(event);
  } catch (err) {
    log.warn('inbound gate failed — denying (fail-closed)', { provider, error: err instanceof Error ? err.message : String(err) });
    return { allow: false, reason: 'gate_error' };
  }
}

/**
 * Verify a Twilio webhook signature (ADR 0394 — WhatsApp BSP): base64(HMAC-SHA1(
 * authToken, url + concat(sortedParamKeys.map(k => k + value)))) — Twilio's documented
 * scheme for `application/x-www-form-urlencoded` deliveries. The signing secret is the
 * connection's Twilio auth token (the private half of `AccountSid:AuthToken`).
 * Constant-time compare; Twilio sends no timestamp, so replay is bounded by the
 * MessageSid dedup downstream, not a window here.
 */
export function verifyTwilioSignature(input: {
  authToken: string;
  /** The full public URL Twilio signed (scheme + host + path + query). */
  url: string;
  /** The parsed form params (the urlencoded body). */
  params: Record<string, unknown>;
  signatureHeader: string | undefined;
}): { ok: true } | { ok: false; reason: 'missing_headers' | 'bad_signature' } {
  if (!input.signatureHeader) return { ok: false, reason: 'missing_headers' };
  const data = input.url + Object.keys(input.params).sort().map((k) => `${k}${String(input.params[k] ?? '')}`).join('');
  const expected = createHmac('sha1', input.authToken).update(data, 'utf8').digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(input.signatureHeader);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
  return { ok: true };
}

/**
 * Verify a Meta Cloud API webhook signature (ADR 0394 Phase 4):
 * `X-Hub-Signature-256: sha256=<hex HMAC-SHA256(appSecret, rawBody)>` — the
 * standard Meta scheme over the EXACT raw bytes. Constant-time; no timestamp
 * (replay bounded by message-id dedup downstream).
 */
export function verifyMetaCloudSignature(input: {
  appSecret: string;
  rawBody: string;
  signatureHeader: string | undefined;
}): { ok: true } | { ok: false; reason: 'missing_headers' | 'bad_signature' } {
  if (!input.signatureHeader?.startsWith('sha256=')) return { ok: false, reason: 'missing_headers' };
  const expected = createHmac('sha256', input.appSecret).update(input.rawBody, 'utf8').digest('hex');
  const provided = input.signatureHeader.slice('sha256='.length);
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
  return { ok: true };
}

/** Verify a broker/CDC push signature (RFC 0127): HMAC-SHA256 over `${ts}.${rawBody}`,
 *  `sha256=<hex>` or bare hex, constant-time, with the replay-window check. This is the
 *  push-ingress credential (a Pub/Sub push front, an EventBridge API-destination HMAC, or
 *  a Kafka→HTTP bridge) — verified host-side against the per-connection signing secret. */
export function verifyStreamSignature(input: {
  signingSecret: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  rawBody: string;
  now: number;
}): { ok: true } | { ok: false; reason: 'missing_headers' | 'stale' | 'bad_signature' } {
  const { timestampHeader, signatureHeader } = input;
  if (!timestampHeader || !signatureHeader) return { ok: false, reason: 'missing_headers' };
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(input.now - ts * 1000) > STREAM_REPLAY_WINDOW_MS) {
    return { ok: false, reason: 'stale' };
  }
  const expected = createHmac('sha256', input.signingSecret).update(`${timestampHeader}.${input.rawBody}`).digest('hex');
  const provided = signatureHeader.startsWith('sha256=') ? signatureHeader.slice('sha256='.length) : signatureHeader;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
  return { ok: true };
}

/** RFC 0127 — map a verified broker/CDC push body onto the typed per-source ingress the
 *  single ingest owner (`ingestExternalEvent`) consumes. The message/row body lands only
 *  in `run.metadata.triggerData` (SR-1). Returns null on an invalid CDC `op`. */
function buildStreamIngress(source: 'stream' | 'change', body: Record<string, unknown>): StreamIngressInput | ChangeIngressInput | null {
  if (source === 'stream') {
    const s = (body.stream ?? {}) as Record<string, unknown>;
    return {
      source: 'stream',
      ...(typeof s.topic === 'string' ? { topic: s.topic } : {}),
      ...(typeof s.partition === 'number' ? { partition: s.partition } : {}),
      ...(typeof s.offset === 'string' ? { offset: s.offset } : {}),
      ...(typeof s.key === 'string' ? { key: s.key } : {}),
      ...(s.message !== undefined ? { message: s.message } : {}),
    };
  }
  const c = (body.change ?? {}) as Record<string, unknown>;
  if (c.op !== 'insert' && c.op !== 'update' && c.op !== 'delete') return null;
  return {
    source: 'change',
    op: c.op,
    ...(typeof c.table === 'string' ? { table: c.table } : {}),
    ...(typeof c.changelogId === 'string' ? { changelogId: c.changelogId } : {}),
    ...(c.before !== undefined ? { before: c.before } : {}),
    ...(c.after !== undefined ? { after: c.after } : {}),
  };
}

export type InboundOutcome =
  | { status: 'challenge'; challenge: string }
  | { status: 'respond'; json: unknown }
  | { status: 'accepted'; runId: string | null; deduped: boolean }
  | { status: 'ignored' }
  | { status: 'not_found' }
  | { status: 'rejected'; reason?: string }
  /** ADR 1042 D6 — over this connection's inbound budget (the route answers 429). */
  | { status: 'rate_limited'; retryAfterSeconds: number }
  /** ADR 1042 (security review M6) — a verified message from a stranger, a
   *  non-message, or an un-addressed group message in conversation mode:
   *  acknowledged 200 and dropped, without spending the connection's budget. */
  | { status: 'dropped' }
  | { status: 'unauthorized' };

/**
 * Host-local slash-command reply (ADR 0175 Phase 2). `/help`, `/status`, `/pair`
 * answer synchronously with NO run and NO outbound call; every other command (incl.
 * `/run`) returns `null` to fall through and fire the configured workflow through the
 * trigger bridge. Pure — no side effects — so it's replay-irrelevant (a synchronous
 * reply, not a run).
 */
export function slashReply(command: string, config: InboundConfig): string | null {
  switch (command) {
    case 'help':
      return 'Commands: `/help` (this message) · `/status` (connection state) · `/pair` (link this channel) · `/run` (start the configured workflow).';
    case 'status':
      return config.enabled
        ? `Connected — inbound is active and routes to workflow \`${config.workflowId}\`.`
        : 'Inbound is configured but currently paused.';
    case 'pair':
      return 'This channel is already linked to this workspace connection. Use `/run` to start the configured workflow.';
    default:
      return null; // /run + app-defined commands fire the workflow
  }
}

/** All provider signature/secret headers the ingest route may carry (lowercased). */
export interface InboundHeaders {
  timestamp?: string;        // slack: x-slack-request-timestamp
  signature?: string;        // slack: x-slack-signature
  discordSignature?: string; // x-signature-ed25519
  discordTimestamp?: string; // x-signature-timestamp
  telegramToken?: string;    // x-telegram-bot-api-secret-token
  streamSignature?: string;  // rfc0127 broker push: x-openwop-stream-signature
  streamTimestamp?: string;  // rfc0127 broker push: x-openwop-stream-timestamp
  twilioSignature?: string;  // adr 0394 whatsapp-twilio: x-twilio-signature
  signature256?: string;     // adr 0394 whatsapp-cloud (meta): x-hub-signature-256
  zoomSignature?: string;    // adr 0404 zoom-webinar: x-zm-signature
  zoomTimestamp?: string;    // adr 0404 zoom-webinar: x-zm-request-timestamp
}

/**
 * Handle one verified inbound provider callback (Slack today). Resolves the
 * connection's inbound config + signing secret, verifies the signature, answers
 * Slack's `url_verification` handshake, dedups on the provider event id, and
 * fires the configured workflow through the trigger bridge. Pure of Express —
 * the route adapter maps the outcome to a status code.
 */
export async function handleInboundEvent(
  deps: InboundDeps,
  input: {
    connectionId: string;
    rawBody: string;
    body: Record<string, unknown>;
    headers: InboundHeaders;
    now: number;
    /** The full public URL of this delivery (ADR 0394 — Twilio signs URL+params,
     *  not the raw body). Absent for providers that sign the body. */
    requestUrl?: string;
    /** ADR 1053 D8b (grade-code WA85CD-18) — called once the delivery's signature
     *  verified, so the route can tell a pre-verification throw (charged to the
     *  caller's failure budget) from a post-verification one (a strict-STOP 5xx). */
    onVerified?: () => void;
  },
): Promise<InboundOutcome> {
  const config = await store.get(input.connectionId);
  // Not-configured (or disabled) is indistinguishable from not-found on purpose —
  // an inbound URL for an unconfigured connection reveals nothing.
  if (!config || !config.enabled) return { status: 'not_found' };
  if (!inboundConfigurable(config.provider)) return { status: 'not_found' };
  // The connection itself must still exist (revoking it kills inbound too).
  if (!(await getConnection(config.tenantId, input.connectionId))) return { status: 'not_found' };

  const signingSecret = await resolveSecret(signingSecretRef(input.connectionId), { tenantId: config.tenantId });
  if (signingSecret === null) {
    log.warn('inbound signing secret unavailable', { connectionId: input.connectionId });
    return { status: 'unauthorized' };
  }

  // ── RFC 0127 / ADR 0286 — streaming/CDC ingress. A signed broker/CDC push is a fresh
  //    TRIGGER, so it dispatches to `ingestExternalEvent` (the single ingest owner) → a
  //    NEW run, NOT resolveAndResume. Verified host-side against the push signing secret;
  //    dedup + causation + the content-free `trigger.delivery.attempted` all come from the
  //    reused §C delivery path inside `ingestExternalEvent`. ──
  if (isStreamInbound(config.provider)) {
    // Flag-off ⇒ the source is neither wired nor advertised; refuse rather than half-honor.
    if (!streamCdcIngestionEnabled()) return { status: 'not_found' };
    const verdict = verifyStreamSignature({
      signingSecret,
      timestampHeader: input.headers.streamTimestamp,
      signatureHeader: input.headers.streamSignature,
      rawBody: input.rawBody,
      now: input.now,
    });
    if (!verdict.ok) {
      log.warn('inbound signature rejected', { connectionId: input.connectionId, provider: 'streams', reason: verdict.reason });
      return { status: 'unauthorized' };
    }
    const source = config.streamSource ?? 'stream';
    const ingress = buildStreamIngress(source, input.body);
    if (!ingress) return { status: 'rejected', reason: 'invalid_payload' };
    await rekeySubscription(hostDerivedSubscriptionId('connections', input.connectionId).legacyId, subscriptionIdFor(input.connectionId)).catch(() => undefined);
    const result = await ingestExternalEvent(deps, subscriptionIdFor(input.connectionId), ingress);
    switch (result.outcome) {
      case 'delivered':
        return { status: 'accepted', runId: result.runId ?? null, deduped: false };
      case 'deduped':
        return { status: 'accepted', runId: result.runId ?? null, deduped: true };
      case 'skipped':
        return { status: 'not_found' };
      default: // rejected | dead-lettered
        return { status: 'rejected', ...(result.reason ? { reason: result.reason } : {}) };
    }
  }

  // ── Per-provider verification + handshake (the platform-specific leg; everything
  //    below normalizes to the same trigger-bridge dispatch). ──
  let eventId: string | undefined;
  let normalizedEvent: unknown;
  if (config.provider === 'discord') {
    const verdict = verifyDiscordSignature({ publicKeyHex: signingSecret, timestampHeader: input.headers.discordTimestamp, signatureHeader: input.headers.discordSignature, rawBody: input.rawBody, now: input.now });
    if (!verdict.ok) { log.warn('inbound signature rejected', { connectionId: input.connectionId, provider: 'discord', reason: verdict.reason }); return { status: 'unauthorized' }; }
    // Discord PING (type 1) → PONG (type 1); interactions (type ≥ 2) fire a run.
    if (input.body.type === 1) return { status: 'respond', json: { type: 1 } };
    // Phase 2 (ADR 0175) — host-local slash commands reply SYNCHRONOUSLY in the webhook
    // response (no outbound call). /help + /status need no run; other commands fall
    // through to fire the configured workflow (/run and app-defined commands).
    if (input.body.type === 2) {
      const data = (input.body.data ?? {}) as { name?: unknown };
      const cmd = typeof data.name === 'string' ? data.name.toLowerCase() : '';
      // `/pair` links this channel to the connection so async run results route back
      // (ADR 0175 outbound follow-on). Best-effort — a pairing failure still replies.
      if (cmd === 'pair' && typeof input.body.channel_id === 'string') {
        await pairConnection(input.connectionId, 'discord', input.body.channel_id).catch(() => undefined);
      }
      const reply = slashReply(cmd, config);
      if (reply !== null) return { status: 'respond', json: { type: 4, data: { content: reply, flags: 64 } } }; // 64 = ephemeral
    }
    eventId = typeof input.body.id === 'string' ? input.body.id : undefined;
    normalizedEvent = input.body;
  } else if (config.provider === 'telegram') {
    const verdict = verifyTelegramSecret({ expected: signingSecret, provided: input.headers.telegramToken });
    if (!verdict.ok) { log.warn('inbound signature rejected', { connectionId: input.connectionId, provider: 'telegram', reason: verdict.reason }); return { status: 'unauthorized' }; }
    // Every Telegram update fires; dedup on update_id (stable across redelivery).
    eventId = typeof input.body.update_id === 'number' ? `tg:${input.body.update_id}` : undefined;
    normalizedEvent = input.body;
  } else if (config.provider === 'whatsapp-twilio') {
    // ADR 0394 — Twilio signs URL + sorted form params (not the raw body); the
    // signing secret is the Twilio auth token. Without the delivery URL the
    // signature cannot be verified — fail closed.
    if (!input.requestUrl) { log.warn('inbound signature rejected', { connectionId: input.connectionId, provider: 'whatsapp-twilio', reason: 'missing_request_url' }); return { status: 'unauthorized' }; }
    const verdict = verifyTwilioSignature({ authToken: signingSecret, url: input.requestUrl, params: input.body, signatureHeader: input.headers.twilioSignature });
    if (!verdict.ok) { log.warn('inbound signature rejected', { connectionId: input.connectionId, provider: 'whatsapp-twilio', reason: verdict.reason }); return { status: 'unauthorized' }; }
    input.onVerified?.();
    // Only real inbound messages fire (status callbacks ride MessageStatus and are acked).
    // ADR 1053 D3 — a verified status callback first reaches the delivery-status observers.
    // D8b (WA85CD-17) — it spends the SAME per-connection budget as a message: the
    // per-IP exemption must never leave a WhatsApp delivery unbudgeted.
    if (typeof input.body.MessageStatus === 'string' && typeof input.body.Body !== 'string') {
      const statusAdmitted = takeChannelInbound(`conn:${input.connectionId}`);
      if (!statusAdmitted.ok) return { status: 'rate_limited', retryAfterSeconds: statusAdmitted.retryAfterSeconds };
      await notifyStatusObservers(config.provider, { tenantId: config.tenantId, connectionId: input.connectionId, body: input.body, now: input.now });
      return { status: 'ignored' };
    }
    // Dedup on the provider MessageSid (stable across Twilio's retries).
    eventId = typeof input.body.MessageSid === 'string' ? `wa:${input.body.MessageSid}` : undefined;
    normalizedEvent = input.body;
    // The 24h customer-service window opens/renews on every verified inbound —
    // observed by the whatsapp feature via the observer hook (dependency
    // inversion: connections never imports a feature). Best-effort.
    await notifyInboundObserver(config.provider, { tenantId: config.tenantId, connectionId: input.connectionId, body: input.body, now: input.now });
    // Phase 2 — the dispatch gate (fail-closed): a verified message a feature
    // refuses to dispatch (e.g. the no-training attestation is missing) is
    // acked and dropped, never fired into an AI workflow.
    const gate = await checkInboundGate(config.provider, { tenantId: config.tenantId, connectionId: input.connectionId, body: input.body, now: input.now });
    if (!gate.allow) {
      log.info('inbound dispatch gated', { connectionId: input.connectionId, provider: config.provider, reason: gate.reason });
      return { status: 'ignored' };
    }
  } else if (config.provider === 'twilio') {
    // ADR 0955 D3 — inbound SMS. Same Twilio scheme as WhatsApp-via-Twilio (URL + sorted
    // form params, the auth token as the secret, fail closed without the URL). Tenant is the
    // stored config's; the client comes from the stored number binding inside that tenant.
    if (!input.requestUrl) { log.warn('inbound signature rejected', { connectionId: input.connectionId, provider: 'twilio', reason: 'missing_request_url' }); return { status: 'unauthorized' }; }
    const verdict = verifyTwilioSignature({ authToken: signingSecret, url: input.requestUrl, params: input.body, signatureHeader: input.headers.twilioSignature });
    if (!verdict.ok) { log.warn('inbound signature rejected', { connectionId: input.connectionId, provider: 'twilio', reason: verdict.reason }); return { status: 'unauthorized' }; }
    // Status callbacks (no Body) are acked; only messages reach the observers.
    if (typeof input.body.Body !== 'string') return { status: 'ignored' };
    // OBSERVER-ONLY, UNGATED (an opt-out applies with the feature off or the plan lapsed).
    // Twilio sends no timestamp, so the observer dedups on MessageSid itself. STRICT: a STOP
    // that could not be written is a 5xx, never an ack.
    await notifyInboundObserverStrict(config.provider, { tenantId: config.tenantId, connectionId: input.connectionId, body: input.body, now: input.now });
    return { status: 'accepted', runId: null, deduped: false };
  } else if (config.provider === 'whatsapp-cloud') {
    // ADR 0394 Phase 4 — Meta Cloud API direct: sha256 HMAC over the raw body
    // (the signing secret is the Meta APP SECRET). JSON deliveries, so the
    // standard json parser + rawBody capture apply.
    const verdict = verifyMetaCloudSignature({ appSecret: signingSecret, rawBody: input.rawBody, signatureHeader: input.headers.signature256 });
    if (!verdict.ok) { log.warn('inbound signature rejected', { connectionId: input.connectionId, provider: 'whatsapp-cloud', reason: verdict.reason }); return { status: 'unauthorized' }; }
    input.onVerified?.();
    // D8b (WA85CD-17) — a status-only batch never reaches the dispatch tail's
    // per-connection budget, so it spends it here (a batch with messages spends it there).
    if (!cloudHasMessages(input.body)) {
      const statusAdmitted = takeChannelInbound(`conn:${input.connectionId}`);
      if (!statusAdmitted.ok) return { status: 'rate_limited', retryAfterSeconds: statusAdmitted.retryAfterSeconds };
    }
    // ADR 1053 D3 — every verified delivery reaches the status observers, a mixed
    // batch (messages + statuses) included; they read only `statuses[]`.
    await notifyStatusObservers(config.provider, { tenantId: config.tenantId, connectionId: input.connectionId, body: input.body, now: input.now });
    // Cloud envelope: entry[].changes[].value.messages[] — status-only deliveries
    // (no messages) are acked without a run.
    const firstMessage = (() => {
      const entry = Array.isArray(input.body.entry) ? (input.body.entry as Record<string, unknown>[]) : [];
      for (const e of entry) {
        const changes = Array.isArray(e.changes) ? (e.changes as Record<string, unknown>[]) : [];
        for (const c of changes) {
          const value = (c.value ?? {}) as Record<string, unknown>;
          const messages = Array.isArray(value.messages) ? (value.messages as Record<string, unknown>[]) : [];
          if (messages.length > 0) return messages[0]!;
        }
      }
      return null;
    })();
    if (!firstMessage) return { status: 'ignored' };
    eventId = typeof firstMessage.id === 'string' ? `wa:${firstMessage.id}` : undefined;
    normalizedEvent = input.body;
    await notifyInboundObserver(config.provider, { tenantId: config.tenantId, connectionId: input.connectionId, body: input.body, now: input.now });
    const cloudGate = await checkInboundGate(config.provider, { tenantId: config.tenantId, connectionId: input.connectionId, body: input.body, now: input.now });
    if (!cloudGate.allow) {
      log.info('inbound dispatch gated', { connectionId: input.connectionId, provider: config.provider, reason: cloudGate.reason });
      return { status: 'ignored' };
    }
  } else if (config.provider === 'zoom-webinar') {
    // ADR 0404 — Zoom webhook signature is Slack-shaped: `x-zm-signature: v0=<hex
    // HMAC-SHA256(secret, v0:${ts}:${rawBody})>` + `x-zm-request-timestamp`.
    const verdict = verifySlackSignature({ signingSecret, timestampHeader: input.headers.zoomTimestamp, signatureHeader: input.headers.zoomSignature, rawBody: input.rawBody, now: input.now });
    if (!verdict.ok) { log.warn('inbound signature rejected', { connectionId: input.connectionId, provider: 'zoom-webinar', reason: verdict.reason }); return { status: 'unauthorized' }; }
    // Zoom endpoint URL-validation handshake: echo plainToken + its HMAC.
    if (input.body.event === 'endpoint.url_validation') {
      const payload = (input.body.payload ?? {}) as { plainToken?: unknown };
      const plainToken = typeof payload.plainToken === 'string' ? payload.plainToken : '';
      const encryptedToken = createHmac('sha256', signingSecret).update(plainToken).digest('hex');
      return { status: 'respond', json: { plainToken, encryptedToken } };
    }
    // A verified webinar event is OBSERVER-ONLY — the webinars feature's observer
    // processes it into (idempotent, deterministic-id) CRM activities + host
    // events; no workflow fires. Idempotency is guaranteed by the activity ids
    // (getActivity check), so a Zoom retry is a safe no-op. Best-effort.
    await notifyInboundObserver(config.provider, { tenantId: config.tenantId, connectionId: input.connectionId, body: input.body, now: input.now });
    return { status: 'accepted', runId: null, deduped: false };
  } else {
    // Slack (HMAC).
    const verdict = verifySlackSignature({ signingSecret, timestampHeader: input.headers.timestamp, signatureHeader: input.headers.signature, rawBody: input.rawBody, now: input.now });
    if (!verdict.ok) { log.warn('inbound signature rejected', { connectionId: input.connectionId, provider: 'slack', reason: verdict.reason }); return { status: 'unauthorized' }; }
    if (input.body.type === 'url_verification') {
      const challenge = typeof input.body.challenge === 'string' ? input.body.challenge : '';
      return { status: 'challenge', challenge };
    }
    if (input.body.type !== 'event_callback') return { status: 'ignored' };
    eventId = typeof input.body.event_id === 'string' ? input.body.event_id : undefined;
    normalizedEvent = input.body.event ?? null;
  }

  // ADR 1042 D6 — the per-connection inbound budget, taken AFTER the signature
  // check (a forged flood cannot spend a real connection's budget) and before any
  // dispatch. Observer-only providers (an SMS STOP must never be dropped) and the
  // streaming/CDC ingress returned above and are not counted.
  // Security review M6 — in conversation mode only an ADMITTED message (an approved
  // sender; addressed, in a group) reaches the budget. Discord still needs an
  // interaction response, so a refused command gets an ephemeral answer.
  if (config.mode === 'conversation' && conversationalIngress && (await conversationalIngress.enabled(config.tenantId).catch(() => false))) {
    const admission = await conversationalIngress.admit({ tenantId: config.tenantId, connectionId: input.connectionId, provider: config.provider, body: input.body, ...(eventId ? { eventId } : {}), deliveryId: '' });
    if (!admission.admitted) {
      if (config.provider === 'discord' && input.body.type === 2) {
        return { status: 'respond', json: { type: 4, data: { content: 'This account is not approved to talk to this workspace yet.', flags: 64 } } };
      }
      return { status: 'dropped' };
    }
  }
  const admitted = takeChannelInbound(`conn:${input.connectionId}`);
  if (!admitted.ok) {
    log.warn('inbound rate limited', { connectionId: input.connectionId, provider: config.provider, reason: 'channel_inbound_rate' });
    return { status: 'rate_limited', retryAfterSeconds: admitted.retryAfterSeconds };
  }

  // Dedup on the provider event id (stable across its retries); fall back to a body
  // hash so a malformed-but-signed event still can't double-fire within the window.
  const dedupKey = makeDedupKey(input.connectionId, eventId ?? `sha:${createHmac('sha256', signingSecret).update(input.rawBody).digest('hex')}`);

  // What a run may read of the delivery: every chat provider, both ways in (a new run's
  // input, the answer to an open question). A signed stream push returned above, unfiltered.
  const runEvent = withoutReplyCredentials(normalizedEvent);

  const result = await deliver({
    subscriptionId: subscriptionIdFor(input.connectionId),
    dedupKey,
    fire: async (deliveryId) => {
      // ADR 0853 D4 — a `decision:` message on a project-linked connection is
      // announced (fail-soft) before the run it starts or resumes; nothing else
      // inbound is read for this.
      if (config.projectId) {
        const text = inboundText(config.provider, normalizedEvent);
        if (text && /^\s*decision:/i.test(text)) {
          await notifyInboundMessage({ tenantId: config.tenantId, connectionId: input.connectionId, provider: config.provider, projectId: config.projectId, text, ref: eventId ?? deliveryId });
        }
      }
      // ADR 1042 D7 — conversation mode: the message is a turn in the paired
      // owner's main-chat conversation. Inside the dedup wrapper, so a redelivery
      // never makes a second turn. The handler (channel-ingress) owns the sender
      // allowlist, the conversation and the reply; with it absent or its toggle
      // off, nothing fires (never the workflow fallback — there is none).
      if (config.mode === 'conversation') {
        if (!conversationalIngress || !(await conversationalIngress.enabled(config.tenantId).catch(() => false))) {
          log.info('inbound conversation mode unavailable — not fired', { connectionId: input.connectionId, reason: 'channel_ingress_off' });
          return `nofire:${deliveryId}`;
        }
        const r = await conversationalIngress.ingest({
          tenantId: config.tenantId, connectionId: input.connectionId, provider: config.provider,
          body: input.body, ...(eventId ? { eventId } : {}), deliveryId,
        });
        return r.runId ?? `nofire:${deliveryId}`;
      }
      // Phase 3 — conversational resume: if this connection has an active run that is
      // still open AND waiting on an interrupt, feed the message INTO it (resolve +
      // resume) rather than starting a new run. Inside the dedup wrapper, so a
      // redelivered message never double-resumes.
      const answer: InboundAnswer = { message: runEvent, source: config.provider };
      const resume = await pickResumeInterrupt(deps.storage, input.connectionId, answer);
      if (resume && resume.interruptId === null) {
        // The run waits on something a message does not answer. No second run
        // starts, and the message is recorded the way this lane records every
        // unhandled one: the delivery row's `nofire:` sentinel plus a log line.
        log.warn('inbound message answers no open step of the active run — not fired', { connectionId: input.connectionId, runId: resume.runId, deliveryId, openKinds: resume.openKinds });
        return `nofire:${deliveryId}`;
      }
      if (resume) {
        // ADR 0778 (grade-code `APCD-5`) — no try/catch here, deliberately. The
        // resolve path now answers 409 when a DIFFERENT message won this
        // interrupt (a redelivery of the same one never gets here: the dedup
        // wrapper stops it). Swallowing that 409 returned this run id as
        // "delivered" and the message was dropped. Letting it propagate fails
        // this attempt, and `deliver`'s retry calls `fire` again, which re-picks:
        // the gate the run suspended on next, or — the run still busy — the same
        // path any message arriving mid-run takes.
        // ADR 1009 — the message is content from outside the workspace, so the run is
        // marked BEFORE it resumes: no later step may read the answer unmarked. A failed
        // mark throws like the 409 above, and the retry marks and resumes together.
        await markRunUntrustedContext(deps.storage, resume.runId);
        await resolveAndResume(deps.storage, deps.hostSuite, resume.interruptId, answer, { capabilityToken: true });
        await sessions.put({ connectionId: input.connectionId, activeRunId: resume.runId, updatedAt: nowIso() });
        return resume.runId; // resumed the in-flight conversation
      }
      // ADR 0780 D5 — the workflow catalog is host-global, so a config saved before
      // the PUT checked ownership could name ANOTHER workspace's workflow and run it
      // here. Refused at dispatch too, as the not-found sentinel it already has.
      if (config.workflowId && (await isAuthoredByOtherTenant(config.tenantId, config.workflowId))) {
        log.warn('inbound workflow is owned by another workspace — not fired', { connectionId: input.connectionId });
        return `nofire:${deliveryId}`;
      }
      let runId: string | null;
      try {
        runId = await startWorkflowRun(deps, {
          tenantId: config.tenantId,
          // Only workflow-dispatch providers reach this block (observer-only + stream
          // providers return earlier); their config always carries a workflowId.
          workflowId: config.workflowId ?? '',
          metadata: {
            inbound: {
              connectionId: input.connectionId,
              provider: config.provider,
              deliveryId,
              ...(eventId ? { eventId } : {}),
            },
            // RFC 0020 §D / ADR 1009 — started from outside the workspace, like every
            // other trigger (`triggerIngestionService`, `channel-ingress`).
            trustBoundary: 'untrusted',
          },
          inputs: { event: runEvent },
        });
      } catch (err) {
        // ADR 0482 grade-fix H1 — a hard-capped budget now THROWS a 429 from
        // startWorkflowRun. This lane's contract is the `nofire:` null-sentinel
        // (dedup records the attempt, the delivery is cleanly ACCEPTED); letting
        // the 429 escape would 500 the webhook and trigger a provider RETRY
        // STORM until the budget resets. Decline gracefully instead.
        if (err instanceof OpenwopError && (err.details as { reason?: string } | undefined)?.reason === 'workflow_budget_exhausted') {
          return `nofire:${deliveryId}`;
        }
        throw err;
      }
      // Record the new run as the connection's active conversation so a follow-up
      // message resumes it (Phase 3).
      if (runId) await sessions.put({ connectionId: input.connectionId, activeRunId: runId, updatedAt: nowIso() });
      // The bridge needs a non-empty id; a null (workflow not found) becomes a
      // sentinel so dedup still records the attempt rather than throwing.
      return runId ?? `nofire:${deliveryId}`;
    },
  });
  const runId = result.runId && !result.runId.startsWith('nofire:') ? result.runId : null;
  // ADR 1042 D7 — a Discord interaction must be answered in the webhook response
  // within 3 s; the reply itself posts to the channel when the turn settles.
  if (config.mode === 'conversation' && config.provider === 'discord' && input.body.type === 2) {
    return { status: 'respond', json: { type: 4, data: { content: 'Got it. The answer will post in this channel.', flags: 64 } } };
  }
  return { status: 'accepted', runId, deduped: result.outcome === 'deduped' || result.outcome === 'skipped' };
}

/** What a message resolves an interrupt with. */
interface InboundAnswer { message: unknown; source: string }

/** Clarification profiles that put a question to the person writing. A question with
 *  no profile is the workflow's own (`core.clarificationGate`, `core.interrupt`). */
const MESSAGE_QUESTION_PROFILES: ReadonlySet<string> = new Set(['openwop-chat']);

/** The fields of a plain question. Anything else on it (a form, buttons, named
 *  people, a child run, an operator's confidence check) needs more than a message.
 *  `artifactId` and `revisionId` are the preview the executor adds to every step that
 *  has input (ADR 0083). */
const QUESTION_FIELDS: ReadonlySet<string> = new Set([
  'question', 'questions', 'prompt', 'title', 'description', 'schema', 'contextType', 'chatId', 'locale',
  'kind', 'reason', 'profile', 'key', 'resumeKey', 'durable', 'timeoutMs', 'deadlineSeconds',
  'artifactId', 'revisionId',
]);

const isText = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

/** Is this a plain question the workflow asks the person writing? A positive list: a
 *  clarification of a kind added later is not answerable by message until it is named here. */
function asksTheWriter(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const d = raw as Record<string, unknown>;
  // `__` fields are the host's own bookkeeping; a field set to null or undefined is absent.
  if (Object.keys(d).some((k) => !k.startsWith('__') && d[k] != null && !QUESTION_FIELDS.has(k))) return false;
  if (d.profile != null && !(typeof d.profile === 'string' && MESSAGE_QUESTION_PROFILES.has(d.profile))) return false;
  if (d.reason != null && d.reason !== 'clarification') return false;
  return isText(d.question) || isText(d.prompt)
    || (Array.isArray(d.questions) && d.questions.some((q) => isText(q) || isText((q as { question?: unknown } | null)?.question)));
}

/** Would the resolver refuse this message whatever it says? A declared schema the
 *  message does not match, or a sub-workflow's own gate mirrored onto this run. */
function alwaysRefused(it: Pick<InterruptRecord, 'data' | 'resumeSchema'>, answer: InboundAnswer): boolean {
  if ((it.data as { childRunId?: unknown } | null | undefined)?.childRunId != null) return true;
  try { assertResumeMatchesSchema(it.resumeSchema, answer); } catch { return true; }
  return false;
}

/** May this message answer this interrupt (ADR 0175 Phase 3, corrected 2026-12-23)?
 *  Three things only: a plain question the workflow asks, a conversation, and an
 *  external event whose correlation this message carries. Never one put to named people. */
function messageMayAnswer(it: Pick<InterruptRecord, 'kind' | 'data' | 'resumeSchema'>, answer: InboundAnswer): boolean {
  if (needsNamedApprover(it.data) || alwaysRefused(it, answer)) return false;
  switch (it.kind) {
    case 'clarification': return asksTheWriter(it.data);
    case 'conversation': return true;
    case 'external-event': {
      const correlation = (it.data as { correlation?: unknown } | null | undefined)?.correlation;
      return !isDispatchWaitInterrupt(it) && correlation !== null && typeof correlation === 'object'
        && Object.keys(correlation).length > 0 && checkExternalEventCorrelation(it.data, answer) === null;
    }
    default: return false;
  }
}

/**
 * Phase-3 resume DECISION (pure of `resolveAndResume`), for a connection whose active run
 * is non-terminal and has an open interrupt:
 *  - the FIRST interrupt a message may answer → resume it;
 *  - none it may answer → `interruptId: null`: the run is still the connection's, so
 *    the caller neither resolves anything nor starts a second run.
 * Null = no such run or nothing open: start a new run. Exported for unit tests.
 */
export async function pickResumeInterrupt(
  storage: Storage,
  connectionId: string,
  answer: InboundAnswer = { message: null, source: '' },
): Promise<{ runId: string; interruptId: string } | { runId: string; interruptId: null; openKinds: string[] } | null> {
  const session = await sessions.get(connectionId);
  if (!session?.activeRunId) return null;
  const run = await storage.getRun(session.activeRunId);
  if (!run || TERMINAL_RUN.has(run.status)) return null;
  const open = await storage.listOpenInterrupts(session.activeRunId);
  if (open.length === 0) return null;
  const pick = open.find((it) => messageMayAnswer(it, answer));
  return pick
    ? { runId: session.activeRunId, interruptId: pick.interruptId }
    : { runId: session.activeRunId, interruptId: null, openKinds: [...new Set(open.map((it) => it.kind))] };
}

/** Test-only: seed a connection's active-run session (ADR 0175 Phase 3). */
export async function __setInboundSessionForTest(connectionId: string, activeRunId: string): Promise<void> {
  await sessions.put({ connectionId, activeRunId, updatedAt: nowIso() });
}

/**
 * Delete the inbound-session pointer for a connection (ADR 0590 teardown +
 * revoke cleanup). The `connections:inbound-session` row keys by `connectionId`
 * and carries NO tenant, so it is teardown-reachable only through its parent
 * connection — deleted here when the connection is revoked (so it never orphans)
 * and by the connections tenant-purge hook (feature.ts) at account deletion.
 */
export async function purgeInboundSession(connectionId: string): Promise<boolean> {
  return sessions.delete(connectionId);
}

export async function __resetInboundStore(): Promise<void> {
  await store.__clear();
  await sessions.__clear();
}

// ADR 0789 — a verified inbound event this tenant routed to a SHARED workflow
// starts the tenant's fork once edited. No tenant index here: a full scan of a
// small operator-config collection, on the rare fork path only.
onWorkflowForked('connections:inbound', async (tenantId, from, to) => {
  let n = 0;
  for (const c of await store.list()) {
    if (c.tenantId !== tenantId || c.workflowId !== from) continue;
    if (await casRepoint(store, c.connectionId, (r) => (r.workflowId === from && r.tenantId === tenantId ? { ...r, workflowId: to } : null))) n += 1;
  }
  return n;
});
