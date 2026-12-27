/**
 * Email egress adapter — `ctx.email.send` for the
 * `core.openwop.integration.email-send` node (ADR 0024 §4 Phase 3 / the
 * email-provider model). Email providers are **api_key Connections** (not OAuth):
 * the host resolves the run's acting human's connection for the node's
 * `config.provider` and calls that provider's REST send API with the key as a
 * Bearer token — the same brokered-egress spine as Slack.
 *
 * v1 ships **SendGrid** (`POST /v3/mail/send`, `Authorization: Bearer <api_key>`,
 * 202-on-accept) as the concrete reference; SES / Mailgun / Postmark / raw SMTP
 * are future provider manifests + a branch here. No connection ⇒ a graceful
 * `{ sent:false }` (the node reports `sent:false`), never a throw.
 */

import { createHash } from 'node:crypto';
import { createLogger } from '../observability/logger.js';
import { campaignSendStop } from './campaignSendStop.js';
import { stampConnectionUse } from './connectionInjection.js';
import { brokeredPost, type AuthScheme, type BrokeredEgressDeps, type BrokeredPostOutcome } from './brokeredEgress.js';
import { markSendUnconfirmed, priorSend, recordSend, reserveSend, releaseSend, sendLedgerKey, sendTag } from './emailSentLedger.js';
import { sendViaSmtp } from './smtpSend.js';
import { consultRecipientEgressGuard, type EgressPurpose } from './recipientEgressGuard.js';
import { marketingPostalAddress, marketingRecipients, unsubscribeRefusal, UnsubscribeLinkError, withUnsubscribe } from './marketingUnsubscribe.js';
import { planGroup, sendGroup, type RecipientSkip } from './marketingGroupSend.js';
import { bindChainSender, resolveChainPurpose, takeChainSendBudget } from './chainEmailPolicy.js';
import { resolveConnectionCredential } from '../features/connections/connectionsService.js';
import { emailHeaderFieldProblem, formatFromLine } from './emailHeaderFields.js';
import { emailAttachmentProblem, type EmailAttachment } from './emailAttachments.js';

// ADR 0655 D8 — a ledger reservation older than this is a crashed send, not an
// in-flight one; it is released on read so the retry can reach the provider.
function reservationStaleMs(): number { const n = Number(process.env.OPENWOP_EMAIL_RESERVATION_STALE_S ?? 300); return Number.isFinite(n) && n > 0 ? n * 1000 : 300_000; }
const LOSER_REREAD_WAIT_MS = 250;

const log = createLogger('connections.email');

/**
 * Idempotency / sent-ledger (ADR 0193 Phase 1) — mirrors the `ads:dispatch`
 * pattern (`adsAdapter.ts`): a send is a non-idempotent side effect, so a
 * replay / `:fork` / retry MUST NOT re-send. The canonical `email-send`
 * integration node derives a fork-stable `idempotencyKey` from
 * `(nodeId, recipients, subject, body)` — no runId (WF-EM-6), so a `:fork`
 * (new runId) derives the SAME key and we dedup on it (tenant-prefixed for
 * defence-in-depth). SendGrid/Postmark have no native idempotency, so this
 * host ledger is the guard.
 *
 * Retention: one row per accepted send, keyed by the fork-stable idempotency
 * key — bounded per (run, node), unbounded in aggregate (same accepted posture
 * as `ads:dispatch`, which also has no sweep). The retention sweep
 * (`sweepExpiredEmailSent`, `OPENWOP_EMAIL_LEDGER_TTL_DAYS`) EXISTS and runs on the
 * webhook-worker tick — EM-26 corrected the line here that called it a follow-up.
 */
/** Tenant-prefixed, fork-stable ledger key. Prefer the node-supplied
 *  `idempotencyKey` (fork-stable, `(nodeId, content)`-anchored — WF-EM-6); else
 *  derive a run-scoped content key so a re-dispatch dedups but a genuinely-new
 *  send is not wrongly suppressed. NB: the fallback IS run-scoped (has `deps.runId`)
 *  and is only reached for callers that supply no key — the email-send node always
 *  supplies one, so its dedup is fork-stable via the node key, not this fallback. */
function ledgerKey(deps: EmailAdapterDeps, provider: string, args: EmailSendArgs): string {
  const base = args.idempotencyKey
    ?? createHash('sha256')
      .update(JSON.stringify([deps.runId, provider, normalizeAddrs(args.to), args.subject, hashBody(args)]))
      .digest('hex');
  return sendLedgerKey(deps.tenantId, base);
}
const normalizeAddrs = (v: string | string[] | undefined): string[] =>
  (Array.isArray(v) ? v : v ? [v] : []).map((s) => s.trim().toLowerCase()).sort();
const hashBody = (args: EmailSendArgs): string =>
  createHash('sha256').update(`${args.text ?? ''}\u0000${args.html ?? ''}${(args.attachments ?? []).map((a) => `\u0000${a.content}`).join('')}`).digest('hex').slice(0, 16);

export type EmailAdapterDeps = BrokeredEgressDeps & {
  /** ADR 0895 — `'chain'` for the executor's `ctx.email` (the workflow node lane):
   *  binds `from` to the tenant's verified senders, admits `transactional` only for
   *  a workspace admin, and meters recipients. Every other caller omits it. */
  lane?: 'chain';
  /** The run's abort signal. A marketing send to several people stops between them when it
   *  fires; people not reached stay unsent and a retry reaches them. */
  signal?: AbortSignal;
};

/** Args the integration pack passes to `ctx.email.send`. */
export interface EmailSendArgs {
  from: string;
  /** #6135 — the sender display name; `from` stays the bare address. Each provider gets
   *  it in its own shape (SendGrid `from.name`, Postmark `"Name" <addr>`, SMTP an
   *  address object). A control character refuses the send (`email_header_invalid`). */
  fromName?: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  text?: string;
  html?: string;
  /** One bare address. A control character, a display name or a list refuses the send
   *  (`email_header_invalid`, #6135). */
  replyTo?: string;
  /** The email provider to send through (node `config.provider`). */
  provider?: string;
  fallbackOnFailure?: boolean;
  idempotencyKey?: string;
  /** ADR 0655 D1 — what this message IS. The adapter default for an ABSENT value is
   *  `'marketing'` (the only fail-closed choice — review B2); every caller declares. */
  purpose?: EgressPurpose;
  /** ADR 0848 D7 — RFC 8058 one-click unsubscribe. A CLOSED-WORLD field, never a free
   *  header map (a workflow author could otherwise set `Bcc`/`Reply-To`/forged headers):
   *  it yields exactly `List-Unsubscribe` + `List-Unsubscribe-Post`, and only for an
   *  `https:` URL on the host's `/public-email/u/` path, or (#6135) any path on the
   *  deployment's own `OPENWOP_PUBLIC_BASE_URL` origin, so a feature can serve its own
   *  opt-out. Anything else is dropped. The campaign send and the transactional seam
   *  pass it; every other marketing send gets it, and the body footer, from
   *  `marketingUnsubscribe.ts`. Ignored on the chain lane. Not in the ledger key. */
  listUnsubscribe?: { url: string };
  /** At most one calendar file (`emailAttachments.ts`), on a transactional host send
   *  only. Any other file, a marketing send or the chain lane refuses the whole send
   *  (`email_attachment_invalid`): it never goes out without the file. */
  attachments?: EmailAttachment[];
}
export interface EmailSendResult {
  sent: boolean;
  messageId?: string;
  provider: string;
  error?: string;
  /** Marketing to several people: who was left out because they opted out, and why. */
  skipped?: RecipientSkip[];
  /** SMTP only: the server refused this message (its recipient or content), not the connection. */
  rejected?: true;
}

export interface EmailAdapter {
  send(args: EmailSendArgs): Promise<EmailSendResult>;
}

/** ADR 0848 D7 — the RFC 8058 header pair for `args.listUnsubscribe`, or `undefined`
 *  when absent or not an acceptable URL. Shared by every transport (HTTP + SMTP). */
export function listUnsubscribeHeaders(args: Pick<EmailSendArgs, 'listUnsubscribe'>): Record<string, string> | undefined {
  const raw = args.listUnsubscribe?.url;
  if (!raw) return undefined;
  let u: URL;
  try { u = new URL(raw); } catch { log.warn('list_unsubscribe_dropped', { reason: 'unparseable' }); return undefined; }
  // https only, no credentials, the host's own unsubscribe path or (#6135) the
  // deployment's own origin, and nothing that could break out of the `<…>` header value.
  const hostPath = /\/public-email\/u\/[^/]+$/.test(u.pathname);
  if (u.protocol !== 'https:' || u.username || u.password || !(hostPath || isOwnOrigin(u)) || /[\s<>,]/.test(raw)) {
    log.warn('list_unsubscribe_dropped', { reason: 'not_a_host_unsubscribe_url' });
    return undefined;
  }
  return { 'List-Unsubscribe': `<${raw}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
}

/** Is `u` on this deployment's own public origin (`OPENWOP_PUBLIC_BASE_URL`)? Unset ⇒ no. */
function isOwnOrigin(u: URL): boolean {
  const base = process.env.OPENWOP_PUBLIC_BASE_URL?.trim();
  if (!base) return false;
  try { const b = new URL(base); return b.protocol === 'https:' && b.origin === u.origin; } catch { return false; }
}

const base64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

/** SendGrid base — overridable for tests / a SendGrid-compatible proxy. */
function sendgridBase(): string {
  return (process.env.OPENWOP_SENDGRID_API_BASE ?? 'https://api.sendgrid.com').replace(/\/+$/, '');
}

const toAddrs = (v: string | string[] | undefined): Array<{ email: string }> =>
  (Array.isArray(v) ? v : v ? [v] : []).map((email) => ({ email }));

/** Build the SendGrid v3 mail/send body from the node args. */
function sendgridBody(args: EmailSendArgs, tag?: string): Record<string, unknown> {
  const content: Array<{ type: string; value: string }> = [];
  if (args.text !== undefined) content.push({ type: 'text/plain', value: args.text });
  if (args.html !== undefined) content.push({ type: 'text/html', value: args.html });
  if (content.length === 0) content.push({ type: 'text/plain', value: '' });
  const personalization: Record<string, unknown> = { to: toAddrs(args.to) };
  if (args.cc !== undefined) personalization.cc = toAddrs(args.cc);
  if (args.bcc !== undefined) personalization.bcc = toAddrs(args.bcc);
  const headers = listUnsubscribeHeaders(args);
  return {
    personalizations: [personalization],
    from: { email: args.from, ...(args.fromName !== undefined ? { name: args.fromName } : {}) },
    ...(args.replyTo ? { reply_to: { email: args.replyTo } } : {}),
    subject: args.subject,
    content,
    ...(headers ? { headers } : {}),
    ...(args.attachments?.length ? { attachments: args.attachments.map((a) => ({ content: base64(a.content), type: a.contentType, filename: a.filename, disposition: 'attachment' })) } : {}),
    // ADR 1266 D1 — SendGrid echoes custom_args on every event-webhook post.
    ...(tag ? { custom_args: { owp_send: tag } } : {}),
  };
}

/** Postmark base — overridable for tests / a Postmark-compatible proxy. */
function postmarkBase(): string {
  return (process.env.OPENWOP_POSTMARK_API_BASE ?? 'https://api.postmarkapp.com').replace(/\/+$/, '');
}
const toCsv = (v: string | string[] | undefined): string | undefined =>
  v === undefined ? undefined : (Array.isArray(v) ? v.join(',') : v);
/** Postmark `POST /email` body (a different shape than SendGrid's v3). */
/** ADR 0994 D2 — Postmark requires bulk/promotional mail on a Broadcast stream and
 *  pauses servers that send it on the transactional one. The stream follows the
 *  purpose the adapter ENFORCED (after the ADR 0895 chain demotion). */
function postmarkStream(purpose: EgressPurpose): string {
  if (purpose === 'transactional') return 'outbound';
  const s = (process.env.OPENWOP_POSTMARK_BROADCAST_STREAM ?? '').trim();
  return s || 'broadcast';
}

function postmarkBody(args: EmailSendArgs, purpose: EgressPurpose, tag?: string): Record<string, unknown> {
  const lu = listUnsubscribeHeaders(args);
  return {
    From: formatFromLine(args.from, args.fromName),
    To: toCsv(args.to),
    ...(args.cc !== undefined ? { Cc: toCsv(args.cc) } : {}),
    ...(args.bcc !== undefined ? { Bcc: toCsv(args.bcc) } : {}),
    Subject: args.subject,
    ...(args.text !== undefined ? { TextBody: args.text } : {}),
    ...(args.html !== undefined ? { HtmlBody: args.html } : {}),
    ...(args.replyTo ? { ReplyTo: args.replyTo } : {}),
    ...(lu ? { Headers: Object.entries(lu).map(([Name, Value]) => ({ Name, Value })) } : {}),
    ...(args.attachments?.length ? { Attachments: args.attachments.map((a) => ({ Name: a.filename, Content: base64(a.content), ContentType: a.contentType })) } : {}),
    MessageStream: postmarkStream(purpose),
    // ADR 1266 D1 — Postmark stores Metadata, returns it on webhooks, and can search by it.
    ...(tag ? { Metadata: { owp_send: tag } } : {}),
  };
}

/**
 * One transactional provider's send contract. Each is an api_key Connection
 * (RFC 0095) reached over the brokered-egress spine — the auth scheme /
 * header / body shape / accept parsing differ per provider, so the table is
 * the single place a new provider slots in (ADR 0193 Phase 1). SES is a
 * deliberate NON-fit: it authenticates with AWS SigV4 request signing, which
 * is not a static header the broker injects — a SES row needs a signer in this
 * adapter, tracked as a follow-up, not Phase 1.
 */
interface ProviderSpec {
  /** A thunk — the base URL is read at SEND time, not module load, so a test /
   *  proxy env override (OPENWOP_*_API_BASE) takes effect. */
  url: () => string;
  /** `tag`: ADR 1266 D1, the ledger key's send tag, echoed back on the provider's events. */
  body: (args: EmailSendArgs, purpose: EgressPurpose, tag?: string) => string;
  contentType: string;
  authScheme: AuthScheme;
  authHeaderName?: string;
  /** Provider "accepted" → the message id; null when the response is a failure. */
  accept: (status: number, headers: Headers, json: unknown) => string | null;
}

const PROVIDERS: Record<string, ProviderSpec> = {
  sendgrid: {
    url: () => `${sendgridBase()}/v3/mail/send`,
    body: (a, _purpose, tag) => JSON.stringify(sendgridBody(a, tag)),
    contentType: 'application/json',
    authScheme: 'bearer',
    // 202 + empty body + X-Message-Id header.
    accept: (status, headers) => (status === 202 ? headers.get('x-message-id') ?? '' : null),
  },
  postmark: {
    url: () => `${postmarkBase()}/email`,
    body: (a, purpose, tag) => JSON.stringify(postmarkBody(a, purpose, tag)),
    contentType: 'application/json',
    // Postmark's token rides a custom header, not Authorization: Bearer.
    authScheme: 'raw',
    authHeaderName: 'X-Postmark-Server-Token',
    // 200 + { MessageID, ErrorCode: 0 }.
    accept: (status, _h, json) => {
      const j = (json ?? {}) as { MessageID?: unknown; ErrorCode?: unknown };
      return status === 200 && j.ErrorCode === 0 && typeof j.MessageID === 'string' ? j.MessageID : null;
    },
  },
};

/** Test seam — the exact request body a provider row would send (ADR 0848 D7 witness). */
/** ADR 1266 D2 — what an SMTP send's outcome does to its ledger reservation: a
 *  socket timeout mid-conversation may have delivered it, so the row becomes
 *  `unknown` and is never sent again; any other failure releases it for a retry;
 *  a send keeps it. Exported so the decision is testable without a live SMTP
 *  server (whose socket timeout is 20 s and which requires STARTTLS). */
export async function settleSmtpReservation(key: string, out: { sent: boolean; error?: string }): Promise<void> {
  if (out.sent) return;
  if (out.error === 'email_unconfirmed') await markSendUnconfirmed(key);
  else await releaseSend(key);
}

export function __providerBodyForTest(provider: string, args: EmailSendArgs, purpose: EgressPurpose = 'marketing', tag?: string): string {
  const spec = PROVIDERS[provider];
  if (!spec) throw new Error(`unknown provider ${provider}`);
  return spec.body(args, purpose, tag);
}

/** Host default provider (ADR 0193 open question — resolved yes): an SES-less,
 *  Postmark-only host can set `OPENWOP_EMAIL_DEFAULT_PROVIDER=postmark` so a
 *  template's `email-send` with no `config.provider` picks it, not `sendgrid`. */
/** Providers the adapter can send through. The HTTP `PROVIDERS` table PLUS the
 *  ADR 0199 `smtp` transport (which is NOT an HTTP `ProviderSpec` — it dials over
 *  TCP via `smtpSend`). */
const SMTP_PROVIDER = 'smtp';
function isKnownProvider(p: string): boolean {
  return p === SMTP_PROVIDER || Boolean(PROVIDERS[p]);
}

function defaultProvider(purpose?: EgressPurpose): string {
  // ADR 0994 D1 — a per-purpose preference first (Postmark for transactional, SES
  // over SMTP for campaigns), then the host default, then sendgrid. Unknown values
  // are ignored, never an error.
  const byPurpose = purpose === 'transactional' ? process.env.OPENWOP_EMAIL_TRANSACTIONAL_PROVIDER
    : purpose === 'marketing' ? process.env.OPENWOP_EMAIL_MARKETING_PROVIDER
    : undefined;
  for (const p of [byPurpose, process.env.OPENWOP_EMAIL_DEFAULT_PROVIDER]) {
    const v = p?.trim();
    if (v && isKnownProvider(v)) return v;
  }
  return 'sendgrid';
}

/** The providers the send table supports, PREFERRED FIRST — consumers that
 *  auto-pick a provider (the campaign path resolves whichever the acting user has
 *  a Connection for) iterate in this order, so adding a row automatically widens
 *  them (ADR 0193 Phase 1). Includes the ADR 0199 `smtp` transport. With a
 *  `purpose`, the ADR 0994 per-purpose preference leads; it is an ORDER, not a
 *  pin, so a caller with only one connected account still finds it. */
export function emailSendProviders(purpose?: EgressPurpose): readonly string[] {
  const def = defaultProvider(purpose);
  const all = [...Object.keys(PROVIDERS), SMTP_PROVIDER];
  return [def, ...all.filter((p) => p !== def)];
}

/** ADR 0994 D1 — the first provider, in `purpose` order, for which the caller has
 *  a Connection (user, then org, then workspace scope, per the broker). Null when
 *  none resolves. One shared walk for every sender that does not name a provider. */
export async function resolveEmailProvider(input: {
  tenantId: string; actingUserId?: string | undefined; orgId?: string | undefined; purpose: EgressPurpose;
}): Promise<string | null> {
  for (const p of emailSendProviders(input.purpose)) {
    const resolved = await resolveConnectionCredential({
      egress: { fixedEndpoint: 'the email provider fixed API host' },
      tenantId: input.tenantId,
      provider: p,
      ...(input.actingUserId ? { actingUserId: input.actingUserId } : {}),
      ...(input.orgId ? { orgId: input.orgId } : {}),
    });
    if (resolved) return p;
  }
  return null;
}

export function makeEmailAdapter(deps: EmailAdapterDeps): EmailAdapter {
  return {
    async send(args) {
      // ADR 0994 D1 — no named provider: the first CONNECTED one in the send's
      // purpose order (the author-declared purpose; the enforced one is decided
      // below and only steers the Postmark stream). Falls back to the preference
      // head so an unconnected send still reports `email_not_connected`.
      const provider = args.provider
        ?? (await resolveEmailProvider({ tenantId: deps.tenantId, actingUserId: deps.actingUserId, orgId: deps.orgId, purpose: args.purpose ?? 'marketing' }))
        ?? defaultProvider(args.purpose ?? 'marketing');
      if (!isKnownProvider(provider)) return { sent: false, provider, error: 'email_provider_unsupported' };
      // #6135 — a sender name or Reply-To that could break a header line is refused
      // before the ledger, the guard or any provider sees it.
      const headerProblem = emailHeaderFieldProblem(args);
      if (headerProblem) {
        log.info('email_header_refused', { tenantId: deps.tenantId, field: headerProblem });
        return { sent: false, provider, error: 'email_header_invalid' };
      }
      const attachmentProblem = args.attachments === undefined ? null
        : deps.lane === 'chain' || args.purpose !== 'transactional' ? 'lane_not_allowed' : emailAttachmentProblem(args.attachments);
      if (attachmentProblem) {
        log.info('email_attachment_refused', { tenantId: deps.tenantId, problem: attachmentProblem });
        return { sent: false, provider, error: 'email_attachment_invalid' };
      }

      // ADR 0193 Phase 1 — dedup BEFORE the provider call (HTTP or SMTP): a replay
      // / :fork / retry of the same node returns the recorded send, never a second
      // email.
      const key = ledgerKey(deps, provider, args);
      const prior = await priorSend(key);
      let retried = false;
      if (prior) {
        // ADR 0655 D8 — a reservation (empty messageId) is IN-FLIGHT, not sent. It
        // used to read as a delivery: a crash between reserve and accept left it for
        // the ledger TTL and "Continue sending" reported the contact delivered
        // without a provider call, terminally. Stale reservations are released so
        // the retry reaches the provider; fresh ones answer retryable in-flight.
        // ADR 1266 D2 — an unconfirmed send is neither sent nor free to retry: it is
        // never released here (not even when stale), so nothing sends it twice.
        if (prior.state === 'unknown' || prior.state === 'held') return { sent: false, provider, error: 'email_unconfirmed' };
        // Post-merge review of #7105 — a provider event settled it as BOUNCED: it went out and
        // did not arrive. Never "sent", and never released (that would send it again).
        if (prior.settledAs === 'bounced') return { sent: false, provider, error: 'email_bounced' };
        if (prior.messageId !== '') return { sent: true, provider, messageId: prior.messageId, ...(prior.skipped ? { skipped: prior.skipped } : {}) };
        // ADR 1266 D5 — the reconcile sweep released this send for its one retry. The
        // new reservation carries `retried`, so a second timeout is held, never retried.
        if (prior.state === 'retry') { retried = true; await releaseSend(key); }
        else {
          const age = Date.now() - Date.parse(prior.createdAt);
          if (!(age >= 0 && age < reservationStaleMs())) { await releaseSend(key); }
          else return { sent: false, provider, error: 'email_send_in_flight' };
        }
      }

      // ADR 0895 D1/D2 — the chain lane's sender and purpose are the host's to
      // decide, not the author's. After the ledger short-circuit (a recorded send is
      // returned as-is) and before the egress guard (which reads the purpose).
      let purpose: EgressPurpose = args.purpose ?? 'marketing';
      if (deps.lane === 'chain') {
        const sender = await bindChainSender(deps.tenantId, args.from);
        if (!sender.ok) {
          log.info('email_chain_sender_refused', { tenantId: deps.tenantId, code: sender.code });
          return { sent: false, provider, error: sender.code };
        }
        args = { ...args, from: sender.from };
        purpose = await resolveChainPurpose(deps.tenantId, deps.actingUserId, args.purpose);
      }

      // ADR 0655 D1 — the egress floor, at the ONE owner every lane shares. After the
      // ledger short-circuit (a prior send is a recorded fact) and BEFORE the
      // reservation (a refusal must never hold one). All-or-nothing per provider message.
      // A marketing message to several people is planned and sent per person instead
      // (`marketingGroupSend.ts`): one opt-out must not stop everyone else.
      const people = purpose === 'marketing' ? marketingRecipients(args) : [];
      if (!people) return { sent: false, provider, error: 'email_recipient_invalid' };
      const needsLink = purpose === 'marketing' && (deps.lane === 'chain' || people.length > 1 || !args.listUnsubscribe);
      const noLink = needsLink ? unsubscribeRefusal() : null;
      if (noLink) return { sent: false, provider, error: noLink };
      // ADR 1249 — and the sender's postal address. A broadcast brings both in its own footer.
      const postal = needsLink ? await marketingPostalAddress({ tenantId: deps.tenantId, from: args.from, ...(deps.orgId ? { orgId: deps.orgId } : {}) }) : null;
      if (postal && 'refusal' in postal) return { sent: false, provider, error: postal.refusal };
      const group = people.length > 1 ? await planGroup(deps.tenantId, key, people, deps.orgId) : null;
      const addresses = group ? group.pending.map((p) => p.address) : purpose === 'marketing' ? normalizeAddrs(people)
        : [...normalizeAddrs(args.to), ...normalizeAddrs(args.cc), ...normalizeAddrs(args.bcc)];
      const verdict = group?.verdict ?? await consultRecipientEgressGuard({ channel: 'email', tenantId: deps.tenantId, addresses, purpose, ...(deps.orgId ? { orgId: deps.orgId } : {}) });
      if (!verdict.ok) {
        log.info('email_egress_refused', { tenantId: deps.tenantId, purpose, code: verdict.code, refused: verdict.refused, recipients: addresses.length });
        return { sent: false, provider, error: verdict.code };
      }

      // ADR 0942 — the run's campaign is paused or archived: before the meter and the
      // reservation, so a send refused here costs nothing.
      const stop = await campaignSendStop(deps, purpose);
      if (stop) return { sent: false, provider, error: stop };

      // ADR 0895 D3 — the chain lane's recipient meter, spent only by a send that
      // passed every refusal above.
      if (deps.lane === 'chain' && !takeChainSendBudget(deps.tenantId, addresses.length)) {
        log.info('email_chain_rate_limited', { tenantId: deps.tenantId, recipients: addresses.length });
        return { sent: false, provider, error: 'email_chain_rate_limited' };
      }

      // Sender, purpose and meter are settled for everyone, so each person's send runs off the
      // chain lane and goes through every other check above again, for them alone.
      if (group) {
        const { lane: _lane, ...single } = deps;
        return await sendGroup({ tenantId: deps.tenantId, provider, key, plan: group, args, signal: deps.signal, sendOne: (a) => makeEmailAdapter(single).send(a) });
      }
      // The link is a stored row, so it is made last: after the reservation and the connection.
      const finalArgs = async (): Promise<EmailSendArgs> => (postal && people[0] ? withUnsubscribe(deps, args, people[0], postal.address) : args);

      // DEF-3 — cross-instance guard: node execution is sequential per run, but a
      // ROUTE-driven send (org invites) can race the same key across instances /
      // parallel requests. Atomically RESERVE via the ledger CAS; the loser treats
      // the winner's in-flight send as the send. Every failure path below (and in
      // sendViaSmtp's wrapper) releases the reservation so an ordinary failure
      // still retry-re-sends (the ADR 0193 put-on-accept posture).
      if ((await reserveSend({ key, tenantId: deps.tenantId, provider, messageId: '', createdAt: new Date().toISOString(), ...(retried ? { retried: true as const } : {}) })) === 'duplicate') {
        // ADR 0655 D8 — the loser used to claim the winner's RESERVATION as a send;
        // if the winner then failed and released, the loser had already written
        // 'sent'. Re-read once after a bounded wait; only an ACCEPTED row is a send.
        await new Promise((r) => setTimeout(r, LOSER_REREAD_WAIT_MS));
        const winner = await priorSend(key);
        if (winner && winner.messageId !== '') return { sent: true, provider, messageId: winner.messageId };
        return { sent: false, provider, error: 'email_send_in_flight' };
      }

      // ADR 0199 — SMTP is a TCP transport, not an HTTP `ProviderSpec`. Dispatch
      // to the isolated `smtpSend` module (shares this ledger + stampConnectionUse).
      if (provider === SMTP_PROVIDER) {
        try {
          const out = await sendViaSmtp(deps, args, key, undefined, finalArgs);
          await settleSmtpReservation(key, out);
          return out;
        } catch (err) {
          await releaseSend(key);
          if (err instanceof UnsubscribeLinkError) return { sent: false, provider, error: err.code };
          throw err;
        }
      }

      const spec = PROVIDERS[provider]!;
      let r: BrokeredPostOutcome;
      try {
        r = await brokeredPost(deps, {
          provider,
          url: spec.url(),
          body: async () => spec.body(await finalArgs(), purpose, sendTag(key)),
          contentType: spec.contentType,
          authScheme: spec.authScheme,
          ...(spec.authHeaderName ? { authHeaderName: spec.authHeaderName } : {}),
        });
      } catch (err) {
        await releaseSend(key); // thrown before the dial: nothing was sent
        if (err instanceof UnsubscribeLinkError) return { sent: false, provider, error: err.code };
        throw err;
      }
      if (r.outcome === 'no_connection') { await releaseSend(key); return { sent: false, provider, error: 'email_not_connected' }; }
      if (r.outcome === 'provider_unavailable') { await releaseSend(key); return { sent: false, provider, error: 'email_provider_unavailable' }; } // ADR 1214 P2
      if (r.outcome === 'insecure_base') { await releaseSend(key); return { sent: false, provider, error: 'insecure_email_base' }; }
      // ADR 1266 D2 — a timeout is not a failure: the provider may have accepted it and
      // only the answer was lost. Keep the reservation as `unknown`; nothing resends it.
      if (r.outcome === 'request_failed' && r.timedOut) { await markSendUnconfirmed(key); return { sent: false, provider, error: 'email_unconfirmed' }; }
      // Post-merge review of #7105 — only a failed DIAL proves nothing reached the provider
      // (`brokeredEgress.ts`, ADR 1053 D1). A reset after the request was written may follow
      // an accepted send, so it is unconfirmed exactly like a timeout, never released.
      if (r.outcome === 'request_failed' && r.connectFailed === true) { await releaseSend(key); return { sent: false, provider, error: 'email_request_failed' }; }
      if (r.outcome === 'request_failed') { await markSendUnconfirmed(key); return { sent: false, provider, error: 'email_unconfirmed' }; }

      // Read the body once (some providers return JSON on accept, some on error).
      let json: unknown;
      try { json = await r.res.json(); } catch { /* empty/non-JSON body (SendGrid 202) */ }
      const messageId = spec.accept(r.res.status, r.res.headers, json);
      if (messageId !== null) {
        await stampConnectionUse(deps.storage, deps.runId, r.provenance); // stamp on success only
        await recordSend({ key, tenantId: deps.tenantId, provider, messageId, createdAt: new Date().toISOString() });
        return { sent: true, provider, messageId };
      }

      // Surface the provider's structured error; fall back to the status code.
      let detail = `HTTP ${r.res.status}`;
      const j = (json ?? {}) as { errors?: Array<{ message?: string }>; Message?: string };
      if (j.errors?.[0]?.message) detail = j.errors[0].message;      // SendGrid
      else if (typeof j.Message === 'string') detail = j.Message;    // Postmark
      // ADR 0994 D2 — campaign mail now names a Broadcast stream. A Postmark server
      // without one refuses the send (ErrorCode 1235, or a message naming the stream);
      // say exactly what to fix instead of passing the provider's text through.
      const stream = provider === 'postmark' ? postmarkStream(purpose) : null;
      if (stream && stream !== 'outbound' && ((j as { ErrorCode?: unknown }).ErrorCode === 1235 || /message ?stream/i.test(detail))) {
        log.warn('email send failed', { provider, status: r.res.status, code: 'email_stream_missing', stream });
        await releaseSend(key);
        return { sent: false, provider, error: `email_stream_missing: the Postmark server has no "${stream}" Broadcast stream for campaign mail. Create it in Postmark, or set OPENWOP_POSTMARK_BROADCAST_STREAM to an existing Broadcast stream's ID.` };
      }
      log.warn('email send failed', { provider, status: r.res.status });
      await releaseSend(key); // failed send never blocks a retry (put-on-accept)
      return { sent: false, provider, error: detail };
    },
  };
}
