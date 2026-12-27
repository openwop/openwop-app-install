/**
 * ADR 0860 D5/D6 — the visitor key exists only after consent, and the banner gives
 * Accept and Reject equal weight.
 *
 * Witnessed red before the change: `getVisitorKey()` minted and stored `owp:vk` on
 * every call, before any consent check, and no banner existed.
 *
 * Also: grade-code M4 (a refused token is discarded and re-minted, once per tab) and
 * ADR 0951 P2 review #7 (a `consent_write_contended` 409 is resent exactly once,
 * with the same body; any other 409 is not).
 *
 * Sabotage-witnessed (wave 108): keeping a key under `denied`, keeping the legacy
 * key, minting under `unknown`, one key for every org, a withdrawal without its
 * token, a failed refusal not remembered (or a failed grant remembered), retrying
 * no 409 / every 409 / more than once, a repair that is not once per tab, keeping a
 * refused token, unequal Accept/Reject, focus taken on load, Esc not returning
 * focus, a failed save closing the region, the footer gated on the posture alone,
 * and a slot that is never removed each turn a named case red.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import {
  __resetVisitorConsentForTests, consentTokenFor, decisionFor, getVisitorKey, loadPosture, recordChoice, repairConsentTokenFrom, storedChoice,
} from '../visitorConsent.js';
import { VisitorConsentBanner } from '../VisitorConsentBanner.js';
import { __resetDisplayMemoryForTests, readDisplayMemory, rememberDisplay } from '../displayMemory.js';
import { displayToOffer, displayToOpen, type DisplayMoment, type DisplayRule } from '../displayRules.js';
import { messages as en } from '../i18n/en.js';

type Route = (url: string, init?: RequestInit) => { status: number; body?: unknown };
const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
function stubFetch(route: Route): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = route(url, init);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }));
}
const posture = (regime: 'opt-in' | 'opt-out' | null): Route => (url, init) => {
  if (url.endsWith('/posture')) return regime ? { status: 200, body: { regime } } : { status: 404, body: { error: 'not_found' } };
  if (init?.method === 'POST') {
    const sent = JSON.parse(String(init.body)) as { subjectToken?: string };
    return { status: 201, body: { ok: true, subjectToken: sent.subjectToken ?? 'tok-1' } };
  }
  return { status: 404 };
};

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); calls.length = 0; __resetVisitorConsentForTests(); __resetDisplayMemoryForTests(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const ORG = 'org-a';

describe('the visitor key (D5)', () => {
  it('opt-in regime: nothing is written until Accept; Reject and withdrawal remove it', async () => {
    stubFetch(posture('opt-in'));
    localStorage.setItem('owp:vk', 'vk-legacy'); // a key minted before consent existed
    localStorage.setItem(`owp:vk:${ORG}`, 'vk-pre');
    expect(getVisitorKey(ORG), 'unknown before the posture loads').toBeNull();
    expect(localStorage.getItem('owp:vk'), 'the legacy origin-wide key is deleted').toBeNull();
    await loadPosture(ORG);
    expect(decisionFor(ORG)).toBe('denied');
    expect(getVisitorKey(ORG)).toBeNull();
    expect(localStorage.getItem(`owp:vk:${ORG}`), 'a pre-consent key is removed under opt-in').toBeNull();

    await recordChoice(ORG, true);
    const k = localStorage.getItem(`owp:vk:${ORG}`);
    expect(k).toMatch(/^vk-/);
    expect(getVisitorKey(ORG)).toBe(k);
    expect(consentTokenFor(ORG)).toBe('tok-1');

    await recordChoice(ORG, false); // withdrawal, through the same lane, with the same token
    expect(localStorage.getItem(`owp:vk:${ORG}`)).toBeNull();
    const last = calls.filter((c) => c.init?.method === 'POST').at(-1);
    expect(JSON.parse(String(last?.init?.body))).toEqual({ categories: { analytics: false }, subjectToken: 'tok-1' });
  });

  it('opt-out regime: the key is written unless the visitor opted out; one org never touches another', async () => {
    stubFetch(posture('opt-out'));
    await loadPosture(ORG);
    await loadPosture('org-b');
    expect(getVisitorKey(ORG)).toMatch(/^vk-/);
    const b = getVisitorKey('org-b');
    await recordChoice(ORG, false);
    expect(getVisitorKey(ORG)).toBeNull();
    expect(localStorage.getItem('owp:vk:org-b'), "a refusal on one site keeps the other's key").toBe(b);
  });

  it('a posture failure writes nothing and sends nothing', async () => {
    stubFetch(posture(null));
    localStorage.setItem(`owp:vk:${ORG}`, 'vk-stale');
    await loadPosture(ORG);
    expect(decisionFor(ORG)).toBe('unknown');
    // Sends nothing: the stored key is not handed out, no token, no POST.
    expect(getVisitorKey(ORG)).toBeNull();
    expect(consentTokenFor(ORG)).toBeUndefined();
    expect(calls.filter((c) => c.init?.method === 'POST')).toHaveLength(0);
    // Writes nothing: the stale key is neither replaced nor re-minted …
    expect(localStorage.getItem(`owp:vk:${ORG}`)).toBe('vk-stale');
    // … and an org with NO key gets none (this reaches the mint path).
    await loadPosture('org-c');
    expect(decisionFor('org-c')).toBe('unknown');
    expect(getVisitorKey('org-c')).toBeNull();
    expect(localStorage.getItem('owp:vk:org-c')).toBeNull();
  });

  it('a failed refusal still fails closed; a failed grant is not remembered', async () => {
    stubFetch((url) => (url.endsWith('/posture') ? { status: 200, body: { regime: 'opt-out' } } : { status: 503 }));
    await loadPosture(ORG);
    expect(getVisitorKey(ORG)).toMatch(/^vk-/);
    await expect(recordChoice(ORG, false)).rejects.toThrow();
    expect(decisionFor(ORG)).toBe('denied');
    expect(localStorage.getItem(`owp:vk:${ORG}`)).toBeNull();
    __resetVisitorConsentForTests(); localStorage.clear();
    stubFetch((url) => (url.endsWith('/posture') ? { status: 200, body: { regime: 'opt-in' } } : { status: 503 }));
    await loadPosture(ORG);
    await expect(recordChoice(ORG, true)).rejects.toThrow();
    expect(decisionFor(ORG)).toBe('denied');
    // "Not remembered" means no stored choice at all: under opt-in a remembered
    // refusal would also read 'denied', so the decision alone cannot show it.
    expect(storedChoice(ORG)).toBeNull();
    expect(localStorage.getItem('owp:consent')).toBeNull();
  });
});

describe('token repair (grade-code M4)', () => {
  // ADR 0951 P2 review #7: a choice that lost a consent CAS race came back 409
  // and was not retried, so a refusal sent beside a grant was lost.
  it('a contended save is retried once; any other 409 is not', async () => {
    let posts = 0;
    stubFetch((url, init) => {
      if (init?.method !== 'POST') return posture('opt-in')(url, init);
      posts += 1;
      return posts === 1
        ? { status: 409, body: { error: 'conflict', message: 'Consent changed concurrently.', details: { reason: 'consent_write_contended' } } }
        : { status: 201, body: { ok: true, subjectToken: 'tok-1' } };
    });
    await loadPosture(ORG);
    await recordChoice(ORG, true, { replay: false });
    expect(posts).toBe(2);
    // The resend is the SAME choice, and its token is the one kept.
    const bodies = calls.filter((c) => c.init?.method === 'POST').map((c) => JSON.parse(String(c.init?.body)) as unknown);
    expect(bodies).toEqual([
      { categories: { analytics: true, 'analytics.replay': false } },
      { categories: { analytics: true, 'analytics.replay': false } },
    ]);
    expect(decisionFor(ORG)).toBe('allowed');
    expect(consentTokenFor(ORG)).toBe('tok-1');
    // Once: a save contended twice is not resent a third time.
    posts = 0;
    stubFetch((url, init) => {
      if (init?.method !== 'POST') return posture('opt-in')(url, init);
      posts += 1;
      return { status: 409, body: { error: 'conflict', message: 'Consent changed concurrently.', details: { reason: 'consent_write_contended' } } };
    });
    await expect(recordChoice(ORG, true, { replay: false })).rejects.toThrow('409');
    expect(posts).toBe(2);
    posts = 0;
    stubFetch((url, init) => {
      if (init?.method !== 'POST') return posture('opt-in')(url, init);
      posts += 1;
      return { status: 409, body: { error: 'conflict', message: 'Conflict.', details: { reason: 'something_else' } } };
    });
    await expect(recordChoice(ORG, true, { replay: false })).rejects.toThrow('409');
    expect(posts).toBe(1);
  });

  it('a beacon 400 naming consentToken re-records the SAME choice once, minting a fresh token', async () => {
    let n = 0;
    stubFetch((url, init) => {
      if (url.endsWith('/posture')) return { status: 200, body: { regime: 'opt-in' } };
      if (init?.method === 'POST') {
        const sent = JSON.parse(String(init.body)) as { subjectToken?: string };
        return sent.subjectToken === 'tok-1' && n > 0 ? { status: 400, body: { error: 'validation_error', details: { field: 'subjectToken' } } } : { status: 201, body: { subjectToken: `tok-${++n}` } };
      }
      return { status: 404 };
    });
    await recordChoice(ORG, true);
    expect(consentTokenFor(ORG)).toBe('tok-1');
    const refused = new Response(JSON.stringify({ error: 'validation_error', details: { field: 'consentToken' } }), { status: 400 });
    await repairConsentTokenFrom(ORG, refused);
    expect(consentTokenFor(ORG)).toBe('tok-2');
    expect(decisionFor(ORG)).toBe('allowed');
    const other = new Response(JSON.stringify({ error: 'validation_error', details: { field: 'consentToken' } }), { status: 400 });
    await repairConsentTokenFrom(ORG, other);
    expect(consentTokenFor(ORG), 'once per tab').toBe('tok-2');

    // The repair drops the token BEFORE re-recording, so it never reaches
    // recordChoice's own discard branch. That branch is the second half of the
    // same M4 fix: a direct choice carrying a token the server now refuses is
    // retried without it and stores the fresh one (probe w50g2-vc-repair-discard).
    n = 2;
    const before = calls.length;
    // The stub refuses tok-1 only; make it refuse the stored tok-2 as well.
    stubFetch((_url, init) => {
      if (init?.method === 'POST') {
        const sent = JSON.parse(String(init.body)) as { subjectToken?: string };
        return sent.subjectToken ? { status: 400, body: { error: 'validation_error', details: { field: 'subjectToken' } } } : { status: 201, body: { subjectToken: `tok-${++n}` } };
      }
      return { status: 404 };
    });
    await recordChoice(ORG, true);
    expect(consentTokenFor(ORG)).toBe('tok-3');
    const sent = calls.slice(before).map((c) => JSON.parse(String(c.init?.body)) as { subjectToken?: string });
    expect(sent.map((b) => b.subjectToken ?? null)).toEqual(['tok-2', null]);
  });
});

describe('the banner (D6)', () => {
  it('opt-in: a labelled region with Accept and Reject of the same style; Reject records and closes', async () => {
    stubFetch(posture('opt-in'));
    render(<VisitorConsentBanner orgId={ORG} />);
    const region = await screen.findByRole('region', { name: en.consentTitle });
    const accept = screen.getByRole('button', { name: en.consentAccept });
    const reject = screen.getByRole('button', { name: en.consentReject });
    expect(accept.className, 'equal prominence').toBe(reject.className);
    expect(region.contains(document.activeElement), 'the banner never steals focus on load').toBe(false);
    fireEvent.click(reject);
    await waitFor(() => expect(screen.queryByRole('region', { name: en.consentTitle })).toBeNull());
    expect(decisionFor(ORG)).toBe('denied');
    // "Records" is the POST on the consent lane, not just the closed region.
    const posts = calls.filter((c) => c.init?.method === 'POST').map((c) => JSON.parse(String(c.init?.body)) as unknown);
    expect(posts).toEqual([{ categories: { analytics: false } }]);
    expect(screen.getByRole('button', { name: en.consentFooterLink })).toBeTruthy();
  });

  it('opt-out: no banner; the footer control opens the choice, focus moves in, Esc returns it', async () => {
    stubFetch(posture('opt-out'));
    render(<VisitorConsentBanner orgId={ORG} />);
    const footer = await screen.findByRole('button', { name: en.consentFooterLink });
    expect(screen.queryByRole('region', { name: en.consentTitle })).toBeNull();
    act(() => { fireEvent.click(footer); });
    const region = await screen.findByRole('region', { name: en.consentTitle });
    expect(screen.getByText(en.consentStateOn)).toBeTruthy();
    await waitFor(() => expect(region.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('region', { name: en.consentTitle })).toBeNull());
    expect(document.activeElement).toBe(footer);
  });

  it('a failed save keeps the region open with its error, and offers the other choice', async () => {
    stubFetch((url) => (url.endsWith('/posture') ? { status: 200, body: { regime: 'opt-in' } } : { status: 503 }));
    render(<VisitorConsentBanner orgId={ORG} />);
    fireEvent.click(await screen.findByRole('button', { name: en.consentReject }));
    expect(await screen.findByText(en.consentFailed)).toBeTruthy();
    expect(screen.getByRole('region', { name: en.consentTitle })).toBeTruthy();
    expect(decisionFor(ORG), 'the refusal is kept on this device').toBe('denied');
    expect(screen.getByText(en.consentStateOff)).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.consentReject }), 'the change form offers only the other choice').toBeNull();
    expect(screen.getByRole('button', { name: en.consentAccept })).toBeTruthy();
  });

  it('withdrawal stays reachable when the posture read fails but a choice is stored', async () => {
    stubFetch((url, init) => (url.endsWith('/posture') ? { status: 503 } : init?.method === 'POST' ? { status: 201, body: { subjectToken: 'tok-9' } } : { status: 404 }));
    localStorage.setItem('owp:consent', JSON.stringify({ [ORG]: { token: 'tok-9', analytics: true, at: '2026-10-07T00:00:00Z' } }));
    render(<VisitorConsentBanner orgId={ORG} />);
    await act(async () => { await loadPosture(ORG); });
    fireEvent.click(screen.getByRole('button', { name: en.consentFooterLink }));
    fireEvent.click(await screen.findByRole('button', { name: en.consentReject }));
    await waitFor(() => expect(decisionFor(ORG)).toBe('denied'));
    // The withdrawal reached the lane under the stored identity.
    const posts = calls.filter((c) => c.init?.method === 'POST').map((c) => JSON.parse(String(c.init?.body)) as unknown);
    expect(posts).toEqual([{ categories: { analytics: false }, subjectToken: 'tok-9' }]);
  });

  it("the footer control lives in PublicShell's footer, in a container the lazy chunk creates and removes", async () => {
    stubFetch(posture('opt-out'));
    const shell = document.createElement('div');
    shell.className = 'public-shell';
    const footer = document.createElement('footer');
    footer.className = 'app-footer';
    shell.appendChild(footer);
    document.body.appendChild(shell);
    try {
      const { unmount } = render(<VisitorConsentBanner orgId={ORG} />);
      const btn = await screen.findByRole('button', { name: en.consentFooterLink });
      expect(footer.contains(btn)).toBe(true);
      unmount();
      expect(footer.querySelector('.visitor-consent__slot')).toBeNull();
    } finally { shell.remove(); }
  });

  it('renders nothing when the lane is unavailable', async () => {
    stubFetch(posture(null));
    const { container } = render(<VisitorConsentBanner orgId={ORG} />);
    await act(async () => { await loadPosture(ORG); });
    expect(container.innerHTML).toBe('');
  });
});

// FRM-10 (ADR-1324 P1) — when something may open over a public page. Red when any one
// limit is removed: once per view, the first 5 seconds, a money or application step,
// a busy visitor, a mouse for `leave`, "every N days", done, returning.
describe('what may open over a page (ADR-1324 D2)', () => {
  const T0 = Date.UTC(2026, 0, 10);
  const DAY = 86_400_000;
  const rule = (over: Partial<DisplayRule> = {}): DisplayRule => ({ displayId: 'd1', as: 'popup', trigger: { kind: 'delay', seconds: 10 }, audience: 'everyone', everyDays: 30, ...over });
  const at = (over: Partial<DisplayMoment> = {}): DisplayMoment => ({
    place: 'landing', arrivedAt: T0, now: T0 + 60_000, scrolledPercent: 0, leaving: false, hasMouse: true, busy: false, returning: false, shownThisView: false, seen: {}, ...over,
  });
  const opens = (r: DisplayRule, m: DisplayMoment): boolean => displayToOpen([r], m) !== null;

  it('opens on its trigger and not before', () => {
    expect([opens(rule(), at({ now: T0 + 9_999 })), opens(rule(), at({ now: T0 + 10_000 }))]).toEqual([false, true]);
    const scroll = rule({ trigger: { kind: 'scroll', percent: 50 } });
    expect([opens(scroll, at({ scrolledPercent: 49 })), opens(scroll, at({ scrolledPercent: 50 }))]).toEqual([false, true]);
    const leave = rule({ trigger: { kind: 'leave' } });
    expect([opens(leave, at()), opens(leave, at({ leaving: true })), opens(leave, at({ leaving: true, hasMouse: false }))]).toEqual([false, true, false]);
    expect(opens(rule({ trigger: { kind: 'button', label: 'Go' } }), at()), 'a button never opens itself').toBe(false);
  });

  it('keeps the limits no setting can lift', () => {
    const scroll = rule({ trigger: { kind: 'scroll', percent: 10 } });
    expect(opens(scroll, at({ scrolledPercent: 90, now: T0 + 4_999 })), 'the first 5 seconds').toBe(false);
    expect(opens(rule(), at({ shownThisView: true })), 'once per view').toBe(false);
    expect(opens(rule(), at({ busy: true })), 'a busy visitor').toBe(false);
    for (const place of ['checkout', 'upsell', 'downsell', 'application']) {
      expect(opens(rule(), at({ place })), place).toBe(false);
      expect(displayToOffer([rule({ trigger: { kind: 'button', label: 'Go' } })], at({ place })), `${place} button`).toBeNull();
    }
  });

  it('rests for its days, never returns once done, and respects its audience', () => {
    expect(opens(rule(), at({ seen: { d1: { shownAt: T0 + 60_000 - 30 * DAY + 1 } } }))).toBe(false);
    expect(opens(rule(), at({ seen: { d1: { shownAt: T0 + 60_000 - 30 * DAY } } }))).toBe(true);
    expect(opens(rule(), at({ seen: { d1: { doneAt: 1 } } }))).toBe(false);
    expect([opens(rule({ audience: 'returning' }), at()), opens(rule({ audience: 'returning' }), at({ returning: true }))]).toEqual([false, true]);
  });

  it('offers at most one button, still offered after a close and gone once done', () => {
    const b = (displayId: string): DisplayRule => rule({ displayId, trigger: { kind: 'button', label: displayId } });
    expect(displayToOffer([b('a'), b('b')], at({ seen: { a: { shownAt: T0 } } }))?.displayId).toBe('a');
    expect(displayToOffer([b('a'), b('b')], at({ seen: { a: { doneAt: T0 } } }))?.displayId).toBe('b');
  });

  it('keeps what was seen on the device only with consent, and drops it there on refusal', async () => {
    const key = `owp:displays:${ORG}`;
    stubFetch(posture('opt-in'));
    await loadPosture(ORG);
    readDisplayMemory(ORG, T0);
    expect([localStorage.getItem(key), sessionStorage.getItem(key)], 'nothing seen, nothing written').toEqual([null, null]);
    rememberDisplay(ORG, 'd1', { shownAt: T0 }, T0);
    expect(localStorage.getItem(key)).toBeNull();
    expect(sessionStorage.getItem(key)).not.toContain('firstDay');
    expect(readDisplayMemory(ORG, T0 + 5 * DAY).returning, 'never recognised without consent').toBe(false);

    await act(async () => { await recordChoice(ORG, true); });
    expect(readDisplayMemory(ORG, T0)).toEqual({ seen: { d1: { shownAt: T0 } }, returning: false });
    expect([localStorage.getItem(key) !== null, sessionStorage.getItem(key)]).toEqual([true, null]);
    expect(readDisplayMemory(ORG, T0 + DAY).returning, 'a later day').toBe(true);

    await act(async () => { await recordChoice(ORG, false); });
    expect(readDisplayMemory(ORG, T0 + DAY)).toEqual({ seen: { d1: { shownAt: T0 } }, returning: false });
    expect(localStorage.getItem(key)).toBeNull();
  });
});
