/**
 * ADR 0860 D5 — a public visitor's analytics choice, and the ONE rule for when the
 * first-party visitor key may exist on the device.
 *
 * THE RECORD OF TRUTH is server-side, on the existing public consent lane
 * (`/public-consent/:orgId`, ADR 0586 / CONS-2): every choice is POSTed there, and
 * the `subjectToken` it returns rides the beacon, the page read and the funnel
 * routes, so the server applies the same choice (ADR 0857 D3). This module keeps
 * only what the device needs to remember the choice — the token and the boolean,
 * per org, in `localStorage['owp:consent']` (storage the choice itself needs).
 *
 * THE DECISION for an org:
 *   - a stored choice ⇒ that choice;
 *   - else the posture the server reports for this request (`opt-out` ⇒ allowed,
 *     `opt-in` ⇒ denied — the region-aware default, ADR 0860 D2);
 *   - else `unknown` (posture not loaded, failed, `regime: null` or 404): nothing is written AND
 *     an already-stored key is not sent.
 *
 * THE KEY is `owp:vk:<orgId>` (architect M2: one key per org, so a refusal on one
 * site never deletes another's, and no single identifier is shared across
 * tenants). It is written only under `allowed` and REMOVED under `denied` — which
 * also clears the key every earlier visitor got before consent existed. The legacy
 * origin-wide `owp:vk` is deleted on first use, unconditionally.
 *
 * Storage can throw (private mode, blocked site data): the choice is also held in
 * memory for the tab, so a visitor is never re-asked within one session.
 */
import { visitorApiBase } from './visitorApi.js';

export type ConsentRegime = 'opt-in' | 'opt-out';
export type ConsentDecision = 'allowed' | 'denied' | 'unknown';
/** `replay` (ADR 0951 D1) is the separate session-recording choice: absent until
 *  the visitor answers it, and only ever asked on a site that offers it. */
interface StoredChoice { token?: string; analytics: boolean; replay?: boolean; advertising?: boolean; at: string }

/** ADR 0951 D1 — the strict session-recording category on the consent lane. */
export const REPLAY_CATEGORY = 'analytics.replay';
/** ADR 1289 D1 — the strict ad-tag category, asked only on a site that runs one. */
export const ADVERTISING_CATEGORY = 'advertising';

const CHOICES_KEY = 'owp:consent';
const LEGACY_VK = 'owp:vk';
const vkKey = (orgId: string): string => `owp:vk:${orgId}`;
const LANE = (orgId: string): string => `${visitorApiBase()}/host/openwop-app/public-consent/${encodeURIComponent(orgId)}`;

const memChoices = new Map<string, StoredChoice>();
const postures = new Map<string, Promise<ConsentRegime | null>>();
const regimes = new Map<string, ConsentRegime | null>();
/** ADR 0951 D1 — the optional choices the posture said this site offers. */
const offered = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();
let version = 0;

function emit(): void {
  version += 1;
  listeners.forEach((l) => l());
}

function storage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}

function readChoices(): Record<string, StoredChoice> {
  try {
    const raw = storage()?.getItem(CHOICES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, StoredChoice>) : {};
  } catch { return {}; }
}

function writeChoice(orgId: string, choice: StoredChoice): void {
  memChoices.set(orgId, choice);
  try { storage()?.setItem(CHOICES_KEY, JSON.stringify({ ...readChoices(), [orgId]: choice })); } catch { /* the in-memory copy holds for this tab */ }
}

/** The visitor's recorded choice for this org, or null. */
export function storedChoice(orgId: string): StoredChoice | null {
  const mem = memChoices.get(orgId);
  if (mem) return mem;
  const c = readChoices()[orgId];
  return c && typeof c.analytics === 'boolean' ? c : null;
}

/** The regime the server reports for this request, fetched once per org per tab.
 *  Any failure (network, 404 because the lane is off) resolves to `null`. */
export function loadPosture(orgId: string): Promise<ConsentRegime | null> {
  let p = postures.get(orgId);
  if (!p) {
    p = (async (): Promise<ConsentRegime | null> => {
      // `null` is UNKNOWN, never "no consent needed": it renders no banner and
      // writes no key, so a failed read fails closed without claiming anything.
      let regime: ConsentRegime | null = null;
      try {
        const r = await fetch(`${LANE(orgId)}/posture`);
        const body = r.ok ? ((await r.json()) as { regime?: unknown; choices?: unknown }) : {};
        if (body.regime === 'opt-in' || body.regime === 'opt-out') regime = body.regime;
        if (regime && Array.isArray(body.choices)) offered.set(orgId, body.choices.filter((c): c is string => typeof c === 'string'));
      } catch { /* unknown */ }
      regimes.set(orgId, regime);
      emit();
      return regime;
    })();
    postures.set(orgId, p);
  }
  return p;
}

/** ADR 0951 D1 — whether this site asks about session recording. Only what the
 *  server said it offers; unknown ⇒ not offered. */
export function replayOfferedFor(orgId: string): boolean {
  return offered.get(orgId)?.includes(REPLAY_CATEGORY) ?? false;
}

/** ADR 0951 D1 — recording may load only on an EXPLICIT stored yes that reached the
 *  server (a token exists): the category is strict there, so a tokenless yes would
 *  be refused anyway. Never inferred from the analytics choice or the regime. */
export function replayAllowedFor(orgId: string): boolean {
  const c = storedChoice(orgId);
  return Boolean(c && c.replay === true && c.token && replayOfferedFor(orgId));
}

/** ADR 1289 D2 — whether this site asks about advertising (it runs an ad tag). */
export function advertisingOfferedFor(orgId: string): boolean {
  return offered.get(orgId)?.includes(ADVERTISING_CATEGORY) ?? false;
}

/** ADR 1289 D4 — an ad tag may load only on an EXPLICIT stored yes that reached the
 *  server (a token exists; the pixel route judges that token). Never inferred from
 *  the analytics choice or the regime. */
export function advertisingAllowedFor(orgId: string): boolean {
  const c = storedChoice(orgId);
  return Boolean(c && c.advertising === true && c.token && advertisingOfferedFor(orgId));
}

export function regimeFor(orgId: string): ConsentRegime | null | undefined {
  return regimes.has(orgId) ? regimes.get(orgId) : undefined;
}

export function decisionFor(orgId: string): ConsentDecision {
  const c = storedChoice(orgId);
  if (c) return c.analytics ? 'allowed' : 'denied';
  const regime = regimes.get(orgId);
  if (regime === 'opt-out') return 'allowed';
  if (regime === 'opt-in') return 'denied';
  return 'unknown';
}

function removeKey(orgId: string): void {
  try { storage()?.removeItem(vkKey(orgId)); } catch { /* nothing stored */ }
}

/**
 * The org's visitor key, applying the decision. `allowed` ⇒ the stored key (minted
 * once); `denied` ⇒ the key is removed and null returned; `unknown` ⇒ null and
 * nothing written. Call from effects and handlers, never during render (it may
 * write storage).
 */
export function getVisitorKey(orgId: string): string | null {
  if (!orgId) return null;
  const s = storage();
  try { s?.removeItem(LEGACY_VK); } catch { /* best-effort */ }
  const decision = decisionFor(orgId);
  if (decision === 'denied') { removeKey(orgId); return null; }
  if (decision === 'unknown' || !s) return null;
  try {
    const existing = s.getItem(vkKey(orgId));
    if (existing) return existing;
    const minted = `vk-${crypto.randomUUID()}`;
    s.setItem(vkKey(orgId), minted);
    return minted;
  } catch {
    return null;
  }
}

/** The consent-lane token to send with this org's analytics calls, if any. */
export function consentTokenFor(orgId: string): string | undefined {
  return storedChoice(orgId)?.token;
}

async function postChoice(orgId: string, analytics: boolean, replay: boolean | undefined, token: string | undefined, advertising?: boolean): Promise<Response> {
  return fetch(LANE(orgId), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      categories: {
        analytics,
        ...(replay !== undefined ? { [REPLAY_CATEGORY]: replay } : {}),
        ...(advertising !== undefined ? { [ADVERTISING_CATEGORY]: advertising } : {}),
      },
      ...(token ? { subjectToken: token } : {}),
    }),
  });
}

async function isContended(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { error?: { details?: { reason?: unknown } }; details?: { reason?: unknown } };
    return (body.error?.details?.reason ?? body.details?.reason) === 'consent_write_contended';
  } catch { return false; }
}

/**
 * Record a choice on the consent lane, then remember it. A refusal is remembered
 * (and the key removed) even when the POST fails — failing closed is always safe —
 * but the failure still throws so the banner can say so. A grant that fails is NOT
 * remembered: no token means the server would refuse anyway.
 */
export async function recordChoice(orgId: string, analytics: boolean, opts: { replay?: boolean; advertising?: boolean } = {}): Promise<void> {
  const at = new Date().toISOString();
  // ADR 0951 — an unanswered recording question keeps whatever was stored; the
  // POST names the category only when the visitor answered it.
  const prior = storedChoice(orgId);
  const replay = opts.replay;
  const keepReplay = replay !== undefined ? { replay } : (prior?.replay !== undefined ? { replay: prior.replay } : {});
  // ADR 1289 — the advertising answer follows the same rule as recording.
  const advertising = opts.advertising;
  const keepAdvertising = advertising !== undefined ? { advertising } : (prior?.advertising !== undefined ? { advertising: prior.advertising } : {});
  try {
    let token = prior?.token;
    let r = await postChoice(orgId, analytics, replay, token, advertising);
    // A token the server no longer accepts (a rotated secret) is discarded and a
    // fresh one minted; the 400 names exactly that exit (consent/routes.ts). A
    // fresh identity has no stored recording grant, so a remembered yes is re-sent.
    if (r.status === 400 && token) {
      token = undefined;
      r = await postChoice(orgId, analytics, replay ?? prior?.replay, undefined, advertising ?? prior?.advertising);
    }
    // ADR 0951 P2 review #7: a choice that lost a race with another consent
    // write is refused with `consent_write_contended` and is safe to resend;
    // without this a refusal sent beside a grant was simply lost. Once.
    if (r.status === 409 && await isContended(r)) {
      r = await postChoice(orgId, analytics, token ? replay : replay ?? prior?.replay, token, token ? advertising : advertising ?? prior?.advertising);
    }
    if (!r.ok) throw new Error(String(r.status));
    const body = (await r.json()) as { subjectToken?: unknown };
    const minted = typeof body.subjectToken === 'string' ? body.subjectToken : token;
    writeChoice(orgId, { ...(minted ? { token: minted } : {}), analytics, ...keepReplay, ...keepAdvertising, at });
  } catch (err) {
    // Fail closed: a refusal of either purpose is remembered even when it did not
    // reach the server; a grant that failed is not.
    const kept = prior?.token;
    if (!analytics || replay === false || advertising === false) {
      const replayAfter = replay === false ? false : prior?.replay;
      const advertisingAfter = advertising === false ? false : prior?.advertising;
      writeChoice(orgId, {
        ...(kept ? { token: kept } : {}),
        analytics: analytics ? prior?.analytics === true : false,
        ...(replayAfter !== undefined ? { replay: replayAfter } : {}),
        ...(advertisingAfter !== undefined ? { advertising: advertisingAfter } : {}),
        at,
      });
    }
    throw err;
  } finally {
    getVisitorKey(orgId); // apply: mint on allow, remove on deny
    emit();
  }
}

const repaired = new Set<string>();
/**
 * grade-code M4 — a stored token the server refuses (a rotated session secret)
 * would otherwise keep a visitor who chose "allow" dark forever, because the
 * beacon's 400 is swallowed. A beacon that sees `field:'consentToken'` calls this:
 * the visitor's SAME choice is re-recorded once per tab, which mints a fresh token
 * (`recordChoice` discards a refused one). Best-effort.
 */
export async function repairConsentTokenFrom(orgId: string, res: Response): Promise<void> {
  if (res.status !== 400 || repaired.has(orgId)) return;
  const c = storedChoice(orgId);
  if (!c?.token) return;
  try {
    const body = (await res.json()) as { error?: { details?: { field?: unknown } }; details?: { field?: unknown } };
    const field = body.error?.details?.field ?? body.details?.field;
    if (field !== 'consentToken') return;
  } catch { return; }
  repaired.add(orgId);
  const extra = { ...(c.replay !== undefined ? { replay: c.replay } : {}), ...(c.advertising !== undefined ? { advertising: c.advertising } : {}) };
  writeChoice(orgId, { analytics: c.analytics, ...extra, at: c.at });
  try { await recordChoice(orgId, c.analytics, extra); } catch { /* stays tokenless; the server decides by region */ }
}

export function subscribeVisitorConsent(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** A change counter for subscribers (the React binding lives in
 *  `useVisitorConsent.ts`, so this core stays React-free — ADR 1015 D2). */
export function visitorConsentVersion(): number { return version; }

/** Test seam — module state is per page load. */
export function __resetVisitorConsentForTests(): void {
  memChoices.clear(); postures.clear(); regimes.clear(); offered.clear(); repaired.clear(); emit();
}
