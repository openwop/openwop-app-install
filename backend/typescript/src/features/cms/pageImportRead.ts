/**
 * ADR-1320 D2 — read one address a person gave, safely.
 *
 * Every hop goes through `guardedEgressFetch` (the host's one SSRF guard: pinned
 * resolution, denied ranges), and redirects are followed BY HAND, so each new address
 * meets the string check, the https rule and `robots.txt` before anything is sent to
 * it. The body is bounded while it is read, not after. No cookies, no credentials.
 */
import { assertEgressUrlAllowed, EgressUrlRejectedError, guardedEgressFetch, WebhookEgressDeniedError } from '../../host/webhookEgressGuard.js';
import { createLogger } from '../../observability/logger.js';
import { OpenwopError } from '../../types.js';

const log = createLogger('feature.cms.pageImport');

export const IMPORT_READ_LIMITS = {
  urlChars: 2048,
  redirects: 3,
  timeoutMs: 15_000,
  htmlBytes: 3_000_000,
  robotsBytes: 500_000,
} as const;

/** The name a site's `robots.txt` addresses us by. */
export const IMPORT_ROBOT = 'openwop-pageimport';
const USER_AGENT = 'OpenWOP-PageImport/1.0 (+https://openwop.dev)';

/** Why an address could not be read. `details.reason` is the closed word a screen maps to copy. */
export type ReadRefusal =
  | 'invalid_url' | 'https_only' | 'address_not_allowed' | 'credentials_in_address' | 'too_many_redirects'
  | 'robots_disallowed' | 'robots_unreachable' | 'timeout' | 'unreachable' | 'http_error' | 'too_large' | 'too_deep' | 'not_a_web_page' | 'not_a_picture';

export function refuseRead(reason: ReadRefusal, message: string, extra: Record<string, unknown> = {}): OpenwopError {
  const status = reason === 'invalid_url' || reason === 'https_only' || reason === 'address_not_allowed' || reason === 'credentials_in_address' ? 400 : 422;
  return new OpenwopError('validation_error', message, status, { field: 'url', reason, ...extra });
}

/** The address rules, for the first address and for every redirect. The settings
 *  that open private addresses to webhooks are not honoured here, nor (`strict`, below)
 *  when a name is resolved. */
export function checkAddress(raw: string): URL {
  if (raw.length > IMPORT_READ_LIMITS.urlChars) throw refuseRead('invalid_url', `The address can be at most ${IMPORT_READ_LIMITS.urlChars} characters.`);
  let url: URL;
  try {
    url = assertEgressUrlAllowed(raw, { honorDevFlag: false });
  } catch (err) {
    if (!(err instanceof EgressUrlRejectedError)) throw err;
    if (err.reason === 'invalid_url') throw refuseRead('invalid_url', 'That is not a web address.');
    if (err.reason === 'denied_host') throw refuseRead('address_not_allowed', 'That address is not on the public web.');
    throw refuseRead('https_only', 'The address must start with https://.');
  }
  if (url.username || url.password) throw refuseRead('credentials_in_address', 'Remove the user name and password from the address.');
  url.hash = '';
  return url;
}

/** What is kept as provenance: no query, no fragment (they carry tokens and campaign tags). */
export function sourceAddress(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

export interface ReadResult { url: URL; contentType: string; bytes: Buffer; truncated: boolean }

interface ReadOptions {
  accept: string;
  maxBytes: number;
  signal: AbortSignal;
  /** Keep the first `maxBytes` instead of refusing a longer body. */
  truncate?: boolean;
  /** Runs before each request, on the address about to be asked. */
  beforeHop?: (url: URL) => Promise<void>;
}

async function readBody(body: AsyncIterable<Uint8Array> | null, opts: ReadOptions): Promise<{ bytes: Buffer; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (body) {
    for await (const chunk of body) { // leaving the loop early cancels the stream
      if (total + chunk.byteLength > opts.maxBytes) {
        if (!opts.truncate) throw refuseRead('too_large', `It is larger than ${Math.floor(opts.maxBytes / 1_000_000)} MB.`, { limit: opts.maxBytes });
        chunks.push(chunk.subarray(0, opts.maxBytes - total));
        return { bytes: Buffer.concat(chunks), truncated: true };
      }
      total += chunk.byteLength;
      chunks.push(chunk);
    }
  }
  return { bytes: Buffer.concat(chunks), truncated: false };
}

/** GET one public https resource, following at most three redirects, each one checked. */
export async function readPublicResource(first: URL, opts: ReadOptions): Promise<ReadResult> {
  let url = first;
  for (let hop = 0; ; hop += 1) {
    if (opts.beforeHop) await opts.beforeHop(url);
    try {
      const res = await guardedEgressFetch(url.href, {
        method: 'GET', redirect: 'manual', credentials: 'omit', signal: opts.signal,
        headers: { accept: opts.accept, 'user-agent': USER_AGENT },
      }, { strict: true });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (location) {
        await res.body?.cancel().catch(() => undefined);
        if (hop >= IMPORT_READ_LIMITS.redirects) throw refuseRead('too_many_redirects', 'That address redirects too many times.');
        if (!URL.canParse(location, url.href)) throw refuseRead('invalid_url', 'That address redirects to something that is not a web address.');
        url = checkAddress(new URL(location, url).href);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw refuseRead('http_error', `The site answered with status ${res.status}.`, { status: res.status });
      }
      return { url, contentType: (res.headers.get('content-type') ?? '').toLowerCase(), ...(await readBody(res.body, opts)) };
    } catch (err) {
      if (err instanceof OpenwopError) throw err;
      if (opts.signal.aborted) throw refuseRead('timeout', 'The site took too long to answer.');
      if (err instanceof WebhookEgressDeniedError) throw refuseRead('address_not_allowed', 'That address is not on the public web.');
      // A name that resolves to a private address lands here too: the guard logs it, and
      // the person is not told, so the answer cannot be used to map a private network.
      log.warn('page_import_unreachable', { host: url.hostname, error: err instanceof Error ? err.name : 'unknown' });
      throw refuseRead('unreachable', 'The site could not be reached.');
    }
  }
}

// ── robots.txt (RFC 9309) ───────────────────────────────────────────────────

interface RobotsRule { allow: boolean; pattern: string }

/** The rules that apply to us: our own group if there is one, else the `*` group. */
export function robotsRulesFor(text: string, robot: string = IMPORT_ROBOT): RobotsRule[] {
  const groups = new Map<string, RobotsRule[]>();
  let agents: string[] = [];
  let naming = false;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.split('#', 1)[0] ?? '';
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!naming) agents = [];
      naming = true;
      const agent = value.toLowerCase();
      agents.push(agent);
      if (!groups.has(agent)) groups.set(agent, []);
    } else if (key === 'allow' || key === 'disallow') {
      naming = false;
      if (value) for (const agent of agents) groups.get(agent)?.push({ allow: key === 'allow', pattern: value });
    }
  }
  return groups.get(robot) ?? groups.get('*') ?? [];
}

/** `*` is any run of characters and a final `$` is the end. Plain searches, no regular
 *  expression, so a hostile pattern cannot make it slow. */
function robotsMatch(pattern: string, path: string): boolean {
  const toEnd = pattern.endsWith('$');
  const parts = (toEnd ? pattern.slice(0, -1) : pattern).split('*');
  const head = parts[0] ?? '';
  if (!path.startsWith(head)) return false;
  let at = head.length;
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    if (toEnd && i === parts.length - 1) return path.length - part.length >= at && path.endsWith(part);
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return !toEnd || at === path.length;
}

/** The longest matching rule decides; a tie allows; no match allows. */
export function robotsAllow(rules: readonly RobotsRule[], url: URL): boolean {
  const path = `${url.pathname}${url.search}`;
  let best: RobotsRule | null = null;
  for (const rule of rules) {
    if (!robotsMatch(rule.pattern, path)) continue;
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) best = rule;
  }
  return best?.allow ?? true;
}

function robotsCheck(signal: AbortSignal): (url: URL) => Promise<void> {
  const byOrigin = new Map<string, RobotsRule[]>();
  return async (url) => {
    let rules = byOrigin.get(url.origin);
    if (!rules) {
      try {
        const file = await readPublicResource(new URL('/robots.txt', url), { accept: 'text/plain', maxBytes: IMPORT_READ_LIMITS.robotsBytes, truncate: true, signal });
        rules = robotsRulesFor(file.bytes.toString('utf8'));
      } catch (err) {
        const status = err instanceof OpenwopError ? err.details?.status : undefined;
        // A site with no robots file (a 4xx) has no rules. One that cannot say is left alone.
        if (typeof status !== 'number' || status < 400 || status >= 500) {
          if (signal.aborted) throw err;
          throw refuseRead('robots_unreachable', 'The site’s robots.txt could not be read, so the page was left alone. Try again later.');
        }
        rules = [];
      }
      byOrigin.set(url.origin, rules);
    }
    if (!robotsAllow(rules, url)) throw refuseRead('robots_disallowed', 'The site’s robots.txt asks tools like this one not to read that page.');
  };
}

// ── The page ────────────────────────────────────────────────────────────────

function decodeHtml(bytes: Buffer, contentType: string): string {
  const label = /charset\s*=\s*["']?([\w:.-]+)/.exec(contentType)?.[1]
    ?? /<meta[^>]{0,200}?charset\s*=\s*["']?([\w:.-]+)/i.exec(bytes.subarray(0, 2048).toString('latin1'))?.[1]
    ?? 'utf-8';
  try {
    return new TextDecoder(label).decode(bytes);
  } catch { // a label no decoder knows
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/** One web page as text. Nothing here is stored or logged. */
export async function readSourcePage(rawUrl: string): Promise<{ url: URL; html: string }> {
  const first = checkAddress(rawUrl);
  const signal = AbortSignal.timeout(IMPORT_READ_LIMITS.timeoutMs);
  const page = await readPublicResource(first, { accept: 'text/html', maxBytes: IMPORT_READ_LIMITS.htmlBytes, signal, beforeHop: robotsCheck(signal) });
  if ((page.contentType.split(';', 1)[0] ?? '').trim() !== 'text/html') throw refuseRead('not_a_web_page', 'That address is not a web page.');
  return { url: page.url, html: decodeHtml(page.bytes, page.contentType) };
}
