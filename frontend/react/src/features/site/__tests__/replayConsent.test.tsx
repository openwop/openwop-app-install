/**
 * ADR 0951 P0 D1 — the separate, unticked session-recording choice.
 *
 *  - offered only where the posture says so (no checkbox, and no `analytics.replay`
 *    key in any POST, on a site that does not record);
 *  - unticked by default: Accept alone records `analytics.replay: false`;
 *    ticking it records `true`; Reject refuses both;
 *  - asked in an opt-out regime too (recording is explicit opt-in everywhere);
 *  - `replayAllowedFor` needs an explicit stored yes AND a server token;
 *  - while changing, the recording button withdraws without touching analytics.
 *
 * Sabotage (each reds the named case): send a replay key where none is offered; tick
 * the box by default; let Reject keep a tick; ask only under opt-in; show opt-in copy
 * under opt-out; drop any of the three `replayAllowedFor` conditions; forget a stored
 * answer on an unrelated update; always name the category in a POST; forget a failed
 * withdrawal; flip analytics from the recording button.
 *
 * ADR 1289 (end of file) — the same rules for the `advertising` choice on a site that
 * runs an ad tag, and the Google tag loader (Consent Mode v2 basic): nothing is asked
 * of the pixel route or sent to Google before an explicit, server-recorded yes;
 * `consent default` (all denied) precedes the update and the script; each later
 * change sends an update, and a withdrawal sends all four denied.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { __resetVisitorConsentForTests, advertisingAllowedFor, advertisingOfferedFor, loadPosture, recordChoice, replayAllowedFor, replayOfferedFor } from '../visitorConsent.js';
import { GOOGLE_TAG_ID_RE, startGoogleTag } from '../googleTag.js';
import { VisitorConsentBanner } from '../VisitorConsentBanner.js';
import i18n from '../../../i18n/index.js';

const tx = (k: string): string => i18n.t(`site:${k}`);
type Route = (url: string, init?: RequestInit) => { status: number; body?: unknown };
const posts: Array<Record<string, unknown>> = [];
function stubFetch(route: Route): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const r = route(url, init);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }));
}
const lane = (regime: 'opt-in' | 'opt-out', choices: string[]): Route => (url, init) => {
  if (url.endsWith('/posture')) return { status: 200, body: { regime, choices } };
  if (init?.method === 'POST') {
    const sent = JSON.parse(String(init.body)) as { subjectToken?: string };
    return { status: 201, body: { ok: true, subjectToken: sent.subjectToken ?? 'tok-1' } };
  }
  return { status: 404 };
};
const categoriesOf = (i: number) => (posts[i]?.categories ?? {}) as Record<string, unknown>;

beforeEach(() => { localStorage.clear(); posts.length = 0; __resetVisitorConsentForTests(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const ORG = 'org-r';

describe('ADR 0951 — session-recording choice', () => {
  it('not offered: no checkbox, and no replay key is ever sent', async () => {
    stubFetch(lane('opt-in', []));
    render(<VisitorConsentBanner orgId={ORG} />);
    await screen.findByRole('region', { name: tx('consentTitle') });
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: tx('consentAccept') }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(categoriesOf(0)).toEqual({ analytics: true });
  });

  it('offered: unticked by default — Accept alone records analytics.replay:false', async () => {
    stubFetch(lane('opt-in', ['analytics.replay']));
    render(<VisitorConsentBanner orgId={ORG} />);
    await screen.findByRole('region', { name: tx('consentTitle') });
    const box = screen.getByRole('checkbox', { name: new RegExp(tx('consentReplayLabel').replace('.', '\\.')) }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: tx('consentAccept') }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(categoriesOf(0)).toEqual({ analytics: true, 'analytics.replay': false });
    expect(replayAllowedFor(ORG)).toBe(false);
  });

  it('offered: ticking it and accepting records true; Reject refuses both', async () => {
    stubFetch(lane('opt-in', ['analytics.replay']));
    render(<VisitorConsentBanner orgId={ORG} />);
    await screen.findByRole('region', { name: tx('consentTitle') });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: tx('consentAccept') }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(categoriesOf(0)).toEqual({ analytics: true, 'analytics.replay': true });
    expect(replayAllowedFor(ORG)).toBe(true);

    cleanup(); localStorage.clear(); posts.length = 0; __resetVisitorConsentForTests();
    stubFetch(lane('opt-in', ['analytics.replay']));
    render(<VisitorConsentBanner orgId={ORG} />);
    await screen.findByRole('region', { name: tx('consentTitle') });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: tx('consentReject') }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(categoriesOf(0)).toEqual({ analytics: false, 'analytics.replay': false });
  });

  it('an opt-out site that offers recording still asks, with copy that does not claim nothing is counted', async () => {
    stubFetch(lane('opt-out', ['analytics.replay']));
    render(<VisitorConsentBanner orgId={ORG} />);
    await screen.findByRole('region', { name: tx('consentTitle') });
    expect(screen.getByText(new RegExp(tx('consentBodyOptOut').slice(0, 40)))).toBeTruthy();
    expect(screen.queryByText(new RegExp(tx('consentBody').slice(0, 40)))).toBeNull();
    expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: tx('consentAccept') }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(categoriesOf(0)).toEqual({ analytics: true, 'analytics.replay': false });
    expect(replayAllowedFor(ORG)).toBe(false);
  });

  it('replayAllowedFor needs an explicit yes, a token, and an offering site', async () => {
    stubFetch(lane('opt-in', ['analytics.replay']));
    await loadPosture(ORG);
    expect(replayOfferedFor(ORG)).toBe(true);
    await recordChoice(ORG, true);
    expect(replayAllowedFor(ORG), 'analytics alone never implies recording').toBe(false);
    await recordChoice(ORG, true, { replay: true });
    expect(replayAllowedFor(ORG)).toBe(true);
    await recordChoice(ORG, true); // an unrelated update keeps the answer
    expect(replayAllowedFor(ORG)).toBe(true);
    expect(categoriesOf(2)).toEqual({ analytics: true });

    // The same stored yes, read fresh from the device, with one condition missing each time.
    const stored = async (choice: Record<string, unknown>, choices: string[]): Promise<void> => {
      __resetVisitorConsentForTests();
      localStorage.setItem('owp:consent', JSON.stringify({ [ORG]: { analytics: true, replay: true, at: '2026-10-25T00:00:00.000Z', ...choice } }));
      stubFetch(lane('opt-in', choices));
      await loadPosture(ORG);
    };
    await stored({ token: 'tok-1' }, ['analytics.replay']);
    expect(replayAllowedFor(ORG), 'positive control: all three hold').toBe(true);
    await stored({}, ['analytics.replay']);
    expect(replayOfferedFor(ORG)).toBe(true);
    expect(replayAllowedFor(ORG), 'a yes that never reached the server').toBe(false);
    await stored({ token: 'tok-1' }, []);
    expect(replayOfferedFor(ORG)).toBe(false);
    expect(replayAllowedFor(ORG), 'a site that no longer offers recording').toBe(false);
  });

  it('a failed withdrawal is still remembered on the device (fail closed)', async () => {
    stubFetch(lane('opt-in', ['analytics.replay']));
    await loadPosture(ORG);
    await recordChoice(ORG, true, { replay: true });
    stubFetch(() => ({ status: 500 }));
    await expect(recordChoice(ORG, true, { replay: false })).rejects.toThrow();
    expect(replayAllowedFor(ORG)).toBe(false);
  });

  it('changing: the recording button withdraws without touching analytics', async () => {
    stubFetch(lane('opt-in', ['analytics.replay']));
    await loadPosture(ORG);
    await recordChoice(ORG, true, { replay: true });
    posts.length = 0;
    render(<VisitorConsentBanner orgId={ORG} />);
    fireEvent.click(await screen.findByRole('button', { name: tx('consentFooterLink') }));
    await screen.findByRole('region', { name: tx('consentTitle') });
    expect(screen.getByText(tx('consentReplayStateOn'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: tx('consentReplayTurnOff') }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(categoriesOf(0)).toEqual({ analytics: true, 'analytics.replay': false });
    expect(replayAllowedFor(ORG)).toBe(false);
  });
});

type Win = Window & { dataLayer?: IArguments[]; gtag?: unknown };
const gtagCalls = (): unknown[][] => ((window as Win).dataLayer ?? []).map((a) => Array.from(a));
const scriptSrcs = (): string[] => Array.from(document.head.querySelectorAll('script')).map((s) => s.getAttribute('src') ?? '');
const ADS = 'advertising';
/** The lane, plus the pixel route answering `pixels` to any consent token. */
const adLane = (regime: 'opt-in' | 'opt-out', choices: string[], pixels: Array<{ platform: string; pixelId: string; leadConversionLabel?: string }> = []): Route => (url, init) =>
  url.includes('/pixels?ct=') ? { status: 200, body: { pixels } } : lane(regime, choices)(url, init);

describe('ADR 1289 — the advertising choice', () => {
  beforeEach(() => {
    delete (window as Win).dataLayer;
    delete (window as Win).gtag;
    document.head.querySelectorAll('script').forEach((s) => s.remove());
  });

  it('not offered: no advertising key is ever sent', async () => {
    stubFetch(lane('opt-in', ['analytics.replay']));
    render(<VisitorConsentBanner orgId={ORG} />);
    await screen.findByRole('region', { name: tx('consentTitle') });
    expect(screen.queryByRole('checkbox', { name: new RegExp(tx('consentAdsLabel').replace('.', '\\.')) })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: tx('consentAccept') }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(categoriesOf(0)).not.toHaveProperty(ADS);
  });

  it('offered: asked even under opt-out, unticked; Accept alone refuses it, a tick grants it, Reject refuses all', async () => {
    stubFetch(lane('opt-out', [ADS]));
    render(<VisitorConsentBanner orgId={ORG} />);
    await screen.findByRole('region', { name: tx('consentTitle') });
    const box = screen.getByRole<HTMLInputElement>('checkbox', { name: new RegExp(tx('consentAdsLabel').replace('.', '\\.')) });
    expect(box.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: tx('consentAccept') }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(categoriesOf(0)).toEqual({ analytics: true, [ADS]: false });
    expect(advertisingAllowedFor(ORG)).toBe(false);

    for (const [button, expected] of [['consentAccept', { analytics: true, [ADS]: true }], ['consentReject', { analytics: false, [ADS]: false }]] as const) {
      cleanup(); localStorage.clear(); posts.length = 0; __resetVisitorConsentForTests();
      stubFetch(lane('opt-in', [ADS]));
      render(<VisitorConsentBanner orgId={ORG} />);
      await screen.findByRole('region', { name: tx('consentTitle') });
      fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.click(screen.getByRole('button', { name: tx(button) }));
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(categoriesOf(0)).toEqual(expected);
      expect(advertisingAllowedFor(ORG)).toBe(button === 'consentAccept');
    }
  });

  it('advertisingAllowedFor needs an explicit yes, a token and an offering site; analytics or recording never imply it', async () => {
    stubFetch(lane('opt-in', [ADS, 'analytics.replay']));
    await loadPosture(ORG);
    expect(advertisingOfferedFor(ORG)).toBe(true);
    await recordChoice(ORG, true, { replay: true });
    expect(advertisingAllowedFor(ORG)).toBe(false);
    await recordChoice(ORG, true, { advertising: true });
    expect(advertisingAllowedFor(ORG)).toBe(true);
    await recordChoice(ORG, false); // refusing analytics keeps the separate answer
    expect(advertisingAllowedFor(ORG)).toBe(true);
    for (const [choice, choices, why] of [[{}, [ADS], 'a yes that never reached the server'], [{ token: 'tok-1' }, [], 'a site with no ad tag']] as const) {
      __resetVisitorConsentForTests();
      localStorage.setItem('owp:consent', JSON.stringify({ [ORG]: { analytics: true, advertising: true, at: '2026-12-20T00:00:00.000Z', ...choice } }));
      stubFetch(lane('opt-in', [...choices]));
      await loadPosture(ORG);
      expect(advertisingAllowedFor(ORG), why).toBe(false);
    }
  });

  it('changing: the advertising button withdraws without touching analytics, and a failed withdrawal still holds', async () => {
    stubFetch(lane('opt-in', [ADS]));
    await loadPosture(ORG);
    await recordChoice(ORG, true, { advertising: true });
    posts.length = 0;
    render(<VisitorConsentBanner orgId={ORG} />);
    fireEvent.click(await screen.findByRole('button', { name: tx('consentFooterLink') }));
    await screen.findByRole('region', { name: tx('consentTitle') });
    expect(screen.getByText(tx('consentAdsStateOn'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: tx('consentAdsTurnOff') }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(categoriesOf(0)).toEqual({ analytics: true, [ADS]: false });
    expect(advertisingAllowedFor(ORG)).toBe(false);

    await recordChoice(ORG, true, { advertising: true });
    stubFetch(() => ({ status: 500 }));
    await expect(recordChoice(ORG, true, { advertising: false })).rejects.toThrow();
    expect(advertisingAllowedFor(ORG)).toBe(false);
  });

  it('the Google tag: without the yes nothing is asked or loaded; a wrong-shape id or no Google id loads nothing', async () => {
    const fetched: string[] = [];
    const stub = (route: Route): void => stubFetch((url, init) => { if (url.includes('/pixels')) fetched.push(url); return route(url, init); });
    stub(adLane('opt-in', [ADS], [{ platform: 'google', pixelId: 'AW-123456789' }]));
    await loadPosture(ORG);
    await recordChoice(ORG, true);
    await startGoogleTag(ORG);
    expect([fetched, scriptSrcs(), gtagCalls()]).toEqual([[], [], []]);
    for (const pixels of [[], [{ platform: 'meta', pixelId: 'px-1' }], [{ platform: 'google', pixelId: 'AW-1"><x' }]]) {
      stub(adLane('opt-in', [ADS], pixels));
      await recordChoice(ORG, true, { advertising: true });
      await startGoogleTag(ORG);
    }
    expect(fetched).toHaveLength(3);
    expect([scriptSrcs(), gtagCalls()]).toEqual([[], []]);
  });

  it('the Google tag: default-denied first, then the visitor\'s update, then config and the script; later changes update', async () => {
    stubFetch(adLane('opt-in', [ADS], [{ platform: 'google', pixelId: 'AW-123456789' }, { platform: 'meta', pixelId: 'px-1' }]));
    await loadPosture(ORG);
    await recordChoice(ORG, false, { advertising: true });
    const fetchMock = vi.mocked(fetch);
    await startGoogleTag(ORG);
    expect(String(fetchMock.mock.calls.at(-1)![0])).toContain(`/host/openwop-app/public/${ORG}/pixels?ct=tok-1`);
    const denied = { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'denied' };
    const calls = gtagCalls();
    expect(calls[0]).toEqual(['consent', 'default', { ...denied, wait_for_update: 500 }]);
    expect(calls[1]).toEqual(['consent', 'update', { ad_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted', analytics_storage: 'denied' }]);
    expect(calls[2]![0]).toBe('js');
    expect(calls.slice(3)).toEqual([['config', 'AW-123456789']]);
    expect(scriptSrcs()).toEqual(['https://www.googletagmanager.com/gtag/js?id=AW-123456789']);
    expect(Object.prototype.toString.call((window as Win).dataLayer![0])).toBe('[object Arguments]');

    await recordChoice(ORG, true);
    expect(gtagCalls().at(-1)).toEqual(['consent', 'update', { ad_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted', analytics_storage: 'granted' }]);
    await recordChoice(ORG, true, { advertising: false });
    expect(gtagCalls().at(-1)).toEqual(['consent', 'update', denied]);
    expect(scriptSrcs()).toHaveLength(1);
  });

  // ADR 1289 D10 — a thank-you page that names its lead reports it once, under the
  // same id as the server conversion, only to an Ads tag with a lead label.
  it('the Google tag: the lead a thank-you page names is reported once, with its id, only where a label is set', async () => {
    stubFetch(adLane('opt-in', [ADS], [
      { platform: 'google', pixelId: 'AW-123456789', leadConversionLabel: 'AbC-D_efG12' },
      { platform: 'google', pixelId: 'G-ABC123DEF4', leadConversionLabel: 'IgnoredOnG' },
      { platform: 'google', pixelId: 'AW-987654321', leadConversionLabel: 'bad label!' },
    ]));
    await loadPosture(ORG);
    await recordChoice(ORG, false, { advertising: true });
    document.body.insertAdjacentHTML('beforeend', '<span hidden data-owp-lead="form:sub-42"></span>');
    await startGoogleTag(ORG);
    const events = (): unknown[][] => gtagCalls().filter((c) => c[0] === 'event');
    expect(events()).toEqual([['event', 'conversion', { send_to: 'AW-123456789/AbC-D_efG12', transaction_id: 'form:sub-42' }]]);
    expect(document.querySelector('[data-owp-lead]'), 'read once').toBeNull();
    await startGoogleTag(ORG);
    expect(events()).toHaveLength(1);
    document.body.insertAdjacentHTML('beforeend', '<span hidden data-owp-lead="javascript:x"></span>');
    await startGoogleTag(ORG);
    expect(events(), 'only a lead id of the server\'s shape').toHaveLength(1);
  });

  it('the Google tag: a withdrawal while the pixel read is in flight loads nothing', async () => {
    stubFetch(lane('opt-in', [ADS]));
    await loadPosture(ORG);
    await recordChoice(ORG, true, { advertising: true });
    let release: (r: Response) => void = () => undefined;
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => (String(url).includes('/pixels')
      ? new Promise<Response>((res) => { release = res; })
      : Promise.resolve(new Response(JSON.stringify({ ok: true, subjectToken: (JSON.parse(String(init?.body ?? '{}')) as { subjectToken?: string }).subjectToken ?? 'tok-1' }), { status: 201 })))));
    const started = startGoogleTag(ORG);
    await recordChoice(ORG, true, { advertising: false });
    release(new Response(JSON.stringify({ pixels: [{ platform: 'google', pixelId: 'AW-123456789' }] }), { status: 200 }));
    await started;
    expect([scriptSrcs(), gtagCalls()]).toEqual([[], []]);
  });

  it.each([['AW-123456789', true], ['G-ABC123DEF4', true], ['GT-ABCDE12', true], ['DC-1234567', true], ['AW-1', false], ['UA-1234-5', false], ['gg-1', false]])('Google id %s → %s (the server rule)', (id, ok) => {
    expect(GOOGLE_TAG_ID_RE.test(id)).toBe(ok);
  });
});
