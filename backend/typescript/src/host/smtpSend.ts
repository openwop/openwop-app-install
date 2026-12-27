/**
 * ADR 0201 Phase 3 — the raw-SMTP transport branch for `ctx.email.send`.
 *
 * Kept OUT of `emailAdapter.ts` so the `nodemailer` (TCP) dependency is isolated
 * to this one module and the HTTP send path stays broker-only. The transactional
 * adapter dispatches here when `provider === 'smtp'`; this shares the SAME
 * `email:sent` idempotency ledger and `stampConnectionUse`-on-success as the HTTP
 * providers (the caller checks the ledger BEFORE calling us; we record on accept).
 *
 * Security spine (ADR 0201):
 *   - the dial target comes ONLY from the connection's sealed `{host,port,...}`
 *     blob (an agent/config can never supply a host);
 *   - `assertSmtpDialAllowed` (the TCP-egress firewall) runs BEFORE any socket —
 *     port allowlist + tenant ADR 0187 policy + rebind-safe SSRF validation — and
 *     returns a PINNED IP we dial directly (no re-resolution → no rebind TOCTOU);
 *   - `secure:false` (587/2525) forces STARTTLS (`requireTLS`) so credentials
 *     never cross the wire in the clear;
 *   - the password is never logged and never placed on any result/error boundary.
 * Never throws — a denied dial / bad config / send failure returns a structured
 * `{ sent:false, error }` (the adapter's graceful posture).
 */

import type { EmailAdapterDeps, EmailSendArgs, EmailSendResult } from './emailAdapter.js';
import { listUnsubscribeHeaders } from './emailAdapter.js'; // ADR 0848 D7 — call-time use only (the two modules import each other)
import { calendarMimeType } from './emailAttachments.js';
import { assertSmtpDialAllowed } from './smtpEgress.js';
import { resolveConnectionCredential } from '../features/connections/connectionsService.js';
import { stampConnectionUse } from './connectionInjection.js';
import { recordSend, sendTag } from './emailSentLedger.js';
import { createLogger } from '../observability/logger.js';
import { OpenwopError } from '../types.js';

const log = createLogger('connections.email.smtp');

/** The sealed connection secret for an `smtp` provider: the dial target + auth.
 *  host/port are not secret, but sealing them with the password (one BYOK
 *  envelope, the oauth2 token-blob precedent) is free defense-in-depth and needs
 *  no `Connection`-schema field. */
interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}

function parseSmtpConfig(secret: string): SmtpConfig | null {
  let raw: unknown;
  try { raw = JSON.parse(secret); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const host = typeof o.host === 'string' ? o.host.trim() : '';
  const port = typeof o.port === 'number' ? o.port : Number(o.port);
  const user = typeof o.user === 'string' ? o.user : '';
  const pass = typeof o.pass === 'string' ? o.pass : '';
  if (!host || !Number.isInteger(port) || !user || !pass) return null;
  return { host, port, secure: o.secure !== false, user, pass };
}

/** The dial options handed to the transport — a compatible subset of nodemailer's
 *  `SMTPTransport.Options`, declared as our own type so tests need no nodemailer
 *  types and there is no `as`-cast at the seam. */
export interface SmtpDialOptions {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  auth: { user: string; pass: string };
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
  /** TLS SNI / cert name. TOP-LEVEL on purpose — nodemailer reads
   *  `options.servername` (smtp-connection/index.js), not `tls.servername`, to set
   *  the SNI + `checkServerIdentity` name when we dial a pinned IP. */
  servername?: string;
}
export interface SmtpMessage {
  /** An address object carries the #6135 display name; nodemailer encodes it. */
  from: string | { name: string; address: string };
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string;
  /** ADR 0848 D7 — the RFC 8058 pair only (`listUnsubscribeHeaders`), never a free map. */
  headers?: Record<string, string>;
  attachments?: Array<{ filename: string; content: string; contentType: string }>;
}
/** Minimal transporter shape — lets tests inject a fake instead of a socket. */
export interface SmtpTransport { sendMail(msg: SmtpMessage): Promise<{ messageId?: string }>; }
export type SmtpTransportFactory = (opts: SmtpDialOptions) => SmtpTransport;

// `nodemailer` is loaded on the first real send, not at import: this module sits
// on the app's import graph, and every test file that boots the app paid for it
// (ADR 0863 D7).
const defaultTransportFactory: SmtpTransportFactory = (opts) => {
  let transporter: Promise<import('nodemailer').Transporter> | undefined;
  return {
    sendMail: async (msg) => {
      transporter ??= import('nodemailer').then((m) => m.default.createTransport(opts));
      const info = await (await transporter).sendMail(msg);
      return { messageId: info.messageId };
    },
  };
};

/** ADR 0994 — the closed-world class of an SMTP send failure, for ops. */
export type SmtpFailureClass = 'auth' | 'connect' | 'timeout' | 'rejected' | 'other';

// nodemailer's `err.code` values (dist/cjs/errors.js), plus the raw Node socket
// codes a dial can surface before nodemailer wraps them.
//
// Post-merge review of #7105 — ESOCKET, ECONNECTION and a raw ECONNRESET are NOT `connect`
// on their own: nodemailer raises them for a connection that drops at ANY point, after
// DATA included (`_onSocketError`, "Server closed the connection"), when the server may
// already have queued the message. They are `connect` only when the socket error under
// them is a failed dial (`originalCode`, see `DIAL_CODES`); otherwise they are `other`,
// and `smtpFailureMayHaveDelivered` sends `other` down the unconfirmed path.
const FAILURE_BY_CODE: Readonly<Record<string, SmtpFailureClass>> = {
  EAUTH: 'auth', ENOAUTH: 'auth', EOAUTH2: 'auth',
  EDNS: 'connect', ETLS: 'connect', EPROXY: 'connect',
  ECONNREFUSED: 'connect', ENOTFOUND: 'connect', EAI_AGAIN: 'connect', EHOSTUNREACH: 'connect', ENETUNREACH: 'connect',
  ETIMEDOUT: 'timeout',
  EENVELOPE: 'rejected', EMESSAGE: 'rejected', EMAXRECIPIENTS: 'rejected', EREQUIRETLS: 'rejected',
};

/** The socket codes of a dial that never connected: nothing was sent. */
const DIAL_CODES: ReadonlySet<string> = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
/** nodemailer's wrappers for a socket that failed or closed, at any point of the conversation. */
const SOCKET_WRAPPER_CODES: ReadonlySet<string> = new Set(['ESOCKET', 'ECONNECTION']);

/** ADR 1266 D2 — nodemailer names which timeout fired (`err.timeoutType`). Only a
 *  socket timeout can come after the message was handed over; the connect, greeting
 *  and TLS-upgrade timeouts fire before anything is sent. */
export function smtpTimeoutAfterConnect(err: unknown): boolean {
  const t = err && typeof err === 'object' ? (err as { timeoutType?: unknown }).timeoutType : undefined;
  return t !== 'CONNECT_TIMEOUT' && t !== 'GREETING_TIMEOUT' && t !== 'UPGRADE_TIMEOUT';
}

/** The server's SMTP reply code when nodemailer recorded one, else undefined. */
function smtpResponseCode(err: unknown): number | undefined {
  const rc = err && typeof err === 'object' ? (err as { responseCode?: unknown }).responseCode : undefined;
  return typeof rc === 'number' && Number.isInteger(rc) && rc >= 200 && rc <= 599 ? rc : undefined;
}

/**
 * Classify a thrown send error from its `code` (and, failing that, its SMTP reply
 * code). Reads only those two fields — never `message` or `response`, which can
 * echo addresses. Anything unrecognised is `'other'`.
 */
export function classifySmtpFailure(err: unknown): SmtpFailureClass {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(FAILURE_BY_CODE, code)) return FAILURE_BY_CODE[code]!;
  const rc = smtpResponseCode(err);
  if (rc === 530 || rc === 534 || rc === 535 || rc === 454) return 'auth';
  if (rc !== undefined && rc >= 400) return 'rejected';
  if (typeof code === 'string' && SOCKET_WRAPPER_CODES.has(code)) {
    const original = (err as { originalCode?: unknown }).originalCode;
    if (typeof original === 'string' && DIAL_CODES.has(original)) return 'connect';
  }
  return 'other';
}

/** Post-merge review of #7105 — may the server have queued the message before this error?
 *  Only a failure that provably came before the message (a failed dial, DNS, TLS, auth, a
 *  server refusal with a reply code, or a connect/greeting/upgrade timeout) is a plain
 *  failure that may be retried. A socket timeout, a dropped connection and anything
 *  unrecognised may have delivered it, so the send is unconfirmed and never sent again. */
export function smtpFailureMayHaveDelivered(err: unknown): boolean {
  const failure = classifySmtpFailure(err);
  if (failure === 'timeout') return smtpTimeoutAfterConnect(err);
  return failure === 'other';
}

/**
 * Send `args` over SMTP as the resolved `smtp` connection. `ledgerKey` is the
 * fork-stable key the caller already checked (miss) — we `recordSend` on accept.
 * `makeTransport` is injectable for tests (default: nodemailer over TCP). `finalize` makes the
 * message to send from `args`, called once the connection and the dial checks have passed (an
 * unsubscribe link is a stored row, so a send that cannot happen must not make one).
 */
export async function sendViaSmtp(
  deps: EmailAdapterDeps,
  args: EmailSendArgs,
  ledgerKey: string,
  makeTransport: SmtpTransportFactory = defaultTransportFactory,
  finalize?: () => Promise<EmailSendArgs>,
): Promise<EmailSendResult> {
  const provider = 'smtp';
  const resolved = await resolveConnectionCredential({
    egress: { fixedEndpoint: 'the SMTP server of the connection itself' },
    tenantId: deps.tenantId,
    provider,
    ...(deps.actingUserId ? { actingUserId: deps.actingUserId } : {}),
    ...(deps.orgId ? { orgId: deps.orgId } : {}),
  });
  if (!resolved) return { sent: false, provider, error: 'email_not_connected' };
  // ADR 1214 P2 — connected, but the provider is down: not a reconnect.
  if ('unavailable' in resolved) return { sent: false, provider, error: 'email_provider_unavailable' };

  const cfg = parseSmtpConfig(resolved.secret);
  if (!cfg) return { sent: false, provider, error: 'smtp_config_invalid' };

  // TCP-egress firewall BEFORE any socket. Denied host/port/address → graceful
  // not-sent (never a throw across the adapter boundary).
  let pinned;
  try {
    pinned = await assertSmtpDialAllowed(deps.tenantId, cfg.host, cfg.port);
  } catch (err) {
    if (err instanceof OpenwopError && err.code === 'egress_blocked') return { sent: false, provider, error: 'email_egress_blocked' };
    // Any other throw from the pre-dial checks (the egress-rules read, the replay
    // effect guard): no socket was opened, so it is a `connect` failure (ADR 0994).
    log.warn('smtp dial failed', { host: cfg.host, port: cfg.port, failure: 'connect', reasonCode: 'smtp_connect' });
    return { sent: false, provider, error: 'email_request_failed' };
  }

  // Dial the PINNED IP directly (no re-resolution). Keep the hostname as the TLS
  // SNI / cert name; if the operator configured an IP, there is no name to pin.
  const servername = cfg.host !== pinned.address ? cfg.host : undefined;
  const transport = makeTransport({
    host: pinned.address,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: !cfg.secure, // 587/2525 → force STARTTLS, never plaintext auth
    auth: { user: cfg.user, pass: cfg.pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    ...(servername ? { servername } : {}),
  });

  if (finalize) args = await finalize();
  const lu = listUnsubscribeHeaders(args);
  const msg: SmtpMessage = {
    from: args.fromName !== undefined ? { name: args.fromName, address: args.from } : args.from,
    to: args.to,
    subject: args.subject,
    ...(args.cc !== undefined ? { cc: args.cc } : {}),
    ...(args.bcc !== undefined ? { bcc: args.bcc } : {}),
    ...(args.text !== undefined ? { text: args.text } : {}),
    ...(args.html !== undefined ? { html: args.html } : {}),
    ...(args.replyTo ? { replyTo: args.replyTo } : {}),
    ...(args.attachments?.length ? { attachments: args.attachments.map((a) => ({ filename: a.filename, content: a.content, contentType: calendarMimeType(a) })) } : {}),
    // ADR 1266 D1 — the send tag, on every SMTP message (and as an SES message tag,
    // which SES event publishing echoes when the connection uses a configuration set).
    headers: {
      ...(lu ?? {}),
      'X-OpenWOP-Send': sendTag(ledgerKey),
      ...(/\.amazonaws\.com$/i.test(cfg.host) ? { 'X-SES-MESSAGE-TAGS': `owp_send=${sendTag(ledgerKey)}` } : {}),
    },
  };
  let info: { messageId?: string };
  try {
    info = await transport.sendMail(msg);
  } catch (err) {
    // NEVER log the password / auth / recipients. `failure` is a closed-set literal
    // and `reasonCode` (ADR 0900) is written past the PII mask by construction, so
    // ops can tell bad credentials from a timeout (ADR 0994). Never `err.response`.
    const failure = classifySmtpFailure(err);
    const responseCode = smtpResponseCode(err);
    log.warn('smtp send failed', {
      host: cfg.host,
      port: cfg.port,
      reason: err instanceof Error ? err.name : 'error',
      failure,
      reasonCode: `smtp_${failure}`,
      ...(responseCode !== undefined ? { responseCode } : {}),
    });
    // ADR 1266 D2 — a socket timeout can strike after DATA, when the server may already
    // have queued the message. A connect, greeting or TLS timeout sent nothing.
    // Post-merge review of #7105 — and so can a connection that drops after the greeting.
    if (smtpFailureMayHaveDelivered(err)) return { sent: false, provider, error: 'email_unconfirmed' };
    return { sent: false, provider, error: 'email_request_failed', ...(failure === 'rejected' ? { rejected: true as const } : {}) };
  }

  const messageId = info.messageId ?? '';
  await stampConnectionUse(deps.storage, deps.runId, resolved.provenance);
  await recordSend({ key: ledgerKey, tenantId: deps.tenantId, provider, messageId, createdAt: new Date().toISOString() });
  return { sent: true, provider, messageId };
}
