/**
 * ADR 0955 D12 (P7, Campaign Studio LIF-07): the sending-domain guide's provider read.
 *
 * One function per provider with one result: `{ status, records, checkedAt }`.
 * - **SendGrid** is read live: `GET /v3/whitelabel/domains` over the brokered spine
 *   (`brokeredFetch`, pinned to the connection's `apiHosts`), with the acting person's
 *   connection. A domain SendGrid has never been told about is `failed` (`not_set_up`):
 *   its mail would be signed for sendgrid.net, not the sender's domain. One that exists
 *   but is not yet valid is `pending`.
 * - **Postmark, SES and SMTP** answer `unknown` with a manual checklist. Postmark's domain
 *   API needs the account owner's Account token, and the connection holds a Server token;
 *   SES connects as SMTP credentials and cannot read the account (D12 correction on #7293).
 * - Every read that cannot be made (no connection, a key without read scope, 429, 5xx, a
 *   timeout) is `unknown` with a reason. **`unknown` is never shown or treated as passed**,
 *   and only `failed` refuses a send (`assertSenderAuthenticated`).
 *
 * Answers are cached for one hour per (tenant, org, acting user, provider, domain): the read
 * uses the caller's own connection, so one user's answer is never served to another. A refresh skips the
 * cache and is limited to 6 a minute per org. The app never changes DNS.
 */
import { brokeredFetch } from '../../host/brokeredEgress.js';
import { OpenwopError } from '../../types.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('email.domain-auth');

export type DomainAuthStatus = 'verified' | 'pending' | 'failed' | 'unknown';
export type DomainAuthReason =
  | 'not_set_up' | 'manual_check' | 'not_connected' | 'key_cannot_read' | 'provider_unreachable' | 'unreadable';

export interface DomainRecord {
  kind: 'dkim' | 'return-path' | 'spf';
  type: string;
  host: string;
  value: string;
  /** The provider's own answer for this record; absent when it gave none. */
  valid?: boolean;
}

export interface DomainAuth {
  provider: string;
  domain: string;
  status: DomainAuthStatus;
  reason?: DomainAuthReason;
  records: DomainRecord[];
  checkedAt: string;
}

/**
 * Each provider's set-up guide, for the panel's link. There is deliberately no "add this
 * include to your SPF" table (D12 correction): SendGrid, SES and Postmark each align SPF
 * on their own return-path subdomain (the `return-path` record), so a root `include:`
 * does not help DMARC and spends one of SPF's ten DNS lookups. The root SPF row stays
 * `checkSenderDomain`'s presence check.
 */
export const PROVIDER_GUIDE: Readonly<Record<string, string>> = {
  sendgrid: 'https://www.twilio.com/docs/sendgrid/ui/account-and-settings/how-to-set-up-domain-authentication',
  postmark: 'https://postmarkapp.com/support/article/how-do-i-verify-a-domain',
  ses: 'https://docs.aws.amazon.com/ses/latest/DeveloperGuide/authentication.html',
};

/** The safe DMARC start the guide offers; the person adds their own report address. */
export const DMARC_START = 'v=DMARC1; p=none';

export interface DomainAuthDeps { tenantId: string; orgId: string; actingUserId: string }

const TTL_MS = 3_600_000;
const REFRESH_PER_MIN = 6;
const cache = new Map<string, DomainAuth & { at: number }>();
const refreshes = new Map<string, number[]>();

function result(provider: string, domain: string, status: DomainAuthStatus, now: number, extra: { reason?: DomainAuthReason; records?: DomainRecord[] } = {}): DomainAuth {
  return { provider, domain, status, ...(extra.reason ? { reason: extra.reason } : {}), records: extra.records ?? [], checkedAt: new Date(now).toISOString() };
}

function sendgridBase(): string {
  return (process.env.OPENWOP_SENDGRID_API_BASE ?? 'https://api.sendgrid.com').replace(/\/+$/, '');
}

interface SendgridDnsEntry { valid?: unknown; type?: unknown; host?: unknown; data?: unknown }
interface SendgridDomain { domain?: unknown; subdomain?: unknown; valid?: unknown; dns?: Record<string, SendgridDnsEntry> }

function sendgridRecords(row: SendgridDomain): DomainRecord[] {
  const out: DomainRecord[] = [];
  for (const [key, e] of Object.entries(row.dns ?? {})) {
    if (typeof e?.host !== 'string' || typeof e.data !== 'string') continue;
    const kind: DomainRecord['kind'] = key.startsWith('dkim') ? 'dkim' : key.includes('spf') ? 'spf' : 'return-path';
    out.push({ kind, type: typeof e.type === 'string' ? e.type.toUpperCase() : 'CNAME', host: e.host, value: e.data, ...(typeof e.valid === 'boolean' ? { valid: e.valid } : {}) });
  }
  return out;
}

async function readSendgrid(deps: DomainAuthDeps, domain: string, now: number): Promise<DomainAuth> {
  const url = `${sendgridBase()}/v3/whitelabel/domains?domain=${encodeURIComponent(domain)}&limit=50`;
  let r: Awaited<ReturnType<typeof brokeredFetch>>;
  try {
    r = await brokeredFetch({ tenantId: deps.tenantId, orgId: deps.orgId, actingUserId: deps.actingUserId }, { provider: 'sendgrid', url, method: 'GET', authScheme: 'bearer' });
  } catch (err) {
    log.warn('domain_auth_read_failed', { provider: 'sendgrid', error: (err as Error).message });
    return result('sendgrid', domain, 'unknown', now, { reason: 'provider_unreachable' });
  }
  if (r.outcome === 'no_connection') return result('sendgrid', domain, 'unknown', now, { reason: 'not_connected' });
  if (r.outcome !== 'sent') return result('sendgrid', domain, 'unknown', now, { reason: 'provider_unreachable' });
  const status = r.res.status;
  // A mail-send-only key cannot read domain settings. That says nothing about the domain.
  if (status === 401 || status === 403) return result('sendgrid', domain, 'unknown', now, { reason: 'key_cannot_read' });
  if (status !== 200) return result('sendgrid', domain, 'unknown', now, { reason: 'provider_unreachable' });
  let rows: unknown;
  try { rows = await r.res.json(); } catch { return result('sendgrid', domain, 'unknown', now, { reason: 'unreadable' }); }
  if (!Array.isArray(rows)) return result('sendgrid', domain, 'unknown', now, { reason: 'unreadable' });
  const mine = (rows as SendgridDomain[]).filter((d) => typeof d?.domain === 'string' && d.domain.toLowerCase() === domain);
  if (!mine.length) return result('sendgrid', domain, 'failed', now, { reason: 'not_set_up' });
  const ok = mine.find((d) => d.valid === true);
  const row = ok ?? mine[0]!;
  return result('sendgrid', domain, ok ? 'verified' : 'pending', now, { records: sendgridRecords(row) });
}

/** Takes one of the org's 6 refreshes a minute, or throws `rate_limited` (429). The guide's
 *  "check again" calls this before it skips any cache, DNS or provider. */
export function claimDomainRefresh(deps: Pick<DomainAuthDeps, 'tenantId' | 'orgId'>, now: number = Date.now()): void {
  const rk = `${deps.tenantId}|${deps.orgId}`;
  const recent = (refreshes.get(rk) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= REFRESH_PER_MIN) {
    throw new OpenwopError('rate_limited', 'The domain was checked several times in the last minute. Wait a moment, then check again.', 429, { reason: 'domain_check_rate_limited' });
  }
  recent.push(now);
  refreshes.set(rk, recent);
}

/** The provider's answer for the domain, cached one hour. `refresh` skips the cache; the
 *  caller claims it first (`claimDomainRefresh`). */
export async function readDomainAuth(deps: DomainAuthDeps, provider: string, rawDomain: string, opts: { refresh?: boolean; now?: number } = {}): Promise<DomainAuth> {
  const now = opts.now ?? Date.now();
  const domain = rawDomain.trim().toLowerCase();
  const key = `${deps.tenantId}|${deps.orgId}|${deps.actingUserId}|${provider}|${domain}`;
  if (!opts.refresh) {
    const hit = cache.get(key);
    if (hit && now - hit.at < TTL_MS) { const { at: _at, ...rest } = hit; return rest; }
  }
  const out = provider === 'sendgrid'
    ? await readSendgrid(deps, domain, now)
    : result(provider, domain, 'unknown', now, { reason: 'manual_check' });
  // An answer the provider could not give is not cached, so the next look tries again.
  if (out.status !== 'unknown' || out.reason === 'manual_check') {
    if (cache.size >= 1000) for (const [k, v] of cache) if (now - v.at >= TTL_MS) cache.delete(k);
    cache.set(key, { ...out, at: now });
  }
  return out;
}

/** Test seam: forget cached answers and refresh counts. */
export function __resetDomainAuthForTests(): void {
  cache.clear();
  refreshes.clear();
}
