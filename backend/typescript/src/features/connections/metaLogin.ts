/**
 * ADR 1204 — finishing a Meta (`meta-ads`) sign-in, after the code exchange.
 *
 * Meta's code exchange returns a SHORT-lived user token (about 1–2 hours) and no
 * refresh token, and its response does not say which permissions the person
 * granted (Meta lets them decline each one). Stored as-is, a scheduled post would
 * find the token dead within hours, and the connection would claim permissions it
 * may not have. So, before anything is stored:
 *
 *  1. exchange it for a LONG-lived user token (`grant_type=fb_exchange_token`,
 *     about 60 days), POSTed as a form so the app secret never sits in a URL;
 *  2. record only the permissions `/me/permissions` reports as `granted`;
 *  3. read `debug_token` (with the app token) for `expires_at` and
 *     `data_access_expires_at` (Meta's 90-day data-access window), and keep the
 *     EARLIER as the connection's expiry. The existing refresh sweep then marks it
 *     for reconnect when it lapses (there is nothing to refresh with).
 *
 * Steps 1 and 2 fail closed: a sign-in whose token cannot be made long-lived, or
 * whose grants cannot be read, is a failed sign-in, never a stored half-truth.
 * Step 3 is best-effort: without it the expiry is the long-lived token's own.
 *
 * Every request goes to the manifest's own token-endpoint origin through the
 * SSRF-guarded egress, the same as the code exchange.
 */
import { guardedEgressFetch } from '../../host/webhookEgressGuard.js';
import { createLogger } from '../../observability/logger.js';
import type { OAuthTokenMaterial } from './oauthFlow.js';

const log = createLogger('connections.metaLogin');
const TIMEOUT_MS = 15_000;

/** Providers signed in through Meta's login. */
export const META_LOGIN_PROVIDERS: ReadonlySet<string> = new Set(['meta-ads']);

/** `https://graph.facebook.com/<version>/oauth/access_token` → `https://graph.facebook.com/<version>`. */
export function graphBaseOf(tokenEndpoint: string): string {
  const u = new URL(tokenEndpoint);
  return `${u.origin}${u.pathname.replace(/\/oauth\/access_token\/?$/, '')}`;
}

const failed = (why: string): Error => Object.assign(new Error(`meta sign-in: ${why}`), { code: 'token_exchange_failed' });

type EgressInit = NonNullable<Parameters<typeof guardedEgressFetch>[1]>;

async function getJson(url: string, init: EgressInit): Promise<{ ok: boolean; status: number; body: Record<string, unknown> | null }> {
  const res = await guardedEgressFetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(await res.text());
    body = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch { /* non-JSON: body stays null */ }
  return { ok: res.ok, status: res.status, body };
}

/** Seconds-since-epoch → ms, ignoring Meta's `0` ("never"). */
const epochMs = (v: unknown): number | null => (typeof v === 'number' && v > 0 ? v * 1000 : null);

export async function finishMetaLogin(
  shortLived: OAuthTokenMaterial,
  ctx: { tokenEndpoint: string; clientId: string; clientSecret: string; nowMs?: number },
): Promise<OAuthTokenMaterial> {
  const now = ctx.nowMs ?? Date.now();
  const base = graphBaseOf(ctx.tokenEndpoint);

  // 1. Long-lived exchange.
  const form = new URLSearchParams({
    grant_type: 'fb_exchange_token',
    client_id: ctx.clientId,
    client_secret: ctx.clientSecret,
    fb_exchange_token: shortLived.accessToken,
  });
  let ex: Awaited<ReturnType<typeof getJson>>;
  try {
    ex = await getJson(ctx.tokenEndpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: form.toString() });
  } catch {
    throw failed('long-lived exchange request failed');
  }
  const longToken = typeof ex.body?.access_token === 'string' ? ex.body.access_token : null;
  if (!ex.ok || !longToken) {
    log.warn('meta long-lived exchange refused', { status: ex.status });
    throw failed('long-lived exchange refused');
  }
  const expiresIn = typeof ex.body?.expires_in === 'number' && ex.body.expires_in > 0 ? ex.body.expires_in : null;

  // 2. What the person actually granted.
  let perms: Awaited<ReturnType<typeof getJson>>;
  try {
    perms = await getJson(`${base}/me/permissions`, { headers: { authorization: `Bearer ${longToken}`, accept: 'application/json' } });
  } catch {
    throw failed('permissions read failed');
  }
  const rows = Array.isArray(perms.body?.data) ? (perms.body.data as Array<{ permission?: unknown; status?: unknown }>) : null;
  if (!perms.ok || !rows) {
    log.warn('meta permissions read refused', { status: perms.status });
    throw failed('permissions read refused');
  }
  const granted = [...new Set(rows.filter((r) => r.status === 'granted' && typeof r.permission === 'string').map((r) => r.permission as string))].sort();

  // 3. Expiry and the data-access window (best-effort).
  const candidates: number[] = [];
  if (expiresIn) candidates.push(now + expiresIn * 1000);
  let subject: string | undefined;
  try {
    const dbg = await getJson(`${base}/debug_token?input_token=${encodeURIComponent(longToken)}`, {
      headers: { authorization: `Bearer ${ctx.clientId}|${ctx.clientSecret}`, accept: 'application/json' },
    });
    const d = dbg.ok && dbg.body?.data && typeof dbg.body.data === 'object' ? (dbg.body.data as Record<string, unknown>) : null;
    if (d) {
      if (d.is_valid === false) throw failed('token reported invalid');
      for (const v of [epochMs(d.expires_at), epochMs(d.data_access_expires_at)]) if (v !== null) candidates.push(v);
      if (typeof d.user_id === 'string' && d.user_id) subject = d.user_id;
    } else {
      log.warn('meta debug_token unreadable; keeping the token expiry only', { status: dbg.status });
    }
  } catch (err) {
    if (err instanceof Error && (err as { code?: string }).code === 'token_exchange_failed') throw err;
    log.warn('meta debug_token request failed; keeping the token expiry only');
  }

  return {
    accessToken: longToken,
    tokenType: 'Bearer',
    scopes: granted,
    ...(candidates.length > 0 ? { expiresAt: new Date(Math.min(...candidates)).toISOString() } : {}),
    ...(subject ?? shortLived.externalSubject ? { externalSubject: (subject ?? shortLived.externalSubject) as string } : {}),
  };
}
